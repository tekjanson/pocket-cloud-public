"use strict";

const { spawn } = require("child_process");
const os = require("os");
const { GUMBRIDGE_SUBTYPES, slugify } = require("./schema");
const { inferDomain } = require("./discourse-store");

function resolveCheapAgyModel(override = null) {
  if (override && String(override).trim()) return String(override).trim();
  try {
    const harness = require("../agent-harness");
    if (harness && typeof harness.resolveModelTier === "function") {
      return harness.resolveModelTier("fast") || "gemini-helium-low";
    }
  } catch {}
  return "gemini-helium-low";
}

/**
 * Create a lightweight JSON extractor powered by the fast/cheap AGY model tier
 * (default: gemini-helium-low via shared/agent-harness). Fails gracefully without throwing.
 */
function createAgyJsonExtractor({ model = null, timeoutMs = 45000, harness = null } = {}) {
  const resolvedModel = resolveCheapAgyModel(model);
  let harnessMod = null;
  let driver = null;
  try {
    harnessMod = require("../agent-harness");
    driver = harnessMod.resolveDriver(harness);
  } catch {
    driver = null;
  }

  function resolveBin() {
    if (!driver || typeof driver.resolveBinary !== "function") return null;
    try {
      return driver.resolveBinary({ homeDir: os.homedir() });
    } catch {
      return null;
    }
  }

  function available() {
    return Boolean(resolveBin());
  }

  async function extractJson({ system = "", prompt = "", jsonSchema = null, timeoutMs: callTimeout = null } = {}) {
    const resolved = resolveBin();
    if (!resolved) {
      return { ok: false, data: null, error: "AGY CLI unavailable", model: resolvedModel };
    }
    const combinedPrompt = system ? `${system}\n\n${prompt}` : String(prompt || "");
    const built = typeof driver.buildJsonPromptArgs === "function"
      ? driver.buildJsonPromptArgs({ prompt: combinedPrompt, model: resolvedModel, jsonSchema, effort: null, mode: "plan" })
      : { args: driver.buildChatArgs({ prompt: combinedPrompt, model: resolvedModel, mode: "plan" }), cleanup: null };
    const args = Array.isArray(built) ? built : built.args;
    const cleanup = built && typeof built.cleanup === "function" ? built.cleanup : null;
    const effectiveTimeout = Math.max(5000, Number(callTimeout) || Number(timeoutMs) || 45000);

    return new Promise((resolve) => {
      const childEnv = typeof driver.buildChildEnv === "function"
        ? { ...driver.buildChildEnv({ homeDir: os.homedir() }), POCKET_CLOUD_SUPPRESS_PUSH: "1" }
        : { ...process.env, POCKET_CLOUD_AGY: "1", POCKET_CLOUD_HARNESS: driver.id, POCKET_CLOUD_SUPPRESS_PUSH: "1" };

      const child = spawn(resolved.bin, args, {
        cwd: os.tmpdir(),
        stdio: ["ignore", "pipe", "pipe"],
        shell: Boolean(resolved.useShell),
        env: childEnv,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (cleanup) {
          try { cleanup(); } catch {}
        }
        resolve(payload);
      };
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        finish({ ok: false, data: null, error: `AGY extractor timeout (${effectiveTimeout}ms)`, model: resolvedModel });
      }, effectiveTimeout);
      if (typeof timer.unref === "function") timer.unref();

      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr = (stderr + d.toString("utf8")).slice(-600); });
      child.on("error", (err) => {
        finish({ ok: false, data: null, error: (err && err.message) || "AGY spawn error", model: resolvedModel });
      });
      child.on("close", (code) => {
        let parsedData = null;
        let parseErr = null;
        try {
          if (typeof driver.parseJsonPromptOutput === "function") {
            const p = driver.parseJsonPromptOutput(stdout);
            parsedData = p && p.data;
            parseErr = p && p.error;
          } else if (harnessMod && typeof harnessMod.parseJsonLoose === "function") {
            parsedData = harnessMod.parseJsonLoose(stdout);
          }
        } catch (err) {
          parseErr = err && err.message;
        }
        if (code === 0 && parsedData && typeof parsedData === "object") {
          finish({ ok: true, data: parsedData, model: resolvedModel, harness: driver.id });
        } else {
          finish({
            ok: false,
            data: null,
            error: parseErr || stderr.trim() || `AGY exited ${code}`,
            model: resolvedModel,
          });
        }
      });
    });
  }

  return {
    model: resolvedModel,
    available,
    extractJson,
  };
}

const GUMBRIDGE_TAXONOMY = Object.freeze([
  {
    id: "entity-meronomy",
    family: "entity",
    label: "Part-Whole (Meronymy)",
    description: "Anaphor is a physical or structural subunit, portion, or region of the antecedent.",
    example: "*the house* ... {{the door}}",
    kgEdgeHint: "CONTAINED_IN",
  },
  {
    id: "entity-associative",
    family: "entity",
    label: "Associative / Frame Role",
    description: "Anaphor is a closely associated frame role, attribute, implicit predicate argument, or relational noun.",
    example: "*a wedding* ... {{the bride}} / *a play* ... {{the performance}}",
    kgEdgeHint: "BRIDGES_TO",
  },
  {
    id: "entity-property",
    family: "entity",
    label: "Entity Property",
    description: "Anaphor is a physical or intangible property of the antecedent (smell, size, length, style, etc.).",
    example: "*the tea* ... {{the sweet aroma}}",
    kgEdgeHint: "BRIDGES_TO",
  },
  {
    id: "entity-resultative",
    family: "entity",
    label: "Resultative / Causal",
    description: "Anaphor is logically inferable as a result, transformation, or outcome of the antecedent.",
    example: "*the dough* ... {{the bread}}",
    kgEdgeHint: "DERIVED_FROM",
  },
  {
    id: "set-member",
    family: "set",
    label: "Set Member",
    description: "Anaphor is an individual element or instance belonging to the antecedent set or group.",
    example: "*the cars* ... {{the Mazda}}",
    kgEdgeHint: "MEMBER_OF",
  },
  {
    id: "set-subset",
    family: "set",
    label: "Set Subset",
    description: "Anaphor is a smaller subset drawn from the antecedent set.",
    example: "*the cars* ... {{the Mazdas}}",
    kgEdgeHint: "MEMBER_OF",
  },
  {
    id: "set-span-interval",
    family: "set",
    label: "Span / Interval",
    description: "Anaphor is a sub-span of a spatial or temporal interval defined by the antecedent.",
    example: "*last week* ... {{Wednesday}} / *Sunday* ... {{the morning}}",
    kgEdgeHint: "CONTAINED_IN",
  },
  {
    id: "comparison-relative",
    family: "comparison",
    label: "Relative Comparison",
    description: "Anaphor uses comparative markers (other, another, same, more, older, ordinal) referring back to antecedent.",
    example: "*The children* ... {{another child}}",
    kgEdgeHint: "BRIDGES_TO",
  },
  {
    id: "comparison-sense",
    family: "comparison",
    label: "Sense / Anaphoric Type",
    description: "Semantic type of a pro-form or elliptical noun phrase requires the antecedent to resolve.",
    example: "*the Italian restaurant* ... {{a Chinese one}}",
    kgEdgeHint: "BRIDGES_TO",
  },
  {
    id: "comparison-time",
    family: "comparison",
    label: "Relative Timeframe",
    description: "Anaphor refers to a timeframe anchored relative to the antecedent time.",
    example: "*Tuesday, February 2nd* ... {{the following week}}",
    kgEdgeHint: "BRIDGES_TO",
  },
  {
    id: "other",
    family: "other",
    label: "Other Bridging",
    description: "Anaphor requires a prior entity for interpretation but fits none of the specific categories.",
    example: "rare associative dependencies",
    kgEdgeHint: "BRIDGES_TO",
  },
]);

const SUBTYPE_META_MAP = new Map(GUMBRIDGE_TAXONOMY.map((t) => [t.id, t]));
const SUBTYPE_SET = new Set(GUMBRIDGE_SUBTYPES);

const GUMBRIDGE_NEGATIVE_RULES = Object.freeze([
  "No Coreference: If the two phrases refer to the exact same entity (identity), it is coreference, NOT bridging.",
  "No Bridging-Contained: If the antecedent is a direct modifier inside the anaphor's own noun phrase (e.g. 'the focus of the story', 'two of them'), it is NOT bridging.",
  "No Generics/Situational: World-knowledge or situational entities without an explicit prior antecedent in the text are NOT bridging.",
  "No Explicit Possessives: If the anaphor already contains an explicit possessive pronoun coreferring with the antecedent (e.g. 'Mark ... his house'), it is NOT bridging.",
]);

function normalizeTextForMatch(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[“”"'`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function splitAnnotationCell(annotationString) {
  const out = [];
  const seenIds = new Set();
  if (!annotationString || annotationString === "_") return out;
  for (const part of String(annotationString).split("|")) {
    const open = part.indexOf("[");
    const close = part.indexOf("]", open + 1);
    if (open < 0 || close < 0) continue;
    const label = part.slice(0, open);
    let entId = part.slice(open + 1, close);
    while (seenIds.has(entId)) entId += "*";
    seenIds.add(entId);
    out.push({ id: entId, label });
  }
  return out;
}

function parseSalienceScore(salienceTag) {
  const clean = String(salienceTag || "").replace(/\[.*$/, "").trim().toLowerCase();
  if (!clean) return 0.5;
  const sCount = (clean.match(/s/g) || []).length;
  const total = Math.max(1, clean.length);
  return Math.round((sCount / total) * 1000) / 1000;
}

/**
 * Parse a GUMBridge / WebAnno TSV 3.2 document into sentences, mentions, entity clusters, and gold bridging pairs.
 * Faithfully mirrors `utils/llm_full_bridging_resolution.py` (`process_tsv_v2` + `get_entity_information`).
 */
function parseWebAnnoTsv(tsvText, docName = "gumbridge_doc") {
  const lines = String(tsvText || "").split(/\r?\n/);
  const mentions = [];
  const sentences = [];
  let currentSentence = [];
  let currentSentNum = null;
  const tokens = [];
  const bridgetypeByAnaphorMention = new Map();
  const summaries = [];

  for (const rawLine of lines) {
    if (rawLine.startsWith("#Summary")) {
      summaries.push(rawLine.replace(/^#Summary\d+=\s*/, "").trim());
      continue;
    }
    if (rawLine.startsWith("#") || !rawLine.trim()) {
      if (!rawLine.trim() && currentSentence.length > 0) {
        sentences.push(currentSentence);
        currentSentence = [];
        currentSentNum = null;
      }
      continue;
    }

    const cols = rawLine.split("\t");
    while (cols.length < 9) cols.push("_");

    const tokenIndex = cols[0];
    const token = cols[2];
    const entityTypes = cols[3];
    const infoStats = cols[4];
    const saliences = cols[5];
    const corefTypes = cols[7];
    const corefLinks = cols[8];

    const sentNum = tokenIndex.split("-")[0];
    if (currentSentNum !== null && sentNum !== currentSentNum && currentSentence.length > 0) {
      sentences.push(currentSentence);
      currentSentence = [];
    }
    currentSentNum = sentNum;
    currentSentence.push(token);
    tokens.push(token);

    for (const ent of splitAnnotationCell(entityTypes)) {
      const mId = parseInt(String(ent.id).replace(/\D+/g, ""), 10);
      if (!Number.isFinite(mId) || mId <= 0) continue;
      const idx = mId - 1;
      while (mentions.length <= idx) {
        mentions.push({
          id: mentions.length + 1,
          text: "",
          etype: "abstract",
          span: [],
          infstat: null,
          salience: 0.5,
          coref: [],
          bridge: [],
          bridgetype: null,
          entId: null,
        });
      }
      const m = mentions[idx];
      if (!m.text) {
        m.text = token;
        m.etype = ent.label || "abstract";
        m.span = [tokenIndex];
      } else {
        m.text += " " + token;
        m.span.push(tokenIndex);
      }
    }

    for (const inf of splitAnnotationCell(infoStats)) {
      const mId = parseInt(String(inf.id).replace(/\D+/g, ""), 10);
      if (!Number.isFinite(mId) || mId <= 0 || mId > mentions.length) continue;
      if (mentions[mId - 1].infstat === null) {
        mentions[mId - 1].infstat = inf.label;
      }
    }

    for (const sal of splitAnnotationCell(saliences)) {
      const mId = parseInt(String(sal.id).replace(/\D+/g, ""), 10);
      if (!Number.isFinite(mId) || mId <= 0 || mId > mentions.length) continue;
      mentions[mId - 1].salience = parseSalienceScore(sal.label);
    }

    const ctList = String(corefTypes || "_").split("|");
    const clList = String(corefLinks || "_").split("|");
    for (let i = 0; i < Math.min(ctList.length, clList.length); i++) {
      const ct = ctList[i];
      const cl = clList[i];
      if (!ct || ct === "_" || !cl || !cl.includes("[")) continue;
      const inside = cl.split("[")[1].split("]")[0];
      const [linkMenStr, currMenStr] = inside.split("_");
      const linkMenId = parseInt(linkMenStr, 10);
      const currMenId = parseInt(currMenStr, 10);
      if (!Number.isFinite(linkMenId) || !Number.isFinite(currMenId) || currMenId <= 0 || currMenId > mentions.length) continue;
      if (ct.includes("bridge")) {
        if (ct.includes(":")) {
          bridgetypeByAnaphorMention.set(linkMenId, ct.split(":")[1]);
        }
        mentions[currMenId - 1].bridge.push(linkMenId);
      } else {
        mentions[currMenId - 1].coref.push(linkMenId);
      }
    }
  }
  if (currentSentence.length > 0) sentences.push(currentSentence);

  for (const [mId, bt] of bridgetypeByAnaphorMention.entries()) {
    if (mId > 0 && mId <= mentions.length) {
      mentions[mId - 1].bridgetype = bt;
    }
  }

  // Build entity coreference clusters
  const entities = [];
  const entityMentionMap = new Map();
  for (const m of mentions) {
    if (!m.text) continue;
    let entId;
    if (entityMentionMap.has(m.id)) {
      entId = entityMentionMap.get(m.id);
      if (!entities[entId].corefMentionIds.includes(m.id)) {
        entities[entId].corefMentionIds.push(m.id);
      }
    } else {
      entId = entities.length;
      entities.push({
        id: entId,
        firstMentionText: m.text,
        etype: m.etype,
        salience: m.salience,
        corefMentionIds: [m.id],
      });
      entityMentionMap.set(m.id, entId);
    }
    for (const cId of m.coref) {
      entityMentionMap.set(cId, entId);
    }
  }
  for (const ent of entities) {
    for (const mId of ent.corefMentionIds) {
      if (mId > 0 && mId <= mentions.length) {
        mentions[mId - 1].entId = ent.id;
        ent.salience = Math.max(ent.salience, mentions[mId - 1].salience || 0);
      }
    }
  }

  const goldBridges = [];
  for (const m of mentions) {
    for (const anaMentionId of m.bridge) {
      const ana = mentions[anaMentionId - 1];
      if (!ana || !ana.text) continue;
      if (ana.infstat === "split" || ana.infstat === "split_candidate") continue;
      const anteEnt = m.entId !== null ? entities[m.entId] : null;
      const priorIds = anteEnt ? anteEnt.corefMentionIds.filter((id) => id < ana.id) : [];
      const closestAnteId = priorIds.length ? Math.max(...priorIds) : m.id;
      const ante = mentions[closestAnteId - 1] || m;
      const rawSub = String(ana.bridgetype || "other").trim();
      const subtypes = rawSub
        .split(";")
        .map((s) => s.trim())
        .filter((s) => SUBTYPE_SET.has(s));
      if (!subtypes.length) subtypes.push("other");
      const anteAnswers = anteEnt
        ? Array.from(new Set(anteEnt.corefMentionIds.map((id) => mentions[id - 1]?.text).filter(Boolean)))
        : [ante.text];
      goldBridges.push({
        anaphorMentionId: ana.id,
        antecedentMentionId: ante.id,
        anaphor: ana.text,
        antecedent: ante.text,
        antecedentClusterTexts: anteAnswers,
        subtypes,
        subtypeString: subtypes.join(";"),
        anaphorSent: ana.span[0] ? parseInt(ana.span[0].split("-")[0], 10) : null,
        antecedentSent: ante.span[0] ? parseInt(ante.span[0].split("-")[0], 10) : null,
      });
    }
  }

  const genreMatch = String(docName).match(/^(?:GUM|GENTLE)_([a-z]+)_/i);
  return {
    docName,
    genre: genreMatch ? genreMatch[1].toLowerCase() : "unknown",
    text: sentences.map((s) => s.join(" ")).join("\n"),
    sentences: sentences.map((s) => s.join(" ")),
    tokenCount: tokens.length,
    summaries,
    mentions: mentions.filter((m) => Boolean(m.text)),
    entities,
    bridges: goldBridges,
  };
}

function splitIntoDiscourseWindows(text, { windowChars = 1150, overlapChars = 200, maxChunks = 6 } = {}) {
  const clean = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  if (clean.length <= windowChars) {
    return [{ index: 0, startChar: 0, endChar: clean.length, text: clean }];
  }
  const windows = [];
  let start = 0;
  while (start < clean.length && windows.length < maxChunks) {
    let end = Math.min(clean.length, start + windowChars);
    if (end < clean.length) {
      const slice = clean.slice(start, end);
      const breakIdx = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(". "), slice.lastIndexOf("? "), slice.lastIndexOf("! "));
      if (breakIdx > windowChars * 0.55) {
        end = start + breakIdx + 1;
      }
    }
    windows.push({
      index: windows.length,
      startChar: start,
      endChar: end,
      text: clean.slice(start, end).trim(),
    });
    if (end >= clean.length) break;
    start = Math.max(start + 1, end - overlapChars);
  }
  return windows;
}

function findSpanInText(fullText, needle, minOffset = 0, maxOffset = Infinity) {
  const raw = String(needle || "").trim();
  if (!raw) return null;
  const hayLower = String(fullText || "").toLowerCase();
  const needleLower = raw.toLowerCase();
  let idx = hayLower.indexOf(needleLower, Math.max(0, minOffset));
  if (idx < 0 || idx > maxOffset) {
    idx = hayLower.indexOf(needleLower);
  }
  if (idx < 0) {
    const stripped = needleLower.replace(/^(?:the|a|an)\s+/i, "").trim();
    if (stripped.length >= 3) {
      idx = hayLower.indexOf(stripped, Math.max(0, minOffset));
      if (idx < 0) idx = hayLower.indexOf(stripped);
      if (idx >= 0) {
        return {
          text: fullText.slice(idx, idx + stripped.length),
          charStart: idx,
          charEnd: idx + stripped.length,
        };
      }
    }
    return null;
  }
  return {
    text: fullText.slice(idx, idx + raw.length),
    charStart: idx,
    charEnd: idx + raw.length,
  };
}

function violatesNegativeRule(antecedent, anaphor, fullText, anteSpan, anaSpan) {
  const aLow = normalizeTextForMatch(antecedent);
  const bLow = normalizeTextForMatch(anaphor);
  if (!aLow || !bLow) return "empty_span";
  if (aLow === bLow) return "coreference_identical";

  // Explicit possessive rule: e.g. "his house", "their car", "my laptop", "its door"
  if (/^(?:his|her|their|its|my|our|your)\s+/i.test(bLow)) {
    return "explicit_possessive";
  }

  // Bridging-contained rule: e.g. "the door of the house" when antecedent "the house" is inside anaphor
  if (bLow.includes(aLow) && /\b(?:of|in|on|from|for|at|with)\b/i.test(bLow)) {
    return "bridging_contained";
  }

  // Ensure antecedent actually precedes anaphor when both spans are resolved
  if (anteSpan && anaSpan && anteSpan.charStart >= anaSpan.charStart) {
    if (anteSpan.charStart === anaSpan.charStart || anaSpan.charEnd <= anteSpan.charEnd) {
      return "overlapping_or_contained";
    }
  }
  return null;
}

function buildExtractionSystemPrompt() {
  const taxLines = GUMBRIDGE_TAXONOMY.map((t) => `- ${t.id}: ${t.description} (${t.example})`).join("\n");
  return [
    "Extract salient entities and GUMBridge bridging pairs from text.",
    "A bridging pair links an EARLIER exact 'antecedent' substring from the text to a LATER non-identical exact 'anaphor' substring whose meaning depends on it.",
    "Aim for broad subtype coverage across ALL 11 GUMBridge subtypes when genuinely supported by the text:",
    taxLines,
    "STRICT NEGATIVE RULES:",
    "1. Skip identical coreference (same entity repeated).",
    "2. Skip 'X of Y' bridging-contained phrases.",
    "3. Skip generics/world-knowledge without an explicit prior antecedent substring in the text.",
    "4. Skip explicit possessives ('his X', 'her X', 'their X', 'its X', 'my X', 'our X').",
    "5. Both antecedent and anaphor MUST appear verbatim in the text, with antecedent appearing BEFORE anaphor.",
    'Return ONLY valid JSON (no markdown fences): {"entities":[{"label":"exact phrase","type":"person|place|object|abstract|event|time","infstat":"new|giv|acc"}],"bridges":[{"antecedent":"earlier exact phrase","anaphor":"later exact phrase","subtypes":["entity-associative"],"confidence":0.85,"rationale":"short reason","resolvedDate":null}]}',
  ].join("\n");
}

function extractCueCandidate(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return null;
  const patterns = [
    /\b((?:app|host|device|room|singleton):[a-z0-9_.:-]+)\b/i,
    /\b((?:apps|shared|controller|scripts|agent|docs|firmware|android-bridge)\/[A-Za-z0-9_./-]+\.(?:js|mjs|cjs|py|sh|java|cpp|h|sql|md))\b/,
    /\b((?:android|node|worker|workstation|gpu-host|media-box|game-host|mac-host)-[a-z0-9-]+|tablet-\d+|boox)\b/i,
    /\b((?:pocket-call|knowledge-graph|video-studio|home-hub|disc-caster|media-caster|sound-caster|game-caster|even-caster|cad-studio|vision-lab|esp-flasher|riddles-diary|waymark|mosquitto|zigbee2mqtt|node-red|frigate|cluster-bridge|ClusterBridge))\b/i,
    /\b(the\s+(?:[a-z0-9_-]+\s+){0,2}(?:phone|node|app|bridge|server|broker|plug|lock|light|sensor|lamp|tv|speaker|camera|door|window|battery|screen|video|short|sheet|blog|roadmap|vault|database|db|table|route|endpoint|script|file|worker|container|cluster|daemon|service|agent|rig|sprite|joint|frame))\b/i,
  ];
  for (const re of patterns) {
    const m = clean.match(re);
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

const ANAPHORA_CUE_RULES = [
  { re: /\b(it|its|that|this)\b/i, subtype: "entity-associative" },
  { re: /\b(them|those|these)\b/i, subtype: "set-member" },
  { re: /\b(the\s+other(?:\s+one)?|another\s+one)\b/i, subtype: "comparison-sense" },
  { re: /\b(the\s+(?:door|roof|screen|battery|sensor|logs?|port|service|config|error|crash|token|key|table|schema|route|endpoint|file|code|branch|build|frame|audio|voice|joint|rig|arm|leg|battery))\b/i, subtype: "entity-meronomy" },
  { re: /\b((?:the\s+)?(?:previous|following|next|same|earlier|last)\s+(?:one|week|day|run|build|version|deploy|session|call|file|node|app|turn))\b/i, subtype: "comparison-relative" },
];

/**
 * Deterministic, zero-latency (<5ms) pragmatic bridging resolver for live conversational queries.
 * Resolves definite/comparative/relational anaphora against recent conversation turns,
 * federated discourse entities (doc-discourse.db), and code-graph symbols (code-graph.db).
 */
function resolveConversationalQuery(query, { recentTurns = [], discourseStore = null, codeStore = null } = {}) {
  const originalQuery = String(query || "").trim();
  if (!originalQuery) {
    return { originalQuery: "", expandedQuery: "", resolutions: [] };
  }

  const resolutions = [];
  const seenKeys = new Set();
  const queryLow = originalQuery.toLowerCase();

  const pushResolution = (anaphor, antecedent, subtype, source, confidence = 0.72) => {
    const ana = String(anaphor || "").trim();
    const ante = String(antecedent || "").trim();
    if (!ana || !ante) return;
    if (normalizeTextForMatch(ana) === normalizeTextForMatch(ante)) return;
    if (queryLow.includes(normalizeTextForMatch(ante))) return;
    const key = `${normalizeTextForMatch(ana)}->${normalizeTextForMatch(ante)}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    resolutions.push({
      anaphor: ana,
      antecedent: ante,
      subtype: subtype || "entity-associative",
      source,
      confidence: Math.round(Number(confidence) * 1000) / 1000,
    });
  };

  // 1. Check recent conversation turns (most recent first)
  const turnTexts = (Array.isArray(recentTurns) ? recentTurns : [])
    .slice(-6)
    .reverse()
    .map((t) => (typeof t === "string" ? t : String((t && (t.text || t.content || t.message)) || "")))
    .filter((t) => t.trim().length > 0);

  let hasTriggerCue = false;
  for (const rule of ANAPHORA_CUE_RULES) {
    const m = originalQuery.match(rule.re);
    if (!m || !m[1]) continue;
    hasTriggerCue = true;
    const anaphor = m[1];
    // Prefer a salient entity from recent turns
    if (turnTexts.length > 0) {
      for (const tt of turnTexts) {
        const cand = extractCueCandidate(tt);
        if (cand) {
          pushResolution(anaphor, cand, rule.subtype, "recent-turns", 0.78);
          break;
        }
      }
    }
    if (resolutions.length >= 3) break;
  }

  // 2. If trigger cue or short/elliptical query, check discourseStore for high-salience bridged antecedent
  if ((hasTriggerCue || originalQuery.split(/\s+/).length <= 7) && discourseStore && typeof discourseStore.searchDiscourse === "function") {
    try {
      const hits = discourseStore.searchDiscourse(originalQuery, { limit: 3 }) || [];
      for (const h of hits) {
        const full = typeof discourseStore.getDoc === "function" ? discourseStore.getDoc(h.docId) : null;
        const bridges = (full && Array.isArray(full.bridges) ? full.bridges : []) || [];
        for (const b of bridges) {
          const anaLow = normalizeTextForMatch(b.anaphor);
          if (anaLow && anaLow.length >= 3 && queryLow.includes(anaLow)) {
            pushResolution(
              b.anaphor,
              b.antecedent,
              Array.isArray(b.subtypes) && b.subtypes[0] ? b.subtypes[0] : "entity-associative",
              `discourse:${h.docId}`,
              Math.min(0.95, Number(b.confidence) || 0.76)
            );
          }
          if (resolutions.length >= 4) break;
        }
        if (resolutions.length >= 4) break;
      }
    } catch {}
  }

  // 3. Check codeStore for concrete repo path / owner / symbol bridges mentioned in turns or query
  if (hasTriggerCue && codeStore && typeof codeStore.searchCode === "function" && turnTexts.length > 0) {
    try {
      const seedText = turnTexts[0].slice(0, 160);
      const cHits = codeStore.searchCode(seedText, { limit: 2 }) || [];
      if (cHits.length > 0 && resolutions.length < 4) {
        const top = cHits[0];
        if (top && top.filePath) {
          pushResolution(
            resolutions[0] ? resolutions[0].anaphor : "it",
            top.filePath,
            "comparison-sense",
            "code-graph",
            0.66
          );
        }
      }
    } catch {}
  }

  const expandedTerms = [];
  for (const r of resolutions) {
    if (!expandedTerms.includes(r.antecedent)) expandedTerms.push(r.antecedent);
  }
  const expandedQuery = expandedTerms.length
    ? `${originalQuery} (${expandedTerms.join(", ")})`
    : originalQuery;

  return {
    originalQuery,
    expandedQuery,
    resolutions,
  };
}

function heuristicExtractWindow(windowText, anchorDate = null) {
  const entities = [];
  const bridges = [];
  const seenEnt = new Set();

  // Extract capitalized multi-word / proper entities, repo paths, & noun chunks
  const npMatches = windowText.match(/\b(?:[A-Z][a-zA-Z0-9_-]{1,}(?:\s+[A-Z][a-zA-Z0-9_-]{1,})*|(?:the|a|an|this|that|another|other|following)\s+[a-z][a-z0-9-]{2,}(?:\s+[a-z][a-z0-9-]{2,})?)\b/g) || [];
  for (const raw of npMatches) {
    const clean = raw.trim();
    const key = clean.toLowerCase();
    if (seenEnt.has(key) || clean.length < 3) continue;
    seenEnt.add(key);
    entities.push({
      label: clean,
      type: /^[A-Z]/.test(clean) ? "person" : "object",
      infstat: /^(?:the|that)\b/i.test(clean) ? "acc" : "new",
      mentions: [clean],
    });
  }

  // Extract code file mentions as technical entities
  const codeMentions = windowText.match(/\b(?:apps|shared|controller|scripts|agent|docs|firmware|android-bridge)\/[A-Za-z0-9_./-]+\.(?:js|mjs|cjs|py|sh|java|cpp|h|sql|md)\b/g) || [];
  for (const cm of codeMentions) {
    const key = cm.toLowerCase();
    if (seenEnt.has(key)) continue;
    seenEnt.add(key);
    entities.push({ label: cm, type: "object", infstat: "giv", mentions: [cm] });
  }

  // Deterministic bridging cue patterns for offline tests / zero-GPU fallback & hybrid boost
  const cueRules = [
    {
      re: /\b((?:the\s+)?(?:following|next|previous)\s+(?:week|day|month|morning|evening|year|session|version|build|run|spring|summer|winter|autumn|fall))\b/gi,
      subtype: "comparison-time",
      anteRe: /\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?|\d{4}-\d{2}-\d{2}|v\d+\.\d+\.\d+)(?:\s+\d{1,2}(?:st|nd|rd|th)?)?\b/i,
    },
    {
      re: /\b((?:another|other|similar)\s+[a-z]+|a\s+[A-Z][a-z]+\s+one|the\s+other\s+one)\b/g,
      subtype: "comparison-sense",
      anteRe: /\b(?:the|a|an)\s+[A-Za-z][a-z]+\s+[a-z]{3,}\b/,
    },
    {
      re: /\b((?:the\s+)?(?:other|second|third|next|older|newer|larger|smaller|faster|same)\s+(?:app|node|phone|room|door|chapter|book|model|file|sheet|machine|robot|radio|signal|version|build|tier|station|house|road|card|bridge|one))\b/gi,
      subtype: "comparison-relative",
      anteRe: /\b(?:a|an|the|first|one)\s+(?:app|node|phone|room|door|chapter|book|model|file|sheet|machine|robot|radio|signal|version|build|tier|station|house|road|card|bridge|sweeper|archive)\b/i,
    },
    {
      re: /\b(the\s+(?:door|roof|screen|battery|sensor|kitchen|deductible|driver|author|title|chapter|engine|wheels|handle|plug|cord|port|logs?|config|schema|table|endpoint|route|service|daemon|agent|token|key|socket|pipe|frame|rig|joint|voice|audio|porch|window|margin|reactor|console|speaker|antenna|dial|switch))\b/gi,
      subtype: "entity-meronomy",
      anteRe: /\b(?:a|an|the)\s+(?:house|car|policy|insurance|book|phone|device|room|wedding|play|office|laptop|cluster|server|app|video|short|database|sqlite|api|broker|container|bridge|script|model|pipeline|node|radio|station|city|archive|sanctum|foundry|sweeper|bus|cabinet)\b/i,
    },
    {
      re: /\b(the\s+(?:handler|caller|subscriber|publisher|worker|client|server|response|payload|migration|backup|restart|deploy|build|fix|patch|error|crash|timeout|failure|signal|broadcast|listener|operator|caretaker|steward|guard|audience))\b/gi,
      subtype: "entity-associative",
      anteRe: /\b(?:apps|shared|controller|scripts|agent|firmware)\/[A-Za-z0-9_./-]+\.(?:js|mjs|cjs|py|sh|java|cpp|h|sql)|(?:a|an|the)\s+(?:endpoint|route|topic|table|service|app|script|deploy|request|broker|node|phone|radio|station|city|reactor|archive|war|riot|broadcast)\b/i,
    },
    {
      re: /\b(the\s+(?:latency|framerate|temperature|warmth|silence|quiet|hum|static|weight|smell|scent|aroma|color|rhythm|schema|protocol|throughput|budget|tension|glow|light|cold|heat|rust|dust|salt|ache|size|length|speed|delay|volume|brightness|clarity|shape))\b/gi,
      subtype: "entity-property",
      anteRe: /\b(?:a|an|the)\s+(?:house|room|city|station|radio|reactor|machine|robot|sweeper|porch|fire|candle|coffee|tea|book|paper|voice|app|server|cluster|node|bridge|network|video|audio|stream|game|model|screen|engine|city|winter|afternoon)\b/i,
    },
    {
      re: /\b(?:produces|generates|compiles to|renders into|transforms into|outputs|unlocks|leaves behind|triggers|builds|turns into|becomes|creates|emits)\s+((?:the|a|an)\s+[a-z][a-z0-9_-]*(?:\s+[a-z][a-z0-9_-]*)?)\b/gi,
      subtype: "entity-resultative",
      anteRe: /\b(?:a|an|the)\s+(?:pipeline|script|compiler|encoder|builder|sync|collector|model|reactor|fire|storm|riot|breach|sweeper|foundry|engine|app|server|service|query|index|extract(?:or)?|dough|command|prompt|call|test|deploy|video|book)\b/i,
    },
    {
      re: /\b((?:the\s+(?:first|last|oldest|youngest|smallest|largest|lead|lone|only)\s+(?:one|app|node|phone|machine|robot|tier|chapter|sheet|room|file|worker|door|book|station))|(?:a\s+single\s+(?:app|node|phone|machine|robot|tier|chapter|sheet|room|file|worker|voice|signal|light)))\b/gi,
      subtype: "set-member",
      anteRe: /\b(?:the\s+)?(?:apps|nodes|phones|machines|robots|tiers|chapters|sheets|rooms|files|workers|devices|books|stations|services|tools|sensors|plugs|speakers|agents|models|circuits|people|survivors|volunteers)\b/i,
    },
    {
      re: /\b((?:the\s+(?:remaining|older|newer|smaller|larger|active|quiet|broken|retired|other|rest)\s+(?:apps|nodes|phones|machines|robots|tiers|chapters|sheets|rooms|files|workers|devices|books|services|sensors|lights|ones))|(?:some\s+(?:apps|nodes|phones|machines|robots|tiers|chapters|sheets|rooms|files|workers|devices)))\b/gi,
      subtype: "set-subset",
      anteRe: /\b(?:the\s+)?(?:apps|nodes|phones|machines|robots|tiers|chapters|sheets|rooms|files|workers|devices|books|services|tools|sensors|plugs|speakers|agents|models|circuits|people|survivors)\b/i,
    },
    {
      re: /\b(the\s+(?:morning|afternoon|evening|night|dawn|dusk|first\s+half|second\s+half|final\s+hour|beginning|end|opening|middle|closing)|phase\s+(?:one|two|three|four|\d+)|stage\s+(?:one|two|three|four|\d+)|that\s+(?:winter|summer|spring|autumn|fall|night|morning))\b/gi,
      subtype: "set-span-interval",
      anteRe: /\b(?:a|an|the|last|this|every|many|one|three|four|ten)?\s*(?:week|day|month|year|season|seasons|winter|summer|spring|autumn|journey|trip|sprint|part|plan|war|decade|afternoon|evening|morning|life|cycle|tour|campaign)\b/i,
    },
    {
      re: /\b(the\s+(?:consequence|aftermath|reason|trade-off|tradeoff|echo|remainder|gap|cost|risk|lesson|shift|pattern|fallback))\b/gi,
      subtype: "other",
      anteRe: /\b(?:a|an|the)\s+(?:breach|crash|outage|riot|migration|decision|change|promise|goodbye|loss|quiet|silence|deploy|upgrade|refactor|experiment|benchmark|sync|failure|collapse|fire|rumor)\b/i,
    },
  ];

  for (const rule of cueRules) {
    let m;
    while ((m = rule.re.exec(windowText)) !== null) {
      const ana = m[1];
      const before = windowText.slice(0, m.index);
      const anteMatch = before.match(rule.anteRe);
      if (anteMatch && anteMatch[0]) {
        bridges.push({
          antecedent: anteMatch[0],
          anaphor: ana,
          subtypes: [rule.subtype],
          confidence: 0.68,
          rationale: `Heuristic ${rule.subtype} cue`,
          resolvedDate: rule.subtype === "comparison-time" && anchorDate ? anchorDate : null,
        });
      }
    }
  }
  return { entities: entities.slice(0, 24), bridges: bridges.slice(0, 16) };
}

function buildDecontextualizedText(rawText, bridges) {
  if (!rawText || !Array.isArray(bridges) || !bridges.length) return String(rawText || "");
  const ordered = bridges
    .filter((b) => Number.isFinite(b.anaCharStart) && Number.isFinite(b.anaCharEnd) && b.anaCharEnd > b.anaCharStart)
    .sort((a, b) => b.anaCharStart - a.anaCharStart);

  let out = String(rawText);
  let lastReplacedStart = Infinity;
  for (const b of ordered) {
    if (b.anaCharEnd > lastReplacedStart) continue;
    const tag = `[${b.subtypes[0]} -> ${b.antecedent}]`;
    out = `${out.slice(0, b.anaCharEnd)} ${tag}${out.slice(b.anaCharEnd)}`;
    lastReplacedStart = b.anaCharStart;
  }
  return out;
}

/**
 * Extract document-level entities, coref mentions, graded salience, and GUMBridge typed bridging links.
 * Supports hybrid cheap-AGY extraction (gemini-helium-low), local Ollama fallback, and deterministic heuristic merge.
 */
async function extractDocumentDiscourse(
  {
    docId = null,
    title = "",
    text = "",
    genre = "general",
    sourceKind = "document",
    parentNodeId = null,
    anchorDate = null,
    privacyScope = "private",
    subgraphId = "",
    domain = null,
  } = {},
  {
    agyExtractor = null,
    useAgy = false,
    agyModel = null,
    localAi = null,
    model = "qwen2.5:3b",
    mode = "auto",
    maxChunks = 5,
    windowChars = 1150,
    timeoutMs = 25000,
    agyTimeoutMs = 45000,
  } = {}
) {
  const safePrivacy = String(privacyScope || "private").toLowerCase();
  if (safePrivacy === "vault") {
    return { ok: false, rejected: "vault", docId: docId || null };
  }
  const resolvedDomain = String(domain || inferDomain(sourceKind, genre)).trim() || "engineering";
  const resolvedSubgraphId = String(subgraphId || "").trim();
  const fullText = String(text || "").trim();
  const resolvedDocId = docId || `doc_${slugify(title || "untitled")}_${Date.now()}`;

  const wantsAgy = mode === "agy" || mode === "hybrid-agy" || (mode === "auto" && (useAgy || Boolean(agyExtractor)));
  const activeAgy = wantsAgy
    ? agyExtractor || createAgyJsonExtractor({ model: agyModel, timeoutMs: agyTimeoutMs })
    : null;
  const agyReady = Boolean(activeAgy && typeof activeAgy.extractJson === "function" && (!activeAgy.available || activeAgy.available()));

  // Use wider windows when calling AGY so an entire chapter/doc completes in 1-2 fast calls
  const effWindowChars = agyReady ? Math.max(windowChars, 3200) : windowChars;
  const effMaxChunks = agyReady ? Math.min(maxChunks, 2) : maxChunks;
  const windows = splitIntoDiscourseWindows(fullText, { windowChars: effWindowChars, overlapChars: 220, maxChunks: effMaxChunks });
  const sysPrompt = buildExtractionSystemPrompt();

  const rawEntities = [];
  const rawBridges = [];
  let extractorUsed = "heuristic";
  let localAiDead = false;

  for (const w of windows) {
    let parsed = null;
    let windowBackend = null;

    if (agyReady && mode !== "heuristic" && mode !== "llm") {
      const prompt = [
        `Document Title: ${title || resolvedDocId} (genre: ${genre}, source: ${sourceKind}${anchorDate ? `, date: ${anchorDate}` : ""})`,
        `Text Window (${w.index + 1}/${windows.length}):`,
        w.text,
      ].join("\n\n");
      try {
        const res = await activeAgy.extractJson({
          system: sysPrompt,
          prompt,
          timeoutMs: agyTimeoutMs,
        });
        if (res && res.ok && res.data && typeof res.data === "object") {
          parsed = res.data;
          windowBackend = `agy:${res.model || activeAgy.model || "gemini-helium-low"}`;
          extractorUsed = windowBackend;
        }
      } catch {}
    }

    if (!parsed && !localAiDead && mode !== "heuristic" && mode !== "agy" && localAi && typeof localAi.extractJson === "function") {
      const prompt = [
        `Document Title: ${title || resolvedDocId} (genre: ${genre}${anchorDate ? `, date: ${anchorDate}` : ""})`,
        `Text Window (${w.index + 1}/${windows.length}):`,
        w.text,
      ].join("\n\n");
      try {
        const res = await localAi.extractJson({
          model,
          system: sysPrompt,
          prompt,
          timeoutMs,
          options: { temperature: 0.1, num_predict: 320, num_ctx: 1536 },
        });
        if (res && res.ok && res.data && typeof res.data === "object") {
          parsed = res.data;
          windowBackend = `ollama:${model}`;
          extractorUsed = windowBackend;
        } else if (res && res.error && /ECONNREFUSED|ENOTFOUND|fetch failed|timeout|abort/i.test(String(res.error))) {
          localAiDead = true;
        }
      } catch {
        localAiDead = true;
      }
    }

    const wantHeuristic = mode === "heuristic" || mode === "auto" || mode === "hybrid-agy" || (!parsed && mode !== "agy");
    const heur = wantHeuristic ? heuristicExtractWindow(w.text, anchorDate) : null;
    if (parsed && heur && (mode === "auto" || mode === "hybrid-agy")) {
      // Hybrid merge: keep LLM entities/bridges first and boost with deterministic heuristic pairs
      // whose anaphor was not already bridged by the LLM (prevents duplicate pairs).
      const seenPair = new Set(
        (Array.isArray(parsed.bridges) ? parsed.bridges : [])
          .filter((b) => b && b.antecedent && b.anaphor)
          .map((b) => `${normalizeTextForMatch(b.antecedent)}->${normalizeTextForMatch(b.anaphor)}`)
      );
      const seenAnaphor = new Set(
        (Array.isArray(parsed.bridges) ? parsed.bridges : [])
          .filter((b) => b && b.anaphor)
          .map((b) => normalizeTextForMatch(b.anaphor))
      );
      const mergedBridges = [...(Array.isArray(parsed.bridges) ? parsed.bridges : [])];
      for (const hb of heur.bridges || []) {
        const k = `${normalizeTextForMatch(hb.antecedent)}->${normalizeTextForMatch(hb.anaphor)}`;
        const anaK = normalizeTextForMatch(hb.anaphor);
        if (!seenPair.has(k) && !seenAnaphor.has(anaK)) {
          seenPair.add(k);
          seenAnaphor.add(anaK);
          mergedBridges.push(hb);
        }
      }
      const seenEnt = new Set(
        (Array.isArray(parsed.entities) ? parsed.entities : [])
          .filter((e) => e && e.label)
          .map((e) => normalizeTextForMatch(e.label))
      );
      const mergedEntities = [...(Array.isArray(parsed.entities) ? parsed.entities : [])];
      for (const he of heur.entities || []) {
        const k = normalizeTextForMatch(he.label);
        if (!seenEnt.has(k)) {
          seenEnt.add(k);
          mergedEntities.push(he);
        }
      }
      parsed = { entities: mergedEntities, bridges: mergedBridges };
      extractorUsed = `hybrid:${windowBackend || model}+heuristic`;
    } else if (!parsed && heur) {
      parsed = heur;
    }
    if (!parsed) continue;
    for (const e of Array.isArray(parsed.entities) ? parsed.entities : []) {
      if (e && e.label) rawEntities.push({ ...e, windowOffset: w.startChar });
    }
    for (const b of Array.isArray(parsed.bridges) ? parsed.bridges : []) {
      if (b && b.antecedent && b.anaphor) rawBridges.push({ ...b, windowOffset: w.startChar, windowEnd: w.endChar });
    }
  }

  // Merge entities by normalized label
  const entityByKey = new Map();
  const mentions = [];

  function ensureEntity(label, { type = "abstract", infstat = "new", mentionsList = [] } = {}) {
    const clean = String(label || "").trim();
    if (!clean) return null;
    const key = normalizeTextForMatch(clean);
    if (!key) return null;
    let ent = entityByKey.get(key);
    if (!ent) {
      ent = {
        entityKey: `${slugify(clean) || "ent"}_${entityByKey.size + 1}`,
        label: clean,
        type: String(type || "abstract").toLowerCase(),
        infstat: ["new", "giv", "acc", "split"].includes(String(infstat).toLowerCase())
          ? String(infstat).toLowerCase()
          : "new",
        mentionCount: 0,
        bridgeInDegree: 0,
        bridgeOutDegree: 0,
        salience: 0.2,
        mentions: [],
      };
      entityByKey.set(key, ent);
    }
    const candidateMentions = Array.from(new Set([clean, ...(Array.isArray(mentionsList) ? mentionsList : [])]));
    for (const mText of candidateMentions) {
      const span = findSpanInText(fullText, mText);
      const mKey = `${ent.entityKey}:${normalizeTextForMatch(mText)}:${span ? span.charStart : -1}`;
      if (!ent.mentions.some((x) => x._key === mKey)) {
        const rec = {
          _key: mKey,
          entityKey: ent.entityKey,
          text: span ? span.text : mText,
          charStart: span ? span.charStart : null,
          charEnd: span ? span.charEnd : null,
          infstat: ent.mentions.length === 0 ? ent.infstat : "giv",
        };
        ent.mentions.push(rec);
        mentions.push(rec);
      }
    }
    ent.mentionCount = ent.mentions.length;
    return ent;
  }

  for (const re of rawEntities) {
    ensureEntity(re.label, { type: re.type, infstat: re.infstat, mentionsList: re.mentions });
  }

  // Validate and deduplicate bridges against GUMBridge negative rules
  const validatedBridges = [];
  const seenBridgeKeys = new Set();
  const subtypeCounts = {};
  const resolvedAnchorDates = new Set();

  for (const rb of rawBridges) {
    const anteText = String(rb.antecedent || "").trim();
    const anaText = String(rb.anaphor || "").trim();
    const anteSpan = findSpanInText(fullText, anteText, rb.windowOffset || 0, rb.windowEnd || Infinity);
    const anaSpan = findSpanInText(
      fullText,
      anaText,
      anteSpan ? anteSpan.charEnd : rb.windowOffset || 0,
      rb.windowEnd || Infinity
    );

    const violation = violatesNegativeRule(anteText, anaText, fullText, anteSpan, anaSpan);
    if (violation) continue;
    // Grounding requirement: at least one side must actually match source text (or both when fullText > 0)
    if (fullText.length > 0 && (!anteSpan || !anaSpan)) continue;

    const rawSubs = Array.isArray(rb.subtypes)
      ? rb.subtypes
      : String(rb.subtypes || rb.subtype || "entity-associative").split(";");
    const subtypes = Array.from(
      new Set(
        rawSubs
          .map((s) => String(s || "").trim().toLowerCase())
          .filter((s) => SUBTYPE_SET.has(s))
      )
    );
    if (!subtypes.length) subtypes.push("entity-associative");

    const bKey = `${normalizeTextForMatch(anteSpan ? anteSpan.text : anteText)}->${normalizeTextForMatch(anaSpan ? anaSpan.text : anaText)}`;
    if (seenBridgeKeys.has(bKey)) continue;
    seenBridgeKeys.add(bKey);

    const anteEnt = ensureEntity(anteSpan ? anteSpan.text : anteText, { infstat: "new" });
    const anaEnt = ensureEntity(anaSpan ? anaSpan.text : anaText, { infstat: "acc" });
    if (!anteEnt || !anaEnt || anteEnt.entityKey === anaEnt.entityKey) continue;

    anteEnt.bridgeInDegree += 1;
    anaEnt.bridgeOutDegree += 1;

    const primaryMeta = SUBTYPE_META_MAP.get(subtypes[0]) || SUBTYPE_META_MAP.get("other");
    for (const st of subtypes) {
      subtypeCounts[st] = (subtypeCounts[st] || 0) + 1;
    }

    const conf = Number.isFinite(Number(rb.confidence))
      ? Math.max(0.1, Math.min(1, Number(rb.confidence)))
      : 0.72;
    const resolvedDate = rb.resolvedDate ? String(rb.resolvedDate).trim() : null;
    if (resolvedDate && /^\d{4}-\d{2}-\d{2}/.test(resolvedDate)) {
      resolvedAnchorDates.add(resolvedDate);
    }

    const snipStart = Math.max(0, Math.min(anteSpan.charStart, anaSpan.charStart) - 40);
    const snipEnd = Math.min(fullText.length, Math.max(anteSpan.charEnd, anaSpan.charEnd) + 40);
    const evidenceSnippet = fullText.slice(snipStart, snipEnd).replace(/\s+/g, " ").trim();

    validatedBridges.push({
      antecedent: anteSpan.text,
      anaphor: anaSpan.text,
      antecedentEntityKey: anteEnt.entityKey,
      anaphorEntityKey: anaEnt.entityKey,
      anteCharStart: anteSpan.charStart,
      anteCharEnd: anteSpan.charEnd,
      anaCharStart: anaSpan.charStart,
      anaCharEnd: anaSpan.charEnd,
      subtypes,
      subtypeString: subtypes.join(";"),
      family: primaryMeta.family,
      kgEdgeHint: primaryMeta.kgEdgeHint,
      confidence: Math.round(conf * 1000) / 1000,
      rationale: rb.rationale ? String(rb.rationale).slice(0, 240) : "",
      resolvedDate,
      evidenceSnippet,
    });
  }

  // Compute graded salience (0..1) inspired by GUMBridge 5-annotator salience + bridging hub centrality
  const titleLower = String(title || "").toLowerCase();
  const entities = Array.from(entityByKey.values()).map((ent) => {
    const firstPos = ent.mentions.reduce(
      (min, m) => (Number.isFinite(m.charStart) ? Math.min(min, m.charStart) : min),
      fullText.length
    );
    const earlyBonus = fullText.length > 0 ? Math.max(0, 1 - firstPos / Math.max(1, fullText.length)) * 0.2 : 0;
    const freqScore = Math.min(0.35, ent.mentionCount * 0.1);
    const hubScore = Math.min(0.4, ent.bridgeInDegree * 0.2 + ent.bridgeOutDegree * 0.08);
    const titleBonus = titleLower && titleLower.includes(ent.label.toLowerCase()) ? 0.2 : 0;
    const salience = Math.round(Math.min(1, 0.15 + earlyBonus + freqScore + hubScore + titleBonus) * 1000) / 1000;
    return {
      entityKey: ent.entityKey,
      label: ent.label,
      type: ent.type,
      infstat: ent.infstat,
      mentionCount: ent.mentionCount,
      bridgeInDegree: ent.bridgeInDegree,
      bridgeOutDegree: ent.bridgeOutDegree,
      salience,
    };
  });
  entities.sort((a, b) => b.salience - a.salience || b.bridgeInDegree - a.bridgeInDegree);

  const cleanMentions = mentions.map(({ _key, ...rest }) => rest);
  const decontextualizedText = buildDecontextualizedText(fullText, validatedBridges);
  const bridgeAnchors = validatedBridges
    .slice(0, 12)
    .map((b) => `${b.anaphor} (${b.subtypeString} -> ${b.antecedent})`);

  return {
    docId: resolvedDocId,
    parentNodeId: parentNodeId || null,
    title: title || resolvedDocId,
    genre,
    sourceKind,
    privacyScope: ["public", "lan", "private"].includes(safePrivacy) ? safePrivacy : "private",
    subgraphId: resolvedSubgraphId,
    domain: resolvedDomain,
    extractor: extractorUsed,
    rawText: fullText,
    decontextualizedText,
    decontextualizedSummary: decontextualizedText.slice(0, 500),
    bridgeAnchors,
    subtypeCounts,
    resolvedAnchorDates: Array.from(resolvedAnchorDates),
    entities,
    mentions: cleanMentions,
    bridges: validatedBridges,
    updatedAt: new Date().toISOString(),
  };
}

function computeCohensKappa(goldLabels, predLabels) {
  const n = Math.min(goldLabels.length, predLabels.length);
  if (n === 0) return 0;
  const labels = Array.from(new Set([...goldLabels, ...predLabels]));
  if (labels.length <= 1) return goldLabels[0] === predLabels[0] ? 1 : 0;
  let agree = 0;
  const goldCounts = new Map();
  const predCounts = new Map();
  for (let i = 0; i < n; i++) {
    const g = goldLabels[i];
    const p = predLabels[i];
    if (g === p) agree += 1;
    goldCounts.set(g, (goldCounts.get(g) || 0) + 1);
    predCounts.set(p, (predCounts.get(p) || 0) + 1);
  }
  const po = agree / n;
  let pe = 0;
  for (const lbl of labels) {
    pe += ((goldCounts.get(lbl) || 0) / n) * ((predCounts.get(lbl) || 0) / n);
  }
  if (pe >= 1) return po === 1 ? 1 : 0;
  return Math.round(((po - pe) / (1 - pe)) * 1000) / 1000;
}

function f1Metrics(tp, fp, fn) {
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    tp,
    fp,
    fn,
    precision: Math.round(precision * 1000) / 1000,
    recall: Math.round(recall * 1000) / 1000,
    f1: Math.round(f1 * 1000) / 1000,
  };
}

/**
 * Evaluate predicted bridging annotations against GUMBridge gold docs,
 * matching `llm_baseline/baseline_evaluation.py` (anaphor F1, coref-cluster antecedent F1, subtype accuracy & kappa).
 */
function evaluateBridgingPredictions(goldDocs, predByDocName) {
  let anaTp = 0;
  let anaFp = 0;
  let anaFn = 0;
  let anteTp = 0;
  let anteFp = 0;
  let anteFn = 0;
  let subtypeExactMatch = 0;
  let subtypeAnyMatch = 0;
  const kappaGold = [];
  const kappaPred = [];
  const byGenre = {};

  for (const gold of goldDocs || []) {
    const pred = predByDocName[gold.docName] || { bridges: [] };
    const goldBridges = gold.bridges || [];
    const predBridges = pred.bridges || [];
    const gGenre = gold.genre || "unknown";
    if (!byGenre[gGenre]) {
      byGenre[gGenre] = { docs: 0, goldCount: 0, predCount: 0, anaTp: 0, anaFp: 0, anaFn: 0, anteTp: 0, subtypeMatched: 0 };
    }
    byGenre[gGenre].docs += 1;
    byGenre[gGenre].goldCount += goldBridges.length;
    byGenre[gGenre].predCount += predBridges.length;

    const matchedPredIdx = new Set();
    for (const gb of goldBridges) {
      const gAna = normalizeTextForMatch(gb.anaphor);
      const matchIdx = predBridges.findIndex((pb, idx) => {
        if (matchedPredIdx.has(idx)) return false;
        const pAna = normalizeTextForMatch(pb.anaphor);
        return pAna === gAna || (pAna.length >= 4 && gAna.includes(pAna)) || (gAna.length >= 4 && pAna.includes(gAna));
      });
      if (matchIdx >= 0) {
        matchedPredIdx.add(matchIdx);
        anaTp += 1;
        byGenre[gGenre].anaTp += 1;
        const pb = predBridges[matchIdx];
        const pAnte = normalizeTextForMatch(pb.antecedent);
        const clusterNorms = (gb.antecedentClusterTexts || [gb.antecedent]).map(normalizeTextForMatch);
        const anteMatched = clusterNorms.some(
          (ga) => ga === pAnte || (ga.length >= 4 && pAnte.includes(ga)) || (pAnte.length >= 4 && ga.includes(pAnte))
        );
        if (anteMatched) {
          anteTp += 1;
          byGenre[gGenre].anteTp += 1;
        } else {
          anteFp += 1;
          anteFn += 1;
        }
        const gSet = new Set(gb.subtypes || ["other"]);
        const pSet = new Set(pb.subtypes || ["other"]);
        const intersection = Array.from(gSet).filter((s) => pSet.has(s));
        if (intersection.length > 0) subtypeAnyMatch += 1;
        if (intersection.length === gSet.size && gSet.size === pSet.size) {
          subtypeExactMatch += 1;
          byGenre[gGenre].subtypeMatched += 1;
        }
        kappaGold.push(gb.subtypes[0] || "other");
        kappaPred.push(pb.subtypes[0] || "other");
      } else {
        anaFn += 1;
        anteFn += 1;
        byGenre[gGenre].anaFn += 1;
      }
    }
    const unmatchedPred = predBridges.length - matchedPredIdx.size;
    anaFp += unmatchedPred;
    anteFp += unmatchedPred;
    byGenre[gGenre].anaFp += unmatchedPred;
  }

  const genreMetrics = {};
  for (const [g, c] of Object.entries(byGenre)) {
    genreMetrics[g] = {
      docs: c.docs,
      goldCount: c.goldCount,
      predCount: c.predCount,
      anaphor: f1Metrics(c.anaTp, c.anaFp, c.anaFn),
      antecedentAccuracyOnMatched: c.anaTp > 0 ? Math.round((c.anteTp / c.anaTp) * 1000) / 1000 : 0,
      subtypeExactAccuracyOnMatched: c.anaTp > 0 ? Math.round((c.subtypeMatched / c.anaTp) * 1000) / 1000 : 0,
    };
  }

  return {
    docsEvaluated: (goldDocs || []).length,
    anaphorRecognition: f1Metrics(anaTp, anaFp, anaFn),
    antecedentSelection: f1Metrics(anteTp, anteFp, anteFn),
    subtypeClassification: {
      matchedPairs: kappaGold.length,
      exactAccuracy: kappaGold.length > 0 ? Math.round((subtypeExactMatch / kappaGold.length) * 1000) / 1000 : 0,
      anyOverlapAccuracy: kappaGold.length > 0 ? Math.round((subtypeAnyMatch / kappaGold.length) * 1000) / 1000 : 0,
      cohensKappa: computeCohensKappa(kappaGold, kappaPred),
    },
    byGenre: genreMetrics,
  };
}

module.exports = {
  GUMBRIDGE_TAXONOMY,
  GUMBRIDGE_SUBTYPES,
  GUMBRIDGE_NEGATIVE_RULES,
  createAgyJsonExtractor,
  resolveCheapAgyModel,
  parseWebAnnoTsv,
  splitIntoDiscourseWindows,
  extractDocumentDiscourse,
  resolveConversationalQuery,
  evaluateBridgingPredictions,
  computeCohensKappa,
  buildDecontextualizedText,
};
