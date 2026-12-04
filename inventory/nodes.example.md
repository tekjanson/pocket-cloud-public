# Android Server Cluster Inventory (Example)

Copy to `inventory/nodes.md` (git-ignored) to track your physical nodes without committing LAN IPs or device serials.

| Node Name (mDNS) | Device Model | Android / ABI | RAM / Storage | Termux User | SSH Port | HTTP Ports | Role |
|---|---|---|---|---|---|---|---|
| `node-android-1.local` | Example Android Device | Android 15 (SDK 35) / `arm64-v8a` | 6 GB / 110 GB | `u0_a100` | `8022` | `8080` (agent), `3000` (web app) | Worker + Web node |

## Standard Node Conventions
- SSH config alias: `ssh <node-label>` (via `<node>.local` port `8022`)
- Supervisor directory: `$PREFIX/var/service` (`runit`)
- Boot entrypoint: `~/.termux/boot/00-server-boot.sh`
- Node status command: `~/bin/server-status`
- App workspaces: `~/apps/<app-name>`
- Service logs: `$PREFIX/var/log/sv/<service-name>/current`
