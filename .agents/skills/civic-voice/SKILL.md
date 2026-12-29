---
name: civic-voice
description: >-
  Turn casual opinions, rants, or Pocket Call voice notes into real letters to
  your U.S. representative and senators via Democracy.io. Uses the standalone
  pocket-cloud-civic-voice MCP server (`civic-voice`), checks your local profile
  and Pocket Cloud My Voice Pack, validates drafts, and queues a human-confirmed
  24h email link without ever auto-sending.
---

# Civic Voice (Pocket Cloud → Democracy.io)

Use this skill whenever the user wants to tell Congress something, rant about a policy issue, join a Democracy.io campaign, or turn a casual spoken Pocket Call / AGY opinion into a real constituent message.

Backed by the public standalone repo [`pocket-cloud-civic-voice`](https://github.com/tekjanson/pocket-cloud-civic-voice) (CLI bridge: `./scripts/clusterctl civic ...`, MCP server: `civic-voice`).

## Hard Rules (Privacy & Democracy.io Terms of Use)

1. **Never invent or guess personal info.** Always ask the user for their real `first_name`, `last_name`, `email`, `street`, and `zip` (optional: `city`, `state`, `phone`, `prefix`).
2. **Never automate clicking Send or bypassing verification.** Democracy.io strictly requires human confirmation: `civic_prepare_message` emails a single-use 24-hour review link, and the message is only delivered after the user opens it and presses **Send**.
3. **Never put PII into git.** All personal info, stances, and history live strictly outside git in `~/.civic-voice/` (mode `0600`).
4. **No duplicate greetings or signatures.** Democracy.io adds each office's greeting (`"Dear Senator ..."`) and signs with the constituent's name, city, and state automatically.
5. **Preserve `[bracketed]` office fields verbatim** when customizing a campaign letter.

## Standard Workflow

1. **Check setup (`civic_status` or `./scripts/clusterctl civic status`).**
   - If the profile is incomplete, ask for their real name, email, and US home address, save via `civic_profile_set`, and verify reps with `civic_legislators`.
2. **Read voice guide (`civic://voice-guide`).**
   - Automatically picks up `~/.civic-voice/voice.md` or falls back to Pocket Cloud's `~/.cluster/data/voice-pack/my-voice-pack.md` so drafts sound like the user — never generic form-letter fluff.
3. **Draft in the user's own voice.**
   - Turn even a one-sentence rant ("I'm annoyed about junk fees") into a tight, specific, respectful 2–4 paragraph letter centered on the user's real stake.
   - Omit `"Dear Senator..."` and `"Sincerely, ..."` (`civic_prepare_message` strips them with a warning if present).
   - If joining a campaign (`civic_campaign_get`), either pass an empty `message` to send as written, or add the user's story while preserving every `[bracketed]` field.
4. **Quick human review before queuing.**
   - Show the exact subject, body, and recipient offices (2 senators + 1 rep, or chosen subset).
   - Wait for a quick confirmation ("looks good", "queue it", "send link").
5. **Prepare via `civic_prepare_message`.**
   - Optionally check `dry_run: true` first.
   - Once `prepared: true`, remind the user clearly:
     - Nothing has been sent yet.
     - Check email for the **single-use 24-hour Democracy.io link**.
     - Open it, skim once, and press **Send**.
6. **Optional follow-up.**
   - Offer to save their opinion as a stance (`civic_stance_add`) so `civic-voice-digest` watches for matching campaigns automatically.

## CLI Bridge

```bash
./scripts/clusterctl civic status
./scripts/clusterctl civic init
./scripts/clusterctl civic reps
./scripts/clusterctl civic topics
./scripts/clusterctl civic campaigns --limit 5
./scripts/clusterctl civic digest
./scripts/clusterctl civic history
```
