# @keeb/alpine

[Swamp](https://github.com/systeminit/swamp) extension for Alpine Linux disk installation, overlay packaging and package provisioning.

## Models

### `@keeb/alpine/install`

Install Alpine Linux to disk on a PXE-booted VM using `setup-alpine` with chroot-based post-install.

| Method | Description |
|--------|-------------|
| `install` | Set the root password, run setup-alpine against `disk`, then chroot in to copy SSH keys, configure apk repos and install qemu-guest-agent |

Arguments: `hostname`, `password` (sensitive — supply it from a vault), `disk` (default `/dev/sda`), `dnsServer` (IPv4 nameserver written by setup-alpine — the default is the author's lab resolver, so set it for your network), `dnsDomain` (default `local`). `install` erases `disk`.

### `@keeb/alpine/overlay`

Package and deploy Alpine overlay files (apkovl) for diskless PXE boot.

| Method | Description |
|--------|-------------|
| `deployApkovl` | Run `lbu package` on the gold-image VM and SCP the result to `<tftpPath>/alpine.apkovl.tar.gz` on the TFTP server (`tftpPath` must be absolute) |

### `@keeb/alpine/packages`

| Method | Description |
|--------|-------------|
| `provision` | `apk add` the given packages and enable/start the given OpenRC services |

## Workflows

| Workflow | Description |
|----------|-------------|
| `create-stateful-vm` | Full provisioning: create VM, PXE boot, install Alpine to disk, set boot order, reboot |
| `deploy-apkovl` | Package gold-image overlay and deploy to TFTP server |
| `provision-packages` | Ensure a VM is running, then install packages and enable services |

## Dependencies

- [@keeb/proxmox](https://github.com/keeb/swamp-proxmox) — VM creation, start, boot order, fleet sync

## Subprocesses and security

The target VMs expose only sshd, so every model shells out to the local
OpenSSH client binaries:

- `ssh` — runs commands on the VM (`setup-alpine`, `lbu`, `apk`, `rc-update`, ...).
- `scp` — copies the apkovl from the VM to a private local temp directory and
  from there to the TFTP server.

Both must be on `PATH` of the host running swamp, with key-based auth to the
VM (and to `root@<tftpHost>` for `deployApkovl`). Before any subprocess is
spawned, `sshHost`, `sshUser`, `tftpHost` and remote paths are validated
(hostname/IP and login-name syntax, absolute paths without `..`, no leading
`-`). Values interpolated into remote shell commands — hostname, disk, package
and service names — are validated against strict patterns and single-quoted.
The root password is written to `chpasswd` on stdin and never appears on a
command line or in logs. Host key checking is disabled
(`StrictHostKeyChecking=no`) because PXE-booted VMs get fresh host keys on
every boot; do not point these models at hosts you do not control.

## Install

```bash
swamp extension pull @keeb/alpine
```

## Example

Install Alpine to disk on a PXE-booted VM, then install and enable services:

```yaml
models:
  - name: install
    type: "@keeb/alpine/install"
    globalArguments:
      sshHost: "192.0.2.42"
      sshUser: "root"
  - name: packages
    type: "@keeb/alpine/packages"
    globalArguments:
      sshHost: "192.0.2.42"
      sshUser: "root"

jobs:
  - name: bootstrap
    steps:
      - model: install
        method: install
        inputs:
          hostname: "web01"
          password: "${{ vault.get('alpine', 'rootPassword') }}"
          disk: "/dev/sda"
      - model: packages
        method: provision
        inputs:
          packages: ["docker", "docker-openrc", "curl"]
          services: ["docker"]
```

## Testing

```bash
deno test -A extensions/models/
deno test -A --no-check tests/property/
```

Unit tests replace the ssh/scp runner with a fake, so they need no network.

## License

MIT
