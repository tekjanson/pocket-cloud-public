---
name: my-voice
description: >-
  Write stories, rewrite books, draft blog posts, or generate any prose in the
  user's own natural, warm, 2-year-old-friendly voice using their portable
  My Voice Pack (~/.cluster/data/voice-pack/my-voice-pack.md) and resumable
  chapter-by-chapter book rewriter CLI.
---

# My Voice (2-Year-Old-Friendly Voice Pack & Book Rewriter)

Use this skill whenever the user asks to write something **"in my voice"**, tell a bedtime or kids' story, draft prose that sounds like them, or rewrite a chapter or entire book in their voice.

All private mined transcripts, cleaned corpora, profiles, and the portable pack live **strictly outside git** at `~/.cluster/data/voice-pack/`.

## Always-On Contract

- **100% 2-year-old friendly by default:** zero profanity, zero harsh anger, zero mean sarcasm, zero scary/violent/adult imagery. Soften rough or frightening moments into warm, cozy, curious moments.
- **Read the Voice Pack first:** Always read `~/.cluster/data/voice-pack/my-voice-pack.md` before writing in the user's voice.

## Choosing the Right Mode

- `storytime` — default for toddler/kids' stories, bedtime read-alouds, picture books (short musical sentences, tactile wonder).
- `narrative` — full book or chapter retellings preserving every plot beat, character, and fact while keeping everything gentle for a 2-year-old.
- `explainer` — warm plain-English teaching with real-world analogies and zero jargon.
- `playful` — cozy whimsy, smiling animal friends, gentle silly humor.
- `conversational` — natural spoken Pocket Call cadence.

## CLI Commands (`./scripts/clusterctl voice-pack ...`)

1. **Check status:**
   ```bash
   ./scripts/clusterctl voice-pack status
   ```
2. **Inspect voice summary & top exemplars:**
   ```bash
   ./scripts/clusterctl voice-pack inspect --mode storytime --limit 8
   ```
3. **Refresh / rebuild the Voice Pack from latest sessions:**
   ```bash
   ./scripts/clusterctl voice-pack build
   ```
4. **Rewrite a book (`.txt`, `.md`, or `.epub`) chapter-by-chapter (resumable):**
   ```bash
   ./scripts/clusterctl voice-pack rewrite path/to/book.epub --out path/to/book-my-voice.md --mode narrative
   ./scripts/clusterctl voice-pack rewrite path/to/book.txt --out path/to/book-toddler.md --mode storytime --simplify
   ```
   - Supports `--chapters 1-3`, `--max-words 1800`, `--dry-run`, `--force`, `--pack PATH`, and `--backend agy|local`.
   - Every chunk runs an automatic 2-year-old safety audit with one clean-up retry if needed.
   - The single portable file `~/.cluster/data/voice-pack/my-voice-pack.md` can also be dropped directly into any external AI chat.
