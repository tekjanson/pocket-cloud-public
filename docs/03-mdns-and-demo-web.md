# 03 — mDNS (`<node>.local`), Demo Status Server & SSH Client Config

Without root, Android does not run `avahi-daemon` or let apps set the kernel hostname globally for mDNS. Running a lightweight `multicast-dns` responder inside Node.js solves this cleanly.

---

## 1. mDNS Responder (`templates/mdns-responder/index.js`)

### Why Periodic Unsolicited Announcements Matter on Android
Android Wi-Fi firmware often drops or delays unsolicited multicast packets (`224.0.0.251:5353`) while the screen is off to save radio power. Our Node responder (`multicast-dns`) binds UDP `5353` (`reuseAddr: true, loopback: true`) and does **both**:
1. **Answers incoming mDNS queries** for:
   - `<MDNS_HOSTNAME>` (`A` / `ANY`, default `node-android-1.local`)
   - `_services._dns-sd._udp.local` (`PTR` discovery)
   - `_http._tcp.local` (SRV port `8080` + TXT `path=/` + A record)
   - `_ssh._tcp.local` (SRV port `8022` + A record)
2. **Broadcasts unsolicited RFC 6762 announcements** at `0s`, `1s`, `3s`, and every `30s` (with `TTL = 120s`, `flush = true`) so Linux `avahi-daemon`, macOS Bonjour, and Windows mDNS caches stay continuously warm.

### Handling Boot Delays & DHCP IP Changes
- At boot, if `wlan0` has no IPv4 address yet, the responder polls `os.networkInterfaces()` every `2s` until a non-internal IPv4 address appears.
- Every `15s`, it re-checks `os.networkInterfaces()`. If DHCP assigns a new IP, it logs the change and exits `0` so `runit` immediately restarts it bound to the new interface IP.

---

## 2. Demo Web Server (`templates/demo-web/index.js`)

A zero-dependency Node HTTP server on port `8080` (parameterized via `PORT` and `MDNS_HOSTNAME`) providing an immediate visual and programmatic check after unplugging and rebooting a node:

- `GET /health` → `200 text/plain` (`ok\n`)
- `GET /api/status` → `200 application/json` containing:
  - `hostname`, `ip`, `port`, `nodeVersion`, `arch`
  - `osUptimeSec` and `bootTimeApprox` (computed from `os.uptime()`, making reboots immediately obvious)
  - `mem` (`totalMB`, `freeMB`)
  - `battery` (polled asynchronously every `15s` via `termux-battery-status`)
  - `services` (polled asynchronously every `15s` via `sv status $SVDIR/*`)
- `GET /` → auto-refreshing dark-mode status dashboard

Both `mdns-responder` and `demo-web` run as supervised `runit` services (`$PREFIX/var/service/mdns-responder` and `$PREFIX/var/service/demo-web`) with rotating logs via `svlogd`.

Automated by [../scripts/03-deploy-mdns-and-demo.sh](../scripts/03-deploy-mdns-and-demo.sh).

---

## 3. Workstation mDNS & SSH Verification

On an Ubuntu/Linux workstation with `avahi-daemon` and `libnss-mdns` (`mdns4_minimal` in `/etc/nsswitch.conf`):

```bash
getent hosts node-android-1.local
# 192.0.2.11    node-android-1.local

curl -sf http://node-android-1.local:8080/health
# ok

curl -sf http://node-android-1.local:8080/api/status | jq .
```

Configure `~/.ssh/config` via [../scripts/add-ssh-host.sh](../scripts/add-ssh-host.sh) so SSH always follows `<node>.local` even if DHCP changes the IP, plus keep a `-usb` fallback (`adb forward tcp:8022 tcp:8022`):

```sshconfig
Host node-android-1 node-android-1.local waymark-android
  HostName node-android-1.local
  Port 8022
  User u0_a100
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
  ServerAliveInterval 30
  ServerAliveCountMax 3

Host waymark-android-usb
  HostName 127.0.0.1
  Port 8022
  User u0_a100
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
  StrictHostKeyChecking accept-new
  UserKnownHostsFile /dev/null
```
