# Storyboard Schema, Voice Markup & Consistency Remediation

## 1. Top-Level `storyboard.json` Structure

- `version`: `1`
- `title`: Video title (`<= 100` chars recommended for YouTube)
- `format`: `"16:9"` (1280×720 draft / 1920×1080 final) or `"9:16"` (720×1280 / 1080×1920)
- `fps`: `30`
- `styleLock`:
  - `theme`: `"dark-studio"` (or consistent studio family)
  - `visualFamily`: `"layered-2d-sprites"` (default — Nano Banana painted background plates + `#00FF00` chroma-keyed RGBA character/prop sprites composited at 30fps via `StageKit`)
  - `allowedVisualTypes`: subset used together smoothly, e.g. `["motion-html", "app-stage"]` or `["motion-html", "app-stage", "scene-3d"]` (avoid passive-only `parallax-art` slideshows and hand-coded SVG character cartoons)
  - `accent` / `secondaryAccent`: hex palette tokens (default `"#f59e0b"`, `"#38bdf8"`)
  - `artStylePrompt`: shared visual art-direction prompt used for hero still, background plates, and chroma-keyed sprites
- `voiceLock`:
  - `enforce`: `true`
  - `anchorSeed`: fixed integer (e.g. `42`) shared across scenes so vocal resonance stays locked
  - `maxExagDelta`: `0.25`
  - `maxSpeedDelta`: `0.06`
  - `maxF0DriftSt`: `2.5` (maximum allowed semitone pitch drift across adjacent/intra-scene chunks)
  - `maxLoudnessDriftDb`: `2.8`
  - `maxEmotionChangesPerScene`: `2`
  - `allowPitchShift`: `false` *(strongly recommended — pitch-warping DSP breaks voice identity across scenes)*
- `pacing`:
  - `enforce`: `true`
  - `targetMinWpm`: `140`
  - `targetMaxWpm`: `160`
  - `maxVisualIntervalSec`: `6` *(visual change / pattern interrupt every 4–6 seconds)*
  - `maxSilenceGapSec`: `0.4` *(scene `pauseAfterSec`, inline `[pause ...]`, and internal TTS dead air kept `< 0.4s`)*
  - `rehookIntervalSec`: `150` *(re-hook every 2–3 minutes / `120–180s` on long-form `16:9` videos)*
- `voice`: `{ mode: "cloned"|"kokoro", voiceId: "<id>", engine: "chatterbox"|"f5tts", speed: 1.0, emotion: "warm" }`
- `music`: `{ track: "ambient-tech.wav"|null, volumeDb: -24 }` *(automatically sidechain-ducked under narration)*
- `captions`: `{ burnIn: false, style: "bottom" }` *(keep `burnIn: false` for crisp lower-thirds + upload clean `.srt` track to YouTube)*
- `closingLoop` *(optional override)*: `{ enabled: true, githubHandle: "<owner>", repoUrl: "https://github.com/<owner>/<repo>", requireSubscribeCta: true, requireIdeaPrompt: true }` *(resolved automatically from project `meta.repoUrl` and `GET /api/config/brand` when omitted; set `requireSubscribeCta`/`requireIdeaPrompt` to enforce subscriber + comment-idea/improvement CTAs)*
- `factCheck` *(required for factual/science/tech videos)*: `{ required: true, strictClaims: true, verified: true, verifiedAt: "YYYY-MM-DD", scriptFingerprint: "<16-hex>", sources: ["https://..."], claims: [{ sceneId, claim, verdict: "verified", source, exactQuoteOrFact, caveat }], notes: "..." }` *(verified by `lib/truth-engine.js` / `clusterctl video truth <projectId> --strict`)*
- `thumbnail`: `{ title, subtitle, accent, badge, bgImage: "<textless-asset>.jpg", bgSceneId: "" }`

## 2. Expressive Voice Markup & Pronunciation

Inline tags modulate Chatterbox delivery cleanly without breaking `voiceLock`:
- **Mood tags**: `[curious]`, `[warm]`, `[passionate]`, `[excited]`, `[hype]`, `[serious]`, `[sad]`, `[calm]`, `[whisper]`, `[neutral]`
- **Pauses**: `[pause 0.25s]`, `[pause 0.35s]` (insert at mood shifts and major clause turns)
- **Inline pacing**: `[speed 0.98]` or `[exag 0.65]` (clamped automatically by `enforceVoiceLock()`)
- **Markup hygiene**: Avoid `[pitch ...]` when `allowPitchShift: false`, avoid tongue-twisters or unmapped acronyms, write numbers out if TTS stumbles (e.g. `"nineteen-ninety-eight"`), and test tricky words via `PUT /api/pronunciation`.

Common pronunciation dictionary entries:
```json
{
  "SQLite": "S Q Lite",
  "Three.js": "Three J S",
  "Godot": "Go-doh",
  "GPU": "G P U",
  "CLI": "C L I",
  "MQTT": "M Q T T",
  "Tailscale": "Tail-scale",
  "E-Ink": "E Ink",
  "Onyx": "On-ix",
  "Boox": "Books",
  "Zigbee2MQTT": "Zig-bee to M Q T T",
  "github.com": "github dot com"
}
```
*(Video Studio automatically expands `github.com/<owner>/<repo>` into `"github dot com slash <owner> slash <repo>"` before applying `pronunciation.json`, so adding a pronunciation entry for your GitHub handle works inside full URLs too.)*

## 3. Scene & Visual Types

Each scene requires:
`{ id, chapter, emotion, storyBeat: { intent, isRehook?, expectedMood, visualSubject, keyTerms }, narration, pauseAfterSec, seed, speed, transition, visual }`
*(Set `pauseAfterSec: 0.25` by default and mark periodic pattern-interrupt turns with `storyBeat.isRehook: true` or `intent: "rehook"` every 2–3 minutes in long-form videos.)*

- **`motion-html` with `htmlSrc` (DEFAULT Standard 2D Animation Pattern)**:
  `{ type: "motion-html", template: "custom", htmlSrc: "scene1-layered.html", kicker, title, subtitle, motionCues?: [{ id, keyword, target, action, leadSec?, durationSec?, sfx? }], visualBeats?: [{ atSec?, keyword?, label?, camera? }] }` — deterministic 30fps HTML stage stored in `assets/<htmlSrc>` using the **Universal 2.5D Living Animation + Protagonist Micro-Story Engine** (`scripts/scene-slicer.py`, `scripts/chroma-cutout.py`, `lib/rig-archetypes.js`, `lib/story-agents.js`, `/vendor/stage-kit.js` `createSkinnedActor`/`createLifeController`/`stepLocomotion`/`stepDualPoseActor`/`createStoryAgent`/`stepWorldProp`), `/vendor/three/*`, and `/assets/*` auto-served and content-hashed for caching. See [layered-sprite-pipeline.md](./layered-sprite-pipeline.md) and [custom-html-stages.md](./custom-html-stages.md).
  - Built-in `template: "outro"` (or any `motion-html` / `parallax-art` scene with `visual.repoUrl` or `visual.githubHandle`) automatically renders a clean GitHub handle + repo URL card from `visual.repoUrl` or global `creatorBrand`.
- **`app-stage`**:
  `{ type: "app-stage", url, label, readyWaitMs, steps: [...] }` — live Chromium screen capture inside dark studio frame with animated cursor (`wait`, `smoothScroll`, `click`, `highlight`, `callout`, `zoom`). Verify `url` loads cleanly headless without auth blockers and **never mutate live app state** (read-only navigation/tabs/highlights only).
  - Exact `callout` step format (normalized `0..1` coordinates + `label`):
    `{ "action": "callout", "x": 0.30, "y": 0.36, "label": "Live Memory & Jobs", "accent": "#f59e0b", "durationMs": 2000 }`
- **`broll-sequence`**:
  `{ type: "broll-sequence", shots: [{ weight: 1, visual: { type: "motion-html"|"parallax-art"|..., ... } }] }` — multi-beat montage with proportional word/envelope timing across sub-shots. Note each entry wraps its sub-visual inside `shot.visual`.
- **`scene-3d` / `godot-3d`**: `{ type: "scene-3d"|"godot-3d", preset, kicker, title, subtitle, glbPath?|gdscript? }` — 3D animated stages.
- **`parallax-art`**: `{ type: "parallax-art", src: "<textless>.jpg", kicker, title, subtitle }` — 2.5D Three.js GLSL depth-parallax still. Use sparingly (under 50% of scenes).
- **Transitions**: `"dissolve"`, `"fade"`, `"smoothleft"`, `"wipeleft"`, `"zoomin"`, `"cut"` (paired automatically with procedural SFX).

## 4. Consistency Auditor Gates & Remediation Playbook

Run `./scripts/clusterctl video audit <projectId> --strict --min-score 80`.

| Audit Check | Target | Likely Cause & Fix |
|---|---|---|
| `adj_f0_drift` / `intra_f0_drift` (`> 2.5 st`) | `<= 2.5 st` | Voice mood jump too steep; narrow to adjacent moods (`warm → curious`, `warm → passionate`), keep `[pause 0.25s]` between shifts, ensure `allowPitchShift: false` & shared `seed: 42`. |
| `adj_rms_drift` (`> 2.8 dB`) | `<= 2.5 dB` | Whisper/hype extreme next to neutral line; rephrase line cleanly or normalize emotion intensity. |
| `asr_recall` (`< 0.85`) | `>= 0.90` | Mispronounced acronym/compound word (`Onyx`, `Boox`, `SQLite`) or slurred phrase; add phonetic spelling to `PUT /api/pronunciation` or split long sentences with `[pause 0.25s]`. |
| `visual-slideshow-heavy` | `<= 50%` passive stills | Too many `parallax-art` / `image` scenes; replace with `htmlSrc` animated stages, `app-stage`, or `scene-3d`. |
| `voice-ai-cliche-*` | `0` clichés | Narration contains generic AI ad copy (`sterile chat box`, `genuinely magical`, `truly wild`, `bloom beneath`, etc.); rewrite in direct first-person creator speech. |
| `story_visual_overlap` | Aligned | `visual.kicker/title/subtitle/htmlSrc` misses spoken `storyBeat.keyTerms`; align visual descriptors and `storyBeat.visualSubject` directly to narration. |
| `cta-github-spoken` | Spoken in `cta` | Closing scene never says the GitHub handle or full repo URL (e.g. only says "check the description"); speak `@<handle>` or `github.com/<owner>/<repo>` in the closing narration. |
| `cta-github-shown` | Visible in `cta` | Closing visual does not display the GitHub handle or repo URL; render `StageKit.outroStripHtml()` inside your custom `htmlSrc`, set `visual.repoUrl`, or use `template: "outro"`. |
| `cta-subscribe-callout` | Spoken in `cta` | Narration never asks viewers to subscribe (`closingLoop.requireSubscribeCta: true`); add a clear subscribe callout. |
| `cta-feedback-idea-prompt` | Spoken in `cta` | Narration never invites viewers to comment ideas or ways to improve our slop (`closingLoop.requireIdeaPrompt: true`); add an explicit prompt. |
| `fact-check-verified` | Verified `sources` | `factCheck.required: true` lacks `verified: true` or non-empty `sources`; verify every factual claim against primary sources before rendering. |
| `truth-known-myth-*` | Accurate claim phrasing | Narration or `htmlSrc` HUD contains a known pop-science myth or oversimplification (e.g., `"two harmless liquids"`, `"stored in separate tanks"`, `"16x more colors"`). |
| `truth-imprecise-mechanism-*` | Exact mechanism verb | Uses imprecise phrasing like `"spits"` for stomach regurgitation or unhedged absolutes (`"100% of toads"`). |
| `truth-factcheck-missing` | `factCheck.required: true` | Auto-detected scientific/numeric scenes lack `factCheck.required: true`. |
| `truth-source-quality` | Primary source URL | Source list includes placeholders or low-credibility links (Wikipedia, TikTok, Reddit, TBD). |
| `truth-claims-missing` / `truth-claim-unverified-*` | `factCheck.claims[]` | Factual scenes lack a `verdict: "verified"` entry with a primary `source` (hard-fails under `strictClaims: true`). |
| `truth-numeric-unbacked-*` | Backed numeric stats | Numeric stat in narration or HUD is absent from `factCheck.notes` and `factCheck.claims[]`. |
| `truth-script-stale` | Fresh `scriptFingerprint` | Narration or HUD changed after verification; re-verify and update `factCheck.scriptFingerprint` from `GET /api/projects/:id/truth`. |
| `visual_luma_jump` / `vis-bright-*` | `meanLuma <= 165` | Missing `readyWaitMs` on `app-stage` or overly bright white background; keep dark obsidian studio desk framing (`meanLuma` ~45–110) and `readyWaitMs` `2400–3000ms`. |
| `motion-word-sync-*` / `motion-cue-desync-*` | `<= 1.8s` cue delta | `htmlSrc` stage lacks `StageKit` word-sync (`cuePhase`, `cuePulse`, `stepSyncedPoseSwap`, `stepCameraBeats`, `window.__WORDS__`) or cues drifted from spoken word timestamps; bind animations to spoken keywords. |
| `pacing-visual-cadence-*` / `pacing-visual-stagnant-*` | `4–6s` per beat | Scene runs too long without a visual shift (`> 6.5s`); add `StageKit.stepCameraBeats`, `stepSyncedPoseSwap`, prop reveals, or split long scenes. |
| `pacing-rehook-gap` | `120–180s` | Long-form video goes `> 195s` without a verbal/visual re-hook; add a pattern-interrupt turn and set `storyBeat.isRehook: true`. |
| `pacing-wpm-*` / `audio-dead-air-*` | `140–160 WPM`, `< 0.4s` gaps | Narration is too slow/rushed or has `>= 0.4s` silence gaps (`pauseAfterSec` / `[pause ...]`); tighten script pacing and keep pauses `<= 0.35s`. |
| `vis-cardboard-flat-sprite` / `vis-dof-insufficient` / `vis-internal-pixel-rigidity` | Articulated bones or WebGL2 mesh | When `lifeRules.enforce: true`, actors must have real `[data-bone]` articulation or `LivingMesh` displacement meeting `ANATOMY_MIN_DOF` (`fish >= 4`, `cephalopod >= 5`, `crustacean >= 5`, `colonial >= 5`, `creature >= 4`). |
| `vis-single-actor-loneliness` / `vis-no-actor-interaction` / `vis-depth-layer-flat` | Ecosystem + interaction + depth | Scenes need `>= 2` living entities, `>= 1` mutual `stepInteraction`, and `>= 3` depth planes (`bg`, `mid`, `fg`) unless waived by a justified `ruleOverrides` entry. |
| `rule-override-unjustified` / `rule-override-excessive` | Reason >= 10 chars, <= 40% scenes | Any `ruleOverrides` preset (`ui-diagram`, `title-card`, `outro-card`, `freeze-beat`, `macro-portrait`) or rule waiver MUST explain *why* (`reason.length >= 10`), and at most 40% of scenes (`scenes.length >= 3`) may override general rules. |
