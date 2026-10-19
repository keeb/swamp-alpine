import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1";
import {
  assertSafeAbsolutePath,
  assertSshHost,
  assertSshUser,
  type CommandResult,
  runner,
  scpCopy,
  scpRemote,
  shellQuote,
  sshExec,
  sshExecRaw,
  waitForSsh,
} from "./ssh.ts";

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

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });

Deno.test("assertSshHost accepts hostnames, IPv4 and IPv6", () => {
  for (
    const h of ["192.0.2.10", "vm-01.example.com", "localhost", "2001:db8::1"]
  ) {
    assertSshHost(h);
  }
});

Deno.test("assertSshHost rejects empty, placeholder and option-like hosts", () => {
  for (
    const h of [
      "",
      "null",
      "undefined",
      "-oProxyCommand=x",
      "a b",
      "h;id",
      undefined,
    ]
  ) {
    assertThrows(() => assertSshHost(h));
  }
});

Deno.test("assertSshUser rejects option-like and shell-unsafe users", () => {
  assertSshUser("root");
  assertSshUser("deploy_user");
  for (const u of ["", "-l", "root@x", "a b", "$(id)", 5]) {
    assertThrows(() => assertSshUser(u));
  }
});

Deno.test("assertSafeAbsolutePath rejects relative, traversal and odd chars", () => {
  assertSafeAbsolutePath("/srv/tftp/apkovl/alpine.apkovl.tar.gz");
  for (const p of ["srv/tftp", "/srv/../etc", "/srv/a b", "/srv/$(id)", ""]) {
    assertThrows(() => assertSafeAbsolutePath(p));
  }
});

Deno.test("shellQuote survives embedded single quotes", () => {
  assertEquals(shellQuote("abc"), "'abc'");
  assertEquals(shellQuote("it's"), `'it'\\''s'`);
});

Deno.test("scpRemote brackets IPv6 and validates every part", () => {
  assertEquals(
    scpRemote("root", "192.0.2.5", "/tmp/x"),
    "root@192.0.2.5:/tmp/x",
  );
  assertEquals(
    scpRemote("root", "2001:db8::1", "/tmp/x"),
    "root@[2001:db8::1]:/tmp/x",
  );
  assertThrows(() => scpRemote("root", "192.0.2.5", "tmp/x"));
  assertThrows(() => scpRemote("-x", "192.0.2.5", "/tmp/x"));
});

Deno.test("sshExec passes user@host, command and stdin to ssh", async () => {
  await withFakeRunner(() => ok("hi\n"), async (calls) => {
    const r = await sshExec("192.0.2.5", "root", "echo hi", {
      stdin: "secret\n",
    });
    assertEquals(r.stdout, "hi\n");
    assertEquals(calls.length, 1);
    assertEquals(calls[0].command, "ssh");
    assertEquals(calls[0].args.slice(-2), ["root@192.0.2.5", "echo hi"]);
    assertEquals(calls[0].stdin, "secret\n");
    assert(!calls[0].args.some((a) => a.includes("secret")));
  });
});

Deno.test("sshExec throws with exit code and stderr on failure", async () => {
  await withFakeRunner(
    () => ({ code: 3, stdout: "", stderr: "boom" }),
    async () => {
      const err = await assertRejects(() =>
        sshExec("192.0.2.5", "root", "false")
      );
      assert((err as Error).message.includes("exit 3"));
      assert((err as Error).message.includes("boom"));
    },
  );
});

Deno.test("sshExecRaw validates before spawning", async () => {
  await withFakeRunner(() => ok(), async (calls) => {
    // Validation failures surface as rejections, so `.catch()` handles them.
    const fallback = await sshExecRaw("-oProxyCommand=x", "root", "id")
      .catch(() => ({ code: -1 }));
    assertEquals(fallback.code, -1);
    await assertRejects(() => sshExecRaw("192.0.2.5", "-l", "id"));
    assertEquals(calls.length, 0);
    const r = await sshExecRaw("192.0.2.5", "root", "false");
    assertEquals(r.code, 0);
  });
});

Deno.test("scpCopy runs scp and surfaces failures", async () => {
  await withFakeRunner(() => ok(), async (calls) => {
    await scpCopy("root@192.0.2.5:/tmp/a", "/tmp/b");
    assertEquals(calls[0].command, "scp");
    assertEquals(calls[0].args.slice(-2), ["root@192.0.2.5:/tmp/a", "/tmp/b"]);
  });
  await withFakeRunner(
    () => ({ code: 1, stdout: "", stderr: "denied" }),
    async () => {
      await assertRejects(
        () => scpCopy("/tmp/a", "root@192.0.2.5:/tmp/b"),
        Error,
        "denied",
      );
    },
  );
  await assertRejects(() => scpCopy("-oProxyCommand=x", "/tmp/b"));
});

Deno.test("waitForSsh returns true once the host answers", async () => {
  await withFakeRunner(() => ok("ready\n"), async (calls) => {
    assertEquals(await waitForSsh("192.0.2.5", "root", 5, 0), true);
    assertEquals(calls.length, 1);
  });
});

Deno.test("waitForSsh returns false when the deadline passes", async () => {
  await withFakeRunner(
    () => ({ code: 255, stdout: "", stderr: "refused" }),
    async (calls) => {
      assertEquals(await waitForSsh("192.0.2.5", "root", 0.05, 0.01), false);
      assert(calls.length >= 1);
    },
  );
});
