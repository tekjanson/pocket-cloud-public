"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const TRANSPORT_DETECTORS = Object.freeze([
  { id: "webrtc", re: /\b(?:webrtc|RTCPeerConnection|createDataChannel|WaymarkConnect|SIG_COL)\b/i },
  { id: "mqtt", re: /\b(?:mqtt|zigbee2mqtt|event-bus|publishEvent|subscribeTopic|mosquitto)\b/i },
  { id: "ble", re: /\b(?:bluetooth|ble|l2cap|rfcomm|evenhub|even-realities|glasses)\b/i },
  { id: "cast", re: /\b(?:chromecast|google\s*cast|castv2|sound-caster|media-caster|disc-caster)\b/i },
  { id: "web-serial", re: /\b(?:web[- ]?serial|navigator\.serial|esptool|esp-flasher)\b/i },
  { id: "google-sheets", re: /\b(?:sheets\.googleapis|spreadsheets|waymark_sheet|waymark-sheet|SIG_COL)\b/i },
  { id: "google-oauth", re: /\b(?:oauth|google-oauth|waymark-auth|waymark-oauth|accounts\.google\.com)\b/i },
  { id: "sse-ws", re: /\b(?:text\/event-stream|EventSource|WebSocket|ws:\/\/|wss:\/\/)\b/i },
  { id: "adb", re: /\b(?:adb\s|android-bridge|ClusterBridge|wireless-adb)\b/i },
  { id: "osc", re: /\b(?:osc|open\s*sound\s*control)\b/i },
  { id: "http", re: /\b(?:createServer|sendJson|\/api\/|fetchJson)\b/i },
]);

const HIGH_SIGNAL_FILE_RE = /(?:webrtc|net|rollback|waymark-auth|server|event-bus|cel-sheet|motion-skeleton|rig-25d|articulation|physics|evenhub|hud|voice|tts|mqtt|profiler|benchmark|chrono|cast|build123d|print-kit|flasher|vision|b2e|sim-clock|drive-world-store|p2p-net|headless-harness)/i;

// Curated mechanism-to-primitive rules preserving low-level gems that lossy prose summarization drops.
const CURATED_OWNER_PROFILES = Object.freeze({
  "app:waymark": {
    oneLiner: "Google Sheets-backed collaborative workspace exposing zero-backend WebRTC DataChannel signaling, OAuth, and shareable UI templates.",
    providesPrimitives: [
      "webrtc-sheet-signaling",
      "p2p-datachannel-netcode",
      "google-oauth",
      "google-sheets-persistence",
      "public-share-url",
      "kanban-roadmap-templates",
      "arcade-rollback-netcode",
    ],
    consumesNeeds: [
      "realtime-game-showcase",
      "telemetry-dashboards",
      "automated-content-sync",
      "voice-note-capture",
      "hud-notification-push",
    ],
    transports: ["webrtc", "google-sheets", "google-oauth", "http"],
    surfaces: ["web", "mobile-pwa"],
    artifactsProduced: ["waymark-sheet", "blog-post"],
    domains: ["productivity", "collaboration", "multiplayer-netcode"],
    keyGroundingRefs: ["waymark/public/js/webrtc.js", "waymark/public/js/arcade/net.js", "WaymarkConnect", "SIG_COL"],
  },
  "app:blink-breaker": {
    oneLiner: "60fps HTML5 canvas roguelite (Blink the End) using Waymark OAuth, cel-sheet animations, motion retargeting, and companion novel lore.",
    providesPrimitives: [
      "html5-canvas-roguelite",
      "deterministic-game-seed",
      "cel-sprite-rendering",
      "companion-novel-lore",
      "player-bug-telemetry",
    ],
    consumesNeeds: [
      "zero-backend-multiplayer-signaling",
      "p2p-datachannel-netcode",
      "cross-device-sync",
      "cel-sheet-pipeline",
      "motion-retargeting-clips",
      "hud-status-push",
      "voice-bark-audio",
    ],
    transports: ["http", "google-oauth"],
    surfaces: ["web", "mobile-pwa", "android-apk"],
    artifactsProduced: ["html5-canvas", "lore-book"],
    domains: ["games", "creative", "multiplayer"],
    keyGroundingRefs: ["apps/blink-breaker/public/js/waymark-auth.js", "apps/blink-breaker/THE-END-OF-US.md"],
  },
  "app:pocket-call": {
    oneLiner: "Real-time voice copilot (Polly) combining Whisper ASR, TTS, Knowledge Graph retrieval, and asynchronous AGY engineering workloads.",
    providesPrimitives: [
      "voice-copilot-polly",
      "realtime-asr-tts",
      "async-workload-dispatch",
      "voice-note-capture",
      "conversational-memory",
    ],
    consumesNeeds: [
      "hud-notification-push",
      "behavioral-context-telemetry",
      "smart-home-control",
      "discourse-entity-resolution",
      "structured-workboard-sync",
    ],
    transports: ["http", "sse-ws", "mqtt"],
    surfaces: ["voice", "mobile-pwa", "web"],
    artifactsProduced: ["tts-audio", "qa-report"],
    domains: ["voice", "ai-copilot", "automation"],
  },
  "app:even-caster": {
    oneLiner: "Even Realities G2 smart glasses HUD bridge pushing notifications, voice call cards, and mental palace views over EvenHub BLE.",
    providesPrimitives: [
      "glasses-hud-display",
      "hud-notification-push",
      "hud-status-push",
      "ble-glasses-transport",
    ],
    consumesNeeds: [
      "voice-copilot-polly",
      "smart-home-alerts",
      "media-now-playing",
      "behavioral-context-telemetry",
      "game-hud-mirroring",
    ],
    transports: ["ble", "http", "sse-ws"],
    surfaces: ["glasses-hud", "web"],
    artifactsProduced: ["hud-frame"],
    domains: ["wearables", "hud", "realtime"],
  },
  "app:video-studio": {
    oneLiner: "End-to-end 2D animated video production pipeline with 12-frame cel sheets, articulated IK rigs, voice cloning, and MP4 rendering.",
    providesPrimitives: [
      "cel-sheet-pipeline",
      "motion-retargeting-clips",
      "articulated-25d-rigging",
      "voice-cloning-tts",
      "mp4-video-rendering",
      "storyboard-scripts",
    ],
    consumesNeeds: [
      "autonomous-benchmark-loop",
      "qa-critique-telemetry",
      "companion-novel-lore",
      "automated-content-sync",
      "hud-notification-push",
    ],
    transports: ["http", "sse-ws"],
    surfaces: ["web", "cli"],
    artifactsProduced: ["mp4", "cel-sheet", "motion-clip", "tts-audio"],
    domains: ["media", "animation", "creative"],
  },
  "app:home-hub": {
    oneLiner: "Smart home dashboard and safety-guarded controller for Zigbee2MQTT devices, locks, lighting, Frigate NVR, and critical power plugs.",
    providesPrimitives: [
      "smart-home-control",
      "z2m-device-telemetry",
      "mqtt-room-state",
      "critical-plug-guards",
      "smart-home-alerts",
    ],
    consumesNeeds: [
      "behavioral-context-telemetry",
      "voice-copilot-polly",
      "hud-notification-push",
      "whole-house-tts-intercom",
    ],
    transports: ["mqtt", "http", "sse-ws"],
    surfaces: ["web", "mobile-pwa"],
    artifactsProduced: [],
    domains: ["smart-home", "iot", "telemetry"],
  },
  "app:mqtt-profiler": {
    oneLiner: "MQTT event recorder and behavioral context synthesizer deriving room occupancy patterns, anomalies, and human usage profiles.",
    providesPrimitives: [
      "behavioral-context-telemetry",
      "anomaly-detection",
      "mqtt-event-history",
    ],
    consumesNeeds: [
      "z2m-device-telemetry",
      "mqtt-room-state",
      "voice-copilot-polly",
      "smart-home-control",
    ],
    transports: ["mqtt", "http"],
    surfaces: ["web", "cli"],
    artifactsProduced: ["behavioral-profile"],
    domains: ["telemetry", "smart-home", "analytics"],
  },
  "app:agent-studio": {
    oneLiner: "Autonomous multi-agent orchestrator, chrono-graph run logger, and benchmark/eval loop driving iterative quality improvements.",
    providesPrimitives: [
      "autonomous-benchmark-loop",
      "multi-agent-orchestration",
      "qa-critique-telemetry",
      "run-history-chrono",
    ],
    consumesNeeds: [
      "knowledge-graph-context",
      "structured-workboard-sync",
      "mp4-video-rendering",
      "voice-copilot-polly",
    ],
    transports: ["http", "sse-ws"],
    surfaces: ["web", "cli"],
    artifactsProduced: ["qa-report"],
    domains: ["ai-automation", "eval", "orchestration"],
  },
  "app:knowledge-graph": {
    oneLiner: "Federated SQLite WAL systems ontology uniting infra, code-graph bridges, GUMBridge discourse graphs, and capability exploration.",
    providesPrimitives: [
      "knowledge-graph-context",
      "discourse-entity-resolution",
      "code-bridge-analysis",
      "capability-matching",
    ],
    consumesNeeds: [
      "structured-workboard-sync",
      "behavioral-context-telemetry",
      "run-history-chrono",
      "storyboard-scripts",
    ],
    transports: ["http", "mqtt"],
    surfaces: ["web", "cli"],
    artifactsProduced: [],
    domains: ["knowledge", "ontology", "search"],
  },
  "app:sound-caster": {
    oneLiner: "Whole-house Google Cast speaker and PA intercom router with TTS announcements and synchronized audio handoff.",
    providesPrimitives: [
      "whole-house-tts-intercom",
      "google-cast-audio",
      "media-now-playing",
    ],
    consumesNeeds: [
      "voice-copilot-polly",
      "smart-home-alerts",
      "behavioral-context-telemetry",
    ],
    transports: ["cast", "mqtt", "http"],
    surfaces: ["speaker", "web"],
    artifactsProduced: ["tts-audio"],
    domains: ["audio", "media", "smart-home"],
  },
  "app:media-caster": {
    oneLiner: "Unified TV remote and media casting controller with durable resume positions and room-to-room handoff.",
    providesPrimitives: [
      "tv-media-casting",
      "media-now-playing",
      "room-handoff-resume",
    ],
    consumesNeeds: [
      "behavioral-context-telemetry",
      "hud-notification-push",
      "voice-copilot-polly",
    ],
    transports: ["cast", "mqtt", "http"],
    surfaces: ["tv", "web"],
    artifactsProduced: [],
    domains: ["media", "smart-home"],
  },
  "app:cad-studio": {
    oneLiner: "Parametric build123d 3D CAD studio compiling Python models into print-ready STL, STEP, and GLB assets with DFM checks.",
    providesPrimitives: [
      "parametric-3d-cad",
      "stl-step-glb-export",
      "dfm-print-audit",
    ],
    consumesNeeds: [
      "mp4-video-rendering",
      "structured-workboard-sync",
      "voice-copilot-polly",
    ],
    transports: ["http", "mqtt"],
    surfaces: ["3d-print", "web"],
    artifactsProduced: ["stl-step", "glb"],
    domains: ["hardware", "cad", "3d-print"],
  },
  "shared_lib:b2e-engine": {
    oneLiner: "Zero-dependency 2.5D/2.75D game engine (v1.1.0 / API 1.1) with fixed-timestep physics, WebRTC snapshot interpolation, first-class Waymark auth, optional Drive cold-storage JSON world snapshots, and headless regression harness.",
    providesPrimitives: [
      "fixed-timestep-simulation",
      "deterministic-rng",
      "snapshot-interpolation",
      "waymark-oauth-client",
      "webrtc-sheet-signaling",
      "drive-cold-storage-world-snapshots",
      "elected-host-writes",
      "cel-sprite-rendering",
      "vision-room-hd2d-lighting",
      "headless-regression-harness",
    ],
    consumesNeeds: [
      "cel-sheet-pipeline",
      "google-oauth",
      "google-sheets-persistence",
    ],
    transports: ["webrtc", "google-sheets", "google-oauth", "http"],
    surfaces: ["web", "mobile-pwa", "android-apk", "ios-app", "cli"],
    artifactsProduced: ["world-snapshot-json"],
    domains: ["games", "animation", "multiplayer-netcode", "shared-library"],
    keyGroundingRefs: [
      "shared/b2e-engine/index.js",
      "shared/b2e-engine/API.md",
      "shared/b2e-engine/runtime/sim-clock.js",
      "shared/b2e-engine/runtime/waymark-auth.js",
      "shared/b2e-engine/runtime/drive-world-store.js",
      "shared/b2e-engine/runtime/p2p-net.js",
      ".agents/skills/pocket-cloud-b2e-engine/SKILL.md",
    ],
  },
  "shared_lib:cel-sheet": {
    oneLiner: "Reusable 12-frame hand-painted cel sprite sheet compiler, QA scorer, and chroma-key asset factory.",
    providesPrimitives: [
      "cel-sheet-pipeline",
      "cel-sprite-rendering",
      "chroma-key-rgba-export",
    ],
    consumesNeeds: [
      "mp4-video-rendering",
      "html5-canvas-roguelite",
    ],
    transports: [],
    surfaces: ["cli"],
    artifactsProduced: ["cel-sheet"],
    domains: ["animation", "creative", "shared-library"],
  },
  "shared_lib:event-bus": {
    oneLiner: "Zero-dependency MQTT pub/sub event bus powering cross-app real-time telemetry, media handoff, and smart home state.",
    providesPrimitives: [
      "mqtt-pubsub-bus",
      "cross-device-sync",
      "realtime-event-routing",
    ],
    consumesNeeds: [],
    transports: ["mqtt"],
    surfaces: ["cli"],
    artifactsProduced: [],
    domains: ["messaging", "infra", "shared-library"],
  },
  "shared_lib:knowledge-graph": {
    oneLiner: "Shared SQLite WAL knowledge graph, GUMBridge discourse engine, code-bridge indexer, and capability/combo explorer.",
    providesPrimitives: [
      "knowledge-graph-context",
      "discourse-entity-resolution",
      "code-bridge-analysis",
    ],
    consumesNeeds: [],
    transports: ["http"],
    surfaces: ["cli"],
    artifactsProduced: [],
    domains: ["knowledge", "shared-library"],
  },
});

function sha256Short(obj) {
  const canonical = typeof obj === "string" ? obj : JSON.stringify(obj);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 24);
}

function uniq(arr, max = 30) {
  const out = [];
  const seen = new Set();
  for (const item of arr || []) {
    const clean = String(item || "").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

function detectTransportsFromText(haystack) {
  const found = [];
  for (const det of TRANSPORT_DETECTORS) {
    if (det.re.test(haystack)) found.push(det.id);
  }
  return found;
}

function detectSurfaces(ownerId, hay) {
  const out = [];
  if (/\b(?:glasses|even-?caster|evenhub|g2)\b/i.test(hay)) out.push("glasses-hud");
  if (/\b(?:e-?ink|boox|paper-?caster)\b/i.test(hay)) out.push("e-ink");
  if (/\b(?:tv|kodi|disc-caster|media-caster)\b/i.test(hay)) out.push("tv");
  if (/\b(?:speaker|sound-caster|intercom|google\s*cast)\b/i.test(hay)) out.push("speaker");
  if (/\b(?:voice|whisper|tts|pocket-call|polly)\b/i.test(hay)) out.push("voice");
  if (/\b(?:3d[- ]?print|build123d|cad-studio|stl|step)\b/i.test(hay)) out.push("3d-print");
  if (/\b(?:android|apk|cluster-bridge|termux)\b/i.test(hay)) out.push("android-apk");
  if (/\b(?:canvas|roguelite|game|blink-breaker|game-caster|game-studio)\b/i.test(hay)) out.push("game-canvas");
  if (ownerId.startsWith("app:")) out.push("web");
  if (/\b(?:cli|scripts\/|clusterctl)\b/i.test(hay)) out.push("cli");
  return uniq(out, 8);
}

function detectArtifacts(hay) {
  const out = [];
  if (/\b(?:mp4|ffmpeg|renderVideo|video-studio)\b/i.test(hay)) out.push("mp4");
  if (/\b(?:stl|step|build123d|cad-studio)\b/i.test(hay)) out.push("stl-step");
  if (/\b(?:glb|gltf)\b/i.test(hay)) out.push("glb");
  if (/\b(?:cel-sheet|celSheet|sprite strip)\b/i.test(hay)) out.push("cel-sheet");
  if (/\b(?:waymark_sheet|waymark-sheet|spreadsheet)\b/i.test(hay)) out.push("waymark-sheet");
  if (/\b(?:canvas|html5-canvas|blink-breaker)\b/i.test(hay)) out.push("html5-canvas");
  if (/\b(?:tts|wav|mp3|voice-bark|announce)\b/i.test(hay)) out.push("tts-audio");
  if (/\b(?:blog|syndicat|devto|hashnode|bluesky)\b/i.test(hay)) out.push("blog-post");
  if (/\b(?:evenhub|hud|glasses)\b/i.test(hay)) out.push("hud-frame");
  if (/\b(?:THE-END-OF-US|companion novel|lore)\b/i.test(hay)) out.push("lore-book");
  if (/\b(?:motion-clip|motion-skeleton|bvh)\b/i.test(hay)) out.push("motion-clip");
  if (/\b(?:behavioral-profile|mqtt-profiler)\b/i.test(hay)) out.push("behavioral-profile");
  if (/\b(?:benchmark|audit|qa-recon|eval)\b/i.test(hay)) out.push("qa-report");
  return uniq(out, 8);
}

function queryExportedSymbols(codeStore, ownerId, limit = 24) {
  if (!codeStore || typeof codeStore.isAvailable !== "function" || !codeStore.isAvailable()) return [];
  if (!codeStore.dbPath || !fs.existsSync(codeStore.dbPath)) return [];
  let sqliteMod = null;
  try {
    sqliteMod = require("node:" + "sqlite");
  } catch {
    return [];
  }
  const db = new sqliteMod.DatabaseSync(codeStore.dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT name, kind, file_path
         FROM code_symbols
         WHERE owner_node_id = ? AND exported = 1
         ORDER BY CASE WHEN name LIKE '%Connect%' OR name LIKE '%Bridge%' OR name LIKE '%Engine%' OR name LIKE '%Store%' OR name LIKE '%Auth%' THEN 0 ELSE 1 END,
                  name ASC
         LIMIT ?`
      )
      .all(ownerId, Math.max(1, limit));
    return rows.map((r) => `${r.name} (${r.file_path})`);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/**
 * Layer 1 — Deterministic Structural Fact Card (zero LLM, 100% reproducible).
 * Extracts transports, routes, MQTT contracts, SQLite tables, exported symbols,
 * surfaces, artifacts, and existing 1-hop neighbors BEFORE any prose compression.
 */
function buildStructuralFactCard(ownerId, { store = null, codeStore = null, discourseStore = null, repoRoot = null } = {}) {
  const node = store && typeof store.getNode === "function" ? store.getNode(ownerId) : null;
  const kind = (node && node.type) || String(ownerId).split(":")[0] || "app";
  const attrs = (node && node.attrs) || {};
  const displayName = (node && node.label) || String(ownerId).split(":").slice(1).join(":") || ownerId;
  const description = String(attrs.description || attrs.summary || (node && node.notes) || "").trim();

  const files = codeStore && typeof codeStore.listFiles === "function" ? codeStore.listFiles({ ownerNodeId: ownerId, limit: 300 }) : [];
  const bridges = codeStore && typeof codeStore.listBridges === "function" ? codeStore.listBridges({ ownerNodeId: ownerId, limit: 300 }) : [];

  const routesServed = [];
  const routesCalled = [];
  const mqttPubs = [];
  const mqttSubs = [];
  const sqliteTables = [];
  const neighborSet = new Set();

  for (const b of bridges) {
    const peer = b.fromOwner === ownerId ? b.toOwner : b.fromOwner;
    if (peer && peer !== ownerId && /^(?:app|shared_lib|integration):/.test(peer)) {
      neighborSet.add(peer);
    }
    if (b.bridgeKind === "route-bridge" && b.contractKey) {
      if (b.toOwner === ownerId) routesServed.push(b.contractKey);
      else routesCalled.push(b.contractKey);
    } else if (b.bridgeKind === "mqtt-bridge" && b.contractKey) {
      if (b.fromOwner === ownerId) mqttPubs.push(b.contractKey);
      else mqttSubs.push(b.contractKey);
    } else if (b.bridgeKind === "schema-bridge" && b.contractKey) {
      sqliteTables.push(b.contractKey);
    }
  }

  // Also include 1-hop KG edges (USES_LIB, DEPENDS_ON, SERVES, BRIDGES_TO)
  if (store && store.state && Array.isArray(store.state.edges)) {
    for (const e of store.state.edges) {
      if (!e || e.validTo) continue;
      if (e.from === ownerId && /^(?:app|shared_lib|integration):/.test(e.to)) {
        neighborSet.add(e.to);
      } else if (e.to === ownerId && /^(?:app|shared_lib|integration):/.test(e.from)) {
        neighborSet.add(e.from);
      }
    }
  }

  const exportedHighlights = queryExportedSymbols(codeStore, ownerId, 24);
  const filePaths = files.map((f) => f.filePath);
  const highSignalFiles = filePaths.filter((fp) => HIGH_SIGNAL_FILE_RE.test(fp)).slice(0, 12);

  // Build text haystack from metadata + indexed file paths/summaries + exported symbols + bridge contracts
  const hayParts = [
    ownerId,
    displayName,
    description,
    (node && Array.isArray(node.tags) ? node.tags.join(" ") : ""),
    (node && Array.isArray(node.aliases) ? node.aliases.join(" ") : ""),
    ...filePaths.slice(0, 120),
    ...files.slice(0, 80).map((f) => f.summary || ""),
    ...exportedHighlights,
    ...bridges.slice(0, 80).map((b) => `${b.bridgeKind} ${b.contractKey} ${b.rationale || ""}`),
  ];

  // Probe key sibling/repo files on disk for transport gems (e.g. WaymarkConnect in ../Waymark/public/js/webrtc.js)
  if (repoRoot) {
    const probes = [];
    if (ownerId === "app:waymark") {
      probes.push(
        path.resolve(repoRoot, "..", "Waymark", "public", "js", "webrtc.js"),
        path.resolve(repoRoot, "..", "Waymark", "public", "js", "arcade", "net.js")
      );
    } else if (ownerId === "app:blink-breaker") {
      probes.push(
        path.join(repoRoot, "apps", "blink-breaker", "public", "js", "waymark-auth.js"),
        path.join(repoRoot, "apps", "blink-breaker", "THE-END-OF-US.md")
      );
    }
    for (const p of probes) {
      if (fs.existsSync(p)) {
        const rel = path.relative(path.resolve(repoRoot, ".."), p).replace(/\\/g, "/");
        if (!highSignalFiles.includes(rel)) highSignalFiles.unshift(rel);
        try {
          const stat = fs.statSync(p);
          if (stat.size <= 350000) {
            hayParts.push(fs.readFileSync(p, "utf8").slice(0, 20000));
          } else {
            hayParts.push(path.basename(p));
          }
        } catch {}
      }
    }
  }

  // Pull brief discourse mention summary if available
  let discourseBridgeCount = 0;
  if (discourseStore && typeof discourseStore.getDoc === "function") {
    try {
      const dd = discourseStore.getDoc(ownerId);
      if (dd) discourseBridgeCount = dd.bridgeCount || 0;
    } catch {}
  }

  const haystack = hayParts.join("\n");
  const curated = CURATED_OWNER_PROFILES[ownerId] || null;
  const transports = uniq([
    ...detectTransportsFromText(haystack),
    ...(curated ? curated.transports || [] : []),
  ], 12);
  const surfaces = uniq([
    ...detectSurfaces(ownerId, haystack),
    ...(curated ? curated.surfaces || [] : []),
  ], 10);
  const artifactsProduced = uniq([
    ...detectArtifacts(haystack),
    ...(curated ? curated.artifactsProduced || [] : []),
  ], 10);

  const groundingPool = uniq([
    ...(curated && Array.isArray(curated.keyGroundingRefs) ? curated.keyGroundingRefs : []),
    ...highSignalFiles,
    ...exportedHighlights.slice(0, 12),
    ...routesServed.slice(0, 6),
    ...mqttPubs.slice(0, 4),
    ...sqliteTables.slice(0, 4),
  ], 24);

  const coreFacts = {
    ownerId,
    kind,
    displayName,
    description: description.slice(0, 320),
    fileCount: files.length,
    bridgeCount: bridges.length,
    discourseBridgeCount,
    routesServed: uniq(routesServed, 12),
    routesCalled: uniq(routesCalled, 12),
    mqttPubs: uniq(mqttPubs, 10),
    mqttSubs: uniq(mqttSubs, 10),
    sqliteTables: uniq(sqliteTables, 10),
    exportedHighlights: uniq(exportedHighlights, 16),
    highSignalFiles: uniq(highSignalFiles, 12),
    transports,
    surfaces,
    artifactsProduced,
    existingNeighbors: Array.from(neighborSet).sort(),
    groundingRefs: groundingPool,
  };

  const rawEvidenceBytes = Buffer.byteLength(haystack, "utf8") + 128;
  const evidenceHash = sha256Short(coreFacts);

  return {
    ...coreFacts,
    rawEvidenceBytes,
    evidenceHash,
  };
}

function deriveDeterministicPrimitives(factCard) {
  const curated = CURATED_OWNER_PROFILES[factCard.ownerId];
  if (curated) {
    return {
      oneLiner: curated.oneLiner,
      providesPrimitives: uniq(curated.providesPrimitives, 8),
      consumesNeeds: uniq(curated.consumesNeeds, 6),
      domains: uniq(curated.domains, 4),
      constraints: uniq([
        ...factCard.surfaces.slice(0, 3).map((s) => `surface:${s}`),
        ...factCard.transports.slice(0, 3).map((t) => `transport:${t}`),
      ], 6),
    };
  }

  const provides = [];
  const needs = [];
  const domains = [];
  const hay = `${factCard.ownerId} ${factCard.displayName} ${factCard.description}`.toLowerCase();

  for (const t of factCard.transports) {
    if (t === "webrtc") provides.push("webrtc-sheet-signaling");
    else if (t === "mqtt") provides.push("mqtt-pubsub-bus");
    else if (t === "ble") provides.push("ble-device-transport");
    else if (t === "cast") provides.push("google-cast-audio");
    else if (t === "web-serial") provides.push("web-serial-flashing");
    else if (t === "google-sheets") provides.push("google-sheets-persistence");
    else if (t === "google-oauth") provides.push("google-oauth");
  }
  for (const a of factCard.artifactsProduced) {
    provides.push(`${a}-generation`);
  }
  if (/vision|photo|image|ocr/.test(hay)) {
    provides.push("on-device-vision-inference");
    domains.push("vision");
  }
  if (/esp|flash|firmware|serial/.test(hay)) {
    provides.push("firmware-flashing");
    domains.push("hardware");
  }
  if (/game|arcade|brick|roguelite/.test(hay)) {
    provides.push("interactive-game-loop");
    needs.push("zero-backend-multiplayer-signaling");
    domains.push("games");
  }
  if (/voice|speech|audio|diary|call/.test(hay)) {
    provides.push("voice-interaction");
    needs.push("hud-notification-push");
    domains.push("voice");
  }
  if (/monitor|pulse|status|health|timeline|chron/.test(hay)) {
    provides.push("observability-telemetry");
    needs.push("structured-workboard-sync");
    domains.push("observability");
  }
  if (/paper|e-?ink|boox/.test(hay)) {
    provides.push("eink-display-rendering");
    needs.push("knowledge-graph-context");
    domains.push("e-ink");
  }
  if (/drone|flight/.test(hay)) {
    provides.push("drone-telemetry-control");
    needs.push("hud-status-push");
    domains.push("robotics");
  }
  if (/christmas|holiday|light/.test(hay)) {
    provides.push("holiday-light-show");
    needs.push("smart-home-control");
    domains.push("smart-home");
  }
  if (/remote|desktop/.test(hay)) {
    provides.push("remote-screen-control");
    needs.push("cross-device-sync");
    domains.push("remote-access");
  }
  if (/qa|recon|test|eval/.test(hay)) {
    provides.push("qa-critique-telemetry");
    needs.push("autonomous-benchmark-loop");
    domains.push("qa");
  }
  if (/disc|dvd|blu-?ray|video|media/.test(hay)) {
    provides.push("media-playback-casting");
    needs.push("behavioral-context-telemetry");
    domains.push("media");
  }
  if (/vault|secret|password|auth/.test(hay)) {
    provides.push("secret-vault-injection");
    domains.push("security");
  }
  if (factCard.kind === "shared_lib") {
    provides.push(`shared-lib-${String(factCard.ownerId).split(":")[1] || "core"}`);
    domains.push("shared-library");
  }
  if (provides.length === 0) provides.push(`${String(factCard.ownerId).split(":")[1] || "component"}-service`);
  if (needs.length === 0 && factCard.kind !== "shared_lib") {
    needs.push("knowledge-graph-context", "hud-notification-push");
  }
  if (domains.length === 0) domains.push(factCard.kind === "integration" ? "integration" : "platform");

  const descPart = factCard.description
    ? factCard.description.replace(/\s+/g, " ").slice(0, 110)
    : `${factCard.displayName} (${factCard.kind})`;
  const mechanismHint = factCard.transports.length ? ` via ${factCard.transports.slice(0, 3).join("/")}` : "";
  const oneLiner = `${descPart}${descPart.includes("via ") ? "" : mechanismHint}.`.slice(0, 160);

  return {
    oneLiner,
    providesPrimitives: uniq(provides, 8),
    consumesNeeds: uniq(needs, 6),
    domains: uniq(domains, 4),
    constraints: uniq([
      ...factCard.surfaces.slice(0, 3).map((s) => `surface:${s}`),
      ...factCard.transports.slice(0, 3).map((t) => `transport:${t}`),
    ], 6),
  };
}

/**
 * Grounding validator ensuring LLM-refined Layer-2 cards never drop Layer-1 transports
 * or invent hallucinated transports/files absent from Layer-1 evidence.
 */
function validateCardGrounding(candidateCard, factCard) {
  const issues = [];
  const allowedTransports = new Set(factCard.transports || []);
  const allowedRefs = new Set((factCard.groundingRefs || []).map((r) => String(r).toLowerCase()));
  const candTransports = Array.isArray(candidateCard.transports) ? candidateCard.transports : [];

  for (const reqT of allowedTransports) {
    if (!candTransports.includes(reqT)) {
      issues.push(`dropped_transport:${reqT}`);
    }
  }
  for (const t of candTransports) {
    if (!allowedTransports.has(t)) {
      issues.push(`hallucinated_transport:${t}`);
    }
  }
  for (const ref of candidateCard.groundingRefs || []) {
    const rLow = String(ref || "").toLowerCase();
    const matched =
      allowedRefs.has(rLow) ||
      Array.from(allowedRefs).some((ar) => ar.includes(rLow) || rLow.includes(ar));
    if (!matched) {
      issues.push(`hallucinated_ref:${ref}`);
    }
  }
  return { ok: issues.length === 0, issues };
}

/**
 * Layer 2 — Normalized Capability Card (strict uniform schema, <=120 words).
 */
async function compressCapabilityCard(
  factCard,
  { agyExtractor = null, localAi = null, mode = "deterministic", model = null } = {}
) {
  const det = deriveDeterministicPrimitives(factCard);
  const bullets = [];
  if (factCard.transports.length) bullets.push(`Transports: ${factCard.transports.join(", ")}`);
  if (factCard.routesServed.length) bullets.push(`Serves routes: ${factCard.routesServed.slice(0, 3).join(", ")}`);
  if (factCard.mqttPubs.length || factCard.mqttSubs.length) {
    bullets.push(`MQTT topics: ${uniq([...factCard.mqttPubs, ...factCard.mqttSubs], 3).join(", ")}`);
  }
  if (factCard.artifactsProduced.length) bullets.push(`Produces: ${factCard.artifactsProduced.slice(0, 3).join(", ")}`);
  if (factCard.exportedHighlights.length && bullets.length < 4) {
    bullets.push(`Key exports: ${factCard.exportedHighlights.slice(0, 2).join(", ")}`);
  }

  let card = {
    ownerId: factCard.ownerId,
    kind: factCard.kind,
    displayName: factCard.displayName,
    schemaVersion: 1,
    evidenceHash: factCard.evidenceHash,
    oneLiner: det.oneLiner,
    coreCapabilities: bullets.slice(0, 4),
    providesPrimitives: det.providesPrimitives,
    consumesNeeds: det.consumesNeeds,
    constraints: det.constraints,
    domains: det.domains,
    groundingRefs: (factCard.groundingRefs || []).slice(0, 8),
    transports: factCard.transports,
    surfaces: factCard.surfaces,
    artifactsProduced: factCard.artifactsProduced,
    summarizer: "deterministic",
  };

  const canUseLlm = mode !== "deterministic" && (agyExtractor || (localAi && typeof localAi.extractJson === "function"));
  if (canUseLlm) {
    const prompt = [
      `Compress this Layer-1 Structural Fact Card for ${factCard.ownerId} into a crisp Capability Card.`,
      `Rules: Keep ALL transports (${factCard.transports.join(", ") || "none"}). Cite ONLY real groundingRefs from the card.`,
      `Fact Card: ${JSON.stringify({
        ownerId: factCard.ownerId,
        displayName: factCard.displayName,
        description: factCard.description,
        transports: factCard.transports,
        surfaces: factCard.surfaces,
        artifactsProduced: factCard.artifactsProduced,
        groundingRefs: factCard.groundingRefs.slice(0, 10),
        providesHint: det.providesPrimitives,
        needsHint: det.consumesNeeds,
      })}`,
      'Return JSON only: {"oneLiner":"<=24 words","coreCapabilities":["<=4 bullets"],"providesPrimitives":["3-7 kebab-case"],"consumesNeeds":["2-5 kebab-case"],"groundingRefs":["subset of input"]}',
    ].join("\n\n");

    let llmData = null;
    let usedTag = null;
    if (agyExtractor && typeof agyExtractor.extractJson === "function") {
      try {
        const res = await agyExtractor.extractJson({ prompt });
        if (res && res.ok && res.data && typeof res.data === "object") {
          llmData = res.data;
          usedTag = `agy:${res.model || agyExtractor.model || model || "gemini-helium-low"}`;
        }
      } catch {}
    }
    if (!llmData && localAi && typeof localAi.extractJson === "function") {
      try {
        const res = await localAi.extractJson({ model: model || "qwen2.5:3b", prompt, timeoutMs: 20000 });
        if (res && res.ok && res.data && typeof res.data === "object") {
          llmData = res.data;
          usedTag = `ollama:${model || "qwen2.5:3b"}`;
        }
      } catch {}
    }

    if (llmData) {
      const candidate = {
        ...card,
        oneLiner: typeof llmData.oneLiner === "string" && llmData.oneLiner.trim() ? llmData.oneLiner.trim().slice(0, 200) : card.oneLiner,
        coreCapabilities: Array.isArray(llmData.coreCapabilities) && llmData.coreCapabilities.length ? llmData.coreCapabilities.slice(0, 4).map(String) : card.coreCapabilities,
        providesPrimitives: uniq([...(Array.isArray(llmData.providesPrimitives) ? llmData.providesPrimitives : []), ...det.providesPrimitives], 8),
        consumesNeeds: uniq([...(Array.isArray(llmData.consumesNeeds) ? llmData.consumesNeeds : []), ...det.consumesNeeds], 6),
        groundingRefs: Array.isArray(llmData.groundingRefs) && llmData.groundingRefs.length ? llmData.groundingRefs.slice(0, 8).map(String) : card.groundingRefs,
        transports: factCard.transports,
      };
      const check = validateCardGrounding(candidate, factCard);
      if (check.ok) {
        card = { ...candidate, summarizer: usedTag || "llm" };
      }
    }
  }

  const cardBytes = Math.max(1, Buffer.byteLength(JSON.stringify(card), "utf8"));
  card.compressionRatio = Math.round(((factCard.rawEvidenceBytes || cardBytes) / cardBytes) * 100) / 100;
  return card;
}

const ATLAS_FAMILIES = Object.freeze([
  { id: "Signaling & Sync", re: /webrtc|signaling|oauth|sheets|sync|bus|mqtt/i },
  { id: "Media & Rendering", re: /video|mp4|cel|cast|media|render|eink|animation|motion/i },
  { id: "Voice & Audio", re: /voice|tts|asr|audio|intercom|speaker|polly/i },
  { id: "Smart Home & Physical", re: /smart-home|z2m|plug|cad|3d|firmware|serial|drone|holiday/i },
  { id: "Knowledge & Storage", re: /knowledge|discourse|ontology|code-bridge|vault|workboard|kanban/i },
  { id: "AI & Automation", re: /agent|benchmark|orchestrat|qa|eval|anomaly|behavioral/i },
  { id: "Games & Creative", re: /game|roguelite|canvas|lore|novel|blink|arcade/i },
]);

/**
 * Layer 3 — Cluster Capability Atlas grouping all Capability Cards by primitive family.
 */
function buildCapabilityAtlas(cards = []) {
  const families = {};
  for (const f of ATLAS_FAMILIES) families[f.id] = [];

  for (const c of cards) {
    const hay = [
      c.ownerId,
      c.displayName,
      c.oneLiner,
      ...(c.providesPrimitives || []),
      ...(c.domains || []),
    ].join(" ");
    let matched = false;
    for (const f of ATLAS_FAMILIES) {
      if (f.re.test(hay)) {
        families[f.id].push({
          ownerId: c.ownerId,
          displayName: c.displayName,
          oneLiner: c.oneLiner,
          provides: (c.providesPrimitives || []).slice(0, 5),
          needs: (c.consumesNeeds || []).slice(0, 4),
          transports: c.transports || [],
        });
        matched = true;
      }
    }
    if (!matched) {
      families["AI & Automation"].push({
        ownerId: c.ownerId,
        displayName: c.displayName,
        oneLiner: c.oneLiner,
        provides: (c.providesPrimitives || []).slice(0, 5),
        needs: (c.consumesNeeds || []).slice(0, 4),
        transports: c.transports || [],
      });
    }
  }

  const lines = ["# Pocket Cloud Capability Atlas", ""];
  for (const [famName, members] of Object.entries(families)) {
    if (!members.length) continue;
    lines.push(`## ${famName} (${members.length})`);
    for (const m of members) {
      lines.push(`- **${m.ownerId}**: ${m.oneLiner} [provides: ${m.provides.join(", ")} | needs: ${m.needs.join(", ")}]`);
    }
    lines.push("");
  }

  return {
    generatedAt: new Date().toISOString(),
    totalCards: cards.length,
    families,
    markdown: lines.join("\n").slice(0, 12000),
  };
}

/**
 * Build and incrementally cache Layer-1 + Layer-2 Capability Cards for all apps, shared libs, and optionally integrations.
 */
async function buildAllCapabilityCards({
  store,
  codeStore = null,
  discourseStore = null,
  repoRoot = null,
  agyExtractor = null,
  localAi = null,
  mode = "deterministic",
  model = null,
  force = false,
  includeIntegrations = true,
  persist = true,
} = {}) {
  store.ensureLoaded();
  const allowedTypes = includeIntegrations
    ? new Set(["app", "shared_lib", "integration"])
    : new Set(["app", "shared_lib"]);
  const owners = Object.values(store.state.nodes || {})
    .filter((n) => n && allowedTypes.has(n.type))
    .map((n) => n.id)
    .sort();

  const sq = store._sqliteStore || null;
  let built = 0;
  let cached = 0;
  const cards = [];

  for (const ownerId of owners) {
    const factCard = buildStructuralFactCard(ownerId, { store, codeStore, discourseStore, repoRoot });
    const existing = sq && typeof sq.getCapabilitySummary === "function" ? sq.getCapabilitySummary(ownerId) : null;
    if (!force && existing && existing.evidenceHash === factCard.evidenceHash && existing.capabilityCard) {
      cards.push(existing.capabilityCard);
      cached += 1;
      continue;
    }
    const capabilityCard = await compressCapabilityCard(factCard, { agyExtractor, localAi, mode, model });
    if (persist && sq && typeof sq.upsertCapabilitySummary === "function") {
      sq.upsertCapabilitySummary({
        ownerId,
        kind: factCard.kind,
        schemaVersion: capabilityCard.schemaVersion || 1,
        evidenceHash: factCard.evidenceHash,
        factCard,
        capabilityCard,
        summarizer: capabilityCard.summarizer,
        updatedAt: new Date().toISOString(),
      });
    }
    cards.push(capabilityCard);
    built += 1;
  }

  const atlas = buildCapabilityAtlas(cards);
  return {
    ok: true,
    built,
    cached,
    total: cards.length,
    cards,
    atlas,
  };
}

module.exports = {
  CURATED_OWNER_PROFILES,
  buildStructuralFactCard,
  compressCapabilityCard,
  validateCardGrounding,
  buildCapabilityAtlas,
  buildAllCapabilityCards,
};
