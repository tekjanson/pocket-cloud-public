---
name: civic-voice-digest
description: >-
  Proactive "too lazy to care" civic radar using Democracy.io and Pocket Cloud's
  `civic-voice` MCP server. Captures 3–5 plain-English opinions into your local
  stance bank, ranks live campaigns and trending Congress topics, skips anything
  already handled, and queues only the items you pick.
---

# Civic Voice Digest (Too Lazy to Care Radar)

Use this skill when the user wants a low-effort weekly check-in, asks what Congress campaigns match what they care about, or says things like "handle my civic stuff" / "tell me what I should write about this week".

Backed by [`pocket-cloud-civic-voice`](https://github.com/tekjanson/pocket-cloud-civic-voice) (CLI bridge: `./scripts/clusterctl civic digest`, MCP server: `civic-voice`).

## Workflow

1. **Check status & stances (`civic_status`, `civic_stance_list`).**
   - If the user has **0 stances**, run a 60-second intake: ask for 3–5 quick opinions in plain English (e.g., healthcare costs, privacy, right to repair, AI rules, local transit) and save each with `civic_stance_add` (including a matching `topic` slug from `civic_topics` and keywords).
2. **Pull the live personalized digest (`civic_digest`).**
   - `civic_digest` fetches live Democracy.io trending topics and active campaigns, filters out anything already `prepared`, `sent`, or `skipped` in history, and scores matches against the user's stances.
3. **Present a tight 3-item shortlist.**
   - Keep it punchy and low-friction — max 3 items:
     - Number (`1`, `2`, `3`)
     - Campaign title & 1-line why it matched your stance
     - What a quick letter would ask Congress to do
   - End with: **"Reply with numbers to queue drafts (e.g. `1, 3`), or `skip`."**
4. **Only draft and prepare approved items.**
   - For each chosen number, read `civic_campaign_get`, customize lightly using `civic://voice-guide` (preserving `[bracketed]` fields), show the draft for confirmation, and call `civic_prepare_message`.
   - Remind the user that each prepared item sends a single-use 24h email link from Democracy.io where they tap **Send**.
   - For explicitly skipped items, offer to mark them skipped via `civic_history` (`status: "skipped"`) so they won't reappear next week.

## Optional Automation Tip

Tell the user they can schedule this check-in once a week using `/schedule` in Antigravity CLI — it only ever prepares a shortlist and waits for their pick, never auto-sends.
