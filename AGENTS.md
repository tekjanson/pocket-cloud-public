# AGENTS.md — Android Compute Cluster Operations & Self-Healing Runbook

This repository powers an unrooted Android compute cluster (`http://pocket-cloud.local:8080`) built on Termux + `runit` (`cluster-agent`), Tailscale mesh VPN, and `ClusterBridge` (Android companion APK + encrypted BLE L2CAP/RFCOMM mesh). The Pocket Cloud AI assistant and voice copilot across Pocket Call and connected surfaces is named **Polly** (**Polly Pocket Cloud**).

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
| Air-gapped Waymark & optional LastPass Secret Vault | `./scripts/clusterctl secrets [status\|list\|lastpass\|init\|set-key\|encrypt-sheet\|sync\|run]` | — |
| Live headed desktop browser automation (Brave CDP + Vault fill + human CAPTCHA/2FA pause) | `./scripts/clusterctl browser [status\|tabs\|open\|inspect\|fill-vault\|pause-for-human\|resume]` (`docs/live-desktop-browser-automation.md`) | `chrome-devtools` |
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
| Repeatable Waymark blog publishing & promotion | `./scripts/clusterctl blog [list\|status\|connect\|onboard\|publish\|promote\|backfill]` *(preflight, Waymark Setup Checklist & Content Workbench, Tier 1 Bluesky/Dev.to/Hashnode Vault cross-post, Public Social, WebSub/IndexNow/Ping-O-Matic/Feedly, Launch Kits)* | — |
| Ramble-to-YouTube Video Studio & GPU voice cloning (`:4700`) | `./scripts/clusterctl video [status\|list\|create\|voices\|render\|feedback\|revise\|github\|daily\|publish\|workbench-sync]` (`http://pocket-cloud.local:8080/video-studio/`) | `cluster_video` |
| Repeatable 12-Frame Cel Sheet Factory (`shared/cel-sheet`) | `./scripts/clusterctl cel [init\|prompt\|compile\|reroll-patch\|gpu-i2v\|qa\|export\|list]` (`.agents/skills/pocket-cloud-cel-factory/SKILL.md`) | — |
| Decoupled B2E Game Engine v1.1 (`shared/b2e-engine`, Waymark auth + fixed-timestep + Drive cold-storage snapshots) | `./scripts/clusterctl b2e [info\|modules\|scripts\|verify] [--json]` (`.agents/skills/pocket-cloud-b2e-engine/SKILL.md`) | `cluster_graph` (`b2e.info`) |
| **3D / CAD / print-a-thing requests (MANDATORY — see CAD rule below)** | `./scripts/clusterctl apps` → CAD Studio `http://pocket-cloud.local:8080/cad-studio/` (build123d → STL/STEP/GLB + preview) | `cluster_cad` (`list\|get\|create\|update\|build`) |
| Query Knowledge Graph & run cached actions | `./scripts/clusterctl graph [summary\|sync\|context-sync\|query\|neighbors\|impact\|audit\|versions\|growth\|questions\|accept\|dismiss\|curate\|resolve\|run]` | `cluster_graph` |
| Waymark-to-Drive shared AI context sync (Gemini) | `./scripts/clusterctl graph context-sync [status\|preview\|run] [--dry-run\|--force\|--no-docs\|--no-sheets]` (or `./scripts/sync-gemini-context.sh`; hourly `pocket-cloud-context-sync.timer`) | `cluster_graph` (`context_sync`, `context_sync_status`) |
| Unified cluster media, Disc Caster & resume | `./scripts/clusterctl media [status\|sessions\|progress\|targets\|play\|control\|switch-target]` | `cluster_media` |
| Whole-house Google Cast speakers & intercom (`:3600`) | `./scripts/clusterctl sound [status\|speakers\|discover\|play\|volume\|mute\|stop\|announce]` (`http://pocket-cloud.local:8080/sound-caster/`) | `cluster_sound` |
| On-device Android Vision & Photo Gen Lab (`:3700`) | `./scripts/setup-android-ai.sh [--all\|--node ID]` (`http://pocket-cloud.local:8080/vision-lab/`) | `cluster_apps` |
| Cluster & Browser Web Serial ESP Flasher (`:3800`) | `./scripts/clusterctl apps deploy esp-flasher` (`http://pocket-cloud.local:8080/esp-flasher/`) | `cluster_apps` |
| Stadia Bluetooth gamepad router | `./scripts/clusterctl gamepad [status\|targets\|route\|mode\|pair\|test\|deploy]` | `cluster_gamepad` |
| Dynamic Game Caster web app (`:3400`) | `./scripts/clusterctl apps deploy game-caster` (`http://pocket-cloud.local:8080/game-caster/`) | `cluster_apps` |
| Unified Media Caster TV remote & streaming (`:3900`) | `./scripts/setup-media-caster.sh && ./scripts/clusterctl apps deploy media-caster` (`http://pocket-cloud.local:8080/media-caster/`) | `cluster_apps` |
| Even Realities G2 EvenHub app (`dev.pocketcloud.evencaster`) | `./scripts/deploy-evenhub.sh [--bump] "<changelog>"` (packs `.ehpk`, uploads & promotes to EvenHub `beta`; MUST run alongside `apps deploy even-caster` whenever `apps/even-caster/evenhub/` changes) | — |
| Smart home rooms, Z2M devices & critical guards | `./scripts/clusterctl home [overview\|rooms\|room\|devices\|control\|lock-all\|media]` | `cluster_home` |
| Register AGY MCP tools & verify skills | `./scripts/install-agy-tools.sh [--dry-run] [--skip-sync]` | — |
| Democracy.io Civic Voice CLI & stance bank (`https://github.com/tekjanson/pocket-cloud-civic-voice`) | `./scripts/clusterctl civic [status\|init\|reps\|topics\|campaigns\|stance\|digest\|prepare\|history\|install]` | `civic-voice` |
| MQTT traffic recorder & AI usage profile | `./scripts/clusterctl mqtt-profile [status\|summary\|context\|events\|topics\|synthesize]` | `cluster_mqtt_profile` |
| Live cluster-plug Zigbee2MQTT power telemetry | `./scripts/clusterctl energy [refresh\|config]` | `cluster_energy` |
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

## CAD Studio First (Mandatory, Model-Independent)

- **Any request to design, model, or 3D-print something (boxes, mounts, cases, covers, jigs, props, STL/STEP)** MUST go through Pocket Cloud **CAD Studio** (`cluster_cad` MCP tool / `apps/cad-studio`, build123d). This applies equally to every agent and model (AGY, Codex, Claude, Gemini, …) — it is not the model's choice.
- Read `.agents/skills/pocket-cloud-cad/SKILL.md` first and follow it: `list` → `create`/`update` with a parametric `model.py` (`build(params)`, `colorParts` for multicolor, `parts` for multi-piece) → `build` → inspect `preview.png`/metrics → report.
- **Print-ready & assemblable is part of done:** split designs into support-free printable pieces with pegs/sockets using `print_kit` (`apps/cad-studio/lib/print-kit.py`), return a `dfm` audit from `model.py`, and pass `node scripts/cad-print-check.js <projectId>` before reporting. Template: `apps/cad-studio/presets/tree-power-strip-present/`.
- **Never** hand-write OpenSCAD/CadQuery/raw STL, install other CAD tools, or drop CAD files into the repo as a substitute. If CAD Studio is unreachable, report the blocker instead of falling back.

---

## Knowledge Graph First (Mandatory Agent Workflow)

- **Always query the Knowledge Graph before acting** when locating Waymark sheets (primary linker, blog, roadmaps/workboards, vaults, floorplans, trackers) or reasoning about cluster apps, hosts, rooms, devices, and shared-library blast radius:
  - MCP: `cluster_graph` (`summary`, `query`, `neighbors`, `impact`, `sync`, `audit`, `versions`)
  - CLI: `./scripts/clusterctl graph query <term>` / `neighbors <nodeId>` / `summary` / `sync`
- **Never invent or create duplicate Waymark blogs, roadmaps, or linker sheets** when one already exists in the Knowledge Graph — inspect the primary linker node (`query primary-linker` + `neighbors`) first.
- **Keep the Knowledge Graph & Roadmaps current:** After shipping major features, adding apps, or updating Waymark sheets/roadmaps, run `./scripts/clusterctl graph sync` and update the relevant Waymark roadmap/workboard tracked in the graph.
- **Waymark-to-Drive Shared AI Context Sync (Gemini):**
  - **When & how to run:** After shipping major features, adding/deploying apps, changing `shared/*` libraries, or updating Waymark roadmaps/workboards, run `./scripts/clusterctl graph sync && ./scripts/clusterctl graph context-sync run` (or MCP `cluster_graph(action: "sync")` then `cluster_graph(action: "context_sync")`, or `./scripts/sync-gemini-context.sh` to run `graph code index` → `graph sync` → `graph context-sync run` under `flock`). It also runs automatically every hour via the user systemd timer `pocket-cloud-context-sync.timer`.
  - **Deterministic & idempotent in-place updates:** Compiles deterministically from the Knowledge Graph, `code-graph.db`, `apps/catalog.json`, and sibling repos into 6 bounded Google Docs (`00`–`05`, including `00 — README: Gemini Self-Configuration Guide`, ≤30 KB each) and 3 native Waymark sheets (`Pocket Cloud — AI Context Hub`, `Pocket Cloud — Projects & Architecture Index`, `Pocket Cloud — Brainstorm Inbox`). Preserves Drive file IDs in place (`PATCH` / sheet rewrite) and SHA-256 diffs every artifact so unchanged runs perform zero writes (state in `~/.cluster/gemini-context-sync.json`).
  - **Brainstorm Inbox read-back & anti-echo:** `Pocket Cloud — Brainstorm Inbox` is seeded once when empty and never overwritten by sync; user/Gemini cards added there are ingested back into the Knowledge Graph on `clusterctl graph sync`, while anti-echo filtering skips the generated `00`–`05` Context Docs.
  - **Private Drive folder privacy invariant:** All 9 files live exclusively inside the private Google Drive folder `"Pocket Cloud — Shared AI Context"` and MUST NEVER be linked from the public `primary-linker` sheet (`waymark_community`). Fail-closed redaction & audit strip `vault` scope, `person`/`identity`/`contact` nodes, secrets, and PII before any upload.

---

## Waymark-First Template Reuse (Mandatory Workflow)

- **Always reuse native Waymark templates before building custom trackers or UIs:** Before creating custom checklists, trackers, guides, vaults, social walls, or workflow boards, inspect native Waymark templates (`checklist`, `tracker`, `guide`, `marketing`, `passwords`, `social`, `blog`, `kanban`, `linker`) and existing Knowledge Graph sheets, and store operational state in native Waymark sheets wherever possible.
- **Use Waymark as live visual communication outputs:** Supplement AGY chat with native Waymark sheets (`tracker`, `kanban`, `checklist`, `grading`, `changelog`) for rankings, dashboards, and iterative sprint logs, updating the sheet in-place after every milestone so progress stays visually trackable.
- Keep private operational sheets (e.g., `SwiftIrons Blog Syndication Setup`, `SwiftIrons Blog Content Workbench`, `Pocket Cloud Vault`, and `"Pocket Cloud — Shared AI Context"` sheets: `AI Context Hub`, `Projects & Architecture Index`, `Brainstorm Inbox`) out of the public `primary-linker` sheet (`waymark_community`).

---

## Code & App Pattern Laws (Full Rules: `.github/instructions/pocket-cloud-laws.instructions.md`)

1. **Canonical app & control-plane layout:** Every native app in `apps/<name>/` uses `package.json`, `server.js`, `lib/shared-loader.js`, `public/{index.html,styles.css,app.js}`, and `test/verify.test.js`; the cluster UI uses `agent/public/{index.html,styles.css,app.js}`. Never create single-file HTML monoliths, inline `style=` attributes, `<button>` without `type=`, unlabeled form controls, or copy-paste `tls-cert.js` / `shared-loader.js`.
2. **Backend foundation (`shared/app-kit`):** Zero npm dependencies. Every native app's `server.js` loads `shared/app-kit` via `loadShared("app-kit")` for `sendJson` (security headers + gzip), `readJsonBody`, `stripBasePath`, and `/shared-ui/*` + static serving.
3. **Frontend foundation (`shared/ui-kit`):** Every app's `public/index.html` links `./shared-ui/tokens.css` before `./styles.css`, loads `./shared-ui/dom.js` (or `dom.mjs`) for `esc()` / `el()` / `copyTextToClipboard()`, and uses `<h1>` cleanly once per document.
4. **Verification:** Run `make test`, `make gates` (runs `audit-repo.js` + `interaction-audit.js` + `cbg`/`dbg`/`drift`/`sbg --strict`), and `make smoke` after changes (`.githooks/pre-commit` enforces `node scripts/audit-repo.js`). Use `./scripts/clusterctl scaffold` for new apps.
5. **EvenHub `.ehpk` Release Requirement:** Deploying the backend (`./scripts/clusterctl apps deploy even-caster`) does NOT push the standalone EvenHub package to glasses users. Whenever `apps/even-caster/evenhub/` is modified, bump `apps/even-caster/evenhub/app.json` version and run `./scripts/deploy-evenhub.sh "<changelog>"` (or pass `--bump`) so the new `.ehpk` is packed, uploaded, and promoted to EvenHub `beta`.
6. **Blink the End Multi-Target Release Requirement:** Deploying only `clusterctl apps deploy blink-breaker` leaves `https://<public-site>/blink-the-end/`, the standalone repo, Play Store, and Drive out of sync. Blink the End releases MUST run `./scripts/deploy-blink-everywhere.sh` and pass its live post-deploy version checks on BOTH `http://pocket-cloud.local:8080/blink-breaker/api/health` and `https://<public-site>/blink-the-end/game-content.js` before marking any Waymark board card `Done`.
7. **Standard 2D Animation Pattern (Mandatory for All 2D Video Studio Stages):** Every 2D animated character scene in `apps/video-studio` MUST use the **Universal 2.5D Living Animation + Protagonist Micro-Story + Coupled Whole-Body Physics & Articulated IK Engine**: `lib/articulation-engine.js` (`ANATOMY_BLUEPRINTS` with curved multi-segment spines, `medium`, and canonical Z-order `far < torso < spine-tail < near`, `buildAnatomySheetPrompt`, `validateRigManifest`) + `scripts/anatomy-slicer.py` (auto-slices standardized `2×2` `#00FF00` anatomy sheets into Z-layered rounded-socket parts, curvature-aware elbow/knee fitting with `restBendDir`/`restKneeDeg`, `<name>-rig.json`, and 4-pose `<name>-rig-qa.png`) + optional `scripts/gpu-lookdev.py` (GPU host `RealESRGAN 2×` + `Depth-Anything-V2` normal maps → `<name>-rig-hd.json`) + `lib/physics-coupling.js` (`MEDIUM_PROFILES`, `deriveKinematics`, `stepWholeBodyPhysics` for ground/air/water coupling) + `lib/physics-fluidity.js` (6-pillar `movementFluidityScore` + `vis-rigid-torso-puppet`/`vis-unphysical-posture`/`vis-foot-skating`/`vis-disconnected-body-part`/`vis-stiff-limb-stick`/`vis-limb-overextended`/`vis-limb-reverse-bend`) + `lib/craft-soul-score.js` (6-pillar `craftSoulScore`: `snappyTiming`, `tactileBoil`, `facialActing`, `overshootSettle`, `shotRhythm`, `focalReadability`, opt-in via `enforceCraftSoul` and correlated in `lib/video-learning-graph.js`) + `lib/cute-paper-engine.js` (reusable 2-creature Cute Paper-Cut VS stage & storyboard builder: proper `voice` + `captions.burnIn: true` `shorts-pop`, zero 9:16 promo outro, multi-mood washes, `StageKit.renderComicSpeedLines`/`renderComicSteamBlast`/`renderComicCutawayBubble`) + `lib/paper-story-engine.js` (reusable heartwarming Paper-Craft story Shorts builder: `paintedEyes` preserving painted storybook faces, `renderPaperSnowfall` cut-paper snow & golden bokeh, carried props, warm golden bloom swell, cloned narrator voice, burned-in `shorts-pop` captions) + `scripts/scene-slicer.py` (multi-surface sloped `floorCurve` maps + occluders + feathered `groundTufts` + biome lighting), `lib/rig-archetypes.js` (`RIG_ARCHETYPES`, `TEMPERAMENTS`, `BIOME_PRESETS`), `StageKit.createArticulatedCreature`/`stepArticulatedCreature` (single-canvas unified WebGL2 multi-layer skinning + hinge-crisp `ik-leg` weights + seamless thick-outline socket melting + scene color/atmosphere `blending` + Cute Paper-Cut `craft` boil/paper-rim uniforms + parent-bone rotation inheritance + volume-preserving squash-and-stretch + normal-map lighting + geodesic weights), `stepPaperCadence`, `stepOvershootSpring`, `stepExpression` (head-pinned 6-state cute faces with `jawDropMouth` & `celebrateSparkles`), `renderComicSpeedLines`, `renderComicSteamBlast` (muzzle puff + multi-lobe organic cloud + starburst badge), `renderComicCutawayBubble` (overshoot science infographic card), `createSceneLightSampler`/`sampleSceneLight`, `stepFootShadows`, `solveIK2Bone`, `createGaitSolver`/`stepArticulatedGait` (scrub-safe 4-phase ground foot-planting), `createSpringChain`/`stepSpringChain`, `createSkinnedActor`/`stepSkinnedActor`, `createLifeController`/`stepLifeController` (`recordTelemetry: false` on `-alt` dual-pose rigs), `stepLocomotion` (`gaitBones`), `turnScaleX`, `stepDualPoseActor`, `stepEyeLife`, `stepBiomeAtmosphere`, and `lib/story-agents.js` + `StageKit.createStoryAgent`/`stepStoryAgent`/`aimHeadAt`/`stepWorldProp` so **every foreground AND background entity is the protagonist of its own visible goal-driven micro-story**, plus **`MotionSkeletonClip v2`** joint-for-joint retargeting (`lib/motion-skeleton-clip.js`, `lib/bvh-mocap-importer.js`, `lib/pose-skeleton-extractor.js`, 16 curated multi-species clips in `apps/video-studio/assets/motion-clips/`, `StageKit.stepMotionClip`/`renderSkeletonOverlay` via `?debugSkeleton=1`, `vis-floating-crouch` guard, `scoreSkeletonMotionFit` MotionFit v2, shared with Blink the End `rig-25d.js` 2-segment hinged limbs; docs: `apps/video-studio/docs/motion-retargeting-pipeline.md`). Enforce with `lifeRules: { enforce: true, enforceJointArticulation: true, enforcePinLock: true, enforceSpatialGrounding: true, enforceAllCastFullMotion: true, enforceCharacterArcs: true, enforcePhysicsFluidity: true, minFluidityScore: 76, enforceCraftSoul: true }`. Do NOT use deprecated flat `stepSpriteActor` cardboard slides, `art-*` character templates, or removed loose-bbox slicers (`rig-slicer.py`, `rig-band-slicer.py`).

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
