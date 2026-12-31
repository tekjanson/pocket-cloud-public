# Live Desktop Browser Automation Runbook (Desktop Workstation)

Pocket Call background engineering workers can drive visible tabs in the user's live desktop browser (Brave on the desktop workstation), fill logins from the air-gapped Waymark Vault / LastPass CLI without exposing plaintext passwords, and pause cleanly whenever a CAPTCHA, anti-bot challenge, 2FA prompt, or passkey check requires a human click.

## Architecture

```text
Pocket Call voice / UI (Polly)
   │  proposeWorkload / resumeWorkload ("I'm Done — Resume")
   ▼
AGY Background Worker (desktop workstation)
   ├── chrome-devtools MCP  ──► visible Brave tabs (navigate, snapshot, click, fill)
   └── clusterctl browser   ──► direct Node WebSocket CDP (DevToolsActivePort)
          ├── shared/vault  ──► Waymark Vault + LastPass CLI (air-gapped, in-process)
          └── Pocket Call   ──► POST /api/workloads/:id/human-pause
                                GET  /api/workloads/:id/human-pause
                                POST /api/workloads/:id/human-resume
                                (triggers voice prompt, Even G2 toast, APNs push alert)
```

- **Why `DevToolsActivePort` first?** Brave's `chrome://inspect/#remote-debugging` writes `~/.config/BraveSoftware/Brave-Browser/DevToolsActivePort` (port + `/devtools/browser/...` WebSocket path) while returning an empty HTTP `/json/version`. `controller/lib/desktop-browser.js` reads `DevToolsActivePort` first and falls back to `http://127.0.0.1:<port>/json/version`.
- **Zero new dependencies:** Uses Node 22 built-in `WebSocket` and `fetch`, plus `shared/vault` and `shared/app-kit`.

## One-Time Prerequisites (Desktop Workstation)

1. **Enable Brave Remote Debugging:** Open Brave → `chrome://inspect/#remote-debugging` and ensure remote debugging is enabled (creates `~/.config/BraveSoftware/Brave-Browser/DevToolsActivePort`).
2. **Register MCP Tools & Validate Skills:**
   ```bash
   ./scripts/install-agy-tools.sh
   ```
   This preserves existing MCP servers and registers `chrome-devtools` (`npx -y chrome-devtools-mcp@latest --autoConnect --userDataDir ~/.config/BraveSoftware/Brave-Browser`) in `~/.gemini/config/mcp_config.json` if not already present.
3. **Vault / LastPass Credentials:**
   - Check Vault status (metadata only, zero plaintext secrets):
     ```bash
     ./scripts/clusterctl secrets status
     ```
   - Optional LastPass fallback:
     ```bash
     lpass login <your-email>
     ./scripts/clusterctl secrets lastpass enable
     ```

## Canonical CLI Reference

| Action | Command |
|---|---|
| Preflight status (CDP, tabs, MCP, Playwright, Vault metadata) | `./scripts/clusterctl browser status [--json]` |
| List open visible tabs | `./scripts/clusterctl browser tabs [--json]` |
| Open a new tab | `./scripts/clusterctl browser open <url> [--focus] [--json]` |
| Read-only gate + form inspection (never reads `.value`) | `./scripts/clusterctl browser inspect [--tab <id\|url\|title>] [--json]` |
| Air-gapped Vault/LastPass form fill | `./scripts/clusterctl browser fill-vault --site <query> [--source auto\|waymark\|lastpass] [--tab <q>] [--url <url>] [--username-selector <css>] [--password-selector <css>] [--submit] [--json]` |
| Pause workload for human CAPTCHA/2FA click | `./scripts/clusterctl browser pause-for-human --reason "..." [--workload-id <wl_id>] [--gate captcha\|2fa\|bot_check\|passkey\|login\|approval] [--tab <q>] [--wait] [--timeout-sec 300] [--json]` |
| Resume a paused workload | `./scripts/clusterctl browser resume <wl_id> [--note "..."] [--json]` |

## Security & CAPTCHA Policy

- **Never bypass CAPTCHAs or 2FA:** Workers must never solve, click through, wait out, script around, or automate reCAPTCHA, hCaptcha, Cloudflare Turnstile, Altcha, Arkose, DataDome, 2FA/TOTP codes, or passkey prompts.
- **Air-gapped secret handling:**
  - `fill-vault` resolves credentials inside Node (`shared/vault`) and sets input values via CDP `Runtime.callFunctionOn` arguments using the native `HTMLInputElement.prototype.value` setter (dispatching `input` and `change` events).
  - Plaintext passwords are never interpolated into JS source code, logged, returned in JSON output, or sent to LLM context.
  - Errors are passed through `shared/vault`'s `redactSecrets`.

## Human Handoff Workflow

1. Worker runs `fill-vault` (or `inspect`).
2. If a `captcha`, `bot_check`, `2fa`, or `passkey` gate is detected before or after submit, `fill-vault` returns `pausedForHuman: true` without touching the gate.
3. Worker runs `clusterctl browser pause-for-human --workload-id <id> --gate <type> --reason "..." --wait`.
4. Pocket Call marks `workload.humanPause.active = true` and emits `workload_needs_input`:
   - Announces on the live Pocket Call.
   - Pushes an Even G2 HUD toast.
   - Sends a priority-4 APNs push to Pocket Cloud iOS when offline.
   - Displays **"Needs you: <gateType>"** and an **"I'm Done — Resume"** button on the worker card.
5. User finishes the click/code in Brave and either taps **"I'm Done — Resume"** or says *"I'm done with the captcha"* (Polly emits `resumeWorkload` in `<<<META>>>`).
6. `pause-for-human --wait` detects either Pocket Call `paused: false` or the gate clearing with a URL change and exits `0` so the worker continues cleanly.

## Troubleshooting

- **`connected: false` / No CDP endpoint found:** Confirm Brave is running and `DevToolsActivePort` exists in `~/.config/BraveSoftware/Brave-Browser/`. Toggle remote debugging on at `chrome://inspect/#remote-debugging`.
- **`chrome-devtools` MCP missing:** Run `./scripts/install-agy-tools.sh` and restart AGY.
- **`fill-vault` says no matching entry:** Run `./scripts/clusterctl secrets list` to check site/serviceId names, or pass `--source lastpass` after running `lpass login`.
- **Timeout waiting for human:** Re-run `pause-for-human --wait` once the user is back at the keyboard, or trigger `./scripts/clusterctl browser resume <workloadId>` manually.
