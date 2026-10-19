---
name: alpine
description: Install and provision Alpine Linux on Proxmox VMs via swamp. Use when the user wants to PXE-install Alpine to disk with setup-alpine, package and deploy an apkovl overlay (lbu package) for diskless boot, or apk-install packages and enable OpenRC services on a running Alpine VM. Triggers on "install alpine", "alpine setup", "setup-alpine", "apkovl", "lbu package", "apk add", "rc-update", "alpine pxe", "alpine overlay", "provision alpine packages", "@keeb/alpine/install", "@keeb/alpine/overlay", "@keeb/alpine/packages", "create-stateful-vm", "deploy-apkovl", or "provision-packages".
---

# alpine

Swamp extension for installing and provisioning Alpine Linux on Proxmox VMs.
Provides three models plus three workflows that orchestrate them with the
`@keeb/proxmox` extension.

## Dependencies

- `@keeb/proxmox` — required. Provides the `keebDev02` (auth) and `fleet`
  (VM lifecycle) models that every alpine workflow depends on.

## Models

All three models share the same `globalArguments` schema and require SSH
reachability to the target VM.

### `@keeb/alpine/install`

PXE-install Alpine to a persistent disk via `setup-alpine`, then post-install
chroot setup (SSH keys, repos, qemu-guest-agent).

- **globalArguments**:
  - `sshHost` (string, required) — IP/hostname of the PXE-booted VM
  - `sshUser` (string, default `root`)
- **methods**:
  - `install(hostname, password, disk?, dnsServer?, dnsDomain?)` — `disk`
    defaults to `/dev/sda`, `dnsDomain` to `local`; `dnsServer` (IPv4) defaults
    to the author's lab resolver, so set it for other networks.
    `password` is marked sensitive: supply it with
    `${{ vault.get('<vault>', '<key>') }}`, not a literal. Generates a
    `setup-alpine.conf` answer file, runs
    `ERASE_DISKS=<disk> setup-alpine -e -f /tmp/setup-alpine.conf`, then mounts
    partitions 3 (root) and 1 (boot) of `<disk>` (`p3`/`p1` for nvme-style
    names) and chroots in to copy authorized_keys, rewrite
    `/etc/apk/repositories` to `latest-stable`, install qemu-guest-agent, and
    set the root password. If post-install fails, `/mnt` is unmounted so the
    method can be retried.
- **resources**: `result` (lifetime `infinite`, gc 10).

### `@keeb/alpine/overlay`

Package an Alpine LBU overlay on a "gold-image" VM and deploy it to a TFTP
server for diskless PXE boot.

- **globalArguments**: `sshHost`, `sshUser` (same shape as install).
- **methods**:
  - `deployApkovl(tftpHost, tftpPath)` — runs
    `lbu package /tmp/<hostname>.apkovl.tar.gz` on the VM, SCPs it down to a
    private local temp directory, then SCPs it up to
    `root@<tftpHost>:<tftpPath>/alpine.apkovl.tar.gz`. The destination filename
    is always `alpine.apkovl.tar.gz` regardless of the VM hostname. `tftpPath`
    must be an absolute path. Local and remote temp files are removed on
    success and failure.
- **resources**: `overlay` (lifetime `infinite`, gc 10).

### `@keeb/alpine/packages`

Install apk packages and optionally enable OpenRC services on a running Alpine
VM.

- **globalArguments**: `sshHost`, `sshUser`.
- **methods**:
  - `provision(packages[], services?[])` — runs `apk update && apk add <pkgs>`,
    then `rc-update add <svc> default && rc-service <svc> start` for each
    service. Package names (optionally `name@tag` and a version constraint
    like `curl>8.0`) and service names are validated and shell-quoted.
- **resources**: `result` (lifetime `infinite`, gc 10).

## Workflows

### `@keeb/create-stateful-vm`

Inputs: `vmName`, `memory` (MB), `cores`, `diskSize` (GB).

Steps: `auth` (keebDev02) -> `fleet.create` -> `fleet.start` (PXE boot) ->
`alpineInstaller.install` -> `fleet.setBootOrder order=scsi0;net0` ->
`fleet.stop` -> `fleet.start` (boot from disk).

### `@keeb/deploy-apkovl`

No workflow inputs. Operates on a hard-coded `vmName: gold-image`. Steps: `auth`
-> `fleet.start gold-image` -> `goldImageOverlay.deployApkovl`.

### `@keeb/provision-packages`

Inputs: `vmName`, `packages[]`, optional `services[]`. Steps: `auth` ->
`fleet.start` -> `alpinePackages.provision`.

## Configuring model instances

Each workflow references model instance names (`alpineInstaller`,
`goldImageOverlay`, `alpinePackages`) — these must exist in the user's swamp
config and bind a `sshHost` value via CEL from the proxmox `fleet` output. The
canonical pattern:

```yaml
models:
  - name: alpineInstaller
    type: "@keeb/alpine/install"
    globalArguments:
      sshHost: ${{ models.fleet.vms[inputs.vmName].ip }}
      sshUser: root

  - name: alpinePackages
    type: "@keeb/alpine/packages"
    globalArguments:
      sshHost: ${{ models.fleet.vms[inputs.vmName].ip }}

  - name: goldImageOverlay
    type: "@keeb/alpine/overlay"
    globalArguments:
      sshHost: ${{ models.fleet.vms["gold-image"].ip }}
```

The `fleet.start` step must run before any alpine method so the VM has an IP the
CEL expression can resolve. Every model throws
`sshHost is required — VM must be running with an IP` if the value is empty,
and a `valid-ssh-target` pre-flight check (label `policy`) rejects empty or
malformed `sshHost`/`sshUser` values before a method runs.

## Gotchas

- **PXE kernel SCSI modules**: `install` explicitly `modprobe`s `virtio_scsi`
  and `sd_mod` and waits up to 60s for the disk node before invoking
  `setup-alpine`. The PXE-booted netboot kernel does not autoload them.
- **Disk partition layout is hardcoded**: post-install assumes partition 3 is
  root and partition 1 is `/boot` (default `setup-alpine -m sys` layout).
  Custom partition schemes will break the chroot mounts.
- **install is destructive**: it erases `<disk>`. Re-running it against a VM
  that already booted from disk reinstalls it.
- **Authorized_keys source**: install copies `/root/.ssh/authorized_keys` from
  the _PXE environment_ into the new system. The PXE image must already have the
  operator's public key baked in.
- **Repos pinned to `latest-stable`**: install rewrites `/etc/apk/repositories`
  to `dl-cdn.alpinelinux.org/alpine/latest-stable` main
  - community. No version pinning is supported.
- **TFTP destination is fixed**: `deployApkovl` always writes
  `<tftpPath>/alpine.apkovl.tar.gz` on the TFTP host as `root` over SCP. The
  TFTP server must accept root SSH key auth from the swamp host.
- **Password handling**: the password is sent to `chpasswd` on stdin over SSH,
  never on a command line, so any characters work except newlines and NUL.
- **`deploy-apkovl` is hard-coded to `gold-image`**: there are no inputs. To
  deploy a different overlay source, edit the workflow YAML.
- **SSH host key checking is disabled** (`StrictHostKeyChecking=no`,
  `UserKnownHostsFile=/dev/null`). Acceptable for ephemeral PXE VMs; treat any
  long-lived target host as untrusted.
- **Service enable runs `rc-service start` immediately** in `provision`. If a
  service requires config files that have not been laid down yet, start will
  fail and the whole step errors out.

## Running

```bash
# Provision a fresh stateful VM end-to-end
swamp workflow run @keeb/create-stateful-vm \
  --input vmName=db01 --input memory=4096 --input cores=2 --input diskSize=40

# Refresh the diskless gold-image overlay
swamp workflow run @keeb/deploy-apkovl

# Add packages to a running VM
swamp workflow run @keeb/provision-packages \
  --input vmName=db01 \
  --input 'packages=["postgresql","postgresql-contrib"]' \
  --input 'services=["postgresql"]'
```
