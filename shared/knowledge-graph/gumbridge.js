"use strict";

const { GUMBRIDGE_SUBTYPES, slugify } = require("./schema");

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
  const taxLines = GUMBRIDGE_TAXONOMY.map((t) => `- ${t.id}: ${t.example}`).join("\n");
  return [
    "Extract salient entities and GUMBridge bridging pairs from text.",
    "A bridging pair links an EARLIER 'antecedent' phrase to a LATER non-identical 'anaphor' phrase whose meaning depends on it.",
    "Subtypes:",
    taxLines,
    "Skip identical coreference, 'X of Y' contained phrases, generics, and explicit possessives ('his X').",
    'Return JSON only: {"entities":[{"label":"phrase","type":"person|place|object|abstract|event|time","infstat":"new|giv|acc"}],"bridges":[{"antecedent":"earlier phrase","anaphor":"later phrase","subtypes":["entity-associative"],"confidence":0.85,"rationale":"short reason","resolvedDate":null}]}',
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
      re: /\b((?:the\s+)?(?:following|next|previous)\s+(?:week|day|month|morning|evening|year|session|version|build|run))\b/gi,
      subtype: "comparison-time",
      anteRe: /\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?|\d{4}-\d{2}-\d{2}|v\d+\.\d+\.\d+)(?:\s+\d{1,2}(?:st|nd|rd|th)?)?\b/i,
    },
    {
      re: /\b((?:another|other|similar)\s+[a-z]+|a\s+[A-Z][a-z]+\s+one|the\s+other\s+one)\b/g,
      subtype: "comparison-sense",
      anteRe: /\b(?:the|a|an)\s+[A-Za-z][a-z]+\s+[a-z]{3,}\b/,
    },
    {
      re: /\b(the\s+(?:door|roof|screen|battery|sensor|kitchen|deductible|driver|author|title|chapter|engine|wheels|handle|plug|cord|port|logs?|config|schema|table|endpoint|route|service|daemon|agent|token|key|socket|pipe|frame|rig|joint|voice|audio))\b/gi,
      subtype: "entity-meronomy",
      anteRe: /\b(?:a|an|the)\s+(?:house|car|policy|insurance|book|phone|device|room|wedding|play|office|laptop|cluster|server|app|video|short|database|sqlite|api|broker|container|bridge|script|model|pipeline|node)\b/i,
    },
    {
      re: /\b(the\s+(?:handler|caller|subscriber|publisher|worker|client|server|response|payload|migration|backup|restart|deploy|build|fix|patch|error|crash|timeout|failure))\b/gi,
      subtype: "entity-associative",
      anteRe: /\b(?:apps|shared|controller|scripts|agent|firmware)\/[A-Za-z0-9_./-]+\.(?:js|mjs|cjs|py|sh|java|cpp|h|sql)|(?:a|an|the)\s+(?:endpoint|route|topic|table|service|app|script|deploy|request|broker|node|phone)\b/i,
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
 */
async function extractDocumentDiscourse(
  { docId = null, title = "", text = "", genre = "general", sourceKind = "document", parentNodeId = null, anchorDate = null } = {},
  { localAi = null, model = "qwen2.5:3b", mode = "auto", maxChunks = 5, windowChars = 1150, timeoutMs = 25000 } = {}
) {
  const fullText = String(text || "").trim();
  const resolvedDocId = docId || `doc_${slugify(title || "untitled")}_${Date.now()}`;
  const windows = splitIntoDiscourseWindows(fullText, { windowChars, overlapChars: 180, maxChunks });
  const sysPrompt = buildExtractionSystemPrompt();

  const rawEntities = [];
  const rawBridges = [];
  let extractorUsed = "heuristic";

  for (const w of windows) {
    let parsed = null;
    if (mode !== "heuristic" && localAi && typeof localAi.extractJson === "function") {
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
          options: { temperature: 0.1, num_predict: 280, num_ctx: 1536 },
        });
        if (res && res.ok && res.data && typeof res.data === "object") {
          parsed = res.data;
          extractorUsed = `ollama:${model}`;
        }
      } catch {}
    }
    const heur = mode === "heuristic" || mode === "auto" ? heuristicExtractWindow(w.text, anchorDate) : null;
    if (parsed && heur && mode === "auto") {
      // Hybrid merge: keep LLM entities/bridges first and boost with deterministic heuristic pairs
      // whose anaphor was not already bridged by the LLM (prevents e.g. "Tuesday" vs "Tuesday, Feb 2nd" duplicates).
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
      extractorUsed = `hybrid:${model}+heuristic`;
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
  parseWebAnnoTsv,
  splitIntoDiscourseWindows,
  extractDocumentDiscourse,
  resolveConversationalQuery,
  evaluateBridgingPredictions,
  computeCohensKappa,
  buildDecontextualizedText,
};
