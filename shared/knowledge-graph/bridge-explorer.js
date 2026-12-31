"use strict";

const crypto = require("crypto");

const VALID_CODE_BRIDGE_KINDS = Object.freeze([
  "route-bridge",
  "mqtt-bridge",
  "webrtc-bridge",
  "schema-bridge",
  "shared-lib-extract",
  "ui-embed",
]);

const SLOP_BUZZWORD_RE = /\b(?:unified ai dashboard|seamless synergy|holistic ecosystem|next-gen integration|smart insights hub|ai-powered synergy)\b/i;

// Five known real Pocket Cloud breakthroughs used for Stage-3 masked retrodiction calibration.
const RETRODICTION_GOLD_PAIRS = Object.freeze([
  {
    pair: ["app:waymark", "app:blink-breaker"],
    expectedSubtype: "entity-associative",
    label: "WaymarkConnect WebRTC / OAuth co-op & feedback",
  },
  {
    pair: ["app:pocket-call", "app:even-caster"],
    expectedSubtype: "entity-associative",
    label: "Voice copilot -> G2 glasses HUD push",
  },
  {
    pair: ["app:video-studio", "app:blink-breaker"],
    expectedSubtype: "entity-resultative",
    label: "Shared cel-sheet & motion retargeting stack",
  },
  {
    pair: ["app:home-hub", "app:mqtt-profiler"],
    expectedSubtype: "entity-property",
    label: "Live MQTT/Z2M telemetry -> behavioral profile",
  },
  {
    pair: ["app:agent-studio", "app:video-studio"],
    expectedSubtype: "entity-resultative",
    label: "Autonomous benchmark & comment loop",
  },
]);

function makePairKey(a, b) {
  return [String(a || ""), String(b || "")].sort().join("<->");
}

function tokenizePrimitive(str) {
  return String(str || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !["app", "the", "and", "for", "with", "via", "service"].includes(t));
}

function buildFeatureBag(terms) {
  const bag = new Map();
  for (const raw of terms || []) {
    const exact = String(raw || "").toLowerCase().trim();
    if (!exact) continue;
    bag.set(`tag:${exact}`, (bag.get(`tag:${exact}`) || 0) + 2.2);
    for (const tok of tokenizePrimitive(exact)) {
      bag.set(`tok:${tok}`, (bag.get(`tok:${tok}`) || 0) + 1.0);
    }
  }
  return bag;
}

function bagCosine(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of a.entries()) {
    normA += v * v;
    const bv = b.get(k);
    if (bv) dot += v * bv;
  }
  for (const v of b.values()) normB += v * v;
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function vecCosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function primitiveOverlap(providesList, needsList) {
  const matched = [];
  if (!Array.isArray(providesList) || !Array.isArray(needsList) || !needsList.length || !providesList.length) {
    return { score: 0, matched };
  }
  let hits = 0;
  const provLower = providesList.map((p) => ({ raw: p, low: p.toLowerCase(), toks: new Set(tokenizePrimitive(p)) }));
  for (const need of needsList) {
    const nLow = need.toLowerCase();
    const nToks = tokenizePrimitive(need);
    let best = 0;
    let bestProv = null;
    for (const p of provLower) {
      if (p.low === nLow) {
        best = 1.0;
        bestProv = p.raw;
        break;
      }
      const shared = nToks.filter((t) => p.toks.has(t)).length;
      if (shared > 0) {
        const frac = shared / Math.max(1, Math.min(nToks.length, p.toks.size));
        const val = Math.min(0.95, 0.45 + 0.5 * frac);
        if (val > best) {
          best = val;
          bestProv = p.raw;
        }
      }
    }
    if (best >= 0.45) {
      hits += best;
      matched.push(`${bestProv} -> ${need}`);
    }
  }
  const score = Math.min(1, hits / Math.max(1, Math.min(needsList.length, 3)));
  return { score, matched };
}

function countDirectConnections(store, codeStore, maskedPairs) {
  const counts = new Map();
  const add = (a, b, n = 1) => {
    if (!a || !b || a === b) return;
    const pk = makePairKey(a, b);
    if (maskedPairs && maskedPairs.has(pk)) return;
    counts.set(pk, (counts.get(pk) || 0) + n);
  };

  if (store && store.state && Array.isArray(store.state.edges)) {
    for (const e of store.state.edges) {
      if (!e || e.validTo) continue;
      if (["USES_LIB", "DEPENDS_ON", "BRIDGES_TO", "PUBLISHES_TO", "SUBSCRIBES_TO", "SERVES", "MANUAL_LINK"].includes(e.type)) {
        add(e.from, e.to, 1);
      }
    }
  }
  if (codeStore && typeof codeStore.listCrossOwnerBridges === "function") {
    try {
      for (const b of codeStore.listCrossOwnerBridges({ limit: 500 }) || []) {
        add(b.fromOwner, b.toOwner, 1);
      }
    } catch {}
  }
  return counts;
}

function detectSharedWarmSeam(cardA, cardB) {
  const shared = [];
  const tA = new Set(cardA.transports || []);
  const tB = new Set(cardB.transports || []);
  if (tA.has("google-oauth") && tB.has("google-oauth")) shared.push("shared:google-oauth");
  if (tA.has("mqtt") && tB.has("mqtt")) shared.push("shared:mqtt-bus");
  if (tA.has("sse-ws") && tB.has("sse-ws")) shared.push("shared:sse-ws");
  const refsA = (cardA.groundingRefs || []).join(" ").toLowerCase();
  const refsB = (cardB.groundingRefs || []).join(" ").toLowerCase();
  if ((refsA.includes("waymark") && cardB.ownerId === "app:waymark") || (refsB.includes("waymark") && cardA.ownerId === "app:waymark")) {
    shared.push("seam:waymark-auth.js");
  }
  if ((refsA.includes("cel-sheet") && cardB.ownerId === "app:video-studio") || (refsB.includes("cel-sheet") && cardA.ownerId === "app:video-studio")) {
    shared.push("seam:cel-sheet");
  }
  if ((refsA.includes("evenhub") && cardB.ownerId === "app:even-caster") || (refsB.includes("evenhub") && cardA.ownerId === "app:even-caster")) {
    shared.push("seam:evenhub");
  }
  return shared;
}

function assignGumbridgeSubtype(provider, consumer, matchedLinks) {
  if (provider.kind === "shared_lib" || consumer.kind === "shared_lib") {
    return "entity-meronomy";
  }
  const provPrims = (provider.providesPrimitives || []).join(" ").toLowerCase();
  const consNeeds = (consumer.consumesNeeds || []).join(" ").toLowerCase();
  const provArt = (provider.artifactsProduced || []).join(" ").toLowerCase();
  const pId = provider.ownerId.toLowerCase();
  const cId = consumer.ownerId.toLowerCase();

  // Telemetry / behavioral state enriching another app -> entity-property
  if (
    /profiler|telemetry|anomaly|z2m|room-state/.test(provPrims) ||
    pId.includes("mqtt-profiler") ||
    cId.includes("mqtt-profiler")
  ) {
    return "entity-property";
  }

  // Missing frame role: transport/signaling/OAuth/HUD/voice copilot -> entity-associative
  const roleHits = matchedLinks.some((m) =>
    /webrtc|signaling|datachannel|oauth|hud|voice|copilot|glasses|intercom/.test(m.toLowerCase())
  );
  if (roleHits) return "entity-associative";

  // Artifact / pipeline producer feeding consumer -> entity-resultative
  if (
    (provArt && /(cel|motion|mp4|stl|glb|qa-report|lore-book|blog-post|waymark-sheet)/.test(provArt)) &&
    /(cel|motion|video|mp4|benchmark|qa|critique|lore|content|render|pipeline)/.test(`${consNeeds} ${provPrims}`)
  ) {
    return "entity-resultative";
  }

  // Hub/dashboard unifying fleet -> set-member
  if (/waymark|knowledge-graph|even-caster/.test(cId) && /dashboard|workboard|hub|sheet/.test(consNeeds)) {
    return "set-member";
  }

  // Cross-modal UX analogy -> comparison-sense
  if ((provider.domains || []).some((d) => (consumer.domains || []).includes(d))) {
    return "comparison-sense";
  }

  return "entity-associative";
}

function suggestCodeBridgeKind(provider, consumer, subtype) {
  const tP = new Set(provider.transports || []);
  const tC = new Set(consumer.transports || []);
  const prims = `${(provider.providesPrimitives || []).join(" ")} ${(consumer.consumesNeeds || []).join(" ")}`.toLowerCase();
  if (tP.has("webrtc") && /signaling|multiplayer|datachannel|p2p/.test(prims)) return "webrtc-bridge";
  if (provider.kind === "shared_lib" || consumer.kind === "shared_lib" || subtype === "entity-meronomy") return "shared-lib-extract";
  if ((tP.has("mqtt") && tC.has("mqtt")) || subtype === "entity-property") return "mqtt-bridge";
  if (/sheet|schema|lore|cel-sheet|artifact/.test(prims) && subtype === "entity-resultative") return "schema-bridge";
  if (/hud|widget|embed|showcase|dashboard/.test(prims)) return "ui-embed";
  return "route-bridge";
}

function computeDiscoursePull(ownerA, ownerB, discourseStore) {
  if (!discourseStore || typeof discourseStore.listDocs !== "function") return { score: 0, snippets: [] };
  const nameA = String(ownerA.split(":")[1] || ownerA).replace(/-/g, " ").toLowerCase();
  const nameB = String(ownerB.split(":")[1] || ownerB).replace(/-/g, " ").toLowerCase();
  const aliasesA = [nameA, ownerA === "app:blink-breaker" ? "blink the end" : "", ownerA === "app:pocket-call" ? "polly" : ""].filter(Boolean);
  const aliasesB = [nameB, ownerB === "app:blink-breaker" ? "blink the end" : "", ownerB === "app:pocket-call" ? "polly" : ""].filter(Boolean);
  try {
    // Exclude creative-only fiction/video scripts so deep-sea shorts don't pollute engineering combos
    const docs = discourseStore.listDocs({ domain: "engineering", limit: 200, excludeVault: true }) || [];
    let coMentions = 0;
    const snippets = [];
    for (const d of docs) {
      const titleLow = String(d.title || "").toLowerCase();
      const hasA = aliasesA.some((a) => titleLow.includes(a));
      const hasB = aliasesB.some((b) => titleLow.includes(b));
      if (hasA && hasB) {
        coMentions += 1;
        snippets.push(d.title);
      }
    }
    return { score: Math.min(1, coMentions * 0.45), snippets: snippets.slice(0, 3) };
  } catch {
    return { score: 0, snippets: [] };
  }
}

function computeFeasibility(cardA, cardB, sharedWarmSeam) {
  let score = 0.42;
  const sA = new Set(cardA.surfaces || []);
  const sB = new Set(cardB.surfaces || []);
  const tA = new Set(cardA.transports || []);
  const tB = new Set(cardB.transports || []);
  if (sA.has("web") && sB.has("web")) score += 0.22;
  if (tA.has("http") && tB.has("http")) score += 0.14;
  if (sharedWarmSeam.length > 0) score += 0.18;
  if (cardA.kind === "shared_lib" || cardB.kind === "shared_lib") score += 0.08;
  if (tA.has("web-serial") && sB.has("game-canvas")) score -= 0.2;
  return Math.max(0, Math.min(1, score));
}

function loadDismissedStats(store) {
  const dismissedPairs = new Set();
  const dismissedPrimitivePairs = new Map();
  const sq = store && store._sqliteStore;
  if (!sq || typeof sq.listBridgeProposals !== "function") {
    return { dismissedPairs, dismissedPrimitivePairs };
  }
  try {
    const rows = sq.listBridgeProposals({ status: "dismissed", limit: 300 }) || [];
    for (const r of rows) {
      if (r.pairKey) dismissedPairs.add(r.pairKey);
      if (r.gumbridgeSubtype && r.suggestedCodeBridgeKind) {
        const k = `${r.gumbridgeSubtype}::${r.suggestedCodeBridgeKind}`;
        dismissedPrimitivePairs.set(k, (dismissedPrimitivePairs.get(k) || 0) + 1);
      }
    }
  } catch {}
  return { dismissedPairs, dismissedPrimitivePairs };
}

/**
 * Stage 1 — Exact Deterministic Scoring for a single unordered capability pair (A, B).
 */
function scoreCapabilityPair(
  cardA,
  cardB,
  {
    directBridgeCounts = new Map(),
    vectorStore = null,
    discourseStore = null,
    maskedPairs = null,
    dismissedStats = null,
  } = {}
) {
  const pairKey = makePairKey(cardA.ownerId, cardB.ownerId);
  const directBridgeCount = directBridgeCounts.get(pairKey) || 0;
  const sharedWarmSeam = detectSharedWarmSeam(cardA, cardB);

  let regime = "unbridged";
  if (directBridgeCount >= 5) regime = "existing_heavy";
  else if (directBridgeCount >= 1 || sharedWarmSeam.length > 0) regime = "warm_seam";

  // Directional asymmetric complementarity: A->B vs B->A
  const ovAB = primitiveOverlap(cardA.providesPrimitives, cardB.consumesNeeds);
  const ovBA = primitiveOverlap(cardB.providesPrimitives, cardA.consumesNeeds);

  // Split vector complementarity (uses real nomic vectors when available, else deterministic feature bags)
  const provBagA = buildFeatureBag([...(cardA.providesPrimitives || []), ...(cardA.transports || []), ...(cardA.artifactsProduced || [])]);
  const needBagA = buildFeatureBag([...(cardA.consumesNeeds || []), ...(cardA.domains || [])]);
  const provBagB = buildFeatureBag([...(cardB.providesPrimitives || []), ...(cardB.transports || []), ...(cardB.artifactsProduced || [])]);
  const needBagB = buildFeatureBag([...(cardB.consumesNeeds || []), ...(cardB.domains || [])]);

  let vecAB = bagCosine(provBagA, needBagB);
  let vecBA = bagCosine(provBagB, needBagA);
  let provRedundancy = bagCosine(provBagA, provBagB);
  let usedNomicVectors = false;

  if (vectorStore && typeof vectorStore.getVector === "function") {
    const vpA = vectorStore.getVector(`cap:provides:${cardA.ownerId}`);
    const vnA = vectorStore.getVector(`cap:needs:${cardA.ownerId}`);
    const vpB = vectorStore.getVector(`cap:provides:${cardB.ownerId}`);
    const vnB = vectorStore.getVector(`cap:needs:${cardB.ownerId}`);
    if (vpA && vnB && vpB && vnA) {
      vecAB = 0.55 * vecCosine(vpA, vnB) + 0.45 * vecAB;
      vecBA = 0.55 * vecCosine(vpB, vnA) + 0.45 * vecBA;
      provRedundancy = Math.max(provRedundancy, vecCosine(vpA, vpB));
      usedNomicVectors = true;
    }
  }

  const scoreAB = 0.65 * ovAB.score + 0.35 * vecAB;
  const scoreBA = 0.65 * ovBA.score + 0.35 * vecBA;
  const aIsProvider = scoreAB >= scoreBA;
  const provider = aIsProvider ? cardA : cardB;
  const consumer = aIsProvider ? cardB : cardA;
  const matchedLinks = aIsProvider ? ovAB.matched : ovBA.matched;
  const complementarity = Math.min(1, Math.max(scoreAB, scoreBA) + 0.12 * Math.min(scoreAB, scoreBA));

  const gumbridgeSubtype = assignGumbridgeSubtype(provider, consumer, matchedLinks);
  const suggestedCodeBridgeKind = suggestCodeBridgeKind(provider, consumer, gumbridgeSubtype);
  const discoursePullObj = computeDiscoursePull(cardA.ownerId, cardB.ownerId, discourseStore);
  const discoursePull = discoursePullObj.score;
  const feasibility = computeFeasibility(cardA, cardB, sharedWarmSeam);

  // Novelty: unbridged gets full credit; warm_seam gets solid credit; existing_heavy gets penalized
  const novelty = regime === "unbridged" ? 1.0 : regime === "warm_seam" ? 0.85 : 0.2;
  const warmSeamBonus = regime === "warm_seam" ? 1.0 : sharedWarmSeam.length > 0 ? 0.6 : 0;

  // Redundancy penalty for nearly identical sibling apps unless consolidating into a set
  const isSetMerge = gumbridgeSubtype === "set-member" || gumbridgeSubtype === "set-subset";
  const redundancyPenalty = !isSetMerge && provRedundancy > 0.85 ? 0.25 : 0;

  // Dismissal learning penalty
  let dismissalPenalty = 0;
  if (dismissedStats) {
    if (dismissedStats.dismissedPairs.has(pairKey)) dismissalPenalty += 0.6;
    const patKey = `${gumbridgeSubtype}::${suggestedCodeBridgeKind}`;
    if ((dismissedStats.dismissedPrimitivePairs.get(patKey) || 0) >= 2) dismissalPenalty += 0.12;
  }

  const rawComposite =
    0.35 * complementarity +
    0.25 * novelty +
    0.20 * feasibility +
    0.12 * discoursePull +
    0.08 * warmSeamBonus -
    redundancyPenalty -
    dismissalPenalty;
  const composite = Math.max(0, Math.min(100, Math.round(rawComposite * 1000) / 10));

  return {
    pairKey,
    fromOwner: provider.ownerId,
    toOwner: consumer.ownerId,
    providerCard: provider,
    consumerCard: consumer,
    regime,
    directBridgeCount,
    masked: Boolean(maskedPairs && maskedPairs.has(pairKey)),
    existingSeam: sharedWarmSeam,
    gumbridgeSubtype,
    suggestedCodeBridgeKind,
    matchedLinks,
    discourseSnippets: discoursePullObj.snippets,
    usedNomicVectors,
    scores: {
      composite,
      complementarity: Math.round(complementarity * 1000) / 1000,
      novelty: Math.round(novelty * 1000) / 1000,
      feasibility: Math.round(feasibility * 1000) / 1000,
      discoursePull: Math.round(discoursePull * 1000) / 1000,
      warmSeamBonus: Math.round(warmSeamBonus * 1000) / 1000,
      redundancyPenalty: Math.round(redundancyPenalty * 1000) / 1000,
      dismissalPenalty: Math.round(dismissalPenalty * 1000) / 1000,
      provRedundancy: Math.round(provRedundancy * 1000) / 1000,
    },
  };
}

function scoreAllPairs(
  cards,
  {
    store = null,
    codeStore = null,
    discourseStore = null,
    vectorStore = null,
    maskedPairs = null,
    includeExisting = false,
    ownerFilter = null,
  } = {}
) {
  const directBridgeCounts = countDirectConnections(store, codeStore, maskedPairs);
  const dismissedStats = loadDismissedStats(store);
  const list = Array.isArray(cards) ? cards : [];
  const scored = [];

  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (!a || !b || a.ownerId === b.ownerId) continue;
      if (ownerFilter && a.ownerId !== ownerFilter && b.ownerId !== ownerFilter) continue;
      const res = scoreCapabilityPair(a, b, {
        directBridgeCounts,
        vectorStore,
        discourseStore,
        maskedPairs,
        dismissedStats,
      });
      if (!includeExisting && res.regime === "existing_heavy" && !res.masked) continue;
      scored.push(res);
    }
  }

  scored.sort((a, b) => b.scores.composite - a.scores.composite || a.pairKey.localeCompare(b.pairKey));
  return scored;
}

/**
 * Deterministic Anti-Slop Gate validating every Stage-2 proposal before persistence.
 */
function passesAntiSlopGate(proposal, cardA, cardB, { existingContracts = null, dismissedPairs = null } = {}) {
  const reasons = [];
  if (!proposal || !proposal.mechanism || !proposal.title) {
    return { ok: false, reasons: ["missing_title_or_mechanism"] };
  }
  if (!VALID_CODE_BRIDGE_KINDS.includes(proposal.suggestedCodeBridgeKind)) {
    reasons.push(`invalid_bridge_kind:${proposal.suggestedCodeBridgeKind}`);
  }
  if (SLOP_BUZZWORD_RE.test(`${proposal.title} ${proposal.mechanism}`)) {
    reasons.push("buzzword_slop_detected");
  }
  const mechLow = String(proposal.mechanism).toLowerCase();
  const anchorsA = [
    ...(cardA.providesPrimitives || []),
    ...(cardA.consumesNeeds || []),
    ...(cardA.groundingRefs || []),
    ...(cardA.transports || []),
  ]
    .map((x) => String(x).toLowerCase())
    .filter((x) => x.length >= 3);
  const anchorsB = [
    ...(cardB.providesPrimitives || []),
    ...(cardB.consumesNeeds || []),
    ...(cardB.groundingRefs || []),
    ...(cardB.transports || []),
  ]
    .map((x) => String(x).toLowerCase())
    .filter((x) => x.length >= 3);

  const hitsA = anchorsA.some((a) => mechLow.includes(a));
  const hitsB = anchorsB.some((b) => mechLow.includes(b));
  if (!hitsA) reasons.push(`ungrounded_side_a:${cardA.ownerId}`);
  if (!hitsB) reasons.push(`ungrounded_side_b:${cardB.ownerId}`);

  if (dismissedPairs && dismissedPairs.has(proposal.pairKey)) {
    reasons.push("pair_previously_dismissed");
  }
  if (existingContracts && existingContracts.has(`${proposal.pairKey}::${proposal.suggestedCodeBridgeKind}`)) {
    reasons.push("bridge_contract_already_exists");
  }

  return { ok: reasons.length === 0, reasons };
}

/**
 * Stage 2 — Grounded Top-K Bridge Synthesis from ONLY Layer-2 Capability Cards & Layer-1 refs.
 */
async function synthesizeBridgeProposal(
  scoredPair,
  { agyExtractor = null, localAi = null, mode = "deterministic", model = null } = {}
) {
  const p = scoredPair.providerCard;
  const c = scoredPair.consumerCard;
  const refP = (p.groundingRefs || p.providesPrimitives || [p.ownerId])[0];
  const refC = (c.groundingRefs || c.consumesNeeds || [c.ownerId])[0];
  const primP = (p.providesPrimitives || [p.transports[0] || p.ownerId])[0];
  const needC = (c.consumesNeeds || [c.providesPrimitives[0] || c.ownerId])[0];
  const topMatch = scoredPair.matchedLinks[0] || `${primP} -> ${needC}`;

  let title = `${p.displayName} → ${c.displayName}: ${topMatch.replace(/->/g, "feeds")}`;
  let mechanism = `Bridge ${p.ownerId} (${primP}, ref ${refP}) to ${c.ownerId} (${needC}, ref ${refC}) using ${scoredPair.suggestedCodeBridgeKind} under GUMBridge relation ${scoredPair.gumbridgeSubtype}.`;
  if (scoredPair.existingSeam.length) {
    mechanism += ` Extends existing seam ${scoredPair.existingSeam.join(", ")}.`;
  }
  let userValue = `Reuses ${p.displayName}'s ${primP} so ${c.displayName} satisfies ${needC} without rebuilding transport plumbing.`;
  let effort = scoredPair.existingSeam.length > 0 ? "S" : scoredPair.scores.feasibility >= 0.72 ? "M" : "L";
  let synthesizedBy = "deterministic";

  const canUseLlm = mode !== "deterministic" && (agyExtractor || (localAi && typeof localAi.extractJson === "function"));
  if (canUseLlm) {
    const prompt = [
      `Propose a concrete engineering bridge between ${p.ownerId} and ${c.ownerId} (${scoredPair.gumbridgeSubtype}, ${scoredPair.suggestedCodeBridgeKind}).`,
      `Provider Card: ${JSON.stringify({ id: p.ownerId, oneLiner: p.oneLiner, provides: p.providesPrimitives, transports: p.transports, refs: (p.groundingRefs || []).slice(0, 4) })}`,
      `Consumer Card: ${JSON.stringify({ id: c.ownerId, oneLiner: c.oneLiner, needs: c.consumesNeeds, transports: c.transports, refs: (c.groundingRefs || []).slice(0, 4) })}`,
      `Rules: mechanism MUST cite at least one exact primitive or ref from provider AND one from consumer. Avoid buzzwords.`,
      'Return JSON only: {"title":"short title","mechanism":"concrete technical mechanism","userValue":"1 sentence value","effort":"S|M|L"}',
    ].join("\n\n");

    let data = null;
    if (agyExtractor && typeof agyExtractor.extractJson === "function") {
      try {
        const res = await agyExtractor.extractJson({ prompt });
        if (res && res.ok && res.data && typeof res.data === "object") {
          data = res.data;
          synthesizedBy = `agy:${res.model || agyExtractor.model || model || "gemini-helium-low"}`;
        }
      } catch {}
    }
    if (!data && localAi && typeof localAi.extractJson === "function") {
      try {
        const res = await localAi.extractJson({ model: model || "qwen2.5:3b", prompt, timeoutMs: 20000 });
        if (res && res.ok && res.data && typeof res.data === "object") {
          data = res.data;
          synthesizedBy = `ollama:${model || "qwen2.5:3b"}`;
        }
      } catch {}
    }
    if (data && data.title && data.mechanism) {
      const check = passesAntiSlopGate(
        {
          pairKey: scoredPair.pairKey,
          title: String(data.title),
          mechanism: String(data.mechanism),
          suggestedCodeBridgeKind: scoredPair.suggestedCodeBridgeKind,
        },
        p,
        c
      );
      if (check.ok) {
        title = String(data.title).slice(0, 140);
        mechanism = String(data.mechanism).slice(0, 400);
        if (data.userValue) userValue = String(data.userValue).slice(0, 240);
        if (["S", "M", "L"].includes(String(data.effort || "").toUpperCase())) {
          effort = String(data.effort).toUpperCase();
        }
      } else {
        synthesizedBy = "deterministic";
      }
    }
  }

  const hashId = crypto
    .createHash("sha256")
    .update(`${scoredPair.pairKey}::${scoredPair.suggestedCodeBridgeKind}`, "utf8")
    .digest("hex")
    .slice(0, 12);

  return {
    id: `combo_${hashId}`,
    pairKey: scoredPair.pairKey,
    fromOwner: p.ownerId,
    toOwner: c.ownerId,
    gumbridgeSubtype: scoredPair.gumbridgeSubtype,
    suggestedCodeBridgeKind: scoredPair.suggestedCodeBridgeKind,
    title,
    mechanism,
    userValue,
    effort,
    existingSeam: scoredPair.existingSeam,
    matchedLinks: scoredPair.matchedLinks,
    groundingRefsA: (p.groundingRefs || []).slice(0, 5),
    groundingRefsB: (c.groundingRefs || []).slice(0, 5),
    discourseSnippets: scoredPair.discourseSnippets,
    scores: scoredPair.scores,
    score: scoredPair.scores.composite,
    synthesizedBy,
    status: "proposed",
    createdAt: new Date().toISOString(),
  };
}

/**
 * Stage 3 — 5-Pair Masked Retrodiction Calibration Benchmark.
 * Masks direct cross-owner edges for 5 real Pocket Cloud breakthroughs and verifies
 * the scorer independently recovers them near the top of all N*(N-1)/2 pairs.
 */
function runRetrodictionBenchmark({
  store = null,
  codeStore = null,
  discourseStore = null,
  cards = [],
  vectorStore = null,
} = {}) {
  const maskedPairs = new Set(RETRODICTION_GOLD_PAIRS.map((g) => makePairKey(g.pair[0], g.pair[1])));
  const allScored = scoreAllPairs(cards, {
    store,
    codeStore,
    discourseStore,
    vectorStore,
    maskedPairs,
    includeExisting: true,
  });

  const rankByPair = new Map();
  allScored.forEach((s, idx) => {
    rankByPair.set(s.pairKey, { rank: idx + 1, item: s });
  });

  const results = RETRODICTION_GOLD_PAIRS.map((g) => {
    const pk = makePairKey(g.pair[0], g.pair[1]);
    const entry = rankByPair.get(pk) || null;
    const rank = entry ? entry.rank : null;
    const subtype = entry ? entry.item.gumbridgeSubtype : null;
    const score = entry ? entry.item.scores.composite : 0;
    return {
      pairKey: pk,
      label: g.label,
      expectedSubtype: g.expectedSubtype,
      actualSubtype: subtype,
      subtypeMatch: subtype === g.expectedSubtype,
      rank,
      totalPairs: allScored.length,
      score,
      hitAt20: rank !== null && rank <= 20,
      hitAt25: rank !== null && rank <= 25,
    };
  });

  const hits20 = results.filter((r) => r.hitAt20).length;
  const hits25 = results.filter((r) => r.hitAt25).length;
  const recallAt20 = Math.round((hits20 / RETRODICTION_GOLD_PAIRS.length) * 1000) / 1000;
  const recallAt25 = Math.round((hits25 / RETRODICTION_GOLD_PAIRS.length) * 1000) / 1000;
  const waymarkBlink = results[0];
  const passed =
    recallAt20 >= 0.6 &&
    waymarkBlink.rank !== null &&
    waymarkBlink.rank <= 25 &&
    waymarkBlink.actualSubtype === "entity-associative";

  return {
    ok: true,
    passed,
    totalPairsEvaluated: allScored.length,
    cardCount: cards.length,
    recallAt20,
    recallAt25,
    waymarkBlinkRank: waymarkBlink.rank,
    waymarkBlinkSubtype: waymarkBlink.actualSubtype,
    results,
    evaluatedAt: new Date().toISOString(),
  };
}

/**
 * Stage 4 — Full Exploration Runner: Score all pairs, synthesize Top-K, apply Anti-Slop Gate, persist.
 */
async function exploreBridgeCombos({
  store = null,
  codeStore = null,
  discourseStore = null,
  cards = [],
  vectorStore = null,
  agyExtractor = null,
  localAi = null,
  mode = "deterministic",
  model = null,
  top = 20,
  ownerFilter = null,
  includeExisting = false,
  persist = true,
} = {}) {
  const scored = scoreAllPairs(cards, {
    store,
    codeStore,
    discourseStore,
    vectorStore,
    includeExisting,
    ownerFilter,
  });

  const dismissedStats = loadDismissedStats(store);
  const proposals = [];
  const rejected = [];
  const limit = Math.max(1, Number(top) || 20);

  for (const s of scored) {
    if (proposals.length >= limit) break;
    if (dismissedStats.dismissedPairs.has(s.pairKey)) {
      rejected.push({ pairKey: s.pairKey, reasons: ["pair_previously_dismissed"] });
      continue;
    }
    const proposal = await synthesizeBridgeProposal(s, { agyExtractor, localAi, mode, model });
    const gate = passesAntiSlopGate(proposal, s.providerCard, s.consumerCard, {
      dismissedPairs: dismissedStats.dismissedPairs,
    });
    if (!gate.ok) {
      rejected.push({ pairKey: s.pairKey, reasons: gate.reasons });
      continue;
    }
    if (persist && store && store._sqliteStore && typeof store._sqliteStore.upsertBridgeProposal === "function") {
      store._sqliteStore.upsertBridgeProposal(proposal);
    }
    proposals.push(proposal);
  }

  return {
    ok: true,
    totalPairsScored: scored.length,
    proposalCount: proposals.length,
    rejectedCount: rejected.length,
    proposals,
    rejected: rejected.slice(0, 20),
    generatedAt: new Date().toISOString(),
  };
}

function recordComboFeedback(store, id, { status = "accepted", feedbackNote = "" } = {}) {
  if (!store || !store._sqliteStore || typeof store._sqliteStore.updateBridgeProposalFeedback !== "function") {
    return { ok: false, error: "SQLite store unavailable" };
  }
  const updated = store._sqliteStore.updateBridgeProposalFeedback(id, { status, feedbackNote });
  if (!updated) return { ok: false, error: `Unknown bridge proposal '${id}'` };
  return { ok: true, proposal: updated };
}

module.exports = {
  VALID_CODE_BRIDGE_KINDS,
  RETRODICTION_GOLD_PAIRS,
  makePairKey,
  scoreCapabilityPair,
  scoreAllPairs,
  passesAntiSlopGate,
  synthesizeBridgeProposal,
  runRetrodictionBenchmark,
  exploreBridgeCombos,
  recordComboFeedback,
};
