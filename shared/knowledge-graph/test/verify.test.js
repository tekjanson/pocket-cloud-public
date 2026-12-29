"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.POCKET_CLOUD_SITE_CONFIG = "none";
const {
  KnowledgeGraphStore,
  syncKnowledgeGraph,
  isCriticalDeviceTarget,
  standards,
} = require("../index");

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-test-"));
  const graphPath = path.join(tmpDir, "knowledge-graph.json");
  const repoRoot = path.join(tmpDir, "fixture-repo");
  fs.mkdirSync(path.join(repoRoot, "apps", "home-hub", "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "apps", "catalog.json"),
    JSON.stringify({
      apps: {
        "home-hub": { displayName: "Home Hub", port: 3100, version: "1.2.0", basePath: "/home-hub", routePrefix: "/home-hub", sharedLibs: ["event-bus", "app-kit", "ui-kit"] },
        "disc-caster": { displayName: "Disc Caster", port: 8095, version: "1.0.0", basePath: "/disc-caster", routePrefix: "/disc-caster", sharedLibs: ["media-core", "event-bus", "app-kit", "ui-kit"] },
        "mqtt-profiler": { displayName: "MQTT Profiler", port: 3200, version: "1.0.0", basePath: "/mqtt-profiler", routePrefix: "/mqtt-profiler", sharedLibs: ["event-bus", "app-kit", "ui-kit"] },
        "cad-studio": { displayName: "CAD Studio", port: 3500, version: "1.0.0", basePath: "/cad-studio", routePrefix: "/cad-studio", sharedLibs: ["event-bus", "app-kit", "ui-kit"] },
        "sound-caster": { displayName: "Sound Caster", port: 3600, version: "1.0.0", basePath: "/sound-caster", routePrefix: "/sound-caster", sharedLibs: ["media-core", "event-bus", "app-kit", "ui-kit"] },
        "game-caster": { displayName: "Game Caster", port: 3400, version: "1.0.0", basePath: "/game-caster", routePrefix: "/game-caster", sharedLibs: ["event-bus", "app-kit", "ui-kit"] },
        "knowledge-graph": { displayName: "Knowledge Graph", port: 3300, version: "1.0.0", basePath: "/knowledge-graph", routePrefix: "/knowledge-graph", sharedLibs: ["knowledge-graph", "app-kit", "ui-kit"] },
        waymark: { displayName: "Waymark", port: 3000, version: "1.0.0", basePath: "/waymark", routePrefix: "/waymark" },
      },
    })
  );
  fs.writeFileSync(
    path.join(repoRoot, "apps", "home-hub", "lib", "house-model.js"),
    `module.exports = {
      FLOORS: [
        { id: "downstairs", name: "Downstairs", level: 1 },
        { id: "upstairs", name: "Upstairs", level: 2 }
      ],
      ROOMS: [
        { id: "kitchen", name: "Kitchen", floorId: "downstairs", aliases: ["kitchen"] },
        { id: "office", name: "Office", floorId: "downstairs", aliases: ["office"] },
        { id: "sitting_room", name: "Living Room", floorId: "downstairs", aliases: ["sitting_room"] },
        { id: "bedroom", name: "Master Bedroom", floorId: "upstairs", aliases: ["bedroom"] },
        { id: "garage", name: "Garage", floorId: "downstairs", aliases: ["garage"] },
        { id: "utility", name: "Utility", floorId: "downstairs", aliases: ["utility"] }
      ],
      DOOR_LOCK_NAMES: ["Front door lock", "Back door lock", "Garage door lock"],
      Z2M_EXACT_ROOM: { "Kitchen sink light": "kitchen" },
      HA_INTEGRATIONS_CATALOG: [{ name: "Zigbee2MQTT", domain: "mqtt", host: "cluster", summary: "Zigbee" }],
      HOUSE_AUTOMATIONS_CATALOG: []
    };`
  );

  try {
    const store = new KnowledgeGraphStore({ filePath: graphPath });
    const mockFleet = {
      nodes: [
        {
          nodeId: "node-android-1",
          online: true,
          inventory: { roles: ["worker", "web"], platform: "android", lanIp: "192.0.2.38" },
          status: {
            lanIp: "192.0.2.38",
            tailscaleIp: "100.64.0.11",
            platform: "android",
            hostedApps: [
              { name: "node-red", state: "run", port: 1880 },
              { name: "home-hub", state: "run", port: 3100 },
            ],
          },
        },
        {
          nodeId: "node-android-2",
          online: true,
          inventory: { roles: ["worker", "web"], platform: "android", lanIp: "192.0.2.47" },
          status: {
            lanIp: "192.0.2.47",
            tailscaleIp: "100.64.0.12",
            platform: "android",
            hostedApps: [
              { name: "mosquitto", state: "run", port: 1883 },
              { name: "home-hub", state: "run", port: 3100 },
              { name: "mqtt-profiler", state: "run", port: 3200 },
            ],
          },
        },
        {
          nodeId: "node-android-3",
          online: true,
          inventory: { roles: ["worker", "web"], platform: "android", lanIp: "192.0.2.48" },
          status: {
            lanIp: "192.0.2.48",
            platform: "android",
            hostedApps: [{ name: "zigbee2mqtt", state: "run", port: 8081 }],
          },
        },
        {
          nodeId: "mac-host-1",
          online: true,
          inventory: { roles: ["media"], platform: "macos", lanIp: "192.0.2.52" },
          status: {
            lanIp: "192.0.2.52",
            platform: "macos",
            hostedApps: [{ name: "disc-caster", state: "run", port: 8095 }],
          },
        },
        {
          nodeId: "server-1",
          online: true,
          inventory: { roles: ["server"], platform: "linux", lanIp: "192.0.2.26" },
          status: {
            lanIp: "192.0.2.26",
            platform: "linux",
            dockerContainers: [{ name: "homeassistant", state: "running", image: "ghcr.io/home-assistant/home-assistant" }],
          },
        },
        {
          nodeId: "workstation-1",
          online: true,
          inventory: { roles: ["workstation"], platform: "linux", lanIp: "192.0.2.37" },
          status: { lanIp: "192.0.2.37", platform: "linux", hostedApps: [] },
        },
      ],
    };

    const mockHome = {
      house: {
        floors: [
          {
            id: "downstairs",
            name: "Downstairs",
            rooms: [
              {
                id: "kitchen",
                name: "Kitchen",
                devices: [
                  { id: "kitchen_sink_light", name: "Kitchen sink light", source: "z2m", category: "light", state: { state: "ON" } },
                ],
              },
              {
                id: "utility",
                name: "Remotes & Utility Plugs",
                devices: [
                  { id: "cluster_power", name: "cluster-power", source: "z2m", category: "switch", state: { state: "ON", power: 7.8 }, criticalWarning: "Cluster Power" },
                  { id: "workstation_power", name: "workstation-power", source: "z2m", category: "switch", state: { state: "ON", power: 42.0 } },
                ],
              },
            ],
          },
        ],
      },
    };

    const mockDisc = {
      ok: true,
      disc: { present: true, kind: "dvd", label: "THE_MATRIX" },
      sessions: [],
      targets: [
        { id: "kodi:media-box-1", name: "Downstairs Kodi TV", kind: "kodi", nodeId: "media-box-1", room: "media_room", reachable: true },
        { id: "kodi:media-box-2", name: "Upstairs Kodi TV", kind: "kodi", nodeId: "media-box-2", room: "bedroom", reachable: true },
      ],
    };

    const mockProfiler = {
      roomTransitions: [{ from: "kitchen", to: "sitting_room", count: 14 }],
    };

    const syncRes = await syncKnowledgeGraph({
      store,
      repoRoot,
      live: true,
      skipInventoryFile: true,
      fleetOverview: mockFleet,
      homeOverview: mockHome,
      discState: mockDisc,
      profilerContext: mockProfiler,
    });

    assert.strictEqual(syncRes.ok, true);
    assert.strictEqual(syncRes.sources.catalog, true);
    assert.strictEqual(syncRes.sources.houseModel, true);
    assert.strictEqual(syncRes.sources.fleetLive, true);
    assert.strictEqual(syncRes.sources.homeHubLive, true);
    assert.strictEqual(syncRes.sources.discCasterLive, true);
    assert.strictEqual(syncRes.sources.mqttProfilerLive, true);

    const pollyNode = store.getNode("integration:polly_ai");
    assert(pollyNode, "integration:polly_ai node synced");
    assert.strictEqual(pollyNode.label, "Polly (Polly Pocket Cloud)");
    assert(Array.isArray(pollyNode.aliases) && pollyNode.aliases.includes("Polly"));

    // Verify critical plug helper
    assert.strictEqual(isCriticalDeviceTarget("cluster-power").critical, true);
    assert.strictEqual(isCriticalDeviceTarget("Kitchen sink light").critical, false);

    // Impact analysis on host:node-android-2 must capture mosquitto + dependent apps
    const n2Impact = store.impactAnalysis("host:node-android-2");
    assert.strictEqual(n2Impact.ok, true);
    const impactedIds = n2Impact.impactedNodes.map((n) => n.id);
    assert(impactedIds.includes("singleton:mosquitto"), "node-android-2 hosts mosquitto");
    assert(impactedIds.includes("app:home-hub"), "home-hub depends on mosquitto");
    assert(impactedIds.includes("app:disc-caster"), "disc-caster depends on mosquitto");

    // Impact analysis on device:cluster_power must capture android phones & singletons
    const cpImpact = store.impactAnalysis("device:cluster_power");
    assert.strictEqual(cpImpact.ok, true);
    assert(cpImpact.impactedNodes.some((n) => n.id === "host:node-android-2"), "cluster-power supplies node-android-2");
    assert(cpImpact.criticalWarnings.length >= 1, "cluster-power impact emits critical warning");

    // Resolve action: play dvd upstairs
    const playUpstairs = store.resolveAction("play dvd upstairs");
    assert.strictEqual(playUpstairs.matched, true);
    assert.strictEqual(playUpstairs.actionId, "media.play_disc");
    assert.strictEqual(playUpstairs.params.target, "kodi:media-box-2");
    assert.strictEqual(playUpstairs.bindings.discCasterUrl, "http://192.0.2.52:8095/disc-caster");

    // Resolve action: turn off critical plug cluster-power must require confirmation
    const turnOffCrit = store.resolveAction("turn off cluster-power");
    assert.strictEqual(turnOffCrit.matched, true);
    assert.strictEqual(turnOffCrit.actionId, "home.control_device");
    assert.strictEqual(turnOffCrit.safetyLevel, "critical_confirm");
    assert.strictEqual(turnOffCrit.requiresConfirmation, true);

    // Confirm critical override
    const turnOffConfirmed = store.resolveAction("turn off cluster-power", { confirmCritical: true });
    assert.strictEqual(turnOffConfirmed.requiresConfirmation, false);

    // Resolve action: lock all doors
    const lockAll = store.resolveAction("lock all doors");
    assert.strictEqual(lockAll.matched, true);
    assert.strictEqual(lockAll.actionId, "home.lock_all_doors");

    // Record custom learned action + outcome + drift detection
    const learned = store.recordAction({
      id: "custom.bedtime_movie",
      title: "Bedtime Movie Routine",
      aliases: ["bedtime movie"],
      keywords: ["bedtime", "movie"],
      safetyLevel: "mutate",
      graphBindings: { mosquittoIp: "node:singleton:mosquitto.attrs.lanIp" },
      steps: [{ kind: "mcp_tool", tool: "cluster_media", args: { action: "play", target: "kodi:media-box-2" } }],
    });
    assert.strictEqual(learned.source, "learned");
    store.recordActionOutcome("custom.bedtime_movie", { ok: true, latencyMs: 120 });

    const freshRes = store.resolveAction("bedtime movie");
    assert.strictEqual(freshRes.matched, true);
    assert.strictEqual(freshRes.freshness, "fresh");

    // Simulate singleton failover drift: move mosquitto to 192.0.2.38
    store.upsertNode({
      id: "singleton:mosquitto",
      type: "singleton",
      label: "mosquitto",
      attrs: { activeHost: "node-android-1", lanIp: "192.0.2.38" },
    });
    store.state.fingerprint = store.computeFingerprint();
    store.save();

    const drifted = store.resolveAction("bedtime movie");
    assert.strictEqual(drifted.freshness, "stale_drift");
    assert.strictEqual(drifted.bindings.mosquittoIp, "192.0.2.38");

    // Verify reload from disk preserves learned action
    const reloaded = new KnowledgeGraphStore({ filePath: graphPath });
    reloaded.load();
    assert.ok(reloaded.state.actions["custom.bedtime_movie"], "Learned action persisted");
    assert.strictEqual(reloaded.state.actions["custom.bedtime_movie"].stats.successCount, 1);

    // Human curation overrides & audit tests
    const patchedHost = reloaded.patchNodeOverride("host:node-android-2", {
      verified: true,
      roomId: "office",
      notes: "Cluster MQTT broker phone on desk shelf",
    });
    assert.strictEqual(patchedHost.verified, true);
    assert.strictEqual(patchedHost.attrs.roomId, "office");
    assert.ok(
      reloaded.state.edges.some((e) => e.from === "host:node-android-2" && e.type === "LOCATED_IN" && e.to === "room:office"),
      "roomId override created LOCATED_IN edge"
    );

    const addedEdge = reloaded.addCustomEdge({
      from: "device:workstation_power",
      to: "host:workstation-1",
      type: "POWERS",
    });
    assert.strictEqual(addedEdge.attrs.custom, true);

    // Suppress one edge and re-sync: all curations must survive sync
    reloaded.removeEdgeOverride("host:node-android-3|HOSTS|singleton:zigbee2mqtt");
    await syncKnowledgeGraph({
      store: reloaded,
      repoRoot: "/nonexistent-android-node-path",
      live: true,
      skipInventoryFile: true,
      fleetOverview: mockFleet,
      homeOverview: mockHome,
      discState: mockDisc,
      profilerContext: mockProfiler,
    });
    assert.strictEqual(reloaded.getNode("host:node-android-2").verified, true, "verified survived re-sync");
    assert.strictEqual(reloaded.getNode("host:node-android-2").attrs.roomId, "office", "roomId survived re-sync");
    assert.ok(
      reloaded.state.edges.some((e) => e.id === "device:workstation_power|POWERS|host:workstation-1"),
      "custom edge survived re-sync"
    );
    assert.ok(
      !reloaded.state.edges.some((e) => e.id === "host:node-android-3|HOSTS|singleton:zigbee2mqtt"),
      "suppressed edge stayed removed after re-sync"
    );
    const audit = reloaded.buildAuditReport();
    assert.ok(audit.verifiedCount >= 1);
    assert.strictEqual(audit.overrideCounts.nodePatches, 1);
    assert.strictEqual(audit.overrideCounts.addedEdges, 1);
    assert.strictEqual(audit.overrideCounts.removedEdges, 1);

    // --- Overhaul Verification Suite ---
    const store2 = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "kg-overhaul.json") });
    const flatFleet = {
      ha: { leaderNodeId: "media-box-1" },
      nodes: [
        { nodeId: "node-android-1", online: true, platform: "android", lanIp: "192.0.2.38", roles: ["worker", "web"] },
        { nodeId: "node-android-2", online: true, platform: "android", lanIp: "192.0.2.47", roles: ["worker", "web"] },
        { nodeId: "node-android-3", online: true, platform: "android", lanIp: "192.0.2.48", roles: ["worker", "web"] },
        { nodeId: "server-1", online: true, platform: "linux", lanIp: "192.0.2.26", roles: ["server", "docker"] },
        { nodeId: "media-box-1", online: true, platform: "linux", lanIp: "192.0.2.35", roles: ["media", "tv"] },
        { nodeId: "mac-host-1", online: true, platform: "macos", lanIp: "192.0.2.52", roles: ["workstation"] },
      ],
      apps: [
        {
          name: "mosquitto",
          port: 1883,
          instances: [
            { nodeId: "node-android-2", state: "run", lanIp: "192.0.2.47" },
            { nodeId: "node-android-1", state: "down", lanIp: "192.0.2.38" },
          ],
        },
        {
          name: "zigbee2mqtt",
          port: 8081,
          instances: [
            { nodeId: "node-android-3", state: "run", lanIp: "192.0.2.48" },
            { nodeId: "node-android-1", state: "down", lanIp: "192.0.2.38" },
          ],
        },
        {
          name: "node-red",
          port: 1880,
          instances: [{ nodeId: "node-android-1", state: "run", lanIp: "192.0.2.38" }],
        },
        {
          name: "home-hub",
          port: 3100,
          routePrefix: "/home-hub",
          instances: [{ nodeId: "node-android-1", state: "run", lanIp: "192.0.2.38", directUrl: "http://192.0.2.38:3100/home-hub/" }],
        },
        {
          name: "zigbee2mqtt-ser2net",
          runtime: "docker",
          port: 6638,
          instances: [{ nodeId: "server-1", state: "run", lanIp: "192.0.2.26" }],
        },
        {
          name: "frigate",
          runtime: "docker",
          port: 5000,
          instances: [{ nodeId: "server-1", state: "run", lanIp: "192.0.2.26" }],
        },
        {
          name: "homeassistant",
          runtime: "docker",
          port: 8123,
          instances: [{ nodeId: "server-1", state: "run", lanIp: "192.0.2.26" }],
        },
      ],
    };

    const richHome = {
      summary: { haConnected: false, haReachable: true },
      house: {
        floors: [
          {
            id: "upstairs",
            name: "Upstairs",
            rooms: [
              {
                id: "bedroom",
                name: "Master Bedroom",
                devices: [
                  { id: "z2m:bedroom-lamp-1", name: "bedroom-lamp-1", source: "z2m", category: "light", state: { state: "OFF" } },
                  { id: "z2m:accent-lamp", name: "accent-lamp", source: "z2m", category: "switch", state: { state: "OFF" } },
                ],
              },
            ],
          },
          {
            id: "downstairs",
            name: "Downstairs",
            rooms: [
              {
                id: "kitchen",
                name: "Kitchen",
                devices: [
                  { id: "z2m:Kitchen_sink_light", name: "Kitchen sink light", source: "z2m", category: "light", state: { state: "ON" } },
                ],
              },
              {
                id: "utility",
                name: "Remotes & Utility Plugs",
                devices: [
                  { id: "z2m:cluster-power", name: "cluster-power", source: "z2m", category: "switch", state: { state: "ON", power: 7.4 } },
                  { id: "z2m:Remote-5", name: "Remote-5", source: "z2m", category: "remote", state: {} },
                ],
              },
            ],
          },
        ],
      },
      zigbee: {
        groups: [{ friendlyName: "bedroom lights", roomId: "utility", members: ["bedroom-lamp-1"] }],
      },
      gamepad: [{ nodeId: "media-box-1", roomId: "sitting_room", sunshineHost: false }],
    };

    const nrFlows = [
      { id: "tab_bed", type: "tab", label: "bedroom flow", disabled: false },
      { id: "nr_in", type: "mqtt in", z: "tab_bed", topic: "zigbee2mqtt/Remote-5", wires: [["nr_sub"]] },
      { id: "nr_sub", type: "subflow:123", z: "tab_bed", env: [{ name: "light topic", value: "zigbee2mqtt/bedroom lights/set" }], wires: [["nr_out"]] },
      { id: "nr_out", type: "mqtt out", z: "tab_bed", topic: "", wires: [] },
    ];

    const profNested = {
      profile: {
        routines: {
          roomTransitions: [{ fromRoom: "bedroom", toRoom: "kitchen", count: 9, avgGapSec: 22 }],
        },
        rooms: [{ roomId: "bedroom", humanEvents: 42, activityScore: 100, peakHours: [21] }],
      },
    };

    const fpMock = {
      ok: true,
      floorplan: {
        spreadsheetId: "sheet-1",
        items: [
          { kind: "room", label: "Kitchen", x: 100, y: 100, width: 100, height: 100, floor: 1, roomTelemetry: { mappedRoomIds: ["kitchen"] } },
          { kind: "room", label: "Dining", x: 200, y: 100, width: 100, height: 100, floor: 1, roomTelemetry: { mappedRoomIds: ["dining_room"] } },
        ],
      },
    };

    const sync2 = await syncKnowledgeGraph({
      store: store2,
      repoRoot,
      live: true,
      skipInventoryFile: true,
      fleetOverview: flatFleet,
      homeOverview: richHome,
      discState: mockDisc,
      soundOverview: { ok: false },
      profilerContext: profNested,
      nodeRedFlows: nrFlows,
      floorplan: fpMock,
      gameCasterOverview: { ok: false },
      cadPrinterStatus: { ok: false },
      agentStudioChrono: { ok: false },
    });

    assert.strictEqual(sync2.ok, true);
    assert.strictEqual(sync2.sources.nodeRedLive, true);
    assert.strictEqual(sync2.sources.floorplanLive, true);

    // 1. cluster-power must ONLY power Android nodes (never server-1 or mac-host-1)
    const cpPowers = store2.state.edges.filter((e) => e.from === "device:cluster_power" && e.type === "POWERS").map((e) => e.to);
    assert(!cpPowers.includes("host:server-1"), "cluster-power must NOT power server-1");
    assert(!cpPowers.includes("host:mac-host-1"), "cluster-power must NOT power mac-host-1");
    assert(cpPowers.includes("host:node-android-2"), "cluster-power supplies node-android-2");

    // 2. STANDBY_FOR edges & server-1 -> ser2net -> zigbee2mqtt -> bedroom-lamp-1 impact chain
    assert(store2.state.edges.some((e) => e.from === "host:node-android-1" && e.type === "STANDBY_FOR" && e.to === "singleton:mosquitto"));
    assert(store2.state.edges.some((e) => e.from === "singleton:zigbee2mqtt" && e.type === "DEPENDS_ON" && e.to === "docker_container:server-1:zigbee2mqtt-ser2net"));
    const srvImpact = store2.impactAnalysis("host:server-1", { maxDepth: 4 });
    const srvImpactIds = srvImpact.impactedNodes.map((n) => n.id);
    assert(srvImpactIds.includes("singleton:zigbee2mqtt"), "server-1 impact must reach zigbee2mqtt via ser2net");
    assert(srvImpactIds.includes("device:bedroom_lamp_1"), "server-1 impact must reach Z2M devices");

    // 3. Z2M group consensus & Node-RED Remote-5 -> bedroom deduction
    const bedGroup = store2.getNode("device_group:bedroom_lights");
    assert.strictEqual(bedGroup.attrs.roomId, "bedroom", "bedroom lights group inferred into bedroom");
    const remote5 = store2.getNode("device:remote_5");
    assert.strictEqual(remote5.attrs.roomId, "bedroom", "Remote-5 deduced into bedroom via Node-RED");

    // 4. Nested MQTT profiler transition & floorplan adjacency
    assert(store2.state.edges.some((e) => e.from === "room:bedroom" && e.type === "TRANSITIONS_TO" && e.to === "room:kitchen"));
    assert(store2.state.edges.some((e) => e.from === "room:kitchen" && e.type === "ADJACENT_TO" && e.to === "room:dining_room"));

    // 5. Contradiction detection on media-box-1 (media_room vs sitting_room) + acceptProposal persistence
    const piConflict = (store2.state.inferences.contradictions || []).find((c) => c.id === "conflict:room:host:media-box-1");
    assert.ok(piConflict, "media-box-1 room contradiction detected");
    const piProp = (store2.state.inferences.proposals || []).find((p) => p.id === "proposal:resolve:host:media-box-1");
    assert.ok(piProp, "media-box-1 resolution proposal generated");
    const sittingIdx = piProp.options.findIndex((o) => o.label.toLowerCase().includes("sitting"));
    assert(sittingIdx >= 0);
    store2.acceptProposal(piProp.id, sittingIdx);
    assert.strictEqual(store2.getNode("host:media-box-1").attrs.roomId, "sitting_room");

    // Re-sync: accepted proposal stays dismissed & room stays sitting_room
    await syncKnowledgeGraph({
      store: store2,
      repoRoot,
      live: true,
      skipInventoryFile: true,
      fleetOverview: flatFleet,
      homeOverview: richHome,
      discState: mockDisc,
      soundOverview: { ok: false },
      profilerContext: profNested,
      nodeRedFlows: nrFlows,
      floorplan: fpMock,
      gameCasterOverview: { ok: false },
      cadPrinterStatus: { ok: false },
      agentStudioChrono: { ok: false },
    });
    assert.strictEqual(store2.getNode("host:media-box-1").attrs.roomId, "sitting_room");
    assert(!(store2.state.inferences.proposals || []).some((p) => p.id === "proposal:resolve:host:media-box-1"));

    // 6. Zero isolated non-tool or tool nodes
    const audit2 = store2.buildAuditReport();
    assert.strictEqual(audit2.isolatedNodeCount, 0, "Zero isolated nodes in synced graph");

    // 7. Shared lib interlinks, impact analysis, version drift & growth history
    assert.ok(store2.getNode("shared_lib:event-bus"), "shared_lib:event-bus node ingested");
    assert.ok(
      store2.state.edges.some((e) => e.from === "app:home-hub" && e.type === "USES_LIB" && e.to === "shared_lib:event-bus"),
      "home-hub USES_LIB event-bus"
    );
    const libImpact = store2.impactAnalysis("shared_lib:event-bus");
    assert.strictEqual(libImpact.ok, true);
    assert(libImpact.impactedNodes.some((n) => n.id === "app:home-hub"), "shared_lib impact includes home-hub");

    // Simulate fleet drift on home-hub in flatFleet
    const hhApp = flatFleet.apps.find((a) => a.name === "home-hub");
    hhApp.instances[0].version = "1.0.0";
    await syncKnowledgeGraph({
      store: store2,
      repoRoot,
      live: true,
      skipInventoryFile: true,
      fleetOverview: flatFleet,
      homeOverview: richHome,
      discState: mockDisc,
      soundOverview: { ok: false },
      profilerContext: profNested,
      nodeRedFlows: nrFlows,
      floorplan: fpMock,
      gameCasterOverview: { ok: false },
      cadPrinterStatus: { ok: false },
      agentStudioChrono: { ok: false },
    });
    const vcRep = store2.getVersionReport();
    assert.ok(vcRep.apps["home-hub"], "home-hub present in version report");
    assert.strictEqual(vcRep.apps["home-hub"].status, "drift", "home-hub version drift detected");
    assert(vcRep.driftCount >= 1, "driftCount >= 1");

    const growth = store2.getGrowthHistory(10);
    assert(growth.count >= 1, "growth snapshot recorded");
    assert.ok(growth.latest && typeof growth.latest.nodeCount === "number");

    // 8. Rich BIM <-> Knowledge Graph bidirectional interlink (ceilings, northAngle, bim_asset, spatial containment)
    const bimMock = {
      ok: true,
      bim: {
        northAngle: 90,
        defaultWallHeightFt: 10,
        unitsPerFoot: 10,
        spaces: [
          {
            id: "sp-kitchen",
            waymarkItemId: "rm-k",
            level: 1,
            label: "Kitchen",
            roomId: "kitchen",
            kgNodeId: "room:kitchen",
            xFt: 10,
            yFt: 10,
            widthFt: 14,
            heightFt: 12,
            areaSqFt: 168,
            ceilingHeightFt: 11,
            ceilingStyle: "vaulted",
            facings: ["North", "East"],
          },
          {
            id: "sp-sunroom",
            waymarkItemId: "rm-sun",
            level: 1,
            label: "Sunroom",
            roomId: "sunroom",
            xFt: 24,
            yFt: 10,
            widthFt: 10,
            heightFt: 10,
            areaSqFt: 100,
            ceilingHeightFt: 10,
            ceilingStyle: "cathedral",
            facings: ["North", "East", "South"],
          },
          {
            id: "sp-unlabeled",
            waymarkItemId: "floorplan-test-rm1",
            level: 1,
            label: "Room 1 (20×29 ft)",
            labeled: false,
            needsLabel: true,
            roomId: "bim_room_test1",
            xFt: 15,
            yFt: 14,
            widthFt: 20,
            heightFt: 29,
            areaSqFt: 580,
            ceilingHeightFt: 9,
            ceilingStyle: "flat",
          },
        ],
        openings: [{ level: 1, kind: "window", xFt: 29, yFt: 10 }],
        devices: [
          {
            id: "dev-dumb-lamp",
            waymarkItemId: "item-lamp-1",
            name: "Sunroom Corner Lamp",
            waymarkLabel: "Sunroom Corner Lamp",
            source: "fixture",
            category: "lamp",
            symbolKey: "floor-lamp",
            bimCategory: "IfcLightFixture",
            mountSurface: "floor",
            level: 1,
            xFt: 28,
            yFt: 14,
            zFt: 0,
            roomId: "sunroom",
          },
          {
            id: "dev-kitchen-fan",
            waymarkItemId: "item-fan-1",
            name: "Kitchen Ceiling Light",
            waymarkLabel: "Kitchen Ceiling Light",
            source: "fixture",
            category: "light-ceiling",
            symbolKey: "light-ceiling",
            bimCategory: "IfcLightFixture",
            mountSurface: "ceiling",
            level: 1,
            xFt: 16,
            yFt: 16,
            zFt: 10.65,
            roomId: "kitchen",
          },
          {
            id: "dev-remote5-bim",
            waymarkItemId: "item-plug-1",
            name: "Kitchen sink light",
            waymarkLabel: "Kitchen sink light",
            source: "z2m",
            category: "light",
            mountSurface: "ceiling",
            level: 1,
            xFt: 12,
            yFt: 12,
            zFt: 10.65,
            roomId: "kitchen",
            kgNodeId: "device:kitchen_sink_light",
          },
        ],
      },
    };
    const syncBim = await syncKnowledgeGraph({
      store: store2,
      repoRoot,
      live: true,
      skipInventoryFile: true,
      fleetOverview: flatFleet,
      homeOverview: richHome,
      discState: mockDisc,
      soundOverview: { ok: false },
      profilerContext: profNested,
      nodeRedFlows: nrFlows,
      floorplan: fpMock,
      bim: bimMock,
      gameCasterOverview: { ok: false },
      cadPrinterStatus: { ok: false },
      agentStudioChrono: { ok: false },
    });
    assert.strictEqual(syncBim.sources.bimLive, true, "bimLive source recorded");
    const kNode = store2.getNode("room:kitchen");
    assert.strictEqual(kNode.attrs.ceilingHeightFt, 11, "room:kitchen enriched with BIM ceilingHeightFt");
    assert.strictEqual(kNode.attrs.ceilingStyle, "vaulted", "room:kitchen enriched with ceilingStyle");
    assert.strictEqual(kNode.attrs.northAngle, 90, "room:kitchen enriched with northAngle");
    const sunNode = store2.getNode("room:sunroom");
    assert.ok(sunNode, "BIM created room:sunroom node in KG");
    const lampAsset = store2.getNode("bim_asset:item_lamp_1");
    assert.ok(lampAsset && lampAsset.type === "bim_asset", "Non-smart lamp creates bim_asset node");
    const ceilAsset = store2.getNode("bim_asset:item_fan_1");
    assert.ok(ceilAsset && ceilAsset.attrs.mountSurface === "ceiling", "Ceiling fixture preserves mountSurface");
    assert.ok(
      store2.state.edges.some((e) => e.from === "bim_asset:item_fan_1" && e.type === "MOUNTED_ON" && e.to === "room:kitchen"),
      "Ceiling fixture links via MOUNTED_ON to room:kitchen"
    );
    const kLight = store2.getNode("device:kitchen_sink_light");
    assert.strictEqual(kLight.attrs.bimLinked, true, "Matched Z2M device marked bimLinked");
    const unlabeledRoom = store2.getNode("room:bim_room_test1");
    assert.ok(unlabeledRoom && unlabeledRoom.attrs.needsLabel === true, "Unlabeled ground-truth room preserved in KG");
    assert.ok(
      store2.state.edges.some((e) => e.from === "room:bim_room_test1" && e.type === "LOCATED_IN" && e.to === "floor:downstairs"),
      "Unlabeled ground-truth room linked to floor:downstairs"
    );
    const bimInf = store2.state.inferences || { proposals: [] };
    assert.ok(
      (bimInf.proposals || []).some((p) => p.id === "proposal:label_bim_room:room:bim_room_test1"),
      "Inference emits curation proposal for unlabeled ground-truth room"
    );
    const bimAudit = store2.buildAuditReport();
    assert.strictEqual(bimAudit.isolatedNodeCount, 0, "Zero isolated nodes after BIM ingestion");
    assert.strictEqual(bimAudit.connectedComponents, 1, "Single connected component after BIM ingestion");

    // Verify Waymark Mental Palace & Sheet ingestion keeps graph connected with zero isolated nodes
    await syncKnowledgeGraph({
      store: store2,
      repoRoot,
      live: false,
      skipInventoryFile: true,
      fleetOverview: mockFleet,
      homeOverview: mockHome,
      palaceData: {
        ok: true,
        palaceSheetId: "sheet_palace_1",
        sheets: [
          { id: "sheet_palace_1", name: "Pocket Cloud Mental Palace", isMentalPalace: true },
          { id: "sheet_groceries_1", name: "Weekly Groceries", isMentalPalace: false },
        ],
        days: ["2026-12-04"],
        memories: [
          {
            id: "mem_test_1",
            title: "Pick up oat milk",
            category: "Commitment",
            content: "Need to pick up oat milk for the kitchen",
            tags: ["kitchen", "waymark:Weekly Groceries", "groceries"],
            updated: "2026-12-04T15:00:00.000Z",
          },
        ],
      },
    });
    assert.ok(store2.getNode("waymark_sheet:weekly_groceries"), "Waymark sheet ingested");
    assert.ok(store2.getNode("memory:mem_test_1"), "Mental Palace memory ingested");
    assert.ok(store2.getNode("day:2026-12-04"), "Mental Palace day node ingested");
    assert.ok(store2.getNode("topic:groceries"), "Mental Palace topic node ingested");
    assert.ok(
      store2.state.edges.some((e) => e.from === "memory:mem_test_1" && e.type === "HAPPENED_IN" && e.to === "room:kitchen"),
      "Memory linked to room:kitchen via HAPPENED_IN"
    );
    assert.ok(
      store2.state.edges.some((e) => e.from === "memory:mem_test_1" && e.type === "RELATES_TO" && e.to === "waymark_sheet:weekly_groceries"),
      "Memory linked to matched Waymark sheet via RELATES_TO"
    );
    const palaceAudit = store2.buildAuditReport();
    assert.strictEqual(palaceAudit.isolatedNodeCount, 0, "Zero isolated nodes after Waymark Palace ingestion");
    assert.strictEqual(palaceAudit.connectedComponents, 1, "Single connected component after Waymark Palace ingestion");

    // Verify Direct Waymark Drive, Linker & Sheet Metadata ingestion (Layer 2.10) + deduplication with Layer 2.9
    await syncKnowledgeGraph({
      store: store2,
      repoRoot,
      live: false,
      skipInventoryFile: true,
      fleetOverview: mockFleet,
      homeOverview: mockHome,
      palaceData: {
        ok: true,
        palaceSheetId: "sheet_palace_1",
        sheets: [
          { id: "sheet_palace_1", name: "Pocket Cloud Mental Palace", isMentalPalace: true },
          { id: "sheet_groceries_1", name: "Weekly Groceries", isMentalPalace: false },
        ],
        days: ["2026-12-04"],
        memories: [],
      },
      waymarkDriveData: {
        ok: true,
        primaryLinkerSheetId: "sheet_linker_1",
        blogSheetId: "sheet_blog_1",
        primaryAccount: "owner@example.com",
        sheets: [
          {
            id: "sheet_linker_1",
            name: "Waymark Community",
            account: "owner@example.com",
            isPrimaryLinker: true,
            templateHint: "linker",
            headers: ["Name", "Description", "Link", "Type", "Tags"],
            rowCount: 2,
            summary: "2 linked sheets: Waymark blog, Public work board",
          },
          {
            id: "sheet_blog_1",
            name: "Waymark public blog",
            account: "owner@example.com",
            isPrimaryBlog: true,
            linkedFromPrimaryLinker: true,
            templateHint: "blog",
            headers: ["Title", "Doc", "Date", "Author", "Category", "Status"],
            rowCount: 12,
            summary: "12 posts: Pocket Cloud Post (Draft)",
            description: "The waymark blog",
          },
          {
            id: "sheet_groceries_1",
            name: "Weekly Groceries",
            account: "owner@example.com",
            templateHint: "checklist",
            rowCount: 15,
            summary: "15 rows (Item, Checked)",
          },
        ],
        linkerLinks: [
          {
            sheetId: "sheet_blog_1",
            name: "Waymark public blog",
            description: "The waymark blog",
            linkType: "waymark",
            tags: ["Blog"],
          },
          {
            sheetId: "sheet_roadmap_1",
            name: "Public work board",
            description: "Live kanban roadmap",
            linkType: "waymark, kanban",
            tags: ["waymark", "kanban"],
          },
        ],
      },
    });
    const linkerNode = store2.getNode("waymark_sheet:waymark_community");
    assert.ok(linkerNode && linkerNode.attrs.isPrimaryLinker, "Primary linker node ingested");
    assert.ok(store2.findNodes({ query: "primary-linker" }).some((n) => n.id === linkerNode.id), "Query primary-linker matches");
    assert.ok(store2.findNodes({ query: "blog" }).some((n) => n.id === "waymark_sheet:waymark_public_blog"), "Query blog matches");
    assert.ok(store2.findNodes({ query: "kanban roadmap" }).some((n) => n.id === "waymark_sheet:public_work_board"), "Query description matches linked stub");
    assert.strictEqual(
      store2.findNodes({ type: "waymark_sheet" }).filter((n) => n.attrs.sheetId === "sheet_groceries_1").length,
      1,
      "Deduplicates Waymark sheet across Layer 2.9 and Layer 2.10"
    );
    assert.ok(
      store2.state.edges.some((e) => e.from === linkerNode.id && e.type === "RELATES_TO" && e.to === "waymark_sheet:waymark_public_blog"),
      "Linker connects to linked blog via RELATES_TO"
    );
    assert.ok(
      store2.state.edges.some((e) => e.from === "waymark_sheet:public_work_board" && e.type === "STORED_IN" && e.to === "app:waymark"),
      "Linked sheet stub connects to app:waymark via STORED_IN"
    );
    const driveAudit = store2.buildAuditReport();
    assert.strictEqual(driveAudit.isolatedNodeCount, 0, "Zero isolated nodes after Waymark Drive ingestion");
    assert.strictEqual(driveAudit.connectedComponents, 1, "Single connected component after Waymark Drive ingestion");

    // --- Open Standards: Schema Registry, Bi-Temporal Edges, Pattern Query, Context Compiler, Exporters, SQLite FTS5 & Collectors ---
    const regNode = standards.schemaRegistry.registerNodeType("gpu_workload", {
      namespace: "ai",
      privacyScope: "lan",
      uri: "schema:ComputeAction",
    });
    assert.strictEqual(regNode.type, "gpu_workload");
    assert.ok(standards.schemaRegistry.getJsonLdContext().gpu_workload === "schema:ComputeAction");

    const stdGraphPath = path.join(tmpDir, "std-graph.json");
    const stdStore = new KnowledgeGraphStore({ filePath: stdGraphPath });
    stdStore.upsertNode({
      id: "host:gpu-host-1",
      type: "host",
      label: "gpu-host-1 GPU host",
      namespace: "infra",
      privacyScope: "lan",
      source: "test-suite",
      attrs: { description: "GTX 1070 Pascal compute node", embedding: [1, 0, 0] },
    });
    stdStore.upsertNode({
      id: "gpu_workload:whisper_cuda",
      type: "gpu_workload",
      label: "Whisper CUDA STT",
      namespace: "ai",
      privacyScope: "lan",
      attrs: { summary: "Low-latency GPU speech recognition", embedding: [0.9, 0.1, 0] },
    });
    stdStore.upsertNode({
      id: "waymark_sheet:secret_vault_1",
      type: "waymark_sheet",
      label: "Private Family Vault",
      namespace: "personal",
      privacyScope: "vault",
      attrs: { templateHint: "vault", summary: "Super secret credentials" },
    });

    const eOld = stdStore.upsertEdge({
      from: "gpu_workload:whisper_cuda",
      to: "host:gpu-host-1",
      type: "HOSTS",
      qualifier: "v1",
      validFrom: "2026-01-01T00:00:00.000Z",
    });
    stdStore.retireEdge(eOld.id, {
      validTo: "2026-06-01T00:00:00.000Z",
      supersededBy: "gpu_workload:whisper_cuda|HOSTS|host:gpu-host-1|v2",
      reason: "Migrated to CUDA container",
    });
    stdStore.upsertEdge({
      from: "gpu_workload:whisper_cuda",
      to: "host:gpu-host-1",
      type: "HOSTS",
      qualifier: "v2",
      validFrom: "2026-06-01T00:00:00.000Z",
    });
    stdStore.save();

    // Bi-temporal pattern query: historical vs current
    const pastMatch = stdStore.queryPattern({
      nodeFilter: { type: "gpu_workload" },
      hops: [{ edgeType: "HOSTS", direction: "out", targetFilter: { type: "host" } }],
      asOf: "2026-03-01T00:00:00.000Z",
    });
    assert.strictEqual(pastMatch.count, 1);
    assert.strictEqual(pastMatch.matches[0].path[0].edge.id, eOld.id);

    const nowMatch = stdStore.queryPattern({
      nodeFilter: { type: "gpu_workload" },
      hops: [{ edgeType: "HOSTS", direction: "out", targetFilter: { type: "host" } }],
      asOf: "2026-09-01T00:00:00.000Z",
    });
    assert.strictEqual(nowMatch.count, 1);
    assert.ok(nowMatch.matches[0].path[0].edge.id.endsWith("|v2"));

    // Privacy-scoped Context Compiler + vector + FTS5
    const ftsHits = stdStore.searchFts("Whisper", { privacyMax: "lan" });
    assert.ok(ftsHits.some((h) => h.id === "gpu_workload:whisper_cuda"), "SQLite FTS5 finds Whisper workload");

    const lanCtx = stdStore.compileContext({
      query: "Whisper GPU",
      surface: "even-caster",
      privacyMax: "lan",
      tokenBudget: 800,
      queryVector: [1, 0, 0],
    });
    assert.ok(lanCtx.nodes.some((n) => n.id === "gpu_workload:whisper_cuda"));
    assert.ok(!lanCtx.nodes.some((n) => n.id === "waymark_sheet:secret_vault_1"), "Privacy barrier excludes vault nodes from lan context");

    // Standards Exporters (JSON-LD, GraphML, N-Quads, Cypher, filtered JSON)
    const expJsonLd = standards.exportGraph(stdStore.state, "jsonld", { privacyMax: "lan" });
    const parsedLd = JSON.parse(expJsonLd.body);
    assert.ok(parsedLd["@context"] && Array.isArray(parsedLd["@graph"]));
    assert.ok(!expJsonLd.body.includes("secret_vault_1"), "JSON-LD lan export excludes vault nodes");

    const expGraphMl = standards.exportGraph(stdStore.state, "graphml", { privacyMax: "lan" });
    assert.ok(expGraphMl.body.includes("<graphml") && expGraphMl.body.includes("gpu_workload:whisper_cuda"));

    const expNQuads = standards.exportGraph(stdStore.state, "nquads", { privacyMax: "lan" });
    assert.ok(expNQuads.body.includes("<urn:pocket-cloud:graph:ai>"));

    const expCypher = standards.exportGraph(stdStore.state, "cypher", { privacyMax: "lan" });
    assert.ok(expCypher.body.includes("MERGE (n:gpu_workload") && expCypher.body.includes("HOSTS"));

    // Pluggable Collector Contract
    let customRan = false;
    standards.collectorRegistry.registerCollector(
      "test-custom-plugin",
      (targetStore) => {
        customRan = true;
        targetStore.upsertNode({ id: "tool:custom_plugin_probe", type: "tool", label: "Custom Probe", namespace: "custom" });
        return { ok: true, added: 1 };
      },
      { namespace: "custom", description: "Unit test collector" }
    );
    const colOut = await standards.collectorRegistry.runCollectors(stdStore, { only: ["test-custom-plugin"] });
    standards.collectorRegistry.unregisterCollector("test-custom-plugin");
    assert.strictEqual(customRan, true);
    assert.strictEqual(colOut["test-custom-plugin"].ok, true);
    assert.ok(stdStore.getNode("tool:custom_plugin_probe"));

    // Sidecar Vector Store, Hash Caching & Semantic Hybrid Search
    let embedCalls = 0;
    const mockLocalAi = {
      async embed(text) {
        embedCalls += 1;
        const t = String(text || "").toLowerCase();
        if (t.includes("whisper") || t.includes("speech") || t.includes("gpu")) return { ok: true, vector: [1, 0, 0], model: "nomic-embed-text" };
        if (t.includes("baby") || t.includes("nursery")) return { ok: true, vector: [0, 1, 0], model: "nomic-embed-text" };
        return { ok: true, vector: [0, 0, 1], model: "nomic-embed-text" };
      },
    };
    const vs = standards.semantic.createVectorStore(path.join(tmpDir, "std-graph.vectors.json"));
    stdStore.upsertNode({
      id: "automation:nursery_shush",
      type: "automation",
      label: "Nursery Shush Routine",
      namespace: "home",
      privacyScope: "private",
      attrs: { summary: "Nursery sound machine and dim lights" },
    });
    const firstEmbed = await standards.semantic.embedGraphNodes(stdStore, mockLocalAi, { vectorStore: vs });
    assert.strictEqual(firstEmbed.embedded >= 4, true);
    assert.strictEqual(firstEmbed.failed, 0);
    const callsAfterFirst = embedCalls;
    // Second run skips unchanged nodes via content hash cache
    const secondEmbed = await standards.semantic.embedGraphNodes(stdStore, mockLocalAi, { vectorStore: vs });
    assert.strictEqual(secondEmbed.embedded, 0);
    assert.strictEqual(secondEmbed.skipped >= 4, true);
    assert.strictEqual(embedCalls, callsAfterFirst);

    const semHit = await standards.semantic.semanticContextSearch(stdStore, "baby sleep", {
      localAi: mockLocalAi,
      vectorStore: vs,
      privacyMax: "private",
      tokenBudget: 800,
    });
    assert.strictEqual(semHit.embeddingUsed, true);
    assert.ok(semHit.nodes.some((n) => n.id === "automation:nursery_shush"), "Semantic vector search matches nursery routine without keyword overlap");
    const semLanHit = await standards.semantic.semanticContextSearch(stdStore, "baby sleep", {
      localAi: mockLocalAi,
      vectorStore: vs,
      privacyMax: "lan",
      tokenBudget: 800,
    });
    assert.ok(!semLanHit.nodes.some((n) => n.id === "automation:nursery_shush"), "Privacy boundary blocks private nursery node from lan search");

    // Home Assistant device/integration/automation sync into Knowledge Graph (no ID collisions for duplicate H6609 strips)
    const haKgStore = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "ha-kg.json") });
    await syncKnowledgeGraph({
      store: haKgStore,
      repoRoot: tmpDir,
      live: false,
      disableLocalCollectors: true,
      skipInventoryFile: true,
      fleetOverview: {
        nodes: [
          {
            nodeId: "gpu-host-1",
            online: true,
            lanIp: "192.0.2.187",
            platform: "linux",
            roles: ["docker"],
            dockerContainers: [{ name: "homeassistant", state: "run", port: 8123, version: "2026.4.4" }],
          },
        ],
        apps: [],
      },
      homeOverview: {
        house: {
          floors: [
            {
              id: "downstairs",
              name: "Downstairs",
              level: 1,
              rooms: [
                {
                  id: "office",
                  name: "Office",
                  devices: [
                    {
                      id: "ha:light.h610a",
                      entityId: "light.h610a",
                      source: "ha",
                      name: "H610A",
                      displayName: "Govee H610A",
                      category: "light",
                      deviceId: "dev_h610a",
                      manufacturer: "Govee",
                      modelId: "H610A",
                      integration: "govee_light_local",
                      availability: "online",
                      state: { state: "ON", rgb_color: [0, 255, 0] },
                    },
                  ],
                },
                {
                  id: "utility",
                  name: "Utility",
                  devices: [
                    {
                      id: "ha:light.h6609",
                      entityId: "light.h6609",
                      source: "ha",
                      name: "H6609",
                      displayName: "Govee H6609",
                      category: "light",
                      deviceId: "dev_h6609_1",
                      manufacturer: "Govee",
                      modelId: "H6609",
                      integration: "govee_light_local",
                      availability: "online",
                      state: { state: "ON" },
                    },
                    {
                      id: "ha:light.h6609_2",
                      entityId: "light.h6609_2",
                      source: "ha",
                      name: "H6609",
                      displayName: "Govee H6609 #2",
                      category: "light",
                      deviceId: "dev_h6609_2",
                      manufacturer: "Govee",
                      modelId: "H6609",
                      integration: "govee_light_local",
                      availability: "online",
                      state: { state: "OFF" },
                    },
                  ],
                },
              ],
            },
            {
              id: "basement",
              name: "Basement",
              level: -1,
              rooms: [
                {
                  id: "basement",
                  name: "Basement",
                  devices: [
                    {
                      id: "ha:water_heater.ao_smith",
                      entityId: "water_heater.ao_smith",
                      source: "ha",
                      name: "Heat Pump Water Heater",
                      displayName: "A.O. Smith Heat Pump Water Heater",
                      category: "water_heater",
                      deviceId: "dev_aosmith",
                      manufacturer: "A.O. Smith",
                      modelId: "HPTU-50",
                      integration: "aosmith",
                      availability: "online",
                      state: { state: "heat_pump", temperature: 120 },
                    },
                  ],
                },
              ],
            },
            {
              id: "outdoors",
              name: "Outdoors",
              level: 0,
              rooms: [
                {
                  id: "patio",
                  name: "Patio",
                  devices: [
                    {
                      id: "ha-dev:dev_hottub",
                      entityId: "sensor.temperature_sensor_temperature",
                      entityIds: ["sensor.temperature_sensor_temperature", "sensor.temperature_sensor_battery"],
                      source: "ha",
                      name: "Hot tub water",
                      displayName: "YoLink Hot tub water",
                      category: "sensor",
                      deviceId: "dev_hottub",
                      manufacturer: "YoLink",
                      modelId: "YS8004",
                      integration: "yolink",
                      availability: "online",
                      state: { temperature: 59.5, battery: 100 },
                    },
                  ],
                },
              ],
            },
          ],
        },
        homeAssistant: {
          authenticated: true,
          integrations: [
            { domain: "govee_light_local", entityCount: 3, deviceCount: 3 },
            { domain: "aosmith", entityCount: 1, deviceCount: 1 },
            { domain: "yolink", entityCount: 2, deviceCount: 1 },
          ],
          devices: [],
          sections: {
            cameras: [],
            automations: [{ entityId: "automation.evening_lights", friendlyName: "Evening Lights", domain: "automation", state: "on" }],
            scenes: [{ entityId: "scene.movie_night", friendlyName: "Movie Night", domain: "scene", state: "scening" }],
            scripts: [],
          },
        },
      },
    });

    assert.ok(haKgStore.getNode("device:ha_light_h610a"), "HA Govee H610A node exists");
    assert.ok(haKgStore.getNode("device:ha_light_h6609"), "HA Govee H6609 node exists");
    assert.ok(haKgStore.getNode("device:ha_light_h6609_2"), "HA Govee H6609 #2 does not collide");
    assert.ok(haKgStore.getNode("device:ha_water_heater_ao_smith"), "HA A.O. Smith water heater node exists");
    assert.ok(haKgStore.getNode("automation:ha_scene_movie_night"), "HA scene synced as automation node");
    const goveeHits = haKgStore.findNodes({ query: "govee" });
    assert.strictEqual(goveeHits.filter((n) => n.type === "device").length, 3, "Query 'govee' returns all 3 distinct Govee strips");
    const whHits = haKgStore.findNodes({ query: "water heater" });
    assert.ok(whHits.some((n) => n.id === "device:ha_water_heater_ao_smith"), "Query 'water heater' returns A.O. Smith node");
    const hottubHits = haKgStore.findNodes({ query: "hot tub" });
    assert.ok(hottubHits.some((n) => n.attrs && n.attrs.manufacturer === "YoLink"), "Query 'hot tub' returns YoLink sensor device");
    const whEdges = haKgStore.state.edges.filter((e) => e.from === "device:ha_water_heater_ao_smith");
    assert.ok(whEdges.some((e) => e.type === "LOCATED_IN" && e.to === "room:basement"), "Water heater linked to basement");
    assert.ok(whEdges.some((e) => e.type === "DEPENDS_ON" && e.to.startsWith("integration:")), "Water heater linked to integration");

    // Agent Studio Chronological AI Knowledge Graph federation
    const chronoKgStore = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "chrono-kg.json") });
    await syncKnowledgeGraph({
      store: chronoKgStore,
      repoRoot: tmpDir,
      live: false,
      disableLocalCollectors: true,
      skipInventoryFile: true,
      fleetOverview: { nodes: [{ nodeId: "gpu-host-1", online: true, platform: "linux", roles: ["worker"] }], apps: [{ name: "agent-studio", host: "gpu-host-1", port: 5100 }] },
      agentStudioChrono: {
        ok: true,
        days: [
          { dayKey: "2026-12-20", weekKey: "2026-W51", runCount: 1 },
          { dayKey: "2026-12-21", weekKey: "2026-W51", runCount: 1 },
        ],
        series: [
          { id: "slop-strategy-optimizer", name: "Slop Strategy Optimizer", category: "autonomous-agent", autonomous: true, color: "#a855f7", runCount: 2 },
        ],
        runs: [
          { id: "r1", seriesId: "slop-strategy-optimizer", dayKey: "2026-12-20", title: "Day 1 Pass", status: "done", startedAt: "2026-12-20T12:00:00Z", entities: [{ id: "host:gpu-host-1", kind: "host", label: "gpu-host-1" }] },
          { id: "r2", seriesId: "slop-strategy-optimizer", dayKey: "2026-12-21", title: "Day 2 Pass", status: "done", startedAt: "2026-12-21T12:00:00Z", entities: [{ id: "host:gpu-host-1", kind: "host", label: "gpu-host-1" }] },
        ],
        edges: [
          { fromId: "r2", toId: "r1", edgeType: "FOLLOWS_SELF", spanSec: 86400, reason: "Follows day 1" },
          { fromId: "r2", toId: "r1", edgeType: "CROSS_TIME_ECHO", spanSec: 86400, reason: "Echoes gpu-host-1" },
        ],
        manualLinks: [
          { id: "ml1", fromId: "r2", toId: "r1", linkType: "SUPERSEDES", note: "Updated strategy" },
        ],
      },
    });
    assert.ok(chronoKgStore.getNode("ai_agent:slop-strategy-optimizer"), "Federated ai_agent node created");
    assert.ok(chronoKgStore.getNode("ai_run:r1") && chronoKgStore.getNode("ai_run:r2"), "Federated ai_run nodes created");
    assert.ok(chronoKgStore.state.edges.some((e) => e.type === "NEXT_DAY" && e.from === "day:2026-12-20" && e.to === "day:2026-12-21"), "NEXT_DAY spine created");
    assert.ok(chronoKgStore.state.edges.some((e) => e.type === "FOLLOWS_SELF" && e.from === "ai_run:r2" && e.to === "ai_run:r1"), "FOLLOWS_SELF edge federated");
    assert.ok(chronoKgStore.state.edges.some((e) => e.type === "CROSS_TIME_ECHO" && e.from === "ai_run:r2" && e.to === "ai_run:r1"), "CROSS_TIME_ECHO edge federated");
    assert.ok(chronoKgStore.state.edges.some((e) => e.type === "MANUAL_LINK" && e.from === "ai_run:r2" && e.to === "ai_run:r1"), "MANUAL_LINK edge federated");

    console.log("PASS shared/knowledge-graph/test/verify.test.js");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
