import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import { z } from "npm:zod@4";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261014.55";
import {
  buildAnswerFile,
  buildPostInstallScript,
  model,
  partitionPath,
} from "./alpine_install.ts";
import { type CommandResult, runner } from "./lib/ssh.ts";

type Call = { command: string; args: string[]; stdin?: string };

async function withFakeRunner<T>(
  handler: (call: Call) => CommandResult,
  fn: (calls: Call[]) => Promise<T>,
): Promise<T> {
  const original = runner.run;
  const calls: Call[] = [];
  runner.run = (command, args, stdin) => {
    const call = { command, args, stdin };
    calls.push(call);
    return Promise.resolve(handler(call));
  };
  try {
    return await fn(calls);
  } finally {
    runner.run = original;
  }
}

const remoteCommand = (c: Call) => c.args[c.args.length - 1];
const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): CommandResult => ({
  code: 1,
  stdout: "",
  stderr,
});
const PASSWORD = "s3cr3t pa'ss";

function ctx(
  globalArgs: Record<string, unknown> = {
    sshHost: "192.0.2.10",
    sshUser: "root",
  },
) {
  return createModelTestContext({
    globalArgs,
    methodName: "install",
  });
}

// deno-lint-ignore no-explicit-any
const install = (args: any, context: any) =>
  model.methods.install.execute(args, context);

Deno.test("install: password argument is marked sensitive", () => {
  const meta = z.globalRegistry.get(
    model.methods.install.arguments.shape.password,
  );
  assertEquals(meta?.sensitive, true);
});

Deno.test("install: success runs setup-alpine and keeps the password out of argv", async () => {
  await withFakeRunner(
    (c) => (remoteCommand(c) === "echo ready" ? ok("ready\n") : ok()),
    async (calls) => {
      const { context, getWrittenResources } = ctx();
      await install(
        { hostname: "web01", password: PASSWORD, disk: "/dev/sda" },
        context,
      );

      for (const c of calls) {
        assert(
          !c.args.some((a) => a.includes("s3cr3t")),
          "password leaked into argv",
        );
      }
      const cmds = calls.map(remoteCommand);
      const pxePw = calls.find((c) => remoteCommand(c) === "chpasswd");
      assertEquals(pxePw?.stdin, `root:${PASSWORD}\n`);
      const chrootPw = calls.find((c) =>
        remoteCommand(c) === "chroot /mnt chpasswd"
      );
      assertEquals(chrootPw?.stdin, `root:${PASSWORD}\n`);

      const answer = calls.find((c) =>
        remoteCommand(c) === "cat > /tmp/setup-alpine.conf"
      );
      assertStringIncludes(answer?.stdin ?? "", `HOSTNAMEOPTS="-n web01"`);
      assertStringIncludes(answer?.stdin ?? "", `DISKOPTS="-m sys /dev/sda"`);

      assert(
        cmds.some((c) =>
          c ===
            "ERASE_DISKS='/dev/sda' setup-alpine -e -f /tmp/setup-alpine.conf"
        ),
      );
      assert(cmds[cmds.length - 1].startsWith("umount /mnt/dev &&"));

      const written = getWrittenResources();
      assertEquals(written.length, 1);
      assertEquals(written[0].specName, "result");
      assertEquals(written[0].data.success, true);
      assertEquals(written[0].data.hostname, "web01");
      assertEquals(written[0].data.disk, "/dev/sda");
      assertEquals(Object.keys(written[0].data).sort(), [
        "disk",
        "hostname",
        "success",
        "timestamp",
      ]);
    },
  );
});

Deno.test("install: password never appears in logs", async () => {
  await withFakeRunner(
    (c) => (remoteCommand(c) === "echo ready" ? ok("ready\n") : ok()),
    async () => {
      const { context, getLogs } = ctx();
      await install({ hostname: "web01", password: PASSWORD }, context);
      assert(!JSON.stringify(getLogs()).includes("s3cr3t"));
    },
  );
});

Deno.test("install: rejects shell-unsafe hostname before any SSH call", async () => {
  await withFakeRunner(() => ok("ready\n"), async (calls) => {
    const { context, getWrittenResources } = ctx();
    await assertRejects(() =>
      install({ hostname: "web01; reboot", password: "x" }, context)
    );
    await assertRejects(() =>
      install(
        { hostname: "web01", password: "x", disk: "/dev/sda;id" },
        context,
      )
    );
    await assertRejects(() =>
      install({ hostname: "web01", password: "x", dnsServer: "1.2.3" }, context)
    );
    assertEquals(calls.length, 0);
    assertEquals(getWrittenResources().length, 0);
  });
});

Deno.test("install: rejects empty or multi-line passwords", async () => {
  await withFakeRunner(() => ok("ready\n"), async (calls) => {
    const { context } = ctx();
    await assertRejects(
      () => install({ hostname: "web01", password: "" }, context),
      Error,
      "password is required",
    );
    await assertRejects(
      () => install({ hostname: "web01", password: "a\nroot:b" }, context),
      Error,
      "newline",
    );
    assertEquals(calls.length, 0);
  });
});

Deno.test("install: rejects missing or placeholder sshHost", async () => {
  await withFakeRunner(() => ok("ready\n"), async (calls) => {
    await assertRejects(
      () =>
        install(
          { hostname: "web01", password: "x" },
          ctx({ sshHost: "" }).context,
        ),
      Error,
      "sshHost is required",
    );
    await assertRejects(() =>
      install(
        { hostname: "web01", password: "x" },
        ctx({ sshHost: "null" }).context,
      )
    );
    assertEquals(calls.length, 0);
  });
});

Deno.test("install: setup-alpine failure propagates and writes nothing", async () => {
  await withFakeRunner((c) => {
    const cmd = remoteCommand(c);
    if (cmd === "echo ready") return ok("ready\n");
    if (cmd.includes("setup-alpine -e")) return fail("disk busy");
    return ok();
  }, async () => {
    const { context, getWrittenResources } = ctx();
    await assertRejects(
      () => install({ hostname: "web01", password: "x" }, context),
      Error,
      "disk busy",
    );
    assertEquals(getWrittenResources().length, 0);
  });
});

Deno.test("install: post-install failure unmounts best-effort then rethrows", async () => {
  await withFakeRunner((c) => {
    const cmd = remoteCommand(c);
    if (cmd === "echo ready") return ok("ready\n");
    if (cmd.includes("apk add qemu-guest-agent")) return fail("no network");
    return ok();
  }, async (calls) => {
    const { context, getWrittenResources } = ctx();
    await assertRejects(
      () => install({ hostname: "web01", password: "x" }, context),
      Error,
      "no network",
    );
    const last = remoteCommand(calls[calls.length - 1]);
    assertStringIncludes(last, "umount $m");
    assert(!calls.some((c) => remoteCommand(c) === "chroot /mnt chpasswd"));
    assertEquals(getWrittenResources().length, 0);
  });
});

Deno.test("partitionPath handles sdX and nvme-style devices", () => {
  assertEquals(partitionPath("/dev/sda", 3), "/dev/sda3");
  assertEquals(partitionPath("/dev/vdb", 1), "/dev/vdb1");
  assertEquals(partitionPath("/dev/nvme0n1", 3), "/dev/nvme0n1p3");
  assertStringIncludes(
    buildPostInstallScript("/dev/nvme0n1"),
    "mount '/dev/nvme0n1p3' /mnt",
  );
});

Deno.test("buildAnswerFile uses configured DNS", () => {
  const f = buildAnswerFile("web01", "/dev/sda", "192.0.2.53", "example.com");
  assertStringIncludes(f, `DNSOPTS="-d example.com 192.0.2.53"`);
  assertStringIncludes(
    buildAnswerFile("h", "/dev/sda"),
    `DNSOPTS="-d local 10.0.0.1"`,
  );
});

Deno.test("valid-ssh-target check passes and fails", async () => {
  const check = model.checks["valid-ssh-target"].execute;
  assertEquals(
    (await check({ globalArgs: { sshHost: "192.0.2.10", sshUser: "root" } }))
      .pass,
    true,
  );
  const bad = await check({ globalArgs: { sshHost: "", sshUser: "root" } });
  assertEquals(bad.pass, false);
});

Deno.test("install: rejects by-id style disk paths", async () => {
  await withFakeRunner(() => ok("ready\n"), async (calls) => {
    const { context } = ctx();
    await assertRejects(() =>
      install(
        { hostname: "web01", password: "x", disk: "/dev/disk/by-id/ata-X" },
        context,
      )
    );
    assertEquals(calls.length, 0);
  });
});
