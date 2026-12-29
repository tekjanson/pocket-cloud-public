"use strict";

const os = require("os");
const { spawn } = require("child_process");
const { resolveDriver, parseJsonLoose, resolveModelTier } = require("../agent-harness");
const { REGISTERS, isKidFriendly } = require("./corpus");

const MAX_CLI_PROMPT_BYTES = 96000;

const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "you", "your", "are", "was", "were",
  "have", "has", "had", "not", "but", "what", "all", "can", "when", "there", "use",
  "from", "they", "will", "would", "could", "should", "about", "which", "their", "then",
  "them", "these", "some", "her", "him", "his", "she", "its", "it's", "into", "just",
  "like", "get", "got", "one", "out", "more", "also", "want", "need", "make", "made",
  "going", "know", "think", "really", "very", "here", "how", "why", "who", "where",
  "now", "only", "back", "even", "much", "over", "than", "other", "been", "being",
  "don't", "didn't", "doesn't", "isn't", "aren't", "won't", "can't", "that's", "there's",
  "file", "code", "app", "apps", "cluster", "server", "node", "nodes", "script", "json",
  "http", "html", "css", "test", "tests", "run", "running", "check", "update", "build",
  "fix", "add", "set", "using", "used", "work", "working", "works", "sure", "okay", "yeah",
  "right", "well", "still", "thing", "things", "something", "anything", "everything",
  "assistant", "user", "task", "swap", "cache", "reclaimable", "orphan", "draft", "pocket",
  "cloud", "android", "androidnote", "apocketcall", "pressure", "free", "down", "zero",
]);

const TRANSITION_PHRASES = [
  "honestly",
  "what if",
  "think about",
  "at the end of the day",
  "the best part",
  "the cool part",
  "basically",
  "in real life",
  "on paper",
  "for me",
  "right now",
  "it comes down to",
  "side by side",
  "actually",
  "kind of",
  "sort of",
  "pretty much",
  "you know",
  "so basically",
  "and then",
  "instead of",
  "turns out",
  "every single time",
  "all at once",
];

function computeLinguisticMetrics(passages = []) {
  const totalPassages = passages.length;
  let totalWords = 0;
  let totalSentences = 0;
  let shortSentences = 0;
  let longSentences = 0;
  let contractionHits = 0;
  let questionSentences = 0;
  let exclamSentences = 0;
  let emDashPassages = 0;
  const bySource = {};
  const byRegister = {};
  const openerCounts = new Map();
  const phraseCounts = new Map();
  const wordCounts = new Map();

  for (const p of passages) {
    bySource[p.source] = (bySource[p.source] || 0) + 1;
    byRegister[p.register] = (byRegister[p.register] || 0) + 1;

    const text = String(p.text || "");
    const words = text.split(/\s+/).filter(Boolean);
    totalWords += words.length;

    if (/[—–]/.test(text) || /\s-\s/.test(text)) emDashPassages++;

    const contractions = text.match(/\b[a-z]+'[a-z]{1,2}\b/gi);
    if (contractions) contractionHits += contractions.length;

    const sents = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [];
    for (const rawSent of sents) {
      const sent = rawSent.trim();
      if (!sent) continue;
      totalSentences++;
      const sWords = sent.split(/\s+/).filter(Boolean);
      if (sWords.length <= 8) shortSentences++;
      if (sWords.length >= 20) longSentences++;
      if (sent.endsWith("?")) questionSentences++;
      if (sent.endsWith("!")) exclamSentences++;

      const firstWord = sWords[0] ? sWords[0].toLowerCase().replace(/[^a-z']/g, "") : "";
      if (firstWord && firstWord.length >= 2) {
        openerCounts.set(firstWord, (openerCounts.get(firstWord) || 0) + 1);
      }
    }

    const lower = text.toLowerCase();
    for (const phrase of TRANSITION_PHRASES) {
      if (lower.includes(phrase)) {
        phraseCounts.set(phrase, (phraseCounts.get(phrase) || 0) + 1);
      }
    }

    for (const tok of words) {
      const w = tok.toLowerCase().replace(/^[^a-z']+|[^a-z']+$/g, "");
      if (w.length < 4 || STOPWORDS.has(w) || /\d/.test(w)) continue;
      wordCounts.set(w, (wordCounts.get(w) || 0) + 1);
    }
  }

  const topFrom = (map, limit = 12) =>
    Array.from(map.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([term, count]) => ({ term, count }));

  return {
    totalPassages,
    totalWords,
    avgPassageWords: totalPassages ? Number((totalWords / totalPassages).toFixed(1)) : 0,
    avgSentenceWords: totalSentences ? Number((totalWords / totalSentences).toFixed(1)) : 0,
    shortSentenceShare: totalSentences ? Number((shortSentences / totalSentences).toFixed(3)) : 0,
    longSentenceShare: totalSentences ? Number((longSentences / totalSentences).toFixed(3)) : 0,
    contractionRatePer100Words: totalWords ? Number(((contractionHits / totalWords) * 100).toFixed(2)) : 0,
    questionShare: totalSentences ? Number((questionSentences / totalSentences).toFixed(3)) : 0,
    exclamationShare: totalSentences ? Number((exclamSentences / totalSentences).toFixed(3)) : 0,
    emDashPassageShare: totalPassages ? Number((emDashPassages / totalPassages).toFixed(3)) : 0,
    bySource,
    byRegister,
    topOpeners: topFrom(openerCounts, 12),
    topTransitions: topFrom(phraseCounts, 12),
    topSignatureWords: topFrom(wordCounts, 20),
  };
}

function selectStratifiedExemplars(passages = [], { maxExemplars = 120 } = {}) {
  const safe = passages.filter((p) => p && isKidFriendly(p.text));
  const quotas = {
    storytime: Math.round(maxExemplars * 0.25),
    narrative: Math.round(maxExemplars * 0.22),
    explainer: Math.round(maxExemplars * 0.2),
    playful: Math.round(maxExemplars * 0.13),
    conversational: Math.round(maxExemplars * 0.2),
  };

  const buckets = {};
  for (const reg of REGISTERS) buckets[reg] = [];
  for (const p of safe) {
    const reg = REGISTERS.includes(p.register) ? p.register : "conversational";
    buckets[reg].push(p);
  }
  for (const reg of REGISTERS) {
    buckets[reg].sort((a, b) => b.score - a.score || b.wordCount - a.wordCount);
  }

  const pickedIds = new Set();
  const selected = [];

  for (const reg of REGISTERS) {
    let taken = 0;
    const target = quotas[reg] || 0;
    for (const p of buckets[reg]) {
      if (taken >= target || selected.length >= maxExemplars) break;
      if (pickedIds.has(p.id)) continue;
      pickedIds.add(p.id);
      selected.push(p);
      taken++;
    }
  }

  // Backfill remaining slots with highest-scoring unused passages across all registers
  if (selected.length < maxExemplars) {
    const ranked = [...safe].sort((a, b) => b.score - a.score || b.wordCount - a.wordCount);
    for (const p of ranked) {
      if (selected.length >= maxExemplars) break;
      if (pickedIds.has(p.id)) continue;
      pickedIds.add(p.id);
      selected.push(p);
    }
  }

  return selected;
}

function buildHeuristicProfile(metrics = {}) {
  const topTrans = (metrics.topTransitions || []).slice(0, 6).map((t) => `"${t.term}"`).join(", ");
  const avgSent = metrics.avgSentenceWords || 14;
  return {
    voiceSummary:
      "Warm, grounded, curious, and plain-spoken. Explains big ideas through everyday moments, tactile details, and genuine affection—like a thoughtful parent talking beside you on the living room rug rather than lecturing from a textbook. Keeps sentences natural and rhythmic, mixing short punchy beats with vivid picture-painting lines.",
    rhythmAndCadence: [
      `Average sentence length sits around ${avgSent} words — keep it easy to read aloud in one breath.`,
      `Uses natural contractions freely (${metrics.contractionRatePer100Words || 2.5} per 100 words): "it's", "that's", "don't", "we're".`,
      "Balances short playful beats with slightly longer warm reflections so the pacing breathes.",
      "Transitions conversationally instead of stiffly, favoring everyday bridges" + (topTrans ? ` like ${topTrans}.` : "."),
    ],
    storytellingInstincts: [
      "Start with something tangible you can see, hold, or picture right away—never a vague abstract opening.",
      "Lead with curiosity ('what if...') and wonder, then anchor it in a cozy human feeling or shared moment.",
      "Let small, funny, real-world details carry the heart of the story instead of grand speeches.",
      "Wrap up gently on what actually matters: connection, kindness, curiosity, and joy.",
    ],
    signatureMoves: [
      "Conversational side-notes and gentle em-dash pauses that sound like natural talking.",
      "Clear contrast between 'on paper' complexity and 'in real life' warmth.",
      "Asking inviting questions to bring the listener right into the moment.",
      "Tactile imagery (little hands, cozy lights, turning pages, glowing stars, soft laughs).",
    ],
    antiAiSlop: [
      "Never use 'delve', 'tapestry', 'testament', 'symphony of', 'a beacon of', 'in conclusion', 'unleash', 'elevate', or 'underscore'.",
      "Never open with 'In today's fast-paced world...' or 'Once upon a time in a land far, far away' unless deliberately playful.",
      "Avoid stiff three-adjective stacks ('a vibrant, magical, breathtaking adventure')—pick one vivid, honest detail.",
      "Avoid preachiness, corporate buzzwords, or overly dramatic fantasy melodrama.",
      "Never include profanity, mean sarcasm, harsh anger, or scary imagery—keep everything safe for a 2-year-old.",
    ],
    modeGuides: {
      storytime:
        "Toddler read-aloud mode (default for kids' stories): warm, gentle, cozy, concrete, and bouncy to read out loud. Short musical sentences, friendly repetition, soft wonder, easy pictures a two-year-old can point at and giggle over.",
      narrative:
        "Full book/chapter storytelling mode: keep the whole plot, facts, and emotional arc intact while retelling every scene in this warm, grounded, natural voice—always completely safe and gentle for a two-year-old listening along.",
      explainer:
        "Plain-English teaching mode: take tricky or big concepts and explain them like you're chatting with a curious friend or kid—vivid analogies, zero jargon, clear 'here's how it works' warmth.",
      playful:
        "Cozy whimsy mode: light, silly, cheerful humor—smiling animal friends, gentle surprises, funny little snacks or mix-ups, big heart, zero mean jokes.",
      conversational:
        "Natural spoken mode: relaxed Pocket Call rhythm—honest, direct, friendly, contractions everywhere, sounds like real talking aloud rather than polished essay prose.",
    },
    calibrationPairs: [
      {
        context: "Opening a cozy bedtime story",
        genericAi:
          "In a breathtaking, enchanted forest tapestry nestled beneath a shimmering symphony of celestial wonders, a tiny bear embarked on an unforgettable journey.",
        inMyVoice:
          "Right when the sun tucked behind the pine trees, a little bear sat on his porch and checked the sky. One tiny star blinked back—and that was all the invitation he needed.",
      },
      {
        context: "Explaining why something simple feels special",
        genericAi:
          "It is a testament to the enduring power of human connection that uncomplicated activities often foster the most profound and meaningful memories.",
        inMyVoice:
          "On paper, picking a movie off a shelf sounds pretty small. In real life, walking slowly down the aisle while little hands point at every cover is the whole magic of the afternoon.",
      },
      {
        context: "Turning a big scary storm into a 2-year-old-friendly scene",
        genericAi:
          "The terrifying tempest roared loudly across the dark horizon, shaking the dwelling as ominous shadows crept through the room.",
        inMyVoice:
          "Outside, the rain went tap-tap-tap on the window and the wind gave a big silly whoosh. Inside, the blanket fort was warm, the lamp glowed soft amber, and everyone stayed snug together.",
      },
      {
        context: "Playful animal joke moment",
        genericAi:
          "The amused owl experienced great delight upon receiving the whimsical confectionary creation from the industrious woodland rodents.",
        inMyVoice:
          "Mr. Owl blinked his big round eyes, dropped two shiny bottle caps on the counter, and stared at the giant acorn waffle like it was pure treasure.",
      },
    ],
  };
}

function runAgyText({ prompt, model = resolveModelTier("json"), timeoutMs = 45000, expectJson = false }) {
  const byteLen = Buffer.byteLength(String(prompt || ""), "utf8");
  if (byteLen > MAX_CLI_PROMPT_BYTES) {
    return Promise.resolve({
      ok: false,
      text: "",
      data: null,
      error: `Prompt too large for CLI arg (${byteLen} bytes > ${MAX_CLI_PROMPT_BYTES})`,
    });
  }

  const driver = resolveDriver(null);
  const resolved = driver.resolveBinary({ homeDir: os.homedir() });
  if (!resolved) {
    return Promise.resolve({ ok: false, text: "", data: null, error: "AGY CLI unavailable" });
  }

  const built =
    typeof driver.buildJsonPromptArgs === "function"
      ? driver.buildJsonPromptArgs({ prompt, model, effort: null, mode: "plan" })
      : { args: ["-p", String(prompt || ""), "--output-format", "json", "--model", String(model || "")], cleanup: null };
  const args = Array.isArray(built) ? built : built.args;
  const cleanup = built && typeof built.cleanup === "function" ? built.cleanup : null;

  return new Promise((resolve) => {
    const childEnv =
      typeof driver.buildChildEnv === "function"
        ? { ...driver.buildChildEnv({ homeDir: os.homedir() }), POCKET_CLOUD_SUPPRESS_PUSH: "1", POCKET_CLOUD_TWIN_DISABLED: "1" }
        : { ...process.env, POCKET_CLOUD_AGY: "1", POCKET_CLOUD_SUPPRESS_PUSH: "1", POCKET_CLOUD_TWIN_DISABLED: "1" };

    const child = spawn(resolved.bin, args, {
      cwd: os.tmpdir(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: Boolean(resolved.useShell),
      env: childEnv,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (cleanup) {
        try { cleanup(); } catch {}
      }
      resolve(res);
    };

    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish({ ok: false, text: "", data: null, error: `AGY timeout (${timeoutMs}ms)` });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr = (stderr + d.toString("utf8")).slice(-600); });
    child.on("error", (err) => finish({ ok: false, text: "", data: null, error: err.message }));
    child.on("close", (code) => {
      if (code !== 0) {
        return finish({ ok: false, text: "", data: null, error: stderr.trim() || `AGY exited with ${code}` });
      }
      const outer = parseJsonLoose(stdout);
      const responseText = outer && typeof outer.response === "string" ? outer.response.trim() : stdout.trim();
      if (expectJson) {
        const parsedData = parseJsonLoose(responseText);
        if (parsedData && typeof parsedData === "object") {
          return finish({ ok: true, text: responseText, data: parsedData, error: null });
        }
        return finish({ ok: false, text: responseText, data: null, error: "Could not parse JSON from AGY response" });
      }
      if (!responseText) {
        return finish({ ok: false, text: "", data: null, error: "Empty AGY response" });
      }
      return finish({ ok: true, text: responseText, data: null, error: null });
    });
  });
}

function sanitizeStringList(list, fallbackList, maxItems = 8) {
  if (!Array.isArray(list)) return fallbackList;
  const cleaned = list
    .map((s) => String(s || "").trim())
    .filter((s) => s.length >= 8 && isKidFriendly(s))
    .slice(0, maxItems);
  return cleaned.length >= 2 ? cleaned : fallbackList;
}

function normalizeProfile(raw, fallback) {
  if (!raw || typeof raw !== "object") return fallback;

  const voiceSummary =
    typeof raw.voiceSummary === "string" && raw.voiceSummary.trim().length >= 40 && isKidFriendly(raw.voiceSummary)
      ? raw.voiceSummary.trim()
      : fallback.voiceSummary;

  const modeGuides = { ...fallback.modeGuides };
  if (raw.modeGuides && typeof raw.modeGuides === "object") {
    for (const reg of REGISTERS) {
      const val = raw.modeGuides[reg];
      if (typeof val === "string" && val.trim().length >= 25 && isKidFriendly(val)) {
        modeGuides[reg] = val.trim();
      }
    }
  }

  let calibrationPairs = fallback.calibrationPairs;
  if (Array.isArray(raw.calibrationPairs)) {
    const validPairs = raw.calibrationPairs
      .filter((cp) => cp && typeof cp.genericAi === "string" && typeof cp.inMyVoice === "string")
      .map((cp) => ({
        context: String(cp.context || "Example").trim(),
        genericAi: String(cp.genericAi).trim(),
        inMyVoice: String(cp.inMyVoice).trim(),
      }))
      .filter((cp) => cp.genericAi.length >= 15 && cp.inMyVoice.length >= 15 && isKidFriendly(cp.context) && isKidFriendly(cp.inMyVoice));
    if (validPairs.length >= 2) calibrationPairs = validPairs.slice(0, 6);
  }

  return {
    voiceSummary,
    rhythmAndCadence: sanitizeStringList(raw.rhythmAndCadence, fallback.rhythmAndCadence, 7),
    storytellingInstincts: sanitizeStringList(raw.storytellingInstincts, fallback.storytellingInstincts, 7),
    signatureMoves: sanitizeStringList(raw.signatureMoves, fallback.signatureMoves, 8),
    antiAiSlop: sanitizeStringList(raw.antiAiSlop, fallback.antiAiSlop, 8),
    modeGuides,
    calibrationPairs,
  };
}

async function synthesizeVoiceProfile({
  metrics,
  exemplars = [],
  backend = "agy",
  model = resolveModelTier("json"),
  localAi = null,
  noLlm = false,
} = {}) {
  const fallback = buildHeuristicProfile(metrics);
  if (noLlm || exemplars.length < 5) {
    return { profile: fallback, synthesizedWith: "heuristic" };
  }

  // Pick a balanced ~42-passage sample for analysis, capped well under MAX_CLI_PROMPT_BYTES
  const byReg = {};
  for (const reg of REGISTERS) byReg[reg] = [];
  for (const ex of exemplars) {
    const reg = REGISTERS.includes(ex.register) ? ex.register : "conversational";
    byReg[reg].push(ex);
  }

  const sample = [];
  for (let round = 0; round < 10 && sample.length < 44; round++) {
    for (const reg of REGISTERS) {
      if (byReg[reg][round] && sample.length < 44) {
        sample.push(byReg[reg][round]);
      }
    }
  }

  const sampleBlock = sample
    .map((p, i) => `[${i + 1} | ${p.register} | ${p.source}] ${p.text.slice(0, 420)}`)
    .join("\n\n");

  const prompt = `You are a master voice analyst building a reusable, 2-YEAR-OLD-FRIENDLY "My Voice Pack" so any AI can write stories, explanations, and entire rewritten books in this real person's voice.

Rules:
- Ground every observation strictly in the real writing/speaking samples and metrics below.
- Keep EVERYTHING warm, gentle, joyful, and 100% safe for a 2-year-old (no profanity, no anger/rants, no scary or adult themes).
- Preserve the person's genuine warmth, plain-spoken rhythm, curiosity, love of hands-on magic, and natural cadence — do NOT sanitize them into generic corporate fluff.
- Return STRICT JSON ONLY (no markdown fences, no commentary) with this exact shape:
{
  "voiceSummary": "1 concise rich paragraph capturing how this person communicates",
  "rhythmAndCadence": ["4-6 concrete cadence/sentence rules grounded in the samples"],
  "storytellingInstincts": ["4-6 observations on how they open, frame, and emotionally land ideas"],
  "signatureMoves": ["4-7 real transitions, phrasing habits, and warmth markers from the samples"],
  "antiAiSlop": ["5-7 specific AI clichés and robotic patterns to strictly avoid"],
  "modeGuides": {
    "storytime": "1-2 sentences for toddler read-aloud mode",
    "narrative": "1-2 sentences for full book/chapter storytelling mode",
    "explainer": "1-2 sentences for plain-English teaching mode",
    "playful": "1-2 sentences for cozy whimsy/humor mode",
    "conversational": "1-2 sentences for relaxed spoken mode"
  },
  "calibrationPairs": [
    { "context": "short label", "genericAi": "stiff generic AI version", "inMyVoice": "authentic warm 2-year-old-friendly version in this person's voice" }
  ]
}
Include 4-5 calibrationPairs covering bedtime/storytime, explaining an idea, making a tense moment cozy for a toddler, and playful humor.

QUANTITATIVE METRICS:
${JSON.stringify({
  totalPassages: metrics.totalPassages,
  totalWords: metrics.totalWords,
  avgSentenceWords: metrics.avgSentenceWords,
  shortSentenceShare: metrics.shortSentenceShare,
  longSentenceShare: metrics.longSentenceShare,
  contractionRatePer100Words: metrics.contractionRatePer100Words,
  questionShare: metrics.questionShare,
  topOpeners: (metrics.topOpeners || []).slice(0, 8),
  topTransitions: (metrics.topTransitions || []).slice(0, 8),
}, null, 2)}

REAL SAMPLES:
${sampleBlock}`;

  if (backend === "agy") {
    const res = await runAgyText({ prompt, model, timeoutMs: 60000, expectJson: true });
    if (res.ok && res.data) {
      return { profile: normalizeProfile(res.data, fallback), synthesizedWith: `agy:${model}` };
    }
  }

  if (localAi && typeof localAi.extractJson === "function") {
    try {
      const llmRes = await localAi.extractJson({
        system: "Return strict JSON describing the author's warm, 2-year-old-friendly voice profile.",
        prompt: prompt.slice(0, 24000),
        timeoutMs: 45000,
        options: { num_predict: 1200, temperature: 0.25 },
      });
      if (llmRes && llmRes.ok && llmRes.data) {
        return { profile: normalizeProfile(llmRes.data, fallback), synthesizedWith: "local-ollama" };
      }
    } catch {}
  }

  return { profile: fallback, synthesizedWith: "heuristic-fallback" };
}

module.exports = {
  MAX_CLI_PROMPT_BYTES,
  computeLinguisticMetrics,
  selectStratifiedExemplars,
  buildHeuristicProfile,
  runAgyText,
  synthesizeVoiceProfile,
};
