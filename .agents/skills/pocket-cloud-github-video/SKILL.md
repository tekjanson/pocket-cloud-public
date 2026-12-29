---
name: pocket-cloud-github-video
description: Turn any GitHub repository, release diff, commit range, or multi-repo watchlist into an animated YouTube explainer, video changelog, hands-on tool coaching walkthrough, or learning digest using Pocket Cloud Video Studio. Use whenever the user shares a GitHub repo/URL to learn what a tool does, catch up on an update/release changelog in video form, coach through setup/workflows, or batch-digest multiple projects.
---

# Pocket Cloud GitHub-to-Video Pipeline

Turn any public GitHub repository (`owner/repo`, `https://github.com/owner/repo`, `/releases/tag/<tag>`, or `/compare/<a>...<b>`) into a crisp, genuinely animated YouTube video or Short via **Pocket Cloud Video Studio** (`http://pocket-cloud.local:8080/video-studio/`, `apps/video-studio`, port `4700`).

> Also follow [pocket-cloud-video](../pocket-cloud-video/SKILL.md) for all voice cloning (`voiceLock`), strict DSP/ASR auditing (`--strict --min-score 80`), and YouTube packaging (`packaging --strict`) rules.

---

## 1. Choose the Right Video Mode

| Mode | Best For | `16:9` Long-Form Arc (`180–360s`, 8–12 scenes) | `9:16` Shorts Arc (`35–55s`, 4–6 scenes) |
|---|---|---|---|
| `overview` | Explaining what a project is, what problem it solves, and how it's structured | Result-First Hook (`<=15s`) → Problem Solved → Architecture & Repo Map → How It Works Under the Hood → Quickstart & Real Usage → Tradeoffs & Who It's For → Repo CTA Outro | Result Hook (`<=5s`) → Problem → How It Works → Quickstart → Repo CTA |
| `changelog` | Rapidly consuming new releases, commit diffs, breaking changes, and bugfixes as a video changelog | Headline Change Hook → Update By The Numbers (`commits`, `files`, `+ / -`) → Top Features (animated diff) → Fixes & Internals → Breaking Changes & Upgrade Path → Repo CTA Outro | Headline Change → By The Numbers → Top Diff → Upgrade Gotcha → Repo CTA |
| `coach` | Hands-on coaching so you can actually install, configure, and drive a new tool | Outcome Hook ("what you'll master") → Mental Model → Setup & First Run → Core Workflow & Key Commands → Power Moves & Common Gotchas → Next Steps & Repo CTA | Outcome Hook → Mental Model → First Command → Power Move → Repo CTA |
| `digest` | Rapidly learning 2–8 GitHub projects or catching up on a watched list in one video | Theme Hook → 1 Animated Chapter per Repo (what it is + latest update + why it matters) → Rapid Comparison Cheat Sheet → Links & Repo CTA | Theme Hook → Rapid Repo Hits → Takeaway & Links CTA |

---

## 2. Launch via CLI, MCP, or Video Studio UI

- **Web UI:** Open `http://pocket-cloud.local:8080/video-studio/` and click **📦 GitHub Video** in the top bar to paste one or more repos, pick a mode (`overview` / `changelog` / `coach` / `digest`), preview README + releases + diff stats, manage your Watchlist, and launch rendering.
- **CLI:**
  ```bash
  # Inspect a repository first (zero side effects)
  ./scripts/clusterctl video github inspect owner/repo --mode changelog

  # Generate a video changelog comparing two tags
  ./scripts/clusterctl video github run owner/repo --mode changelog --from v1.4.0 --to v1.5.0 --formats 16:9

  # Generate a hands-on coaching video with a specific learning goal
  ./scripts/clusterctl video github run owner/repo --mode coach --focus "plugin architecture and CLI flags" --formats 16:9

  # Multi-repo digest across several projects
  ./scripts/clusterctl video github run --repos owner/a,owner/b,owner/c --mode digest --formats 16:9

  # Track repos for future video changelogs
  ./scripts/clusterctl video github watch add owner/repo --mode changelog
  ./scripts/clusterctl video github watch check
  ```
- **MCP (`cluster_video`):** `github_inspect`, `github_run`, `github_config`, `github_watch_add`, `github_watch_remove`, `github_watch_check`.

---

## 3. Show-Don't-Tell Animated GitHub Visuals

Never produce passive `parallax-art` slideshows or floating "magic-dust" particle backdrops. Use custom deterministic 30fps `htmlSrc` stages (`assets/sceneN.html`) powered by `/vendor/stage-kit.js` — see [references/github-stage-patterns.md](./references/github-stage-patterns.md):

1. **Repo Identity & Stats:** `StageKit.repoCardHtml({ slug, description, stars, forks, language, tag, license })` + `StageKit.stepRepoCard(el, prog, 0.06, 0.65)` (animated card entrance + counting stars/forks + release pill).
2. **Code & Changelog Diffs:** `StageKit.diffViewerHtml({ filename, lines, additions, deletions })` + `StageKit.stepDiffViewer(el, prog, 0.08, 0.85)` (line-by-line `+` / `-` code diff reveal with active line highlight).
3. **Release History & Commit Milestones:** `StageKit.releaseTimelineHtml({ items })` + `StageKit.stepReleaseTimeline(el, prog, 0.08, 0.86)` (progressive rail fill + glowing milestone nodes).
4. **Closing CTA Banner:** `StageKit.outroStripHtml()` + `StageKit.stepOutroStrip(el, prog, 0.45, 0.72)` showing the featured repository URL and handle cleanly on screen.

---

## 4. Honesty, Pronunciation & Quality Gates

- **Honest Upstream Attribution:** Always credit the real repository owners/maintainers in narration and description; never imply someone else's open-source project is your own build.
- **Closing-Loop Consistency:** `github-pipeline.js` sets `meta.repoUrl` to the inspected repo (`https://github.com/<owner>/<repo>`) on single-repo projects (and attaches all repo URLs to `meta.links`). Say the featured `github.com/<owner>/<repo>` out loud in the closing scene and show it via `StageKit.outroStripHtml()` so `cta-github-spoken` and `cta-github-shown` pass cleanly.
- **Pronunciation Map:** Push `inspection.pronunciationHints` (e.g. `CLI` → `C L I`, `SQLite` → `S Q Lite`, `WASM` → `wah-zum`, `kubectl` → `kube-control`) plus the repo name's spoken form via `PUT /api/pronunciation` before rendering.
- **Safe Publishing Default:** `githubPipeline` defaults to `privacyStatus: "unlisted"`, `allowPublic: false`, `autoPublish: false` so you can watch and review every generated explainer/changelog before making it public.
- **Verification Gate:** Run `./scripts/clusterctl video audit <projectId> --strict --min-score 80` and `./scripts/clusterctl video packaging <projectId> --strict`, and inspect `builds/v1/contact-sheet.png` + `builds/v1/thumbnail.png` via `read_file`.
