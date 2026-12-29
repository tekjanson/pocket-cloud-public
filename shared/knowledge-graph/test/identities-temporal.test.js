"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { KnowledgeGraphStore, standards } = require("../index");
const { collectorRegistry, temporal } = standards;

test("temporal scoring keeps evergreen files at 1.0 and decays past event-bound items to historical", () => {
  const now = new Date("2026-12-09T12:00:00Z");

  const birthCert = {
    id: "drive_document:alex_birth_cert",
    type: "drive_document",
    label: "Alex birth certificate.pdf",
    attrs: { folderPath: "Alex", modifiedTime: "2021-06-01T10:00:00Z" },
  };
  const birthProf = temporal.computeTemporalProfile(birthCert, { now });
  assert.equal(birthProf.temporalClass, "evergreen");
  assert.equal(birthProf.relevanceScore, 1);
  assert.equal(birthProf.lifecycle, "active");

  const hospBag = {
    id: "waymark_sheet:hospital_bag_checklist",
    type: "waymark_sheet",
    label: "Hospital Bag Checklist",
    attrs: { modifiedTime: "2024-06-01T10:00:00Z" },
  };
  const hospProf = temporal.computeTemporalProfile(hospBag, { now });
  assert.equal(hospProf.temporalClass, "event_bound");
  assert.ok(hospProf.relevanceScore <= 0.1, `Expected <= 0.1, got ${hospProf.relevanceScore}`);
  assert.equal(hospProf.lifecycle, "historical");
});

test("compileContext and findNodes respect temporal relevance and historical filtering", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-temporal-test-"));
  const store = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "kg.json") });
  store.ensureLoaded();

  store.upsertNode({
    id: "waymark_sheet:household_contacts",
    type: "waymark_sheet",
    label: "Household Contacts",
    attrs: { templateHint: "contacts", modifiedTime: "2025-01-01T00:00:00Z" },
  });
  store.upsertNode({
    id: "waymark_sheet:hospital_bag_checklist",
    type: "waymark_sheet",
    label: "Hospital Bag Checklist",
    attrs: { summary: "Guest delivery packing list", modifiedTime: "2024-01-01T00:00:00Z" },
  });

  const counts = temporal.applyTemporalScoring(store, { now: new Date("2026-12-09T12:00:00Z") });
  assert.equal(counts.total, 2);
  assert.equal(counts.active, 1);
  assert.equal(counts.historical, 1);

  assert.equal(store.findNodes({ activeOnly: true }).length, 1);
  assert.equal(store.findNodes({ lifecycle: "historical" }).length, 1);

  // Generic query hides historical items unless explicitly named or includeHistorical=true
  const genericCtx = store.compileContext({ query: "Guest", privacyMax: "vault" });
  assert.equal(genericCtx.nodes.some((n) => n.id === "waymark_sheet:hospital_bag_checklist"), false);

  const histCtx = store.compileContext({ query: "Guest", privacyMax: "vault", includeHistorical: true });
  assert.equal(histCtx.nodes.some((n) => n.id === "waymark_sheet:hospital_bag_checklist"), true);

  const explicitCtx = store.compileContext({ query: "Hospital Bag", privacyMax: "vault" });
  assert.equal(explicitCtx.nodes.some((n) => n.id === "waymark_sheet:hospital_bag_checklist"), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("identities collector bridges hosts, rooms, devices, automations, and documents with 0 isolated nodes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-identities-test-"));
  const store = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "kg.json") });
  store.ensureLoaded();

  store.upsertNode({ id: "host:workstation-1", type: "host", label: "workstation-1" });
  store.upsertNode({ id: "host:mac-host-1", type: "host", label: "mac-host-1" });
  store.upsertNode({ id: "room:kids_room", type: "room", label: "Kids Room" });
  store.upsertNode({ id: "room:guest_room", type: "room", label: "Guest Room" });
  store.upsertNode({ id: "device:alex_lamp", type: "device", label: "Alex Lamp" });
  store.upsertNode({ id: "automation:alex_button_routines", type: "automation", label: "Alex Button" });
  store.upsertNode({
    id: "drive_document:alex_birth",
    type: "drive_document",
    label: "Alex birth certificate.pdf",
    attrs: { account: "owner@example.com", folderPath: "Alex", ownedByMe: true },
  });
  store.upsertNode({
    id: "drive_document:morgan_statement",
    type: "drive_document",
    label: "statement_morgan_rivera_032025.pdf",
    attrs: { account: "owner@example.com", ownedByMe: true },
  });

  // Connect base infra so the whole graph is one component
  store.upsertEdge({ from: "host:workstation-1", to: "room:kids_room", type: "LOCATED_IN" });
  store.upsertEdge({ from: "host:mac-host-1", to: "room:guest_room", type: "LOCATED_IN" });
  store.upsertEdge({ from: "device:alex_lamp", to: "room:kids_room", type: "LOCATED_IN" });
  store.upsertEdge({ from: "automation:alex_button_routines", to: "device:alex_lamp", type: "OPERATES_ON" });

  const syntheticIdentities = {
    primaryPersonId: "person:owner_rivera",
    householdPeople: [
      { id: "person:owner_rivera", label: "Owner Rivera", aliases: ["Owner"], group: "household", role: "Owner", emails: ["owner@example.com"] },
      { id: "person:sam_rivera", label: "Sam Rivera", aliases: ["Sam"], group: "household", role: "Partner", emails: ["sam@example.com"] },
      { id: "person:alex_rivera", label: "Alex Rivera", aliases: ["Alex"], group: "household", role: "Child", emails: [] },
    ],
    discoveredPeopleRules: [
      { id: "person:morgan_rivera", label: "Morgan Rivera", aliases: ["Morgan"], group: "family", role: "Family", pattern: "\\bmorgan\\b|morgan_rivera", flags: "i" },
    ],
    householdMatchers: [
      { personId: "person:alex_rivera", pattern: "\\balex(?:'s)?\\b", flags: "i" },
    ],
    hostOwners: [
      ["host:workstation-1", "person:owner_rivera"],
      ["host:mac-host-1", "person:sam_rivera"],
    ],
    roomOwners: [
      ["room:kids_room", "person:alex_rivera"],
      ["room:guest_room", "person:sam_rivera"],
    ],
  };

  const res = await collectorRegistry.runCollectors(store, {
    only: ["identities"],
    identities: syntheticIdentities,
    householdContactsRows: [
      { Name: "Dr. Avery", Email: "avery@example.com", Role: "Pediatrician", Group: "Medical" },
    ],
  });
  assert.equal(res.identities.ok, true);
  assert.ok(store.getNode("person:alex_rivera"));
  assert.ok(store.getNode("person:morgan_rivera"));
  assert.ok(store.getNode("person:dr_avery"));
  assert.ok(store.getNode("identity:email_owner_example_com"));
  assert.ok(
    store.state.edges.some(
      (e) => e.from === "drive_document:alex_birth" && e.type === "ABOUT" && e.to === "person:alex_rivera"
    )
  );
  assert.ok(
    store.state.edges.some(
      (e) => e.from === "room:kids_room" && e.type === "OWNED_BY" && e.to === "person:alex_rivera"
    )
  );

  const audit = store.buildAuditReport();
  assert.equal(audit.isolatedNodeCount, 0);
  assert.equal(audit.connectedComponents, 1);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
