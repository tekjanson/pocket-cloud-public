"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { schemaRegistry, slugify } = require("./schema");

let loadSiteConfig = () => ({});
try {
  ({ loadSiteConfig } = require("../app-kit/site-config"));
} catch {
  // Clean-room fallback when site-config is absent
}

const DEFAULT_CONTACTS_CACHE = path.join(
  os.homedir(),
  ".cluster",
  "data",
  "drive-indexer",
  "household-contacts-cache.json"
);

// Public defaults are intentionally empty; personal household identities live in
// git-ignored ~/.cluster/site-config.json under `identities`.
const HOUSEHOLD_PEOPLE = Object.freeze([]);

function compileRegex(pattern, flags = "i") {
  if (pattern instanceof RegExp) return pattern;
  if (!pattern || typeof pattern !== "string") return null;
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

function resolveIdentityConfig(ctx = {}) {
  const siteCfg = ctx.identities ? null : loadSiteConfig();
  const src = ctx.identities || (siteCfg && siteCfg.identities) || {};
  const householdPeople = Array.isArray(src.householdPeople) ? src.householdPeople : [];
  const discoveredPeopleRules = Array.isArray(src.discoveredPeopleRules)
    ? src.discoveredPeopleRules
        .map((r) => ({ ...r, re: compileRegex(r.re || r.pattern, r.flags || "i") }))
        .filter((r) => r && r.id && r.re)
    : [];
  const householdMatchers = Array.isArray(src.householdMatchers)
    ? src.householdMatchers
        .map((r) => ({ personId: r.personId, re: compileRegex(r.re || r.pattern, r.flags || "i") }))
        .filter((r) => r && r.personId && r.re)
    : [];
  const familyLinks = Array.isArray(src.familyLinks) ? src.familyLinks : [];
  const hostOwners = Array.isArray(src.hostOwners) ? src.hostOwners : [];
  const roomOwners = Array.isArray(src.roomOwners) ? src.roomOwners : [];
  const primaryPersonId =
    src.primaryPersonId || (householdPeople[0] && householdPeople[0].id) || null;
  return {
    householdPeople,
    discoveredPeopleRules,
    householdMatchers,
    familyLinks,
    hostOwners,
    roomOwners,
    primaryPersonId,
  };
}

function loadContactsCache(cachePath) {
  try {
    if (!cachePath || !fs.existsSync(cachePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    return Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.contacts) ? parsed.contacts : [];
  } catch {
    return [];
  }
}

function registerIdentitySchema() {
  schemaRegistry.registerNodeType("person", {
    namespace: "personal",
    privacyScope: "private",
    uri: "schema:Person",
    description: "Household member, family, friend, or contact",
  });
  schemaRegistry.registerNodeType("identity", {
    namespace: "personal",
    privacyScope: "private",
    uri: "schema:ContactPoint",
    description: "Account, email, phone, or Waymark handle identifying a person",
  });
  for (const et of ["IDENTIFIES", "OWNED_BY", "AUTHORED_BY", "ABOUT", "SERVES"]) {
    schemaRegistry.registerEdgeType(et, { namespace: "personal" });
  }
}

function hasHouseholdAnchors(store, ctx, cfg) {
  if (ctx.forceIdentities) return true;
  if (Array.isArray(ctx.householdContactsRows) && ctx.householdContactsRows.length > 0) return true;
  if (cfg.householdPeople.length > 0) {
    if (store.getNode("integration:google-drive")) return true;
    for (const [hid] of cfg.hostOwners) {
      if (store.getNode(hid)) return true;
    }
    for (const [rid] of cfg.roomOwners) {
      if (store.getNode(rid)) return true;
    }
  }
  return Object.values((store.state && store.state.nodes) || {}).some(
    (n) => n && (n.type === "drive_document" || n.type === "drive_folder")
  );
}

function upsertPersonWithEmail(store, spec) {
  store.upsertNode({
    id: spec.id,
    type: "person",
    label: spec.label,
    aliases: spec.aliases || [],
    tags: ["person", spec.group || "household", spec.role ? slugify(spec.role) : ""].filter(Boolean),
    namespace: "personal",
    privacyScope: "private",
    source: "identities",
    attrs: {
      group: spec.group || "household",
      role: spec.role || null,
      birthday: spec.birthday || null,
      provenance: spec.provenance || null,
    },
  });

  let identityCount = 0;
  for (const email of spec.emails || []) {
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!cleanEmail) continue;
    const idNodeId = `identity:email_${slugify(cleanEmail)}`;
    store.upsertNode({
      id: idNodeId,
      type: "identity",
      label: cleanEmail,
      aliases: [cleanEmail],
      tags: ["identity", "email"],
      namespace: "personal",
      privacyScope: "private",
      source: "identities",
      attrs: { kind: "email", value: cleanEmail, personId: spec.id },
    });
    store.upsertEdge({
      from: idNodeId,
      to: spec.id,
      type: "IDENTIFIES",
      namespace: "personal",
      privacyScope: "private",
      source: "identities",
    });
    identityCount += 1;
  }

  if (spec.phone) {
    const cleanPhone = String(spec.phone || "").trim();
    const digits = cleanPhone.replace(/\D/g, "");
    if (digits.length >= 7) {
      const phoneId = `identity:phone_${digits}`;
      store.upsertNode({
        id: phoneId,
        type: "identity",
        label: cleanPhone,
        aliases: [digits],
        tags: ["identity", "phone"],
        namespace: "personal",
        privacyScope: "private",
        source: "identities",
        attrs: { kind: "phone", value: cleanPhone, personId: spec.id },
      });
      store.upsertEdge({
        from: phoneId,
        to: spec.id,
        type: "IDENTIFIES",
        namespace: "personal",
        privacyScope: "private",
        source: "identities",
      });
      identityCount += 1;
    }
  }
  return identityCount;
}

function linkAnchorToPrimaryPerson(store, cfg) {
  if (!cfg.primaryPersonId || !store.getNode(cfg.primaryPersonId)) return;
  const anchorCandidates = [
    "integration:google-drive",
    "app:waymark",
    ...cfg.hostOwners.map(([hid]) => hid),
    "room:office",
  ];
  for (const aid of anchorCandidates) {
    if (store.getNode(aid)) {
      store.upsertEdge({
        from: aid,
        to: cfg.primaryPersonId,
        type: "OWNED_BY",
        namespace: "personal",
        privacyScope: "private",
        source: "identities",
      });
      break;
    }
  }
}

function linkInfrastructureToPeople(store, cfg) {
  for (const [hid, pid] of cfg.hostOwners) {
    if (store.getNode(hid) && store.getNode(pid)) {
      store.upsertEdge({
        from: hid,
        to: pid,
        type: "OWNED_BY",
        namespace: "personal",
        privacyScope: "private",
        source: "identities",
      });
    }
  }

  for (const [rid, pid] of cfg.roomOwners) {
    if (store.getNode(rid) && store.getNode(pid)) {
      store.upsertEdge({
        from: rid,
        to: pid,
        type: "OWNED_BY",
        namespace: "personal",
        privacyScope: "private",
        source: "identities",
      });
    }
  }

  // Generic alias-driven device & automation matching (no hardcoded personal names)
  const personMatchers = cfg.householdPeople.map((p) => {
    const first = String(p.label || "").trim().split(/\s+/)[0];
    const token = first ? first.toLowerCase() : "";
    return { id: p.id, token };
  }).filter((p) => p.token.length >= 2);

  for (const node of Object.values(store.state.nodes || {})) {
    if (!node || !personMatchers.length) continue;
    const hay = `${node.id} ${node.label || ""}`.toLowerCase();
    if (node.type === "device" || node.type === "automation") {
      for (const pm of personMatchers) {
        if (!store.getNode(pm.id)) continue;
        const re = new RegExp(`(?:^|[^a-z0-9])${pm.token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[^a-z0-9]|$)`, "i");
        if (re.test(hay)) {
          store.upsertEdge({
            from: node.id,
            to: pm.id,
            type: "SERVES",
            namespace: "personal",
            privacyScope: "private",
            source: "identities",
          });
        }
      }
    }
  }
}

function linkDocumentsToPeople(store, cfg, extraRules) {
  const emailToPerson = new Map();
  for (const p of cfg.householdPeople) {
    for (const em of p.emails || []) {
      const clean = String(em || "").trim().toLowerCase();
      if (clean) emailToPerson.set(clean, p.id);
    }
  }

  const allRules = [...cfg.householdMatchers, ...extraRules];
  for (const node of Object.values(store.state.nodes || {})) {
    if (!node || (node.type !== "drive_document" && node.type !== "waymark_sheet")) continue;
    const attrs = node.attrs || {};
    const acct = String(attrs.account || "").toLowerCase();
    if (attrs.ownedByMe !== false && acct && emailToPerson.has(acct)) {
      const ownerId = emailToPerson.get(acct);
      if (store.getNode(ownerId)) {
        store.upsertEdge({
          from: node.id,
          to: ownerId,
          type: "AUTHORED_BY",
          namespace: "personal",
          privacyScope: "private",
          source: "identities",
        });
      }
    }

    const hay = `${node.label || ""} ${attrs.folderPath || ""} ${(node.aliases || []).join(" ")}`;
    for (const rule of allRules) {
      if (rule.re.test(hay) && store.getNode(rule.personId)) {
        store.upsertEdge({
          from: node.id,
          to: rule.personId,
          type: "ABOUT",
          namespace: "personal",
          privacyScope: "private",
          source: "identities",
        });
      }
    }
  }
}

/**
 * Ingest people, identities, and cross-domain human links into the Knowledge Graph.
 * Personal household data is loaded dynamically from ~/.cluster/site-config.json (`identities`).
 * @param {object} store
 * @param {object} [ctx]
 */
function collectIdentities(store, ctx = {}) {
  const cfg = resolveIdentityConfig(ctx);
  if (!hasHouseholdAnchors(store, ctx, cfg)) {
    return { ok: false, skipped: true, reason: "no household anchors" };
  }

  registerIdentitySchema();

  let personCount = 0;
  let identityCount = 0;
  const knownByName = new Map();

  for (const spec of cfg.householdPeople) {
    identityCount += upsertPersonWithEmail(store, spec);
    knownByName.set(String(spec.label || "").toLowerCase(), spec.id);
    personCount += 1;
  }

  for (const [from, to, relation] of cfg.familyLinks) {
    if (store.getNode(from) && store.getNode(to)) {
      store.upsertEdge({
        from,
        to,
        type: "RELATES_TO",
        namespace: "personal",
        privacyScope: "private",
        source: "identities",
        attrs: { relation },
      });
    }
  }

  // Fallback: infer basic family links from group/role if none specified explicitly
  if (!cfg.familyLinks.length && cfg.primaryPersonId && store.getNode(cfg.primaryPersonId)) {
    for (const spec of cfg.householdPeople) {
      if (!spec.id || spec.id === cfg.primaryPersonId) continue;
      if (!store.getNode(spec.id)) continue;
      store.upsertEdge({
        from: cfg.primaryPersonId,
        to: spec.id,
        type: "RELATES_TO",
        namespace: "personal",
        privacyScope: "private",
        source: "identities",
        attrs: { relation: spec.role ? slugify(spec.role) : "household" },
      });
    }
  }

  const cachePath = ctx.householdContactsCachePath || DEFAULT_CONTACTS_CACHE;
  const contactRows = Array.isArray(ctx.householdContactsRows)
    ? ctx.householdContactsRows
    : loadContactsCache(cachePath);
  for (const row of contactRows) {
    const name = String(row.name || row.Name || "").trim();
    if (!name) continue;
    const personId = knownByName.get(name.toLowerCase()) || `person:${slugify(name)}`;
    const emails = [row.email || row.Email].filter(Boolean);
    identityCount += upsertPersonWithEmail(store, {
      id: personId,
      label: name,
      aliases: [name],
      group: String(row.group || row.Group || "contacts").toLowerCase(),
      role: row.role || row.Role || null,
      emails,
      phone: row.phone || row.Phone || null,
      birthday: row.birthday || row.Birthday || null,
      provenance: row.provenance || row.Provenance || null,
    });
    const srcNode =
      row.sourceNode ||
      row.SourceNode ||
      (String(row.provenance || row.Provenance || "").startsWith("android:")
        ? String(row.provenance || row.Provenance).slice("android:".length)
        : null);
    if (srcNode && store.getNode(`host:${srcNode}`)) {
      store.upsertEdge({
        from: personId,
        to: `host:${srcNode}`,
        type: "RELATES_TO",
        namespace: "personal",
        privacyScope: "private",
        source: "identities",
        attrs: { relation: "synced_from_phone" },
      });
    }
    if (!knownByName.has(name.toLowerCase())) {
      knownByName.set(name.toLowerCase(), personId);
      personCount += 1;
      if (cfg.primaryPersonId && store.getNode(cfg.primaryPersonId)) {
        store.upsertEdge({
          from: cfg.primaryPersonId,
          to: personId,
          type: "RELATES_TO",
          namespace: "personal",
          privacyScope: "private",
          source: "identities",
          attrs: { relation: "contact" },
        });
      }
    }
  }

  const allNodes = Object.values((store.state && store.state.nodes) || {});
  const extraRules = [];
  for (const dp of cfg.discoveredPeopleRules) {
    const matched = allNodes.some(
      (n) =>
        n &&
        (n.type === "drive_document" || n.type === "waymark_sheet") &&
        dp.re.test(`${n.label || ""} ${(n.attrs && n.attrs.folderPath) || ""}`)
    );
    if (matched || store.getNode(dp.id)) {
      if (!store.getNode(dp.id)) personCount += 1;
      identityCount += upsertPersonWithEmail(store, dp);
      if (cfg.primaryPersonId && store.getNode(cfg.primaryPersonId)) {
        store.upsertEdge({
          from: cfg.primaryPersonId,
          to: dp.id,
          type: "RELATES_TO",
          namespace: "personal",
          privacyScope: "private",
          source: "identities",
          attrs: { relation: dp.group || "family_or_friend" },
        });
      }
      extraRules.push({ personId: dp.id, re: dp.re });
    }
  }

  linkAnchorToPrimaryPerson(store, cfg);
  linkInfrastructureToPeople(store, cfg);
  linkDocumentsToPeople(store, cfg, extraRules);

  return { ok: true, personCount, identityCount };
}

module.exports = {
  DEFAULT_CONTACTS_CACHE,
  HOUSEHOLD_PEOPLE,
  resolveIdentityConfig,
  collectIdentities,
};
