import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261014.55";
import {
  buildInstallCommand,
  buildServiceCommand,
  model,
} from "./alpine_packages.ts";
import { model as installModel } from "./alpine_install.ts";
import { model as overlayModel } from "./alpine_overlay.ts";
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
const ready = (c: Call) => (last(c) === "echo ready" ? ok("ready\n") : ok());

function ctx(
  globalArgs: Record<string, unknown> = {
    sshHost: "192.0.2.30",
    sshUser: "root",
  },
) {
  return createModelTestContext({
    globalArgs,
    methodName: "provision",
  });
}

// deno-lint-ignore no-explicit-any
const provision = (args: any, context: any) =>
  model.methods.provision.execute(args, context);

Deno.test("provision: installs packages and enables services", async () => {
  await withFakeRunner(ready, async (calls) => {
    const { context, getWrittenResources } = ctx();
    await provision(
      { packages: ["docker", "curl>8.0"], services: ["docker"] },
      context,
    );
    const cmds = calls.map(last);
    assertEquals(cmds, [
      "echo ready",
      "apk update && apk add 'docker' 'curl>8.0'",
      "rc-update add 'docker' default && rc-service 'docker' start",
    ]);
    const written = getWrittenResources();
    assertEquals(written.length, 1);
    assertEquals(written[0].specName, "result");
    assertEquals(written[0].data.installed, ["docker", "curl>8.0"]);
    assertEquals(written[0].data.enabled, ["docker"]);
    assertEquals(Object.keys(written[0].data).sort(), [
      "enabled",
      "installed",
      "success",
      "timestamp",
    ]);
  });
});

Deno.test("provision: services are optional", async () => {
  await withFakeRunner(ready, async (calls) => {
    const { context, getWrittenResources } = ctx();
    await provision({ packages: ["htop"] }, context);
    assertEquals(calls.length, 2);
    assertEquals(getWrittenResources()[0].data.enabled, []);
  });
});

Deno.test("provision: rejects injection in package and service names", async () => {
  await withFakeRunner(ready, async (calls) => {
    const { context, getWrittenResources } = ctx();
    await assertRejects(() =>
      provision({ packages: ["curl; reboot"] }, context)
    );
    await assertRejects(() => provision({ packages: ["-X"] }, context));
    await assertRejects(() =>
      provision({ packages: ["curl"], services: ["$(id)"] }, context)
    );
    assertEquals(calls.length, 0);
    assertEquals(getWrittenResources().length, 0);
  });
});

Deno.test("provision: requires at least one package and a valid host", async () => {
  await withFakeRunner(ready, async (calls) => {
    await assertRejects(
      () => provision({ packages: [] }, ctx().context),
      Error,
      "At least one package",
    );
    await assertRejects(
      () => provision({ packages: ["curl"] }, ctx({ sshHost: "" }).context),
      Error,
      "sshHost is required",
    );
    assertEquals(calls.length, 0);
  });
});

Deno.test("provision: apk failure propagates and writes nothing", async () => {
  await withFakeRunner((c) => {
    if (last(c).startsWith("apk update")) {
      return {
        code: 1,
        stdout: "",
        stderr: "ERROR: unable to select packages",
      };
    }
    return ready(c);
  }, async () => {
    const { context, getWrittenResources } = ctx();
    await assertRejects(
      () => provision({ packages: ["nope"] }, context),
      Error,
      "unable to select packages",
    );
    assertEquals(getWrittenResources().length, 0);
  });
});

Deno.test("command builders quote every argument", () => {
  assertEquals(
    buildInstallCommand(["a", "b@testing"]),
    "apk update && apk add 'a' 'b@testing'",
  );
  assert(buildServiceCommand("sshd").includes("rc-service 'sshd' start"));
});

Deno.test("packages valid-ssh-target check", async () => {
  const check = model.checks["valid-ssh-target"].execute;
  assertEquals(
    (await check({ globalArgs: { sshHost: "192.0.2.30", sshUser: "root" } }))
      .pass,
    true,
  );
  assertEquals(
    (await check({ globalArgs: { sshHost: "192.0.2.30", sshUser: "-x" } }))
      .pass,
    false,
  );
});

Deno.test("every model's upgrade chain ends at its version and is pure", () => {
  for (const m of [installModel, overlayModel, model]) {
    const ups = m.upgrades;
    assert(ups.length > 0, `${m.type} has no upgrades`);
    assertEquals(ups[ups.length - 1].toVersion, m.version);
    const input = { sshHost: "192.0.2.1", sshUser: "root" };
    assertEquals(ups[ups.length - 1].upgradeAttributes({ ...input }), input);
  }
});
