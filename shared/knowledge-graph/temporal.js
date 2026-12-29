"use strict";

const TEMPORAL_CLASSES = Object.freeze(["evergreen", "living", "periodic", "event_bound"]);

const EVERGREEN_TYPES = new Set([
  "host",
  "singleton",
  "app",
  "shared_lib",
  "docker_container",
  "floor",
  "room",
  "device",
  "device_group",
  "bim_asset",
  "media_provider",
  "media_target",
  "mqtt_topic",
  "integration",
  "automation",
  "tool",
  "person",
  "identity",
  "drive_folder",
  "ai_agent",
]);

const EVERGREEN_TEMPLATES = new Set([
  "contacts",
  "vault",
  "passwords",
  "floorplan",
  "recipe",
  "linker",
]);

const EVERGREEN_RE =
  /birth certificate|marriage license|p\s*(?:&|and)\s*s|deed|insurance|offer letter|household contacts|condo docs|floor\s*plan/i;

const EVENT_BOUND_RE =
  /hospital bag|birthday|sprinkle|party|packing list|trip|vacation|to-?do sept|weekend to do|execution plan|semester\s*\d|cousins hiking|resume|find a job|gift ideas|\b20(?:1\d|2[0-4])\b/i;

const PERIODIC_RE =
  /\btax\b|taxes|statement|paycheck|monthly budget|winterization|q[1-4]\s*20\d\d|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+20\d\d/i;

/**
 * Extract a 4-digit year hint (2010-2035) from text if present.
 * @param {string} text
 * @returns {number|null}
 */
function extractYearHint(text) {
  const m = String(text || "").match(/\b(20(?:1\d|2\d|3[0-5]))\b/);
  return m ? Number(m[1]) : null;
}

/**
 * Infer a node's temporal decay behavior class.
 * @param {object} node
 * @returns {"evergreen"|"living"|"periodic"|"event_bound"}
 */
function inferTemporalClass(node) {
  if (!node) return "living";
  const attrs = node.attrs || {};
  const explicit = attrs.temporalClassOverride || attrs.temporalClass;
  if (explicit && TEMPORAL_CLASSES.includes(explicit)) {
    return explicit;
  }

  if (EVERGREEN_TYPES.has(node.type)) return "evergreen";
  const tmpl = String(attrs.templateHint || "").toLowerCase();
  if (EVERGREEN_TEMPLATES.has(tmpl)) return "evergreen";

  const text = `${node.label || ""} ${attrs.folderPath || ""}`;
  if (EVERGREEN_RE.test(text)) return "evergreen";
  if (EVENT_BOUND_RE.test(text)) return "event_bound";
  if (node.type === "day" || node.type === "call_session" || node.type === "ai_run" || PERIODIC_RE.test(text)) {
    return "periodic";
  }

  return "living";
}

/**
 * Compute temporal decay metrics, relevanceScore (0.05-1.0), and lifecycle state.
 * @param {object} node
 * @param {object} [opts]
 */
function computeTemporalProfile(node, { now = new Date() } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const attrs = (node && node.attrs) || {};
  const temporalClass = inferTemporalClass(node);
  const resolvedDates = Array.isArray(attrs.resolvedAnchorDates)
    ? attrs.resolvedAnchorDates.filter((d) => Number.isFinite(Date.parse(String(d)))).sort()
    : [];
  const newestResolved = resolvedDates.length ? resolvedDates[resolvedDates.length - 1] : null;
  const lastTouchedAt =
    newestResolved ||
    attrs.modifiedTime ||
    (node && node.observedAt) ||
    (node && node.updatedAt) ||
    nowDate.toISOString();

  const touchedMs = Date.parse(lastTouchedAt);
  const ageDaysRaw = Number.isFinite(touchedMs) ? Math.max(0, (nowMs - touchedMs) / 86400000) : 0;
  const ageDays = Math.round(ageDaysRaw * 10) / 10;
  const yearHint =
    extractYearHint(`${(node && node.label) || ""} ${attrs.folderPath || ""}`) ||
    (newestResolved ? extractYearHint(newestResolved) : null);
  const validTo = (node && node.validTo) || attrs.validTo || null;

  let rawScore = 1.0;
  if (temporalClass === "evergreen") {
    rawScore = 1.0;
  } else if (temporalClass === "living") {
    rawScore = Math.max(0.15, Math.pow(0.5, ageDaysRaw / 60));
  } else if (temporalClass === "periodic") {
    if (yearHint && yearHint <= nowDate.getUTCFullYear() - 2) {
      rawScore = 0.12;
    } else {
      rawScore = Math.max(0.15, Math.pow(0.5, ageDaysRaw / 90));
    }
  } else if (temporalClass === "event_bound") {
    const expiredByValidTo = validTo && Number.isFinite(Date.parse(validTo)) && Date.parse(validTo) <= nowMs;
    const expiredByYear = Boolean(yearHint && yearHint < nowDate.getUTCFullYear());
    if (expiredByValidTo || expiredByYear) {
      rawScore = 0.08;
    } else {
      rawScore = Math.max(0.05, Math.pow(0.5, Math.max(0, ageDaysRaw - 21) / 21));
    }
  }

  const relevanceScore = Math.round(rawScore * 1000) / 1000;
  let lifecycle = "historical";
  if (relevanceScore >= 0.65) lifecycle = "active";
  else if (relevanceScore >= 0.35) lifecycle = "cooling";
  else if (relevanceScore >= 0.18) lifecycle = "dormant";

  return {
    temporalClass,
    lastTouchedAt,
    ageDays,
    relevanceScore,
    lifecycle,
    validTo,
  };
}

/**
 * Attach temporal scoring metadata to every node in a KnowledgeGraphStore.
 * @param {object} store
 * @param {object} [opts]
 */
function applyTemporalScoring(store, { now = new Date() } = {}) {
  store.ensureLoaded();
  const counts = {
    total: 0,
    active: 0,
    cooling: 0,
    dormant: 0,
    historical: 0,
  };

  for (const node of Object.values(store.state.nodes || {})) {
    if (!node) continue;
    const profile = computeTemporalProfile(node, { now });
    node.attrs = {
      ...(node.attrs || {}),
      temporalClass: profile.temporalClass,
      lifecycle: profile.lifecycle,
      relevanceScore: profile.relevanceScore,
      ageDays: profile.ageDays,
      lastTouchedAt: profile.lastTouchedAt,
    };
    counts.total += 1;
    counts[profile.lifecycle] = (counts[profile.lifecycle] || 0) + 1;
  }

  return counts;
}

module.exports = {
  TEMPORAL_CLASSES,
  extractYearHint,
  inferTemporalClass,
  computeTemporalProfile,
  applyTemporalScoring,
};
