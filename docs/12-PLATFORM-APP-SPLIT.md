# Pocket Cloud Platform vs. Standalone App Repo Split Roadmap

This document tracks the planned separation of Pocket Cloud into clean **Hosting & Infrastructure**, **Standalone Applications**, and **Storage/State** layers so `pocket-cloud-public` can ship purely as a reusable cluster platform while hosted apps live in their own independent repositories.

---

## 1. Target Three-Layer Architecture

| Layer | Repository Scope | Responsibilities | Examples |
|---|---|---|---|
| **Hosting & Infrastructure** | `pocket-cloud` (`agent/`, `android-bridge/`, `controller/`, `shared/`, `scripts/`, `templates/`, `docs/`, `inventory/nodes.example.*`) | Node onboarding, Termux `runit` supervision, Android Linux runtime (`proot-distro` Ubuntu ARM64) & native Termux `agy` (`android_arm64`) provisioning, Tailscale + mDNS discovery, TLS & auth, AGY Core runtime (`/api/agy/*`), Knowledge Graph core, app lifecycle (`clusterctl apps`), singleton HA (`mosquitto`, `zigbee2mqtt`, `node-red`). | `pocket-cloud` |
| **Standalone Applications** | Individual app repos (one repo per app) | Domain UI, app-specific HTTP/WebSocket handlers, hardware/media integrations, unit/UI tests, declarative `pocket-cloud-app.json` manifest. | `pocket-cloud-disc-caster`, `pocket-cloud-media-caster`, `pocket-cloud-game-caster`, `pocket-cloud-cad-studio`, `pocket-cloud-home-hub`, `pocket-cloud-sound-caster`, `pocket-cloud-vision-lab`, `pocket-cloud-esp-flasher`, `pocket-cloud-mqtt-profiler`, `pocket-cloud-knowledge-graph`, `pocket-cloud-paper-caster`, `Waymark` |
| **Storage & Site Config** | Runtime local directories & user-owned overlays (git-ignored) | Machine inventory, secrets (`~/.cluster/cluster.env`), site config (`~/.cluster/site-config.json`), floorplans, SQLite/JSON app state (`$POCKET_CLOUD_DATA_DIR`), encrypted backups. | `~/.cluster/`, `inventory/nodes.json`, `inventory/apps.local.json`, Waymark Google Sheets |

---

## 2. Required Abstraction Contracts

To allow each app to run cleanly from its own git repository without relative `../../shared/*` monorepo paths or hardcoded Pocket Cloud internals:

1. **Packaged Platform SDK (`@pocket-cloud/sdk`)**
   - Extract `shared/{app-kit,ui-kit,event-bus,media-core,vault}` into an installable/resolvable SDK package (`@pocket-cloud/sdk`) resolved via `POCKET_CLOUD_SDK_DIR` (cluster deploy injection) or standard npm/local link, replacing copy-synced `lib/shared-loader.js`.
2. **Externalized AGY Core Contract (`/api/agy/*`)**
   - Standardize the HTTP + SSE protocol exposed by Pocket Cloud Host Agents (`POST /api/agy/chat`, `GET /api/agy/stream/:runId`, bearer auth via `CLUSTER_TOKEN`).
   - Remove hardcoded workspace names (such as `workspace: "android-server-cluster-setup"` in `cad-studio/lib/agy-bridge.js`) in favor of `req.workspace || process.env.POCKET_CLOUD_AGY_WORKSPACE` and explicit project-dir scoping so `cad-studio` and future apps use Pocket Cloud's AGY Core from any standalone checkout.
   - Make `@pocket-cloud/sdk/agy` **location-transparent from Day 1**: remote `agy` workers interact with apps such as `cad-studio` over reachable HTTP API / MCP endpoints (`<APP>_PUBLIC_URL` plus project source/circuit/build/preview endpoints, keeping local-disk edits as an optional fast-path only when co-located), support optional `agyHost` / `executionTier` (`fast | portable | auto`) routing, and discover native Termux `agy` (`android_arm64`, symlinked into `~/bin/agy` or `$PREFIX/bin/agy` so `cluster-agent`'s `PATH` sees it) alongside workstation `agy` nodes.
3. **Declarative App Manifest (`pocket-cloud-app.json`)**
   - Each standalone app repository ships a root `pocket-cloud-app.json` declaring `name`, `displayName`, `port`, `basePath`, `healthPath`, `requiredCapabilities`, `optionalCapabilities`, `minRamMb`, `executionTiers` (`fast` preferring workstation/server nodes vs. `portable` preferring `arm64` Android nodes with `proot-ubuntu`), `requiredSharedLibs`, and default env schema.
   - `controller/` reads installed manifests dynamically and merges `inventory/apps.local.json` overrides instead of requiring core `apps/catalog.json` edits.
   - Extend `clusterctl apps` with `install <git-url|path>` and external repo update/deploy workflows (building on how `Waymark` is already deployed from `../Waymark`).
4. **Storage & Site-Config Contract**
   - Replace app-specific hardcoded paths under `~/.cluster/<app>` with `$POCKET_CLOUD_DATA_DIR/<app>` (or `<APP>_DATA_DIR`), falling back to `~/.cluster/<app>` only when running inside a live cluster node.
   - Enforce an **identical-path bind-mount invariant** for Android `proot-distro` runtimes: Termux `$HOME` is already bind-mounted identically, and any `$POCKET_CLOUD_DATA_DIR` outside `$HOME` is bind-mounted at the exact same absolute path so Termux Node and `proot` toolchains share state with zero path translation.
   - Keep zero personal/site defaults in app code: all node IDs, room maps, endpoints, and hardware hints read dynamically via `loadSiteConfig()` (`POCKET_CLOUD_SITE_CONFIG`).
5. **OS-Agnostic Toolchain Runner & Compute-Offload Contract**
   - Heavy native toolchains (`build123d`/OpenCASCADE, headless OrcaSlicer) are invoked through configurable command wrappers (`CAD_PYTHON_CMD`, `ORCA_CMD`) and optional remote-offload URLs (`CAD_BUILD_REMOTE_URL`, `CAD_SLICER_REMOTE_URL`, `CAD_BUILD_MODE=local|remote|auto`) rather than hardcoded paths or `isTermux`/`proot` branching inside app code.
   - Platform infrastructure owns Android provisioning (`scripts/setup-android-agy.sh`, `scripts/setup-android-cad-runtime.sh`) and injects wrapper commands via `inventory/apps.local.json` / `node.env`.

---

## 3. Phased Migration Checklist

- [x] **Phase A — Privacy Sanitization & Site-Config Abstraction:** Abstract personal hostnames, IPs, credentials, and home layouts into `~/.cluster/site-config.json` and `inventory/apps.local.json`; add fail-closed `scripts/privacy-audit.js` and `scripts/export-public.sh` (with `--profile full|platform|app:<name>`).
- [ ] **Phase B — Platform SDK, AGY Client, Dual-Mode Runtime & App Manifest Support:** Publish/package `@pocket-cloud/sdk`, extract location-transparent `@pocket-cloud/sdk/agy` (HTTP/MCP project access + `executionTier` routing), parameterize `cad-studio` workspace routing plus `CAD_PYTHON_CMD`/`ORCA_CMD` + optional remote-offload hooks, teach `clusterctl apps` to read `pocket-cloud-app.json` (`requiredCapabilities`, `optionalCapabilities`, `minRamMb`, `executionTiers`), and add platform Android provisioning (`scripts/setup-android-agy.sh`, `scripts/setup-android-cad-runtime.sh`).
- [ ] **Phase C — Pilot App Extractions:** Split `cad-studio` (including decoupled AGY bridge tests) and `disc-caster` into standalone git repositories; verify standalone `npm test` + dual-tier `clusterctl apps deploy` end-to-end across both a `fast` workstation (`workstation-1`) and a `portable` `arm64` Android node (`node-android-1`).
- [ ] **Phase D — Full App Catalog Extraction & Platform-Only Public Bursts:** Extract the remaining hosted apps (`media-caster`, `game-caster`, `home-hub`, `sound-caster`, `vision-lab`, `esp-flasher`, `mqtt-profiler`, `knowledge-graph`, `paper-caster`) into standalone repos and switch `pocket-cloud-public` bursts to `--profile platform`.

---

## 4. Dual-Mode Compute Tiers: Fast Workstation + Portable Android

Live spike testing confirmed both `agy` and the full `cad-studio` stack run cleanly on `arm64` Android nodes (`>= 4 GB` RAM) without giving up `x86_64` workstation speed when maximum throughput is desired:

- **Native Termux `agy` (`android_arm64`):** Official Google CLI installer detects Android/Termux and installs a first-party Bionic `android_arm64` binary directly in Termux without `proot` (`~/bin/agy` symlink ensures `cluster-agent` auto-discovery).
- **`build123d` + OpenCASCADE (`proot-distro` Ubuntu `aarch64`):** `conda-forge` (`mamba`) ships native `linux-aarch64` `build123d` and `ocp` packages (~1.8–2.7× workstation wall time, ~500–725 MB peak RSS RAM across parametric CAD and 24-check DFM builds).
- **Headless OrcaSlicer (`Ubuntu2404_aarch64` AppImage):** Extracted via `--appimage-extract` (no FUSE required in `proot`) + `xvfb` produces valid `.gcode.3mf` plates (~1.4× workstation wall time, ~381 MB peak RSS RAM).
- **Footprint & Node Sizing:** ~5 GB storage on target Android nodes (`>= 4 GB` RAM); `workstation-1` remains the `fast` tier while `node-android-1` provides an always-on `portable` / On-The-Go tier.

Example `pocket-cloud-app.json` tier metadata for `cad-studio`:

```json
{
  "name": "cad-studio",
  "port": 3500,
  "basePath": "/cad-studio",
  "healthPath": "/cad-studio/api/health",
  "requiredCapabilities": ["cad-python"],
  "optionalCapabilities": ["orcaslicer", "agy"],
  "minRamMb": 4096,
  "executionTiers": {
    "fast": { "preferRoles": ["workstation", "server"] },
    "portable": { "preferPlatforms": ["android"], "requires": ["proot-ubuntu"] }
  }
}
```
