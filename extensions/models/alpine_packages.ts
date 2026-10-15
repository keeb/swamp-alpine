/**
 * @keeb/alpine/packages model — install apk packages and optionally
 * enable OpenRC services on a running Alpine VM over SSH.
 */
import { z } from "npm:zod@4";
import { sshExec, waitForSsh } from "./lib/ssh.ts";

const GlobalArgs = z.object({
  sshHost: z.string().describe(
    "SSH hostname/IP of the Alpine VM (set via CEL from fleet)",
  ),
  sshUser: z.string().default("root").describe("SSH user (default 'root')"),
});

const ProvisionArgs = z.object({
  packages: z.array(z.string()).describe(
    "List of apk packages to install",
  ),
  services: z.array(z.string()).optional().describe(
    "Services to enable at default runlevel after install",
  ),
});

const ResultSchema = z.object({
  success: z.boolean(),
  installed: z.array(z.string()),
  enabled: z.array(z.string()),
  timestamp: z.string(),
});

/** Swamp model definition for `@keeb/alpine/packages`. */
export const model: {
  type: string;
  version: string;
  resources: Record<string, unknown>;
  globalArguments: typeof GlobalArgs;
  methods: Record<string, unknown>;
} = {
  type: "@keeb/alpine/packages",
  version: "2026.03.29.2",
  resources: {
    "result": {
      description: "Package provisioning result",
      schema: ResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  globalArguments: GlobalArgs,
  methods: {
    provision: {
      description:
        "Install apk packages and optionally enable services on a running Alpine VM",
      arguments: ProvisionArgs,
      execute: async (args, context) => {
        const { packages, services = [] } = args;
        const { sshHost, sshUser = "root" } = context.globalArgs;

        if (!sshHost) {
          throw new Error(
            "sshHost is required — VM must be running with an IP",
          );
        }
        if (!packages || packages.length === 0) {
          throw new Error("At least one package is required");
        }

        console.log(
          `[provision] Installing ${packages.length} package(s) on ${sshHost}`,
        );

        // Wait for SSH
        console.log(`[provision] Waiting for SSH on ${sshHost}...`);
        const sshReady = await waitForSsh(sshHost, sshUser, 60, 3);
        if (!sshReady) {
          throw new Error(`SSH not ready on ${sshHost} after 60s`);
        }

        // Update repositories and install packages
        const pkgList = packages.join(" ");
        console.log(`[provision] Installing: ${pkgList}`);
        await sshExec(sshHost, sshUser, `apk update && apk add ${pkgList}`);
        console.log(`[provision] Packages installed`);

        // Enable services if requested
        const enabled = [];
        for (const svc of services) {
          console.log(`[provision] Enabling service: ${svc}`);
          await sshExec(sshHost, sshUser, `rc-update add ${svc} default`);
          await sshExec(sshHost, sshUser, `rc-service ${svc} start`);
          enabled.push(svc);
        }

        console.log(`[provision] Done`);

        const handle = await context.writeResource("result", "result", {
          success: true,
          installed: packages,
          enabled,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
