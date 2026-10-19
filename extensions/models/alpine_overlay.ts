/**
 * @keeb/alpine/overlay model — package an Alpine diskless overlay on
 * a gold-image VM via `lbu package` and deploy the resulting apkovl.tar.gz
 * to a TFTP server for PXE-booted clients to pick up.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  assertSafeAbsolutePath,
  assertSshHost,
  assertSshUser,
  scpCopy,
  scpRemote,
  shellQuote,
  sshExec,
  sshExecRaw,
} from "./lib/ssh.ts";

const GlobalArgs = z.object({
  sshHost: z.string().describe(
    "SSH hostname/IP of the VM running Alpine (set via CEL from lookupVm/ensureVmRunning)",
  ),
  sshUser: z.string().default("root").describe("SSH user (default 'root')"),
});

const DeployApkovlArgs = z.object({
  tftpHost: z.string().describe("TFTP server IP for apkovl deployment"),
  tftpPath: z.string().describe("TFTP server apkovl directory path"),
});

const OverlaySchema = z.object({
  success: z.boolean(),
  vmIp: z.string(),
  hostname: z.string(),
  overlayFile: z.string(),
  tftpHost: z.string(),
  tftpTarget: z.string(),
  timestamp: z.string(),
});

type GlobalArgsT = z.infer<typeof GlobalArgs>;

/** Hostname reported by the VM; used in local and remote file names. */
const VM_HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252})$/;

/** Validate the hostname a VM reported before it is used in file paths. */
export function parseVmHostname(stdout: string): string {
  const hostname = stdout.trim();
  if (!VM_HOSTNAME_RE.test(hostname) || hostname.includes("..")) {
    throw new Error(
      `VM reported an unusable hostname ${JSON.stringify(hostname)}`,
    );
  }
  return hostname;
}

/** Swamp model definition for `@keeb/alpine/overlay`. */
export const model = {
  type: "@keeb/alpine/overlay",
  version: "2026.03.29.2",
  upgrades: [
    {
      toVersion: "2026.03.29.2",
      description: "No globalArguments schema changes; stamps typeVersion",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    "overlay": {
      description: "Overlay deployment result",
      schema: OverlaySchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  globalArguments: GlobalArgs,
  checks: {
    "valid-ssh-target": {
      description: "sshHost and sshUser are set and safe to pass to ssh",
      labels: ["policy"],
      execute: (context: { globalArgs: GlobalArgsT }) => {
        try {
          assertSshHost(context.globalArgs.sshHost);
          assertSshUser(context.globalArgs.sshUser ?? "root");
          return Promise.resolve({ pass: true });
        } catch (err) {
          return Promise.resolve({
            pass: false,
            errors: [(err as Error).message],
          });
        }
      },
    },
  },
  methods: {
    deployApkovl: {
      description:
        "Package the Alpine overlay on a VM via lbu and deploy it to the TFTP server",
      arguments: DeployApkovlArgs,
      execute: async (
        args: z.infer<typeof DeployApkovlArgs>,
        context: {
          globalArgs: GlobalArgsT;
          logger: {
            info(msg: string, props?: Record<string, unknown>): void;
            warning(msg: string, props?: Record<string, unknown>): void;
          };
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
          ) => Promise<unknown>;
        },
      ) => {
        const { tftpHost, tftpPath } = args;
        const { sshHost } = context.globalArgs;
        const sshUser = context.globalArgs.sshUser ?? "root";
        const log = context.logger;

        assertSshHost(sshHost);
        assertSshUser(sshUser);
        if (!tftpHost) {
          throw new Error("tftpHost is required for apkovl deployment");
        }
        if (!tftpPath) {
          throw new Error("tftpPath is required for apkovl deployment");
        }
        assertSshHost(tftpHost);
        const tftpTarget = `${
          tftpPath.replace(/\/+$/, "")
        }/alpine.apkovl.tar.gz`;
        assertSafeAbsolutePath(tftpTarget, "tftpPath");

        log.info("Deploying overlay from {sshHost} to {tftpHost}:{tftpPath}", {
          sshHost,
          tftpHost,
          tftpPath,
        });

        const hostname = parseVmHostname(
          (await sshExec(sshHost, sshUser, "hostname")).stdout,
        );
        const overlayFile = `${hostname}.apkovl.tar.gz`;
        const remotePath = `/tmp/${overlayFile}`;
        log.info("VM hostname {hostname}; packaging {remotePath} via lbu", {
          hostname,
          remotePath,
        });
        try {
          await sshExec(
            sshHost,
            sshUser,
            `lbu package ${shellQuote(remotePath)}`,
          );

          const localDir = await Deno.makeTempDir({
            prefix: "alpine-apkovl-",
          });
          const localPath = `${localDir}/${overlayFile}`;
          try {
            log.info("Copying overlay from VM to {localPath}", { localPath });
            await scpCopy(scpRemote(sshUser, sshHost, remotePath), localPath);

            log.info("Uploading overlay to {tftpHost}:{tftpTarget}", {
              tftpHost,
              tftpTarget,
            });
            await scpCopy(localPath, scpRemote("root", tftpHost, tftpTarget));
          } finally {
            await Deno.remove(localDir, { recursive: true }).catch(() => {});
          }
        } finally {
          const rm = await sshExecRaw(
            sshHost,
            sshUser,
            `rm -f ${shellQuote(remotePath)}`,
          ).catch(() => ({ code: -1 }));
          if (rm.code !== 0) {
            log.warning("Could not remove {remotePath} on {sshHost}", {
              remotePath,
              sshHost,
            });
          }
        }

        log.info("Overlay deployed to {tftpHost}:{tftpTarget}", {
          tftpHost,
          tftpTarget,
        });

        const handle = await context.writeResource("overlay", "overlay", {
          success: true,
          vmIp: sshHost,
          hostname,
          overlayFile,
          tftpHost,
          tftpTarget,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
