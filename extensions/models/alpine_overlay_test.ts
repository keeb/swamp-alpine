import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261014.55";
import { model, parseVmHostname } from "./alpine_overlay.ts";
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

const last = (c: Call) => c.args[c.args.length - 1];
const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): CommandResult => ({
  code: 1,
  stdout: "",
  stderr,
});

function ctx(
  globalArgs: Record<string, unknown> = {
    sshHost: "192.0.2.20",
    sshUser: "root",
  },
) {
  return createModelTestContext({
    globalArgs,
    methodName: "deployApkovl",
  });
}

// deno-lint-ignore no-explicit-any
const deploy = (args: any, context: any) =>
  model.methods.deployApkovl.execute(args, context);

function happy(c: Call): CommandResult {
  if (c.command === "ssh" && last(c) === "hostname") return ok("gold-image\n");
  return ok();
}

Deno.test("deployApkovl: packages, copies down, uploads and cleans up", async () => {
  await withFakeRunner(happy, async (calls) => {
    const { context, getWrittenResources } = ctx();
    await deploy(
      { tftpHost: "198.51.100.7", tftpPath: "/srv/tftp/apkovl/" },
      context,
    );

    const ssh = calls.filter((c) => c.command === "ssh").map(last);
    assertEquals(ssh, [
      "hostname",
      "lbu package '/tmp/gold-image.apkovl.tar.gz'",
      "rm -f '/tmp/gold-image.apkovl.tar.gz'",
    ]);
    const scp = calls.filter((c) => c.command === "scp").map((c) =>
      c.args.slice(-2)
    );
    assertEquals(scp.length, 2);
    assertEquals(scp[0][0], "root@192.0.2.20:/tmp/gold-image.apkovl.tar.gz");
    assert(scp[0][1].endsWith("/gold-image.apkovl.tar.gz"));
    assertEquals(scp[1][0], scp[0][1]);
    assertEquals(
      scp[1][1],
      "root@198.51.100.7:/srv/tftp/apkovl/alpine.apkovl.tar.gz",
    );

    // local temp dir is removed
    const localDir = scp[0][1].slice(0, scp[0][1].lastIndexOf("/"));
    await assertRejects(() => Deno.stat(localDir), Deno.errors.NotFound);

    const written = getWrittenResources();
    assertEquals(written.length, 1);
    assertEquals(written[0].specName, "overlay");
    assertEquals(written[0].data.hostname, "gold-image");
    assertEquals(written[0].data.vmIp, "192.0.2.20");
    assertEquals(written[0].data.overlayFile, "gold-image.apkovl.tar.gz");
    assertEquals(
      written[0].data.tftpTarget,
      "/srv/tftp/apkovl/alpine.apkovl.tar.gz",
    );
    assertEquals(
      Object.keys(written[0].data).sort(),
      [
        "hostname",
        "overlayFile",
        "success",
        "tftpHost",
        "tftpTarget",
        "timestamp",
        "vmIp",
      ],
    );
  });
});

Deno.test("deployApkovl: upload failure still cleans up and writes nothing", async () => {
  await withFakeRunner((c) => {
    if (c.command === "scp" && last(c).startsWith("root@198.51.100.7")) {
      return fail("permission denied");
    }
    return happy(c);
  }, async (calls) => {
    const { context, getWrittenResources } = ctx();
    await assertRejects(
      () =>
        deploy({ tftpHost: "198.51.100.7", tftpPath: "/srv/tftp" }, context),
      Error,
      "permission denied",
    );
    assert(
      calls.some((c) => c.command === "ssh" && last(c).startsWith("rm -f")),
    );
    assertEquals(getWrittenResources().length, 0);
  });
});

Deno.test("deployApkovl: rejects unsafe hostnames reported by the VM", async () => {
  await withFakeRunner(
    (c) => (last(c) === "hostname" ? ok("../../etc/passwd\n") : ok()),
    async (calls) => {
      const { context } = ctx();
      await assertRejects(
        () =>
          deploy({ tftpHost: "198.51.100.7", tftpPath: "/srv/tftp" }, context),
        Error,
        "hostname",
      );
      assertEquals(calls.filter((c) => c.command === "scp").length, 0);
    },
  );
});

Deno.test("deployApkovl: validates tftpHost, tftpPath and sshHost before connecting", async () => {
  await withFakeRunner(happy, async (calls) => {
    const { context } = ctx();
    await assertRejects(() =>
      deploy({ tftpHost: "-oProxyCommand=x", tftpPath: "/srv" }, context)
    );
    await assertRejects(() =>
      deploy({ tftpHost: "198.51.100.7", tftpPath: "srv/tftp" }, context)
    );
    await assertRejects(() =>
      deploy({ tftpHost: "198.51.100.7", tftpPath: "/srv/../etc" }, context)
    );
    await assertRejects(
      () => deploy({ tftpHost: "", tftpPath: "/srv" }, context),
      Error,
      "tftpHost is required",
    );
    await assertRejects(
      () => deploy({ tftpHost: "198.51.100.7", tftpPath: "" }, context),
      Error,
      "tftpPath is required",
    );
    await assertRejects(
      () =>
        deploy(
          { tftpHost: "198.51.100.7", tftpPath: "/srv" },
          ctx({ sshHost: "" }).context,
        ),
      Error,
      "sshHost is required",
    );
    assertEquals(calls.length, 0);
  });
});

Deno.test("parseVmHostname trims and validates", () => {
  assertEquals(parseVmHostname("gold-image\n"), "gold-image");
  assertEquals(parseVmHostname("vm.example.com"), "vm.example.com");
  for (const bad of ["", "a/b", "-x", "a b", "x..y"]) {
    assertThrows(() => parseVmHostname(bad));
  }
});

Deno.test("overlay valid-ssh-target check", async () => {
  const check = model.checks["valid-ssh-target"].execute;
  assertEquals(
    (await check({ globalArgs: { sshHost: "192.0.2.20", sshUser: "root" } }))
      .pass,
    true,
  );
  assertEquals(
    (await check({ globalArgs: { sshHost: "a;b", sshUser: "root" } })).pass,
    false,
  );
});

Deno.test("deployApkovl: lbu failure still removes the partial remote file", async () => {
  await withFakeRunner((c) => {
    if (c.command === "ssh" && last(c).startsWith("lbu package")) {
      return fail("lbu: out of space");
    }
    return happy(c);
  }, async (calls) => {
    const { context, getWrittenResources } = ctx();
    await assertRejects(
      () =>
        deploy({ tftpHost: "198.51.100.7", tftpPath: "/srv/tftp" }, context),
      Error,
      "out of space",
    );
    assertEquals(calls.filter((c) => c.command === "scp").length, 0);
    assert(
      calls.some((c) => c.command === "ssh" && last(c).startsWith("rm -f")),
    );
    assertEquals(getWrittenResources().length, 0);
  });
});
