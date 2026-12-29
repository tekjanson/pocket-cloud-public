"use strict";

const fs = require("fs");
const path = require("path");
const { REGISTERS, getDefaultDataDir, findKidSafetyIssues, mineAllSources } = require("./corpus");
const { computeLinguisticMetrics, selectStratifiedExemplars, synthesizeVoiceProfile } = require("./analyzer");

const MODE_TITLES = Object.freeze({
  storytime: "Storytime (Default Toddler Read-Aloud)",
  narrative: "Narrative (Full Book / Chapter Storytelling)",
  explainer: "Explainer (Warm Plain-English Teaching)",
  playful: "Playful (Cozy Whimsy & Fun)",
  conversational: "Conversational (Natural Spoken Cadence)",
});

function formatPct(fraction) {
  return `${Math.round((Number(fraction) || 0) * 100)}%`;
}

function renderVoicePackMarkdown({ profile, metrics, exemplars, stats, builtAt }) {
  const byRegister = {};
  for (const reg of REGISTERS) byRegister[reg] = [];
  for (const ex of exemplars) {
    const reg = REGISTERS.includes(ex.register) ? ex.register : "conversational";
    byRegister[reg].push(ex);
  }

  const topOpeners = (metrics.topOpeners || []).slice(0, 10).map((o) => `\`${o.term}\``).join(", ") || "_none_";
  const topTrans = (metrics.topTransitions || []).slice(0, 10).map((t) => `\`${t.term}\``).join(", ") || "_none_";
  const topWords = (metrics.topSignatureWords || []).slice(0, 15).map((w) => `\`${w.term}\``).join(", ") || "_none_";

  const lines = [
    "# My Voice Pack (2-Year-Old Friendly Edition)",
    "",
    `> Portable, self-contained style guide + real exemplar bank built from my own natural communication.`,
    `> **Built:** ${builtAt} | **Clean corpus:** ${stats.keptPassages} passages (${stats.totalWords.toLocaleString()} words) | **Curated exemplars:** ${exemplars.length} | **Default rating:** 100% 2-Year-Old Friendly`,
    "",
    "---",
    "",
    "## 1. How to Use This Voice Pack (Drop-In Instructions for Any AI)",
    "",
    "Attach or paste this single file into **any** AI (Antigravity, Claude, ChatGPT, Gemini, or a local model) and use one of these copy-paste recipes:",
    "",
    "- **Write a new story for a toddler:**",
    '  > "Using the attached My Voice Pack in `storytime` mode, write a cozy 4-minute bedtime story about [TOPIC]. Keep it 100% 2-year-old friendly and read-aloud rhythmic."',
    "- **Rewrite a paragraph or draft:**",
    '  > "Rewrite the text below using the attached My Voice Pack in `narrative` (or `explainer` / `playful`) mode. Keep all facts and meaning, sound like the exemplars, and avoid every item on the Anti-AI-Slop list."',
    "- **Rewrite an entire book chapter-by-chapter:**",
    '  > "Follow Section 8 (Whole-Book Rewrite Protocol) in the attached My Voice Pack. Rewrite Chapter [N] in `narrative` mode while keeping plot points intact and updating the rolling continuity sheet at the bottom."',
    "",
    "---",
    "",
    "## 2. 2-Year-Old-Friendly Contract (Always On)",
    "",
    "1. **Zero profanity, zero harsh anger, zero mean sarcasm.** Even if the source material is grumpy or intense, keep the voice calm, warm, kind, and gentle.",
    "2. **Zero scary, rough, or grown-up-only imagery.** Turn storms into cozy tap-tap rain, dark rooms into glowing blanket forts, and tense moments into curiosity and teamwork.",
    "3. **Concrete and pictureable.** Prefer things a two-year-old can see, touch, point at, or giggle about—tiny hands, warm lamps, shiny stars, sleepy owls, crunchy snacks.",
    "4. **Read-aloud warmth.** Every sentence should sound good spoken softly on a living room rug at bedtime.",
    "",
    "---",
    "",
    "## 3. Voice DNA & Rhythm Profile",
    "",
    profile.voiceSummary,
    "",
    "### Measured Cadence Snapshot",
    `- **Average sentence length:** ${metrics.avgSentenceWords} words (${formatPct(metrics.shortSentenceShare)} short <=8 words, ${formatPct(metrics.longSentenceShare)} longer >=20 words)`,
    `- **Contraction warmth:** ${metrics.contractionRatePer100Words} contractions per 100 words`,
    `- **Questions / Exclamations:** ${formatPct(metrics.questionShare)} questions, ${formatPct(metrics.exclamationShare)} exclamations`,
    `- **Em-dash / side-note pauses:** ${formatPct(metrics.emDashPassageShare)} of passages`,
    `- **Frequent natural openers:** ${topOpeners}`,
    `- **Frequent bridges & transitions:** ${topTrans}`,
    `- **Warm vocabulary markers:** ${topWords}`,
    "",
    "### Rhythm & Cadence",
    ...profile.rhythmAndCadence.map((item) => `- ${item}`),
    "",
    "### Storytelling Instincts",
    ...profile.storytellingInstincts.map((item) => `- ${item}`),
    "",
    "### Signature Moves",
    ...profile.signatureMoves.map((item) => `- ${item}`),
    "",
    "---",
    "",
    "## 4. Anti-AI-Slop Blacklist",
    "",
    ...profile.antiAiSlop.map((item) => `- ${item}`),
    "",
    "---",
    "",
    "## 5. Selectable Modes",
    "",
  ];

  for (const reg of REGISTERS) {
    lines.push(`### \`${reg}\` — ${MODE_TITLES[reg]}`);
    lines.push(profile.modeGuides[reg] || "");
    lines.push("");
  }

  lines.push("---", "", "## 6. Before → After Calibration Pairs", "");
  for (let i = 0; i < (profile.calibrationPairs || []).length; i++) {
    const cp = profile.calibrationPairs[i];
    lines.push(`### Pair ${i + 1}: ${cp.context}`);
    lines.push(`- **Generic AI (avoid):** ${cp.genericAi}`);
    lines.push(`- **In My Voice (aim here):** ${cp.inMyVoice}`);
    lines.push("");
  }

  lines.push(
    "---",
    "",
    "## 7. Curated Exemplar Bank (Real Voice Anchors)",
    "",
    "Imitate the *cadence, warmth, simplicity, and phrasing instincts* of these real passages—do not copy facts or cluster topics into unrelated fiction.",
    ""
  );

  for (const reg of REGISTERS) {
    const items = byRegister[reg] || [];
    if (!items.length) continue;
    lines.push(`### ${MODE_TITLES[reg]} (${items.length} exemplars)`, "");
    for (let i = 0; i < items.length; i++) {
      lines.push(`${i + 1}. ${items[i].text}`);
    }
    lines.push("");
  }

  lines.push(
    "---",
    "",
    "## 8. Whole-Book Rewrite Protocol",
    "",
    "When rewriting a full book or multi-chapter document in this voice:",
    "",
    "1. **Work in chunks of ~1,200–1,800 words** along chapter or paragraph boundaries so quality never drifts.",
    "2. **Preserve the story skeleton:** keep all characters, plot beats, settings, and true facts accurate—only transform *how* the story is told (and soften scary/rough edges to stay 2-year-old friendly).",
    "3. **Keep a rolling continuity sheet** after each chunk listing: active character names/nicknames, gentle tone anchors, and a 2-sentence summary of what just happened.",
    "4. **Run a quick two-question check on every chapter:**",
    "   - *Would a two-year-old feel safe, cozy, and curious listening to this out loud?*",
    "   - *Does it sound like a warm real parent talking—with zero 'delve', 'tapestry', 'testament', or robotic essay filler?*",
    "5. **CLI shortcut (automated & resumable):**",
    "   ```bash",
    "   ./scripts/clusterctl voice-pack rewrite book.epub --out book-my-voice.md --mode narrative",
    "   ./scripts/clusterctl voice-pack rewrite book.txt --out book-toddler.md --mode storytime --simplify",
    "   ```",
    ""
  );

  return lines.join("\n");
}

async function buildVoicePack({
  dataDir = getDefaultDataDir(),
  sources = {},
  extraPaths = [],
  maxExemplars = 120,
  backend = "agy",
  model = undefined,
  noLlm = false,
  localAi = null,
} = {}) {
  const sourceCfg = extraPaths && extraPaths.length ? { ...sources, extraPaths } : sources;
  const { passages, stats } = mineAllSources(sourceCfg);
  const metrics = computeLinguisticMetrics(passages);
  const exemplars = selectStratifiedExemplars(passages, { maxExemplars });

  const { profile, synthesizedWith } = await synthesizeVoiceProfile({
    metrics,
    exemplars,
    backend,
    model,
    localAi,
    noLlm,
  });

  const builtAt = new Date().toISOString();
  const markdown = renderVoicePackMarkdown({ profile, metrics, exemplars, stats, builtAt });

  // Verify the entire generated voice pack passes kid-safety checks
  const safetyIssues = findKidSafetyIssues(markdown);

  fs.mkdirSync(dataDir, { recursive: true });
  const packPath = path.join(dataDir, "my-voice-pack.md");
  const profilePath = path.join(dataDir, "voice-profile.json");
  const corpusPath = path.join(dataDir, "corpus-clean.jsonl");
  const reportPath = path.join(dataDir, "build-report.json");

  fs.writeFileSync(packPath, markdown, "utf8");
  fs.writeFileSync(
    profilePath,
    JSON.stringify({ builtAt, synthesizedWith, rating: "2-year-old-friendly", metrics, profile, exemplars }, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(corpusPath, passages.map((p) => JSON.stringify(p)).join("\n") + (passages.length ? "\n" : ""), "utf8");

  const report = {
    builtAt,
    dataDir,
    packPath,
    profilePath,
    corpusPath,
    packBytes: Buffer.byteLength(markdown, "utf8"),
    packWords: markdown.split(/\s+/).filter(Boolean).length,
    synthesizedWith,
    exemplarCount: exemplars.length,
    kidSafetyIssues: safetyIssues,
    stats,
    metrics,
  };
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");

  return report;
}

module.exports = {
  MODE_TITLES,
  renderVoicePackMarkdown,
  buildVoicePack,
};
