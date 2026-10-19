/**
 * SSH/SCP helpers shared by the @keeb/alpine models.
 *
 * Every remote operation in this extension runs over the system `ssh` and
 * `scp` binaries: the target is a freshly PXE-booted Alpine VM that exposes
 * nothing but sshd. All values that end up in an argv (user, host, remote
 * paths) are validated here before a subprocess is spawned, and values that
 * end up inside a remote shell command are validated by the callers and
 * quoted with {@link shellQuote}. Secrets are passed on stdin, never argv.
 *
 * @module
 */

/** Result of a finished subprocess. */
export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Signature of the subprocess runner; replaceable in tests. */
export type CommandRunner = (
  command: "ssh" | "scp",
  args: string[],
  stdin?: string,
) => Promise<CommandResult>;

const COMMON_SSH_OPTIONS = [
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  "UserKnownHostsFile=/dev/null",
  "-o",
  "ConnectTimeout=10",
];

/** POSIX-ish login name: letters, digits, `_`, `.`, `-`; no leading dash. */
const SSH_USER_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
/** DNS hostname or IPv4 address (labels of alnum/hyphen, no leading dash). */
const HOSTNAME_OR_IPV4_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
/** Bare IPv6 address (hex groups and colons, optional zone-free). */
const IPV6_RE = /^[0-9A-Fa-f:.]+$/;
/** Absolute path made of conservative characters only. */
const SAFE_ABS_PATH_RE = /^\/[A-Za-z0-9._/-]*$/;

/** Throw unless `host` is a hostname, IPv4 or IPv6 address safe for argv. */
export function assertSshHost(host: unknown): asserts host is string {
  if (typeof host !== "string" || host === "") {
    throw new Error("sshHost is required — VM must be running with an IP");
  }
  if (host === "null" || host === "undefined") {
    throw new Error(
      `sshHost is "${host}" — the upstream VM lookup did not return an IP`,
    );
  }
  const ok = host.length <= 253 &&
    (HOSTNAME_OR_IPV4_RE.test(host) ||
      (host.includes(":") && IPV6_RE.test(host)));
  if (!ok) {
    throw new Error(
      `Invalid SSH host "${host}": expected a hostname, IPv4 or IPv6 address`,
    );
  }
}

/** Throw unless `user` is a plain login name safe for argv. */
export function assertSshUser(user: unknown): asserts user is string {
  if (typeof user !== "string" || !SSH_USER_RE.test(user)) {
    throw new Error(
      `Invalid SSH user "${String(user)}": expected a login name like "root"`,
    );
  }
}

/** Throw unless `path` is an absolute path of safe characters with no `..`. */
export function assertSafeAbsolutePath(
  path: unknown,
  label = "path",
): asserts path is string {
  if (
    typeof path !== "string" || !SAFE_ABS_PATH_RE.test(path) ||
    path.split("/").includes("..")
  ) {
    throw new Error(
      `Invalid ${label} "${String(path)}": expected an absolute path of ` +
        `letters, digits, '.', '_', '-' and '/' without '..'`,
    );
  }
}

/** Quote a string for safe interpolation into a POSIX shell command. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Build an `scp` remote operand, bracketing IPv6 hosts. */
export function scpRemote(user: string, host: string, path: string): string {
  assertSshUser(user);
  assertSshHost(host);
  assertSafeAbsolutePath(path, "remote path");
  const h = host.includes(":") ? `[${host}]` : host;
  return `${user}@${h}:${path}`;
}

async function denoRunner(
  command: "ssh" | "scp",
  args: string[],
  stdin?: string,
): Promise<CommandResult> {
  // swamp-quality-ignore deno-command: ssh and scp are the only transport to the target VM; user, host and paths are validated above
  const proc = new Deno.Command(command, {
    args,
    stdin: stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = proc.spawn();
  if (stdin !== undefined) {
    // If ssh exits early (e.g. connection refused) the pipe breaks; ignore
    // that here so the exit code and stderr below explain the failure and
    // the child is always reaped.
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin)).catch(() => {});
    await writer.close().catch(() => {});
  }
  const result = await child.output();
  return {
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

/**
 * Holder for the subprocess runner. Tests replace `runner.run` with a fake
 * and restore it afterwards; production code always uses the Deno runner.
 */
export const runner: { run: CommandRunner } = { run: denoRunner };

/** Options for {@link sshExec} and {@link sshExecRaw}. */
export interface SshExecOptions {
  /** Data written to the remote command's stdin (used for secrets). */
  stdin?: string;
}

/** Run `command` on `user@ip` and return the result regardless of exit code. */
export async function sshExecRaw(
  ip: string,
  user: string,
  command: string,
  options: SshExecOptions = {},
): Promise<CommandResult> {
  assertSshHost(ip);
  assertSshUser(user);
  return await runner.run(
    "ssh",
    [...COMMON_SSH_OPTIONS, `${user}@${ip}`, command],
    options.stdin,
  );
}

/** Run `command` on `user@ip`; throw with the stderr tail on non-zero exit. */
export async function sshExec(
  ip: string,
  user: string,
  command: string,
  options: SshExecOptions = {},
): Promise<CommandResult> {
  const result = await sshExecRaw(ip, user, command, options);
  if (result.code !== 0) {
    throw new Error(
      `SSH command on ${user}@${ip} failed (exit ${result.code}): ${
        result.stderr.slice(-500)
      }`,
    );
  }
  return result;
}

/** Copy `from` to `to` with scp; either side may be a {@link scpRemote}. */
export async function scpCopy(from: string, to: string): Promise<void> {
  for (const operand of [from, to]) {
    if (operand.startsWith("-")) {
      throw new Error(`Invalid scp operand "${operand}"`);
    }
  }
  const result = await runner.run("scp", [
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=/dev/null",
    "-o",
    "ConnectTimeout=10",
    from,
    to,
  ]);
  if (result.code !== 0) {
    throw new Error(
      `scp ${from} -> ${to} failed (exit ${result.code}): ${
        result.stderr.slice(-500)
      }`,
    );
  }
}

/** Poll until `echo ready` succeeds over SSH or the timeout elapses. */
export async function waitForSsh(
  ip: string,
  user: string,
  timeoutSeconds = 60,
  pollInterval = 3,
): Promise<boolean> {
  const deadline = Date.now() + (timeoutSeconds * 1000);

  while (Date.now() < deadline) {
    const result = await sshExecRaw(ip, user, "echo ready");
    if (result.code === 0 && result.stdout.trim() === "ready") {
      return true;
    }
    await new Promise((r) => setTimeout(r, pollInterval * 1000));
  }

  return false;
}
