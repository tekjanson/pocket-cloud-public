---
name: pocket-call-context-rebuild
description: >-
  Rebuild up-to-date conversational and engineering context for Pocket Call by
  aggregating Pocket Call call history, cluster AGY session history, reconciled
  worker completions, active git commits, and live cluster status. Use whenever
  the user or a Pocket Call worker asks to rebuild/refresh context, catch up on
  recent sessions, or answer "where are we at?".
---

# Pocket Call Context Rebuild

Use this skill to reconstruct a sharp, accurate briefing of recent Pocket Call
and Polly (Polly Pocket Cloud) activity without relying on stale `calls.db` rows or generic
repo scans.

## Step-by-Step Procedure

1. **Run the deterministic collector script** to pull Pocket Call SQLite state,
   `~/.cluster/agy-sessions.json`, local AGY CLI conversation summaries, active
   git repositories, and live cluster/Guardian status:
   - Script: [gather-context.js](./scripts/gather-context.js)
   - Command:
     ```bash
     node .agents/skills/pocket-call-context-rebuild/scripts/gather-context.js --hours 48 --format markdown
     ```
   - Optional flags: `--call-id <id>`, `--hours <N>`, `--json`, `--no-http`.

2. **Reconcile worker drift first**:
   - Inspect **Section 1 (Reconciled Worker Drift)**. When Pocket Call restarts or
     redeploys mid-stream, `calls.db` can leave workloads marked `running` or
     `failed` even though the underlying AGY session in `~/.cluster/agy-sessions.json`
     actually completed. Surface the true AGY completion summaries clearly.

3. **Synthesize recent Pocket Call & AGY sessions**:
   - Combine the active/recent Pocket Call turns, living spec briefs, and active
     memories (**Section 2**) with recent `pocket-call-worker` and non-Pocket-Call
     sessions (`pocket-cloud-ui`, `riddles-diary`, `even-ai`, etc. in **Section 3**)
     and substantive multi-step AGY CLI conversations (**Section 4**).

4. **Cross-check active git repos and cluster health**:
   - Summarize recent commits and any uncommitted dirty files across active
     repositories (**Section 5**), plus fleet online/offline counts, app status,
     and Guardian state (**Section 6**).
   - If deeper topology or service detail is needed, call `cluster_status` or
     `cluster_graph` from `android-cluster` MCP.

5. **Format the final response**:
   - **Pocket Call worker mode** (when invoked as a background worker expecting JSON):
     return strict JSON with **no markdown fences**:
     ```json
     {
       "spokenSummary": "2-3 crisp plain-speech sentences (no markdown, URLs, or raw IDs) leading with what we were just working on and where workers, repos, and the cluster stand.",
       "contextBriefing": "Concise Markdown briefing with sections: Recent Calls & AGY Sessions, Reconciled/Active Workers, Active Git Repos, and Cluster Health."
     }
     ```
   - **Interactive chat mode**: output the structured Markdown briefing directly.

## Validation Checklist

- Verify `gather-context.js` exited `0` and covered all six sections (explicitly
  noting any unavailable source rather than guessing).
- Never print raw tokens, `.env` secrets, or `vault.key` values.
