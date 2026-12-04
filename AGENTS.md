# AGENTS.md — Android Compute Cluster Operations & Self-Healing Runbook

This repository powers an unrooted Android compute cluster (`http://pocket-cloud.local:8080`) built on Termux + `runit` (`cluster-agent`), Tailscale mesh VPN, and `ClusterBridge` (Android companion APK + encrypted BLE L2CAP/RFCOMM mesh).

---

## Canonical Tooling (Use These Instead of Ad-Hoc Commands)

| Task | CLI / Script | MCP Tool (`controller/mcp-server.js`) |
|---|---|---|
| Inspect a newly plugged USB phone | `./scripts/preflight-device.sh [--json]` | `device_preflight` |
| Scrub a USB phone of apps & personal data | `./scripts/scrub-device.sh [--apply] [--wipe-storage] [--wipe-personal] [--node-id ID]` | `device_scrub` |
| Stage cluster APKs to `/sdcard` for SIM-less HyperOS | `./scripts/stage-apks.sh [--serial SERIAL]` | — |
| Onboard a new USB phone | `./scripts/onboard-node.sh <node-id> --role worker,web --enable-accessibility` | — |
| Onboard Linux workstation / host | `./scripts/onboard-host.sh --local\|--ssh user@host [--id NAME] [--roles ...] [--port N] [--no-mdns]` | — |
| Check fleet status | `./scripts/clusterctl status [--json]` | `cluster_status` |
| Unlock / pair browser & iPhone session | `./scripts/clusterctl auth [pair\|pin\|link\|status\|token]` | — |
| Offline Local Root CA & cluster HTTPS (`:8443`) | `./scripts/clusterctl tls [setup\|renew\|status]` (`http://pocket-cloud.local:8080/trust-ca`) | — |
| Air-gapped Waymark Secret Vault | `./scripts/clusterctl secrets [status\|list\|init\|set-key\|encrypt-sheet\|sync\|run]` | — |
| Sync inventory, SSH config & `peers.json` | `./scripts/clusterctl sync` | `cluster_sync` |
| Diagnose & auto-heal drift/outages | `./scripts/clusterctl doctor --fix` | `cluster_doctor` |
| Reap leaked processes & prune caches | `./scripts/clusterctl cleanup [node\|all] [--include-prev]` | `cluster_cleanup` |
| Deterministic end-to-end verification | `./scripts/verify-cluster.sh [--bt] [--failover]` | `cluster_verify` |
| Distributed Waymark E2E test pool | `./scripts/clusterctl e2e [status\|setup\|run]` | — |
| Rolling zero-USB software updates | `./scripts/cluster-update.sh --all [--components all]` | `cluster_update` |
| Pair Wireless Debugging once for silent OTA | `./scripts/pair-wireless-adb.sh <ip:port> <code> [--node <id>]` | — |
| Upgrade `ClusterBridge.apk` via USB | `./scripts/upgrade-bridge-usb.sh [--node-id <id>]` | — |
| Run shell commands / workloads | `clusterctl exec`, `broadcast`, `dispatch` | `node_exec`, `cluster_broadcast`, `cluster_dispatch` |
| Manage `runit` services & logs | `clusterctl service`, `logs`, `deploy` | `node_service`, `node_logs`, `node_deploy`, `node_files` |
| Host multiple web apps (e.g. Waymark) | `./scripts/clusterctl apps list\|deploy\|bump\|restart\|rollback` *(auto-bumps patch semver on deploy unless `--no-bump`)* | `cluster_apps` |
| Query Knowledge Graph & run cached actions | `./scripts/clusterctl graph [summary\|sync\|query\|neighbors\|impact\|audit\|versions\|growth\|questions\|accept\|dismiss\|curate\|resolve\|run]` | `cluster_graph` |
| Unified cluster media, Disc Caster & resume | `./scripts/clusterctl media [status\|sessions\|progress\|targets\|play\|control\|switch-target]` | `cluster_media` |
| Whole-house Google Cast speakers & intercom (`:3600`) | `./scripts/clusterctl sound [status\|speakers\|discover\|play\|volume\|mute\|stop\|announce]` (`http://pocket-cloud.local:8080/sound-caster/`) | `cluster_sound` |
| On-device Android Vision & Photo Gen Lab (`:3700`) | `./scripts/setup-android-ai.sh [--all\|--node ID]` (`http://pocket-cloud.local:8080/vision-lab/`) | `cluster_apps` |
| Cluster & Browser Web Serial ESP Flasher (`:3800`) | `./scripts/clusterctl apps deploy esp-flasher` (`http://pocket-cloud.local:8080/esp-flasher/`) | `cluster_apps` |
| Stadia Bluetooth gamepad router | `./scripts/clusterctl gamepad [status\|targets\|route\|mode\|pair\|test\|deploy]` | `cluster_gamepad` |
| Dynamic Game Caster web app (`:3400`) | `./scripts/clusterctl apps deploy game-caster` (`http://pocket-cloud.local:8080/game-caster/`) | `cluster_apps` |
| Unified Media Caster TV remote & streaming (`:3900`) | `./scripts/setup-media-caster.sh && ./scripts/clusterctl apps deploy media-caster` (`http://pocket-cloud.local:8080/media-caster/`) | `cluster_apps` |
| Smart home rooms, Z2M devices & critical guards | `./scripts/clusterctl home [overview\|rooms\|room\|devices\|control\|lock-all\|media]` | `cluster_home` |
| Register AGY MCP tools & verify skills | `./scripts/install-agy-tools.sh [--dry-run] [--skip-sync]` | — |
| MQTT traffic recorder & AI usage profile | `./scripts/clusterctl mqtt-profile [status\|summary\|context\|events\|topics\|synthesize]` | `cluster_mqtt_profile` |
| Live cluster-plug Zigbee2MQTT power telemetry | `./scripts/clusterctl energy [refresh\|config]` | `cluster_energy` |
| Brainstorm ideas & headless comments | `./scripts/clusterctl ideas [list\|add\|comment\|status]` | `cluster_ideas` |
| Shared AGY chat & headless worker queue | `./scripts/clusterctl agy [info\|ask\|queue\|sessions]` | `cluster_agy` |
| AI Self-Healing Guardian pipeline | `./scripts/clusterctl guardian [status\|run\|config\|accept]` | `cluster_guardian` |
| Pocket Cloud On The Go (hotspot / USB tether) | `./scripts/clusterctl travel [status\|prepare <node>\|usb]` | — |
| Active-standby Node-RED singleton ops | `./scripts/node-red-ctl.sh status\|cutover-to-cluster\|failover\|sync-standby\|rollback-to-host` | `node_service` |
| Active-standby Zigbee2MQTT singleton ops | `./scripts/zigbee2mqtt-ctl.sh status\|cutover-to-cluster\|failover\|sync-standby\|rollback-to-host` | `node_service` |
| Active-standby Mosquitto MQTT broker ops | `./scripts/mqtt-ctl.sh status\|cutover-to-cluster\|failover\|sync-standby\|repoint-clients\|rollback-to-host` | `node_service` |
| Roll back hosted apps or git revisions | `./scripts/cluster-rollback.sh [--list \| --app NAME \| --to REF]` | `cluster_apps` |
| Auto-checkpoint & push repo to main | `./scripts/auto-checkpoint.sh [--dry-run\|--force\|--no-push]` | — |
| Run all repo unit & app tests | `make test` / `./scripts/clusterctl test` (`node scripts/run-tests.js`) | — |
| Architecture, DOM audit & all strict gates (`cbg`/`dbg`/`drift`/`sbg`) | `make audit` / `make gates` / `./scripts/clusterctl audit [--gates]` | — |
| Headless Chromium Playwright UI smoke test | `make smoke` / `./scripts/clusterctl smoke` (`node scripts/ui-smoke.mjs`) | — |
| Scaffold a new pattern-compliant app | `./scripts/clusterctl scaffold <name> --port <PORT>` (`make scaffold`) | — |
| Hardware / Android UI / Bluetooth mesh | `clusterctl hardware`, `android`, `bt` | `node_hardware`, `node_android`, `bt_mesh` |

---

## Code & App Pattern Laws (Full Rules: `.github/instructions/pocket-cloud-laws.instructions.md`)

1. **Canonical app & control-plane layout:** Every native app in `apps/<name>/` uses `package.json`, `server.js`, `lib/shared-loader.js`, `public/{index.html,styles.css,app.js}`, and `test/verify.test.js`; the cluster UI uses `agent/public/{index.html,styles.css,app.js}`. Never create single-file HTML monoliths, inline `style=` attributes, `<button>` without `type=`, unlabeled form controls, or copy-paste `tls-cert.js` / `shared-loader.js`.
2. **Backend foundation (`shared/app-kit`):** Zero npm dependencies. Every native app's `server.js` loads `shared/app-kit` via `loadShared("app-kit")` for `sendJson` (security headers + gzip), `readJsonBody`, `stripBasePath`, and `/shared-ui/*` + static serving.
3. **Frontend foundation (`shared/ui-kit`):** Every app's `public/index.html` links `./shared-ui/tokens.css` before `./styles.css`, loads `./shared-ui/dom.js` (or `dom.mjs`) for `esc()` / `el()` / `copyTextToClipboard()`, and uses `<h1>` cleanly once per document.
4. **Verification:** Run `make test`, `make gates` (runs `audit-repo.js` + `interaction-audit.js` + `cbg`/`dbg`/`drift`/`sbg --strict`), and `make smoke` after changes (`.githooks/pre-commit` enforces `node scripts/audit-repo.js`). Use `./scripts/clusterctl scaffold` for new apps.

---

## Key Platform Invariants & Pitfalls (Android 12–15)

1. **Never kill `cluster-agent` via its own HTTP API** (`clusterctl service <node> cluster-agent stop`) when expecting an HTTP response — stop/restart `cluster-agent` via SSH (`sv down/up "$SVDIR/cluster-agent"`) or let `updater.js` swap atomically over SSH.
2. **`cluster-watchdog`** runs on every phone under `$SVDIR/cluster-watchdog` (`runit`):
   - Self-heals a hung `cluster-agent` only when `sv status` says `run:` (never fights intentional `sv down`).
   - Restarts `ClusterBridgeService` if `127.0.0.1:8765/health` drops.
   - Re-broadcasts Tailscale `CONNECT_VPN` (max once every 5m) if `~/.cluster/tailscale-seen` exists and Tailscale IP is missing.
3. **Never uninstall `com.tailscale.ipn`** when already installed on a phone (preserves live tailnet keys/login).
4. **Never stage files in `/data/local/tmp`** for `run-as com.termux` or `run-as com.cluster.bridge` (SELinux blocks reads). Stream via `stdin`.
5. **Tailscale TUN interface names increment** (`tun0`, `tun1`, ...). Always detect Tailscale IPv4 via CGNAT `100.64.0.0/10` across all interfaces rather than hardcoding `tun0`.
6. **Android 13 (`SDK < 34`) ADB installs:** Never pass `--bypass-low-target-sdk-block` on SDK `< 34`. If `INSTALL_FAILED_VERIFICATION_FAILURE` occurs, ask the user to disable **Verify apps over USB** in Developer options.
7. **Netlink restrictions on Android 15:** `ip addr` returns empty inside Termux; always rely on Node `os.networkInterfaces()` or `termux-wifi-connectioninfo`.
8. **Never commit secrets or artifacts:** `.cluster/`, `.cache/`, `inventory/nodes.json`, `inventory/nodes.md`, `*.apk`, `*.jks`, and `*.keystore` are git-ignored.
   - `pocket-cloud-autosave.timer` runs `./scripts/auto-checkpoint.sh --min-idle-sec 20` every 10 minutes to automatically commit & push settled changes on `main` (skipping files modified within 20s and blocking secrets). Still commit completed features cleanly to `main` when finishing tasks.
9. **Xiaomi MIUI / HyperOS onboarding order:** Enable Developer options → **Install via USB** and **USB debugging (Security settings)** *while* the Xiaomi account is signed in, *before* signing out of Google + Xiaomi accounts to enroll `--device-owner`. If HyperOS requires a SIM card for those toggles, skip them, run `./scripts/stage-apks.sh` to copy the APKs to `/sdcard/Download/cluster-apks/`, install them on-device via File Manager, and then run `onboard-node.sh` (which detects the matching installed debug APKs and skips `adb install`).
10. **100% Zero-USB OTA `ClusterBridge` updates:** `./scripts/cluster-update.sh --all` pushes ALL components (`agent,mdns,boot,watchdog,bridge`) by default over Wi-Fi via a 3-tier cascade: wireless ADB (`adb mdns services` / connected TCP) → native `ClusterBridge v1.1.0+` `POST /api/android/update/apk` (`PackageInstaller` `USER_ACTION_NOT_REQUIRED`, 100% silent once `com.cluster.bridge` is installer-of-record with Unknown Apps allowed or Device Owner) → automatic zero-USB `termux-open` bootstrap prompt for legacy `<1.1.0` nodes. Use `./scripts/pair-wireless-adb.sh <ip:port> <code>` once per existing phone to lock in `-i com.cluster.bridge` + `REQUEST_INSTALL_PACKAGES` over Wi-Fi. Turn OFF **Play Store → Play Protect → Settings → Scan apps with Play Protect** on dedicated cluster phones so Play Protect does not block silent self-signed OTA updates (`INSTALL_FAILED_VERIFICATION_FAILURE`). On Xiaomi MIUI/HyperOS, `PKMSImpl.assertCallerAndPackage` blocks non-OEM silent `PackageInstaller` self-updates (`INSTALL_FAILED_ABORTED: Permission denied`); pair Wireless Debugging once via `./scripts/pair-wireless-adb.sh <ip:port> <code> --node <id>` so Tier 1 Wireless ADB (`adb mdns services` → `adb install -r -i com.cluster.bridge`) performs 0-tap Wi-Fi `ClusterBridge` updates automatically (native `PackageInstaller` silent self-update works natively on AOSP Android 13–15 like HMD & Pixel once Play Protect scanning is OFF).

---

## Standard New-Phone Onboarding Flow

1. Run `./scripts/preflight-device.sh --json` to detect model, ABI, account count, screen lock, and existing packages.
2. Optionally preview or run the standalone deep security scrub (`./scripts/scrub-device.sh --apply --wipe-storage --wipe-personal --open-accounts --node-id <node-id>`); `onboard-node.sh` also runs `--apply --wipe-storage --wipe-personal` **automatically by default** (pass `--no-scrub` to opt out). Always protects `com.tailscale.ipn`, Termux, and `ClusterBridge`.
3. Warn the user on any preflight warning (`Screen lock != None/Swipe`, signed-in personal accounts needing manual removal, `Verify apps over USB`, Xiaomi HyperOS toggles).
4. Run the `recommendedCommand` printed by preflight (`./scripts/onboard-node.sh ...`).
5. If the phone was added before Tailscale sign-in (`--skip-tailscale-wait`), once the user signs into Tailscale on screen run `./scripts/clusterctl sync` and `./scripts/verify-cluster.sh`.
