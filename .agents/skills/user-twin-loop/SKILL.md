---
name: user-twin-loop
description: >-
  Review historical AGY/Pocket Cloud/Pocket Call/Riddle's Diary sessions,
  distill the user's behavioral playbook, predict user pushback on draft
  responses, evaluate chronological hold-out accuracy, and manage automated
  PreInvocation and Stop loop hooks.
---

# User Twin Loop (First-Try Prediction & Automation)

Use this skill whenever the user asks to review historical sessions, tune first-try prediction accuracy, simulate how they would react to a draft response, or switch the automated Antigravity loop between `active`, `shadow`, and `off`.

All mined session data, SQLite corpus (`corpus.db`), embeddings, playbooks, eval reports, and live calibration logs live strictly outside git at `~/.cluster/data/user-twin/`.

## Core CLI Commands (`./scripts/clusterctl twin ...` or `node scripts/user-twin.js ...`)

1. **Inspect status & live calibration**:
   ```bash
   ./scripts/clusterctl twin status
   ./scripts/clusterctl twin calibration
   ```
2. **Re-mine all sessions & update local Ollama embeddings**:
   ```bash
   ./scripts/clusterctl twin sync
   ```
3. **Regenerate session review & behavioral playbook**:
   ```bash
   ./scripts/clusterctl twin review
   ./scripts/clusterctl twin playbook
   ```
4. **Simulate / predict user reaction to a draft**:
   ```bash
   ./scripts/clusterctl twin predict --request "..." --draft "..." --backend local
   ```
5. **Run chronological hold-out evaluation**:
   ```bash
   ./scripts/clusterctl twin eval --backend heuristic --limit 40
   ./scripts/clusterctl twin eval --backend local --limit 30
   ```
6. **Switch loop mode (`active`, `shadow`, or `off`)**:
   - `active`: `PreInvocation` injects `<user-twin-brief>` on turn 1, and `Stop` triggers at most 1 automatic revision (`continuationActive` guard) when pushback is predicted above `minConfidence`.
   - `shadow`: `PreInvocation` injects guidance and `Stop` logs predictions for online calibration without blocking/revising.
   - `off`: disables injection and `Stop` checks while still keeping historical data intact.
   ```bash
   ./scripts/clusterctl twin mode active --min-confidence 0.78
   ./scripts/clusterctl twin mode shadow
   ./scripts/clusterctl twin mode off
   ```
7. **Install or remove Antigravity hooks (`~/.gemini/config/hooks.json`)**:
   ```bash
   ./scripts/clusterctl twin install-hooks
   ./scripts/clusterctl twin install-hooks --uninstall
   ```
8. **Export ChatML dataset for optional QLoRA fine-tuning**:
   ```bash
   ./scripts/clusterctl twin export-lora
   ```
