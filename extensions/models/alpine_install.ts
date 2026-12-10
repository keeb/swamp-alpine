/**
 * @keeb/alpine/install model — install Alpine Linux to disk on a
 * PXE-booted VM using setup-alpine with a generated answer file, followed
 * by a chroot-based post-install (SSH keys, apk repos, qemu-guest-agent).
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  assertSshHost,
  assertSshUser,
  shellQuote,
  sshExec,
  sshExecRaw,
  waitForSsh,
} from "./lib/ssh.ts";

const GlobalArgs = z.object({
  sshHost: z.string().describe(
    "SSH hostname/IP of the PXE-booted VM (set via CEL from testVm)",
  ),
  sshUser: z.string().default("root").describe("SSH user (default 'root')"),
});

/** RFC 1123 hostname: dot-separated labels of letters, digits and hyphens. */
export const HOSTNAME_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
/**
 * Whole-disk block device directly under /dev (e.g. /dev/sda, /dev/nvme0n1).
 * Symlink paths such as /dev/disk/by-id/... are rejected because their
 * partitions are not named `<disk>N` / `<disk>pN`.
 */
export const DISK_RE = /^\/dev\/[A-Za-z0-9_-]+$/;
/** Dotted-quad IPv4 address. */
export const IPV4_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

const InstallArgs = z.object({
  hostname: z.string().regex(HOSTNAME_RE, "hostname must be an RFC 1123 name")
    .describe("Hostname for the installed system"),
  password: z.string().describe("Root password for the installed system")
    .meta({ sensitive: true }),
  disk: z.string().regex(DISK_RE, "disk must be a /dev block device path")
    .default("/dev/sda").describe(
      "Target disk for Alpine install (default '/dev/sda')",
    ),
  dnsServer: z.string().regex(IPV4_RE, "dnsServer must be an IPv4 address")
    .default("10.0.0.1").describe(
      "Nameserver written by setup-alpine (default '10.0.0.1')",
    ),
  dnsDomain: z.string().regex(HOSTNAME_RE, "dnsDomain must be a domain name")
    .default("local").describe("Search domain (default 'local')"),
  pxePersistence: z.enum(["keep", "detach"]).default("keep").describe(
    "keep: installed system still NFS-mounts pxe-data/<host> over /home and /var/lib/docker (legacy). detach: the disk is the only storage",
  ),
});

const ResultSchema = z.object({
  success: z.boolean(),
  hostname: z.string(),
  disk: z.string(),
  timestamp: z.string(),
});

type GlobalArgsT = z.infer<typeof GlobalArgs>;
type InstallArgsT = z.input<typeof InstallArgs>;

interface Logger {
  info(msg: string, props?: Record<string, unknown>): void;
  warning(msg: string, props?: Record<string, unknown>): void;
}

/** Answer file for `setup-alpine -f`. Inputs must already be validated. */
export function buildAnswerFile(
  hostname: string,
  disk: string,
  dnsServer = "10.0.0.1",
  dnsDomain = "local",
): string {
  return `KEYMAPOPTS="us us"
HOSTNAMEOPTS="-n ${hostname}"
INTERFACESOPTS="auto lo
iface lo inet loopback

auto eth0
iface eth0 inet dhcp
"
DNSOPTS="-d ${dnsDomain} ${dnsServer}"
TIMEZONEOPTS="-z UTC"
PROXYOPTS="none"
APKREPOSOPTS="-1"
SSHDOPTS="-c openssh"
NTPOPTS="-c chrony"
DISKOPTS="-m sys ${disk}"
`;
}

/**
 * Path of partition `n` on `disk`; devices whose name ends in a digit
 * (nvme0n1, mmcblk0) use a `p` separator.
 */
export function partitionPath(disk: string, n: number): string {
  return /\d$/.test(disk) ? `${disk}p${n}` : `${disk}${n}`;
}

/** Chained post-install steps run before the chroot password change. */
export function buildPostInstallScript(disk: string): string {
  const root = shellQuote(partitionPath(disk, 3));
  const boot = shellQuote(partitionPath(disk, 1));
  return [
    `mount ${root} /mnt`,
    `mount ${boot} /mnt/boot`,
    `mkdir -p /mnt/root/.ssh`,
    `cp /root/.ssh/authorized_keys /mnt/root/.ssh/authorized_keys`,
    `chmod 700 /mnt/root/.ssh`,
    `chmod 600 /mnt/root/.ssh/authorized_keys`,
    `echo 'https://dl-cdn.alpinelinux.org/alpine/latest-stable/main' > /mnt/etc/apk/repositories`,
    `echo 'https://dl-cdn.alpinelinux.org/alpine/latest-stable/community' >> /mnt/etc/apk/repositories`,
    `(grep -v -e '^#' -e 'dl-cdn.alpinelinux.org' /etc/apk/repositories >> /mnt/etc/apk/repositories || true)`,
    `cp -n /etc/apk/keys/* /mnt/etc/apk/keys/`,
    `mount -t proc proc /mnt/proc`,
    `mount -t sysfs sys /mnt/sys`,
    `mount -o bind /dev /mnt/dev`,
    `chroot /mnt apk update`,
    `chroot /mnt apk add qemu-guest-agent`,
    `chroot /mnt rc-update add qemu-guest-agent default`,
  ].join(" && ");
}

/**
 * The PXE overlay's per-host NFS persistence (TrueNAS pxe-data/<host> bound
 * over /home and /var/lib/docker, plus a modloop fetch) is copied onto the
 * disk by setup-alpine. A stateful VM owns its disk, so "detach" strips it.
 * `root` is "/mnt" during install, "" on a running system.
 */
export function buildDetachScript(root: string): string {
  return [
    `rm -f ${root}/etc/local.d/nfs-mount.start ${root}/etc/local.d/modloop-mount.start`,
    `sed -i '/[[:space:]]nfs[[:space:]]/d' ${root}/etc/fstab`,
  ].join(" && ");
}

/** Unmount live NFS persistence on a running system (lazy — paths may be busy). */
export const DETACH_LIVE_SCRIPT = [
  "service docker stop 2>/dev/null || true",
  "for m in /home /var/lib/docker /mnt/persist /persist; do grep -q \" $m nfs\" /proc/mounts && umount -l $m; done",
  "service docker start 2>/dev/null || true",
  "! grep -q ' nfs ' /proc/mounts",
].join("; ");

/** Strict unmount used on the success path. */
export const UNMOUNT_SCRIPT =
  "umount /mnt/dev && umount /mnt/sys && umount /mnt/proc && umount /mnt/boot && umount /mnt";
/** Best-effort unmount used after a failure so a retry can mount again. */
export const UNMOUNT_BEST_EFFORT =
  "for m in /mnt/dev /mnt/sys /mnt/proc /mnt/boot /mnt; do umount $m 2>/dev/null; done; true";

/** Swamp model definition for `@keeb/alpine/install`. */
export const model = {
  type: "@keeb/alpine/install",
  version: "2026.10.11.1",
  upgrades: [
    {
      toVersion: "2026.10.11.1",
      description: "No globalArguments schema changes; stamps typeVersion",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    "result": {
      description: "Alpine install result",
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
    install: {
      description:
        "Install Alpine to disk on a PXE-booted VM: set password, run setup-alpine, post-install chroot setup",
      arguments: InstallArgs,
      execute: async (
        rawArgs: InstallArgsT,
        context: {
          globalArgs: GlobalArgsT;
          logger: Logger;
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
          ) => Promise<unknown>;
        },
      ) => {
        const { hostname, password, disk, dnsServer, dnsDomain, pxePersistence } =
          InstallArgs.parse(rawArgs);
        const { sshHost } = context.globalArgs;
        const sshUser = context.globalArgs.sshUser ?? "root";
        assertSshHost(sshHost);
        assertSshUser(sshUser);
        if (!password) throw new Error("password is required");
        if (/[\r\n\0]/.test(password)) {
          throw new Error(
            "password must not contain newline or NUL characters (chpasswd reads one line)",
          );
        }
        const log = context.logger;
        const qDisk = shellQuote(disk);

        log.info("Installing Alpine to {disk} on {sshHost} as {hostname}", {
          disk,
          sshHost,
          hostname,
        });

        log.info("Waiting for SSH on {sshHost}", { sshHost });
        const sshReady = await waitForSsh(sshHost, sshUser, 60, 3);
        if (!sshReady) throw new Error(`SSH not ready on ${sshHost} after 60s`);

        // PXE kernel may not autoload virtio_scsi; load it and wait for disk.
        log.info("Loading SCSI modules and waiting for {disk}", { disk });
        await sshExec(
          sshHost,
          sshUser,
          `modprobe virtio_scsi 2>/dev/null; modprobe sd_mod 2>/dev/null; mdev -s 2>/dev/null; for i in $(seq 1 30); do [ -b ${qDisk} ] && exit 0; echo "Waiting for disk ($i/30)..."; sleep 2; done; echo ${qDisk} not found after 60s >&2; exit 1`,
        );

        // Password travels on stdin so it never appears in an argv.
        log.info("Setting {user} password on the PXE system", {
          user: sshUser,
        });
        await sshExec(sshHost, sshUser, "chpasswd", {
          stdin: `${sshUser}:${password}\n`,
        });

        log.info("Writing setup-alpine answer file");
        const answerFile = buildAnswerFile(
          hostname,
          disk,
          dnsServer,
          dnsDomain,
        );
        await sshExec(
          sshHost,
          sshUser,
          "cat > /tmp/setup-alpine.conf",
          { stdin: answerFile },
        );

        log.info("Running setup-alpine on {disk} (this may take a while)", {
          disk,
        });
        await sshExec(
          sshHost,
          sshUser,
          `ERASE_DISKS=${qDisk} setup-alpine -e -f /tmp/setup-alpine.conf`,
        );

        log.info("Post-install setup (SSH keys, guest agent, repos)");
        try {
          await sshExec(sshHost, sshUser, buildPostInstallScript(disk));
          if (pxePersistence === "detach") {
            log.info("Detaching PXE NFS persistence from the installed system");
            await sshExec(sshHost, sshUser, buildDetachScript("/mnt"));
          }
          await sshExec(sshHost, sshUser, "chroot /mnt chpasswd", {
            stdin: `root:${password}\n`,
          });
        } catch (err) {
          log.warning(
            "Post-install failed; unmounting /mnt so the install can be retried",
          );
          await sshExecRaw(sshHost, sshUser, UNMOUNT_BEST_EFFORT);
          throw err;
        }
        await sshExec(sshHost, sshUser, UNMOUNT_SCRIPT);

        log.info("Alpine installation complete on {sshHost}", { sshHost });

        const handle = await context.writeResource("result", "result", {
          success: true,
          hostname,
          disk,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
    detachPxePersistence: {
      description:
        "On an already-installed VM: remove the inherited PXE NFS persistence (fstab + local.d) and unmount it now. Data on the NFS share is left untouched on TrueNAS.",
      arguments: z.object({
        hostname: z.string().regex(HOSTNAME_RE).describe("Recorded on the result"),
      }),
      execute: async (
        rawArgs: { hostname: string },
        context: {
          globalArgs: GlobalArgsT;
          logger: Logger;
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
          ) => Promise<unknown>;
        },
      ) => {
        const { sshHost } = context.globalArgs;
        const sshUser = context.globalArgs.sshUser ?? "root";
        assertSshHost(sshHost);
        assertSshUser(sshUser);
        context.logger.info("Detaching PXE NFS persistence on {sshHost}", {
          sshHost,
        });
        await sshExec(sshHost, sshUser, buildDetachScript(""));
        await sshExec(sshHost, sshUser, DETACH_LIVE_SCRIPT);
        const handle = await context.writeResource("result", "result", {
          success: true,
          hostname: rawArgs.hostname,
          disk: "detached",
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
