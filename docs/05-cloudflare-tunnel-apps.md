# 05 — Cloudflare Tunnel & Deploying App Services (e.g. Waymark)

To expose a service running on an Android cluster node to the public internet over HTTPS **without root, ports 80/443, nginx, Certbot, DuckDNS, or router port-forwarding**, use Cloudflare Tunnel (`cloudflared`).

---

## 1. Use Termux's Native Bionic `cloudflared` (Not Upstream Linux Binaries)

Upstream `cloudflared-linux-arm64` binaries statically/dynamically assume `/etc/resolv.conf` exists for DNS lookups. Android has **no `/etc/resolv.conf`**, causing upstream Linux binaries to fail DNS resolution for `*.argotunnel.com`.

Termux's `cloudflared` package (`apt-get install cloudflared`, verified version `2026.11.1`) is compiled against Bionic libc with Android's DNS resolver and installs a ready-to-use `runit` service at `$PREFIX/var/service/cloudflared`:

```sh
#!/data/data/com.termux/files/usr/bin/sh
exec cloudflared tunnel run --token-file $HOME/.cloudflared/token 2>&1
```

### Enabling the Tunnel on a Node
1. Create a tunnel in Cloudflare Zero Trust (**Networks → Tunnels**) and point its public hostname route (e.g. `https://example.com/waymark*` or `https://waymark.example.com`) to `http://127.0.0.1:3000`.
2. Copy the tunnel token onto the Android node (`chmod 700 ~/.cloudflared && chmod 600 ~/.cloudflared/token`):
   ```bash
   ssh node-android-1 'mkdir -p ~/.cloudflared && chmod 700 ~/.cloudflared'
   ssh node-android-1 'cat > ~/.cloudflared/token && chmod 600 ~/.cloudflared/token' <<< "<YOUR_CLOUDFLARE_TUNNEL_TOKEN>"
   ```
3. Enable & start the supervised service:
   ```bash
   ssh node-android-1 'export SVDIR=$PREFIX/var/service; sv-enable cloudflared && sv up cloudflared'
   ssh node-android-1 'tail -n 20 $PREFIX/var/log/sv/cloudflared/current'
   ```

*(Never commit `~/.cloudflared/token` to git.)*

---

## 2. Pattern for Hosting Node.js Web Apps (e.g., Waymark)

Apps with pure-JS dependencies (such as Waymark's `express` + `cookie-parser`, plus `git` + `tar` via `child_process`) run identically on Termux ARM64 (`nodejs-lts`) without Docker.

1. Sync source code to `~/apps/<app-name>` via `rsync` over SSH (`rsync -avz --exclude node_modules ... node-android-1:~/apps/<app-name>/`).
2. Copy production `.env` (`chmod 600`) to `~/apps/<app-name>/.env`.
3. Install dependencies on the phone:
   ```bash
   ssh node-android-1 'cd ~/apps/<app-name> && npm ci --omit=dev'
   ```
4. Create `$PREFIX/var/service/<app-name>/run` and `log/run` sourcing `.env` and `exec "$PREFIX/bin/node" server/index.js`, and verify via `sv status` and `curl http://node-android-1.local:<port>/`.

Because `00-server-boot.sh` runs `exec runsvdir -P $SVDIR`, every enabled app service under `$PREFIX/var/service/` automatically starts on boot and restarts on crash.
