---
name: pocket-cloud-browser
description: Drive live headed desktop browser tabs on the desktop workstation for Pocket Call workers using the chrome-devtools MCP server and clusterctl browser. Handles air-gapped Waymark Vault/LastPass form filling without leaking secrets, read-only CAPTCHA/2FA gate detection, and clean human pause/resume without ever bypassing CAPTCHAs.
---

# Pocket Cloud Live Desktop Browser Automation

Use this workflow whenever a Pocket Call worker needs to open, inspect, fill, or drive visible tabs in the user's live desktop browser (Brave on the desktop workstation).

## Safety Rules (Non-Negotiable)

1. **Never bypass, solve, click through, or wait out CAPTCHAs, anti-bot challenges, or 2FA gates.** Detect them read-only and pause cleanly so the human completes them in the visible browser window.
2. **Never print, log, echo, or return plaintext passwords.** Always resolve Waymark Vault or LastPass credentials inside `./scripts/clusterctl browser fill-vault` so secrets stay air-gapped in Node and pass only as CDP `Runtime.callFunctionOn` arguments.
3. **Do not close or mutate unrelated user tabs.** Reuse the matching tab or open a dedicated new tab with `chrome-devtools:new_page` or `./scripts/clusterctl browser open <url>`.

## Workflow

1. **Preflight:** Verify live CDP connectivity, `chrome-devtools` MCP registration, and Vault/LastPass metadata:
   ```bash
   ./scripts/clusterctl browser status --json
   ```
   If `connected` is `false`, ask the user to open Brave and enable remote debugging at `chrome://inspect/#remote-debugging`.

2. **List / Open / Navigate Tabs:** Use `chrome-devtools` MCP tools (`list_pages`, `new_page`, `select_page`, `navigate_page`, `take_snapshot`, `click`, `fill`) or CLI helpers:
   ```bash
   ./scripts/clusterctl browser tabs --json
   ./scripts/clusterctl browser open "https://example.com/login" --focus
   ```

3. **Inspect Read-Only for Human Gates Before Filling:**
   ```bash
   ./scripts/clusterctl browser inspect --tab "example.com" --json
   ```
   If `gate.detected` is `true` (`captcha`, `bot_check`, `2fa`, or `passkey`), skip filling/clicking and jump to step 5.

4. **Fill Credentials From Waymark Vault or LastPass (Zero-Secret-Leak):**
   ```bash
   ./scripts/clusterctl browser fill-vault --site "<site-or-serviceId>" --source auto --tab "<match>" [--submit] --json
   ```
   `fill-vault` automatically:
   - Checks the tab for CAPTCHA/2FA gates before touching any field.
   - Resolves credentials via `shared/vault` (Waymark Vault + optional LastPass CLI fallback).
   - Sets inputs via `Runtime.callFunctionOn` using the native `HTMLInputElement.prototype.value` setter + `input`/`change` events.
   - Re-inspects the tab after `--submit` and reports `pausedForHuman: true` if a post-submit gate appeared.

5. **Pause Cleanly for Human Verification:**
   ```bash
   ./scripts/clusterctl browser pause-for-human \
     --workload-id "<wl_...>" \
     --gate captcha \
     --tab "<match>" \
     --reason "Please complete the verification check in Brave." \
     --wait \
     --timeout-sec 300 \
     --json
   ```
   This emits Pocket Call's `workload_needs_input` alert (voice announcement, Even G2 HUD toast, priority-4 APNs push to Pocket Cloud iOS, and an **"I'm Done — Resume"** button in Pocket Call UI) and waits cleanly until the user confirms done or the gate clears and the URL advances.

6. **Manual Resume (if needed):**
   ```bash
   ./scripts/clusterctl browser resume "<wl_...>" --note "User completed verification"
   ```

## Full Runbook

See `docs/live-desktop-browser-automation.md` for prerequisites, troubleshooting, and architecture details.
