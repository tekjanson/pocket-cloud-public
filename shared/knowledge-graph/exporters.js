"use strict";

const { schemaRegistry } = require("./schema");

function xmlEscape(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function nquadEscape(v) {
  return String(v == null ? "" : v)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function cypherEscape(v) {
  return String(v == null ? "" : v)
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function toUrn(id) {
  return `urn:pocket-cloud:${encodeURIComponent(String(id))}`;
}

function sanitizeLabel(type) {
  const clean = String(type || "Entity").replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(clean) ? clean : `N_${clean}`;
}

function filterStateForExport(state, { privacyMax = "vault", namespace = null, includeRetired = false } = {}) {
  const rawNodes = Object.values((state && state.nodes) || {});
  const nodes = [];
  const nodeIds = new Set();

  for (const n of rawNodes) {
    if (!n) continue;
    const ns = n.namespace || schemaRegistry.inferNamespace(n.type);
    const priv = n.privacyScope || schemaRegistry.inferPrivacyScope(n.type, n.attrs);
    if (namespace && ns !== namespace) continue;
    if (!schemaRegistry.isAllowedPrivacy(priv, privacyMax)) continue;
    nodes.push({ ...n, namespace: ns, privacyScope: priv });
    nodeIds.add(n.id);
  }

  const edges = [];
  for (const e of (state && state.edges) || []) {
    if (!e) continue;
    if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) continue;
    if (!includeRetired && e.validTo) continue;
    const priv = e.privacyScope || "private";
    if (!schemaRegistry.isAllowedPrivacy(priv, privacyMax)) continue;
    const ns = e.namespace || schemaRegistry.getEdgeTypeMeta(e.type).namespace || "custom";
    if (namespace && ns !== namespace) continue;
    edges.push({ ...e, namespace: ns, privacyScope: priv });
  }

  return { nodes, edges };
}

function serializeJson(state, filtered, opts = {}) {
  if (!opts.privacyMax && !opts.namespace && opts.includeRetired !== false) {
    return JSON.stringify(state, null, 2) + "\n";
  }
  const nodeMap = {};
  for (const n of filtered.nodes) nodeMap[n.id] = n;
  return (
    JSON.stringify(
      {
        version: state.version,
        updatedAt: state.updatedAt,
        syncedAt: state.syncedAt,
        fingerprint: state.fingerprint,
        exportFilter: {
          privacyMax: opts.privacyMax || "vault",
          namespace: opts.namespace || null,
          includeRetired: Boolean(opts.includeRetired),
        },
        nodes: nodeMap,
        edges: filtered.edges,
      },
      null,
      2
    ) + "\n"
  );
}

function serializeJsonLd(filtered) {
  const outByFrom = new Map();
  for (const e of filtered.edges) {
    if (!outByFrom.has(e.from)) outByFrom.set(e.from, []);
    outByFrom.get(e.from).push(e);
  }

  const graphItems = filtered.nodes.map((n) => {
    const meta = schemaRegistry.getNodeTypeMeta(n.type);
    const item = {
      "@id": toUrn(n.id),
      "@type": [meta.uri || `pc:${n.type}`, `pc:${n.type}`],
      identifier: n.id,
      label: n.label || n.id,
      namespace: n.namespace,
      privacyScope: n.privacyScope,
    };
    if (n.aliases && n.aliases.length) item.aliases = n.aliases;
    if (n.tags && n.tags.length) item.tags = n.tags;
    if (n.source) item.source = n.source;
    if (n.observedAt) item.observedAt = n.observedAt;
    if (n.validFrom) item.validFrom = n.validFrom;
    if (n.validTo) item.validTo = n.validTo;
    if (n.confidence !== undefined) item.confidence = n.confidence;
    if (n.verified) item.verified = true;

    const outgoing = outByFrom.get(n.id) || [];
    for (const e of outgoing) {
      if (!item[e.type]) item[e.type] = [];
      item[e.type].push(toUrn(e.to));
    }
    return item;
  });

  return (
    JSON.stringify(
      {
        "@context": schemaRegistry.getJsonLdContext(),
        "@graph": graphItems,
      },
      null,
      2
    ) + "\n"
  );
}

function serializeGraphML(filtered) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<graphml xmlns="http://graphml.graphdrawing.org/xmlns">',
    '  <key id="d_type" for="node" attr.name="type" attr.type="string"/>',
    '  <key id="d_label" for="node" attr.name="label" attr.type="string"/>',
    '  <key id="d_ns" for="node" attr.name="namespace" attr.type="string"/>',
    '  <key id="d_priv" for="node" attr.name="privacyScope" attr.type="string"/>',
    '  <key id="d_verified" for="node" attr.name="verified" attr.type="boolean"/>',
    '  <key id="e_type" for="edge" attr.name="type" attr.type="string"/>',
    '  <key id="e_ns" for="edge" attr.name="namespace" attr.type="string"/>',
    '  <key id="e_valid_from" for="edge" attr.name="validFrom" attr.type="string"/>',
    '  <key id="e_valid_to" for="edge" attr.name="validTo" attr.type="string"/>',
    '  <graph id="pocket_cloud" edgedefault="directed">',
  ];

  for (const n of filtered.nodes) {
    lines.push(`    <node id="${xmlEscape(n.id)}">`);
    lines.push(`      <data key="d_type">${xmlEscape(n.type)}</data>`);
    lines.push(`      <data key="d_label">${xmlEscape(n.label || n.id)}</data>`);
    lines.push(`      <data key="d_ns">${xmlEscape(n.namespace)}</data>`);
    lines.push(`      <data key="d_priv">${xmlEscape(n.privacyScope)}</data>`);
    lines.push(`      <data key="d_verified">${n.verified ? "true" : "false"}</data>`);
    lines.push("    </node>");
  }

  for (const e of filtered.edges) {
    lines.push(`    <edge id="${xmlEscape(e.id)}" source="${xmlEscape(e.from)}" target="${xmlEscape(e.to)}">`);
    lines.push(`      <data key="e_type">${xmlEscape(e.type)}</data>`);
    lines.push(`      <data key="e_ns">${xmlEscape(e.namespace)}</data>`);
    if (e.validFrom) lines.push(`      <data key="e_valid_from">${xmlEscape(e.validFrom)}</data>`);
    if (e.validTo) lines.push(`      <data key="e_valid_to">${xmlEscape(e.validTo)}</data>`);
    lines.push("    </edge>");
  }

  lines.push("  </graph>");
  lines.push("</graphml>");
  return lines.join("\n") + "\n";
}

function expandOntologyIri(curieOrType, fallbackBase) {
  const raw = String(curieOrType || "").trim();
  if (raw.startsWith("http://") || raw.startsWith("https://")) return raw;
  const prefixes = {
    schema: "https://schema.org/",
    brick: "https://brickschema.org/schema/Brick#",
    prov: "http://www.w3.org/ns/prov#",
    doap: "http://usefulinc.com/ns/doap#",
    pc: fallbackBase,
  };
  const idx = raw.indexOf(":");
  if (idx > 0) {
    const pfx = raw.slice(0, idx);
    const local = raw.slice(idx + 1);
    if (prefixes[pfx]) return `${prefixes[pfx]}${encodeURIComponent(local)}`;
  }
  return `${fallbackBase}${encodeURIComponent(raw)}`;
}

function serializeNQuads(filtered) {
  const quads = [];
  const RDF_TYPE = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
  const RDFS_LABEL = "<http://www.w3.org/2000/01/rdf-schema#label>";
  const PC_BASE = "https://pocket-cloud.dev/ontology#";

  for (const n of filtered.nodes) {
    const subj = `<${toUrn(n.id)}>`;
    const graphIri = `<urn:pocket-cloud:graph:${encodeURIComponent(n.namespace)}>`;
    const meta = schemaRegistry.getNodeTypeMeta(n.type);
    const typeIri = `<${expandOntologyIri(meta && meta.uri ? meta.uri : n.type, PC_BASE)}>`;
    quads.push(`${subj} ${RDF_TYPE} ${typeIri} ${graphIri} .`);
    quads.push(`${subj} ${RDFS_LABEL} "${nquadEscape(n.label || n.id)}" ${graphIri} .`);
    if (n.observedAt) {
      quads.push(`${subj} <http://www.w3.org/ns/prov#generatedAtTime> "${nquadEscape(n.observedAt)}" ${graphIri} .`);
    }
  }

  for (const e of filtered.edges) {
    const subj = `<${toUrn(e.from)}>`;
    const edgeMeta = schemaRegistry.getEdgeTypeMeta(e.type);
    const pred = `<${expandOntologyIri(edgeMeta && edgeMeta.uri ? edgeMeta.uri : e.type, PC_BASE)}>`;
    const obj = `<${toUrn(e.to)}>`;
    const graphIri = `<urn:pocket-cloud:graph:${encodeURIComponent(e.namespace)}>`;
    quads.push(`${subj} ${pred} ${obj} ${graphIri} .`);
  }

  return quads.join("\n") + (quads.length ? "\n" : "");
}

function serializeCypher(filtered) {
  const stmts = [];
  for (const n of filtered.nodes) {
    const label = sanitizeLabel(n.type);
    stmts.push(
      `MERGE (n:${label} {id: '${cypherEscape(n.id)}'}) SET n.label = '${cypherEscape(n.label || n.id)}', n.namespace = '${cypherEscape(n.namespace)}', n.privacyScope = '${cypherEscape(n.privacyScope)}', n.verified = ${n.verified ? "true" : "false"};`
    );
  }
  for (const e of filtered.edges) {
    const rel = sanitizeLabel(e.type).toUpperCase();
    stmts.push(
      `MATCH (a {id: '${cypherEscape(e.from)}'}), (b {id: '${cypherEscape(e.to)}'}) MERGE (a)-[r:${rel} {id: '${cypherEscape(e.id)}'}]->(b) SET r.namespace = '${cypherEscape(e.namespace)}', r.validFrom = '${cypherEscape(e.validFrom || "")}', r.validTo = '${cypherEscape(e.validTo || "")}';`
    );
  }
  return stmts.join("\n") + (stmts.length ? "\n" : "");
}

/**
 * Serialize the Knowledge Graph into open standard formats with namespace & privacy filtering.
 */
function exportGraph(state, format = "json", opts = {}) {
  const fmt = String(format || "json").trim().toLowerCase();
  const filtered = filterStateForExport(state, opts);

  if (fmt === "json") {
    return {
      format: "json",
      contentType: "application/json; charset=utf-8",
      extension: "json",
      body: serializeJson(state, filtered, opts),
      nodeCount: filtered.nodes.length,
      edgeCount: filtered.edges.length,
    };
  }
  if (fmt === "jsonld" || fmt === "json-ld") {
    return {
      format: "jsonld",
      contentType: "application/ld+json; charset=utf-8",
      extension: "jsonld",
      body: serializeJsonLd(filtered),
      nodeCount: filtered.nodes.length,
      edgeCount: filtered.edges.length,
    };
  }
  if (fmt === "graphml") {
    return {
      format: "graphml",
      contentType: "application/graphml+xml; charset=utf-8",
      extension: "graphml",
      body: serializeGraphML(filtered),
      nodeCount: filtered.nodes.length,
      edgeCount: filtered.edges.length,
    };
  }
  if (fmt === "nquads" || fmt === "n-quads" || fmt === "nq") {
    return {
      format: "nquads",
      contentType: "application/n-quads; charset=utf-8",
      extension: "nq",
      body: serializeNQuads(filtered),
      nodeCount: filtered.nodes.length,
      edgeCount: filtered.edges.length,
    };
  }
  if (fmt === "cypher" || fmt === "opencypher") {
    return {
      format: "cypher",
      contentType: "text/plain; charset=utf-8",
      extension: "cypher",
      body: serializeCypher(filtered),
      nodeCount: filtered.nodes.length,
      edgeCount: filtered.edges.length,
    };
  }

  throw Object.assign(new Error(`Unsupported export format '${format}' (expected json|jsonld|graphml|nquads|cypher)`), {
    statusCode: 400,
  });
}

module.exports = {
  filterStateForExport,
  exportGraph,
};
