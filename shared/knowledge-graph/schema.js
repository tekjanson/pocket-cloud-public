"use strict";

const GRAPH_VERSION = 1;

const NODE_TYPES = Object.freeze([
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
  "media_target",
  "media_provider",
  "mqtt_topic",
  "automation",
  "integration",
  "tool",
  "waymark_sheet",
  "video",
  "memory",
  "topic",
  "day",
  "person",
  "identity",
  "drive_document",
  "drive_folder",
  "discourse_doc",
  "doc_entity",
  "notebook",
  "call_session",
  "ai_thread",
  "ai_agent",
  "ai_run",
  "feedback",
  "game_asset",
  "animation_family",
  "moveset_archetype",
  "animation_pack",
  "motion_reference",
  "motion_clip",
  "biome",
  "world_prop",
]);

const EDGE_TYPES = Object.freeze([
  "HOSTS",
  "STANDBY_FOR",
  "LOCATED_IN",
  "MOUNTED_ON",
  "POWERS",
  "DEPENDS_ON",
  "PUBLISHES_TO",
  "SUBSCRIBES_TO",
  "CASTS_TO",
  "CONTROLLED_BY",
  "TRANSITIONS_TO",
  "MEMBER_OF",
  "OPERATES_ON",
  "ADJACENT_TO",
  "CO_OCCURS_WITH",
  "TRIGGERS",
  "USES_LIB",
  "RELATES_TO",
  "HAPPENED_IN",
  "CAPTURED_ON",
  "STORED_IN",
  "IDENTIFIES",
  "OWNED_BY",
  "AUTHORED_BY",
  "ABOUT",
  "SERVES",
  "CONTAINED_IN",
  "DERIVED_FROM",
  "FEDERATES_WITH",
  "BRIDGES_TO",
  "PRODUCED_BY",
  "VERIFIED_BY",
  "NEXT_DAY",
  "FOLLOWS_SELF",
  "MEMORY_CARRIES",
  "REPEATS_PATTERN",
  "CHAINED_FROM",
  "CROSS_TIME_ECHO",
  "MANUAL_LINK",
  "USES_MOVESET",
  "DIRECTS_MOVESET",
  "CALIBRATED_BY",
  "RETARGETS_TO",
  "COUNTERS_MOVESET",
  "PAIRS_WITH",
  "BELONGS_TO_FAMILY",
  "PLACED_IN_BIOME",
  "INHABITS_BIOME",
  "HUNTS",
  "FEARS",
  "HERDS_WITH",
  "TERRITORIAL_AGAINST",
  "CURIOUS_OF",
]);

const GUMBRIDGE_FAMILIES = Object.freeze(["entity", "set", "comparison", "other"]);

const GUMBRIDGE_SUBTYPES = Object.freeze([
  "comparison-relative",
  "comparison-sense",
  "comparison-time",
  "entity-associative",
  "entity-meronomy",
  "entity-property",
  "entity-resultative",
  "set-member",
  "set-subset",
  "set-span-interval",
  "other",
]);

const SAFETY_LEVELS = Object.freeze(["read", "mutate", "critical_confirm"]);

const DEFAULT_CRITICAL_PLUG_IDS = Object.freeze({
  "cluster-power": "Pocket Cloud Cluster Power — turning this off will cut power to the compute cluster!",
  "switch.cluster_power": "Pocket Cloud Cluster Power — turning this off will cut power to the compute cluster!",
  "freezer-power": "Garage Freezer Power — turning this off risks thawing frozen food!",
  "switch.freezer_power": "Garage Freezer Power — turning this off risks thawing frozen food!",
  "garage freezer power": "Garage Freezer Power — turning this off risks thawing frozen food!",
  "switch.garage_freezer_power": "Garage Freezer Power — turning this off risks thawing frozen food!",
  "ev charger": "EV Charger — actively supplies EV charging power.",
  "switch.ev_charger": "EV Charger — actively supplies EV charging power.",
  "workstation-power": "Home Office Power — supplies workstation & office equipment.",
  "switch.workstation_power": "Home Office Power — supplies workstation & office equipment.",
});

function getMergedCriticalPlugIds() {
  const merged = { ...DEFAULT_CRITICAL_PLUG_IDS };
  try {
    const { loadSiteConfig } = require("../app-kit/site-config");
    const hp = (loadSiteConfig().houseProfile) || {};
    if (Array.isArray(hp.criticalDevices)) {
      for (const pair of hp.criticalDevices) {
        if (!Array.isArray(pair) || !pair[0]) continue;
        const k = String(pair[0]).trim().toLowerCase();
        const reason = String(pair[1] || "Critical cluster device");
        merged[k] = reason;
        merged[`switch.${k.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`] = reason;
      }
    }
  } catch {}
  return merged;
}

const CRITICAL_PLUG_IDS = DEFAULT_CRITICAL_PLUG_IDS;

function slugify(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function isCriticalDeviceTarget(nameOrId) {
  const raw = String(nameOrId || "").trim().toLowerCase();
  if (!raw) return { critical: false, reason: null };
  const map = getMergedCriticalPlugIds();
  const stripped = raw.replace(/^device:/, "");
  if (map[raw]) return { critical: true, reason: map[raw] };
  if (map[stripped]) return { critical: true, reason: map[stripped] };
  const compact = stripped.replace(/[\s_]+/g, "-");
  for (const [k, reason] of Object.entries(map)) {
    if (k.replace(/[\s_]+/g, "-") === compact || compact.includes(k.replace(/[\s_]+/g, "-"))) {
      return { critical: true, reason };
    }
  }
  return { critical: false, reason: null };
}

const PRIVACY_SCOPES = Object.freeze(["public", "lan", "private", "vault"]);
const PRIVACY_RANK = Object.freeze({ public: 0, lan: 1, private: 2, vault: 3 });

const DEFAULT_NODE_ONTOLOGY = {
  host: { namespace: "infra", privacyScope: "lan", uri: "schema:ComputerServer" },
  singleton: { namespace: "infra", privacyScope: "lan", uri: "schema:SoftwareApplication" },
  app: { namespace: "infra", privacyScope: "lan", uri: "schema:SoftwareApplication" },
  shared_lib: { namespace: "code", privacyScope: "public", uri: "schema:SoftwareSourceCode" },
  docker_container: { namespace: "infra", privacyScope: "lan", uri: "schema:SoftwareApplication" },
  floor: { namespace: "home", privacyScope: "private", uri: "brick:Floor" },
  room: { namespace: "home", privacyScope: "private", uri: "brick:Room" },
  device: { namespace: "home", privacyScope: "private", uri: "brick:Equipment" },
  device_group: { namespace: "home", privacyScope: "private", uri: "brick:Zone" },
  bim_asset: { namespace: "home", privacyScope: "private", uri: "brick:Location" },
  media_target: { namespace: "media", privacyScope: "lan", uri: "schema:MediaObject" },
  media_provider: { namespace: "media", privacyScope: "lan", uri: "schema:Service" },
  mqtt_topic: { namespace: "home", privacyScope: "lan", uri: "schema:DataFeed" },
  automation: { namespace: "home", privacyScope: "private", uri: "prov:Activity" },
  integration: { namespace: "home", privacyScope: "lan", uri: "schema:SoftwareApplication" },
  tool: { namespace: "infra", privacyScope: "public", uri: "schema:Action" },
  waymark_sheet: { namespace: "personal", privacyScope: "private", uri: "schema:DigitalDocument" },
  memory: { namespace: "memory", privacyScope: "private", uri: "prov:Entity" },
  topic: { namespace: "memory", privacyScope: "private", uri: "schema:DefinedTerm" },
  day: { namespace: "memory", privacyScope: "private", uri: "schema:Date" },
  person: { namespace: "personal", privacyScope: "private", uri: "schema:Person" },
  identity: { namespace: "personal", privacyScope: "private", uri: "schema:ContactPoint" },
  drive_document: { namespace: "personal", privacyScope: "private", uri: "schema:DigitalDocument" },
  drive_folder: { namespace: "personal", privacyScope: "private", uri: "schema:Collection" },
  discourse_doc: { namespace: "discourse", privacyScope: "private", uri: "schema:DigitalDocument" },
  doc_entity: { namespace: "discourse", privacyScope: "private", uri: "schema:Thing" },
  notebook: { namespace: "memory", privacyScope: "private", uri: "schema:CreativeWork" },
  call_session: { namespace: "memory", privacyScope: "private", uri: "schema:Conversation" },
  ai_thread: { namespace: "memory", privacyScope: "private", uri: "schema:Conversation" },
  ai_agent: { namespace: "memory", privacyScope: "private", uri: "prov:SoftwareAgent" },
  ai_run: { namespace: "memory", privacyScope: "private", uri: "prov:Activity" },
  video: { namespace: "personal", privacyScope: "private", uri: "schema:VideoObject" },
  feedback: { namespace: "personal", privacyScope: "private", uri: "schema:Comment" },
  game_asset: { namespace: "personal", privacyScope: "public", uri: "schema:CreativeWork" },
  animation_family: { namespace: "creative", privacyScope: "public", uri: "schema:DefinedTerm" },
  moveset_archetype: { namespace: "creative", privacyScope: "public", uri: "schema:Action" },
  animation_pack: { namespace: "creative", privacyScope: "public", uri: "schema:ImageObject" },
  motion_reference: { namespace: "creative", privacyScope: "public", uri: "schema:VideoObject" },
  motion_clip: { namespace: "creative", privacyScope: "public", uri: "schema:MediaObject" },
  biome: { namespace: "creative", privacyScope: "public", uri: "schema:Place" },
  world_prop: { namespace: "creative", privacyScope: "public", uri: "schema:ImageObject" },
};

const DEFAULT_EDGE_ONTOLOGY = {
  HOSTS: { namespace: "infra", uri: "schema:host" },
  STANDBY_FOR: { namespace: "infra", uri: "schema:isRelatedTo" },
  LOCATED_IN: { namespace: "home", uri: "brick:hasLocation" },
  MOUNTED_ON: { namespace: "home", uri: "brick:isPartOf" },
  POWERS: { namespace: "home", uri: "brick:feeds" },
  DEPENDS_ON: { namespace: "infra", uri: "schema:requirements" },
  PUBLISHES_TO: { namespace: "home", uri: "schema:producer" },
  SUBSCRIBES_TO: { namespace: "home", uri: "schema:listener" },
  CASTS_TO: { namespace: "media", uri: "schema:target" },
  CONTROLLED_BY: { namespace: "home", uri: "brick:isControlledBy" },
  TRANSITIONS_TO: { namespace: "home", uri: "prov:wasInformedBy" },
  MEMBER_OF: { namespace: "home", uri: "schema:memberOf" },
  OPERATES_ON: { namespace: "infra", uri: "schema:object" },
  ADJACENT_TO: { namespace: "home", uri: "brick:isAdjacentTo" },
  CO_OCCURS_WITH: { namespace: "memory", uri: "schema:mentions" },
  TRIGGERS: { namespace: "home", uri: "prov:wasTriggeredBy" },
  USES_LIB: { namespace: "code", uri: "schema:codeRepository" },
  RELATES_TO: { namespace: "personal", uri: "schema:isRelatedTo" },
  HAPPENED_IN: { namespace: "memory", uri: "schema:location" },
  CAPTURED_ON: { namespace: "memory", uri: "prov:generatedAtTime" },
  STORED_IN: { namespace: "memory", uri: "schema:isPartOf" },
  IDENTIFIES: { namespace: "personal", uri: "schema:identifier" },
  OWNED_BY: { namespace: "personal", uri: "schema:ownedBy" },
  AUTHORED_BY: { namespace: "personal", uri: "schema:author" },
  ABOUT: { namespace: "personal", uri: "schema:about" },
  SERVES: { namespace: "home", uri: "schema:audience" },
  CONTAINED_IN: { namespace: "personal", uri: "schema:isPartOf" },
  DERIVED_FROM: { namespace: "personal", uri: "prov:wasDerivedFrom" },
  FEDERATES_WITH: { namespace: "personal", uri: "schema:isRelatedTo" },
  BRIDGES_TO: { namespace: "discourse", uri: "pc:bridgesTo" },
  NEXT_DAY: { namespace: "memory", uri: "pc:nextDay" },
  FOLLOWS_SELF: { namespace: "memory", uri: "prov:wasInformedBy" },
  MEMORY_CARRIES: { namespace: "memory", uri: "prov:used" },
  REPEATS_PATTERN: { namespace: "memory", uri: "pc:repeatsPattern" },
  CHAINED_FROM: { namespace: "memory", uri: "prov:wasTriggeredBy" },
  CROSS_TIME_ECHO: { namespace: "memory", uri: "pc:crossTimeEcho" },
  MANUAL_LINK: { namespace: "memory", uri: "schema:isRelatedTo" },
  USES_MOVESET: { namespace: "creative", uri: "pc:usesMoveset" },
  DIRECTS_MOVESET: { namespace: "creative", uri: "pc:directsMoveset" },
  CALIBRATED_BY: { namespace: "creative", uri: "pc:calibratedBy" },
  RETARGETS_TO: { namespace: "creative", uri: "pc:retargetsTo" },
  COUNTERS_MOVESET: { namespace: "creative", uri: "pc:countersMoveset" },
  PAIRS_WITH: { namespace: "creative", uri: "pc:pairsWith" },
  BELONGS_TO_FAMILY: { namespace: "creative", uri: "pc:belongsToFamily" },
  PLACED_IN_BIOME: { namespace: "creative", uri: "pc:placedInBiome" },
  INHABITS_BIOME: { namespace: "creative", uri: "pc:inhabitsBiome" },
};

function createSchemaRegistry() {
  const nodeTypes = new Map(Object.entries(DEFAULT_NODE_ONTOLOGY).map(([k, v]) => [k, { ...v }]));
  const edgeTypes = new Map(Object.entries(DEFAULT_EDGE_ONTOLOGY).map(([k, v]) => [k, { ...v }]));

  function registerNodeType(type, meta = {}) {
    const clean = String(type || "").trim();
    if (!clean) throw new Error("registerNodeType requires a non-empty type name");
    const prev = nodeTypes.get(clean) || {};
    const next = {
      namespace: String(meta.namespace || prev.namespace || "custom").trim(),
      privacyScope: PRIVACY_RANK[meta.privacyScope] !== undefined ? meta.privacyScope : prev.privacyScope || "private",
      uri: String(meta.uri || prev.uri || `pc:${clean}`).trim(),
      description: meta.description !== undefined ? String(meta.description) : prev.description || "",
    };
    nodeTypes.set(clean, next);
    return { type: clean, ...next };
  }

  function registerEdgeType(type, meta = {}) {
    const clean = String(type || "").trim().toUpperCase();
    if (!clean) throw new Error("registerEdgeType requires a non-empty type name");
    const prev = edgeTypes.get(clean) || {};
    const next = {
      namespace: String(meta.namespace || prev.namespace || "custom").trim(),
      uri: String(meta.uri || prev.uri || `pc:${clean}`).trim(),
      description: meta.description !== undefined ? String(meta.description) : prev.description || "",
    };
    edgeTypes.set(clean, next);
    return { type: clean, ...next };
  }

  function getNodeTypeMeta(type) {
    return nodeTypes.get(String(type || "")) || { namespace: "custom", privacyScope: "private", uri: `pc:${type || "Entity"}` };
  }

  function getEdgeTypeMeta(type) {
    return edgeTypes.get(String(type || "").toUpperCase()) || { namespace: "custom", uri: `pc:${type || "RELATES_TO"}` };
  }

  function listNodeTypes() {
    return Array.from(nodeTypes.entries()).map(([type, meta]) => ({ type, ...meta }));
  }

  function listEdgeTypes() {
    return Array.from(edgeTypes.entries()).map(([type, meta]) => ({ type, ...meta }));
  }

  function inferNamespace(type, explicitNamespace = null) {
    if (explicitNamespace) return String(explicitNamespace).trim();
    return getNodeTypeMeta(type).namespace || "custom";
  }

  function inferPrivacyScope(type, attrs = {}, explicitScope = null) {
    if (explicitScope && PRIVACY_RANK[explicitScope] !== undefined) return explicitScope;
    if (attrs && attrs.privacyScope && PRIVACY_RANK[attrs.privacyScope] !== undefined) return attrs.privacyScope;
    const hint = attrs && String(attrs.templateHint || "").toLowerCase();
    if (hint === "vault" || hint === "passwords") return "vault";
    return getNodeTypeMeta(type).privacyScope || "private";
  }

  function isAllowedPrivacy(itemScope, maxScope = "vault") {
    const itemRank = PRIVACY_RANK[itemScope] !== undefined ? PRIVACY_RANK[itemScope] : PRIVACY_RANK.private;
    const maxRank = PRIVACY_RANK[maxScope] !== undefined ? PRIVACY_RANK[maxScope] : PRIVACY_RANK.vault;
    return itemRank <= maxRank;
  }

  function getJsonLdContext() {
    const ctx = {
      "@vocab": "https://pocket-cloud.dev/ontology#",
      pc: "https://pocket-cloud.dev/ontology#",
      schema: "https://schema.org/",
      brick: "https://brickschema.org/schema/Brick#",
      prov: "http://www.w3.org/ns/prov#",
      rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
      rdfs: "http://www.w3.org/2000/01/rdf-schema#",
      xsd: "http://www.w3.org/2001/XMLSchema#",
      label: "rdfs:label",
      namespace: "pc:namespace",
      privacyScope: "pc:privacyScope",
      observedAt: { "@id": "prov:generatedAtTime", "@type": "xsd:dateTime" },
      validFrom: { "@id": "pc:validFrom", "@type": "xsd:dateTime" },
      validTo: { "@id": "pc:validTo", "@type": "xsd:dateTime" },
      source: "prov:wasAttributedTo",
      confidence: { "@id": "pc:confidence", "@type": "xsd:decimal" },
    };
    for (const [type, meta] of nodeTypes.entries()) {
      ctx[type] = meta.uri;
    }
    for (const [type, meta] of edgeTypes.entries()) {
      ctx[type] = { "@id": meta.uri, "@type": "@id" };
    }
    return ctx;
  }

  function describe() {
    return {
      version: GRAPH_VERSION,
      privacyScopes: PRIVACY_SCOPES,
      nodeTypes: listNodeTypes(),
      edgeTypes: listEdgeTypes(),
      context: getJsonLdContext(),
    };
  }

  return {
    registerNodeType,
    registerEdgeType,
    getNodeTypeMeta,
    getEdgeTypeMeta,
    listNodeTypes,
    listEdgeTypes,
    inferNamespace,
    inferPrivacyScope,
    isAllowedPrivacy,
    getJsonLdContext,
    describe,
  };
}

const schemaRegistry = createSchemaRegistry();

module.exports = {
  GRAPH_VERSION,
  NODE_TYPES,
  EDGE_TYPES,
  SAFETY_LEVELS,
  PRIVACY_SCOPES,
  PRIVACY_RANK,
  CRITICAL_PLUG_IDS,
  GUMBRIDGE_FAMILIES,
  GUMBRIDGE_SUBTYPES,
  schemaRegistry,
  slugify,
  isCriticalDeviceTarget,
};
