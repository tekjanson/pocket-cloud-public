# Pocket Cloud — Code & App Pattern Laws

> **Purpose:** Enforce one consistent, zero-dependency, self-contained architecture across all Pocket Cloud hosted apps, shared libraries, and cluster tooling.

---

## 1. Canonical App Layout

Every native Pocket Cloud app under `apps/<name>/` MUST follow this exact layout:

```text
apps/<name>/
  package.json          # "private": true, "dependencies": {} (or omitted), valid "scripts.test"
  server.js             # Exports { create<Name>App }, require.main === module guard
  lib/
    shared-loader.js    # Canonical shared-loader (identical SHA-256 across all apps)
  public/
    index.html          # Links ./shared-ui/tokens.css + ./styles.css; loads ./shared-ui/dom.js (or dom.mjs) + ./app.js
    styles.css          # App-specific styles + --pc-accent override (zero <style> blocks in HTML)
    app.js              # App client logic (zero inline logic <script> blocks in HTML)
  test/
    verify.test.js      # Isolated test suite runnable via `npm test` and `scripts/run-tests.js`
```

---

## 2. Backend Laws (`shared/app-kit`)

1. **Zero npm dependencies** in `apps/*`, `shared/*`, and `controller/` — pure Node.js stdlib only.
2. **Use `shared/app-kit`** via `loadShared("app-kit")` for:
   - `sendJson()` (includes `X-Content-Type-Options: nosniff`, `Referrer-Policy`, optional gzip)
   - `readBody()` / `readJsonBody()`
   - `normalizeBasePath()` / `stripBasePath()`
   - `serveStaticFile()` / `serveSharedUiAsset()` / `createStaticHandler()` (serves `/shared-ui/*` with ETag/304 & gzip)
   - `ensureSelfSignedCert()` (for apps exposing an HTTPS port)
3. **Never copy-paste `tls-cert.js` or `shared-loader.js` logic** — delegate to `app-kit` and keep `lib/shared-loader.js` byte-for-byte identical across every app.
4. **Catalog Parity**: Every native app MUST be registered in `apps/catalog.json` with `sharedLibs` including `"app-kit"` and `"ui-kit"`, and `package.json` `version` matching `catalog.json`.

---

## 3. Frontend & Design Laws (`shared/ui-kit`)

1. **No inline `style=`, no inline `<style>`, and no inline logic `<script>`** in HTML files (`apps/*/public/*.html` and `agent/public/index.html`; only `type="importmap"` or `type="application/json"` script tags may be inline, plus `disc-caster/public/player.html` `__BASE_PATH__` bootstrap).
2. **Accessible, unambiguous DOM:** Every HTML document has a single `<h1>`, every `<button>` specifies `type="button|submit|reset"`, and every `<input>`/`<select>`/`<textarea>` has an explicit `aria-label`, `<label for=...>`, or wrapper `<label>`.
3. **Every app links `./shared-ui/tokens.css`** before `./styles.css`, inheriting the canonical `#050811` dark glassmorphic token palette (`--pc-bg`, `--pc-surface`, `--pc-border`, `--pc-text`, `--pc-muted`, `--pc-accent`).
4. **Escape all dynamic text** inserted into HTML using `esc()` / `PocketUI.esc()` from `./shared-ui/dom.js` (or `./shared-ui/dom.mjs` in ES modules), or construct DOM safely via `PocketUI.el()`. Route clipboard copies through `copyTextToClipboard()` / `PocketUI.copyTextToClipboard()` (no bare `navigator.clipboard.writeText()`).
5. **Control Plane Web UI (`agent/public/`)** uses the same separated `agent/public/{index.html,styles.css,app.js}` layout served via `/agent-ui/*`.

---

## 4. Verification & Repo Hygiene

- Run `make test` (or `node scripts/run-tests.js`) to execute all test suites across `shared/`, `controller/`, and `apps/`.
- Run `make audit` (or `node scripts/audit-repo.js`) before committing; this includes `scripts/interaction-audit.js` and is enforced automatically by `.githooks/pre-commit`.
- Run `make gates` (`./scripts/clusterctl audit --gates`) to run all 4 strict external gates (`cbg`, `dbg`, `drift`, `sbg`).
- Run `make smoke` (`./scripts/clusterctl smoke` / `node scripts/ui-smoke.mjs`) to verify all 9 native apps in headless Chromium across desktop & mobile viewports.
- Core governed modules (`shared/`, `controller/`, `agent/`) carry `.synthetic` workflow specs checked by `drift-manifest.json`.
- Use `node scripts/scaffold-app.js <name> --port <PORT>` when creating any new app.
- **Waymark-First Template Reuse:** Before building custom operational checklists, trackers, workbenches, guides, or credential vaults, inspect native Waymark templates (`checklist`, `tracker`, `guide`, `marketing`, `passwords`, `social`, `blog`, `kanban`, `linker`) and reuse native Waymark sheets instead of duplicating UI/state in bespoke apps.
- Never leave stray `.log` files, `TODO`/`FIXME` spam, placeholder comments, or git conflict markers in the repository.
