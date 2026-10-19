/**
 * @keeb/alpine/packages model — install apk packages and optionally
 * enable OpenRC services on a running Alpine VM over SSH.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  assertSshHost,
  assertSshUser,
  shellQuote,
  sshExec,
  waitForSsh,
} from "./lib/ssh.ts";

const GlobalArgs = z.object({
  sshHost: z.string().describe(
    "SSH hostname/IP of the Alpine VM (set via CEL from fleet)",
  ),
  sshUser: z.string().default("root").describe("SSH user (default 'root')"),
});

/**
 * apk world dependency: package name, optional `@tag` repository pin and
 * optional version constraint (`=`, `<`, `>`, `~`). No leading dash.
 */
export const APK_PACKAGE_RE =
  /^[A-Za-z0-9][A-Za-z0-9._+-]*(?:@[A-Za-z0-9._-]+)?(?:[=<>~]{1,2}[A-Za-z0-9._+-]+)?$/;
/** OpenRC service name. */
export const SERVICE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const ProvisionArgs = z.object({
  packages: z.array(
    z.string().regex(APK_PACKAGE_RE, "invalid apk package name"),
  ).describe(
    "List of apk packages to install",
  ),
  services: z.array(
    z.string().regex(SERVICE_RE, "invalid OpenRC service name"),
  ).optional().describe(
    "Services to enable at default runlevel after install",
  ),
});

const ResultSchema = z.object({
  success: z.boolean(),
  installed: z.array(z.string()),
  enabled: z.array(z.string()),
  timestamp: z.string(),
});

type GlobalArgsT = z.infer<typeof GlobalArgs>;

/** Shell command that refreshes indexes and installs `packages`. */
export function buildInstallCommand(packages: string[]): string {
  return `apk update && apk add ${packages.map(shellQuote).join(" ")}`;
}

/** Shell command that adds `service` to the default runlevel and starts it. */
export function buildServiceCommand(service: string): string {
  const q = shellQuote(service);
  return `rc-update add ${q} default && rc-service ${q} start`;
}

/** Swamp model definition for `@keeb/alpine/packages`. */
export const model = {
  type: "@keeb/alpine/packages",
  version: "2026.03.29.2",
  upgrades: [
    {
      toVersion: "2026.03.29.2",
      description: "No globalArguments schema changes; stamps typeVersion",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    "result": {
      description: "Package provisioning result",
      schema: ResultSchema,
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
    provision: {
      description:
        "Install apk packages and optionally enable services on a running Alpine VM",
      arguments: ProvisionArgs,
      execute: async (
        rawArgs: z.input<typeof ProvisionArgs>,
        context: {
          globalArgs: GlobalArgsT;
          logger: { info(msg: string, props?: Record<string, unknown>): void };
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
          ) => Promise<unknown>;
        },
      ) => {
        const { packages, services = [] } = ProvisionArgs.parse(rawArgs);
        const { sshHost } = context.globalArgs;
        const sshUser = context.globalArgs.sshUser ?? "root";
        const log = context.logger;

        assertSshHost(sshHost);
        assertSshUser(sshUser);
        if (packages.length === 0) {
          throw new Error("At least one package is required");
        }

        log.info("Installing {count} package(s) on {sshHost}", {
          count: packages.length,
          sshHost,
        });

        log.info("Waiting for SSH on {sshHost}", { sshHost });
        const sshReady = await waitForSsh(sshHost, sshUser, 60, 3);
        if (!sshReady) {
          throw new Error(`SSH not ready on ${sshHost} after 60s`);
        }

        log.info("Installing {packages}", { packages: packages.join(" ") });
        await sshExec(sshHost, sshUser, buildInstallCommand(packages));

        const enabled: string[] = [];
        for (const svc of services) {
          log.info("Enabling service {service}", { service: svc });
          await sshExec(sshHost, sshUser, buildServiceCommand(svc));
          enabled.push(svc);
        }

        log.info("Provisioned {count} package(s), enabled {services}", {
          count: packages.length,
          services: enabled.join(", ") || "none",
        });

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
