"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const b2e = require("../index");
const celSheet = require("../../cel-sheet");

test("B2E Engine v1.1 exports versioned public API, runtime manifest, docs, and attribution", () => {
  assert.equal(b2e.ENGINE_NAME, "B2E Engine");
  assert.equal(b2e.ENGINE_VERSION, "1.1.0");
  assert.equal(b2e.API_VERSION, "1.1");
  assert.equal(b2e.API_MAJOR, 1);
  assert.equal(b2e.RUNTIME_FILES.length, 12);
  assert.ok(Array.isArray(b2e.CAPABILITIES) && b2e.CAPABILITIES.length >= 14);
  assert.ok(fs.existsSync(b2e.ATTRIBUTION_PATH), "ATTRIBUTION.md must exist");
  assert.ok(fs.existsSync(b2e.API_DOC_PATH), "API.md must exist");
  assert.ok(Array.isArray(b2e.ATTRIBUTION) && b2e.ATTRIBUTION.length >= 4);

  const surface = b2e.getApiSurface();
  assert.equal(surface.version, "1.1.0");
  assert.equal(surface.apiVersion, "1.1");
  assert.deepEqual(surface.excludes, ["drive-skinning-packs"]);
  assert.equal(surface.runtimeModules.length, 12);
  assert.ok(surface.docs.skill.includes("pocket-cloud-b2e-engine"));

  const tags = b2e.getScriptTags("./b2e-engine");
  assert.equal(tags.length, 12);
  assert.ok(tags[0].includes("./b2e-engine/height-scale.js"));
  assert.ok(tags.some((t) => t.includes("./b2e-engine/sim-clock.js")));
  assert.ok(tags.some((t) => t.includes("./b2e-engine/waymark-auth.js")));
  assert.ok(tags.some((t) => t.includes("./b2e-engine/drive-world-store.js")));

  assert.equal(b2e.checkCompatibility("^1.0.0").ok, true);
  assert.equal(b2e.checkCompatibility("^1.1.0").ok, true);
  assert.equal(b2e.checkCompatibility("^2.0.0").ok, false);
  assert.equal(b2e.checkCompatibility(">=1.1.0").ok, true);
  assert.equal(b2e.checkCompatibility("~1.2.0").ok, false);

  for (const mod of b2e.listRuntimeModules()) {
    assert.equal(mod.exists, true, `missing runtime module: ${mod.file}`);
    assert.ok(mod.sizeBytes > 1000, `runtime module unexpectedly small: ${mod.file}`);
  }
});

test("B2E Engine all 12 runtime modules load cleanly in Node VM sandbox", () => {
  const sb = b2e.harness.createSandbox();
  const win = sb.loadRuntime(b2e.RUNTIME_FILES);

  assert.equal(typeof win.BlinkHeightScale.getSpriteHeightM, "function");
  assert.equal(typeof win.B2eSimClock.createFixedClock, "function");
  assert.equal(typeof win.B2eSimClock.createSnapshotBuffer, "function");
  assert.equal(typeof win.B2eWaymarkAuth.createAuthClient, "function");
  assert.equal(typeof win.B2eDriveWorldStore.createWorldStore, "function");
  assert.equal(typeof win.PocketCelPlayer.createCelPlayer, "function");
  assert.equal(typeof win.BlinkClient.createRigMotionClips, "function");
  assert.equal(typeof win.BlinkClient.attachRig25d, "function");
  assert.equal(typeof win.BlinkClient.EcosystemAi.createAbEcosystemAi, "function");
  assert.equal(typeof win.BlinkClient.attachAbHd2dLighting, "function");
  assert.equal(typeof win.BlinkSpriteLighting.createSpriteRelighter, "function");
  assert.equal(typeof win.B2eP2pNet.createSession, "function");
  assert.equal(typeof win.B2eP2pNet.encodeSnapshot, "function");
  assert.equal(typeof win.BlinkClient.attachAbVisionRoom, "function");
});

test("B2E Engine serveRuntimeFile enforces allowlist, sets API headers, and blocks traversal", () => {
  const makeRes = () => {
    const out = { status: 0, headers: {}, body: null };
    out.writeHead = (code, hdrs) => { out.status = code; out.headers = hdrs || {}; };
    out.end = (chunk) => { out.body = chunk ? Buffer.from(chunk) : Buffer.alloc(0); };
    return out;
  };

  for (const modName of ["height-scale.js", "sim-clock.js", "waymark-auth.js", "drive-world-store.js"]) {
    const okRes = makeRes();
    assert.equal(b2e.serveRuntimeFile({ method: "GET" }, okRes, modName), true);
    assert.equal(okRes.status, 200);
    assert.match(String(okRes.headers["Content-Type"]), /javascript/);
    assert.equal(okRes.headers["X-B2E-Engine"], b2e.ENGINE_VERSION);
    assert.equal(okRes.headers["X-B2E-API"], b2e.API_VERSION);
    assert.ok(okRes.body.length > 1000);
  }

  for (const bad of ["../index.js", "../../package.json", "unknown.js", "%2e%2e/index.js"]) {
    const badRes = makeRes();
    assert.equal(b2e.serveRuntimeFile({ method: "GET" }, badRes, bad), true);
    assert.equal(badRes.status, 404, `expected 404 for ${bad}`);
  }
});

test("B2eSimClock: Mulberry32 determinism, fixed-timestep invariance, 2.5D kinematics, and snapshot interpolation", () => {
  const rng1 = b2e.simClock.createRng(777);
  const seqA = [rng1.next(), rng1.nextInt(100), rng1.nextRange(-5, 5)];
  const saved = rng1.getState();
  const nextAfterSave = rng1.next();
  rng1.setState(saved);
  assert.equal(rng1.next(), nextAfterSave, "PRNG state restore must reproduce identical value");

  const rng2 = b2e.simClock.createRng(777);
  assert.deepEqual([rng2.next(), rng2.nextInt(100), rng2.nextRange(-5, 5)], seqA);

  const det = b2e.harness.runDeterministicCheck({ seed: 1337, ticks: 180 });
  assert.equal(det.ok, true, `determinism failed: ${det.reason}`);
  assert.equal(det.hashA, det.hashB);

  let body = { x: 10, y: 10, z: 0, vx: 0, vy: 0, vz: 0, grounded: true };
  body = b2e.simClock.stepBody25d(body, { moveX: -1, moveY: 0, jump: true }, 1 / 60, { bounds: { minX: 0, maxX: 100, minY: 0, maxY: 100 } });
  assert.equal(body.grounded, false, "jump must lift body off ground");
  assert.ok(body.z > 0 && body.x >= 0, "body must gain altitude and respect minX bound");

  const buf = b2e.simClock.createSnapshotBuffer({ interpDelayMs: 100, maxExtrapolateMs: 100, snapThreshold: 200 });
  assert.equal(buf.sample(1000), null);
  assert.equal(buf.push({ tick: 1, serverTimeMs: 1000, entities: { a: { x: 0, y: 0, z: 0, vx: 100, vy: 0, hp: 100 } } }), true);
  assert.equal(buf.push({ tick: 1, serverTimeMs: 1000, entities: { a: { x: 99, y: 0, z: 0, vx: 100, vy: 0, hp: 100 } } }), false, "duplicate tick rejected");
  buf.push({ tick: 3, serverTimeMs: 1200, entities: { a: { x: 200, y: 40, z: 0, vx: 100, vy: 0, hp: 80 } } });
  buf.push({ tick: 2, serverTimeMs: 1100, entities: { a: { x: 100, y: 20, z: 0, vx: 100, vy: 0, hp: 90 } } });

  const mid = buf.sample(1250); // target = 1150 -> halfway between tick 2 and tick 3
  assert.equal(mid.mode, "interpolate");
  assert.equal(Math.round(mid.entities.a.x), 150);
  assert.equal(Math.round(mid.entities.a.y), 30);
  assert.equal(Math.round(mid.entities.a.hp), 85);

  const ext = buf.sample(1350); // target = 1250 -> 50ms beyond tick 3
  assert.equal(ext.mode, "extrapolate");
  assert.ok(Math.abs(ext.entities.a.x - 205) < 0.01);

  buf.push({ tick: 4, serverTimeMs: 1300, entities: { a: { x: 900, y: 200, z: 0, vx: 0, vy: 0, hp: 80 } } });
  const snap = buf.sample(1350); // target = 1250 -> between tick 3 (200) and tick 4 (900) => teleport snap
  assert.equal(snap.entities.a.x, 900);
  assert.ok(buf.getStats().snappedCount >= 1);
  assert.ok(buf.getStats().outOfOrderCount >= 1);
  assert.ok(buf.getStats().duplicateCount >= 1);
});

test("B2eWaymarkAuth: same-origin, web blob bridge, native bridge, 401 retry, Sheets adapter & P2P auto-wiring", async () => {
  const storage = b2e.harness.createMemoryStorage();
  const calls = [];
  let tokenSeq = 1;
  let force401Once = true;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || "GET", headers: init.headers || {} });
    if (u === "/waymark/auth/refresh") {
      return { ok: true, status: 200, json: async () => ({ access_token: `tok_${tokenSeq++}`, expires_in: 3600 }) };
    }
    if (u.includes("/waymark/auth/mobile-refresh")) {
      return { ok: true, status: 200, json: async () => ({ access_token: "web_tok_99", expires_in: 3600, blob: "rot_blob_2" }) };
    }
    if (u.includes("/oauth2/v3/userinfo")) {
      return { ok: true, status: 200, json: async () => ({ name: "Tester", email: "t@example.com" }) };
    }
    if (u.includes("sheets.googleapis.com") && (init.method || "GET") === "POST") {
      return { ok: true, status: 200, json: async () => ({ spreadsheetId: "sheet_abc123456789012345" }) };
    }
    if (u.includes("sheets.googleapis.com") && u.includes("/values/")) {
      if (force401Once && (init.method || "GET") === "GET") {
        force401Once = false;
        return { ok: false, status: 401, json: async () => ({}) };
      }
      if ((init.method || "GET") === "GET") {
        return { ok: true, status: 200, json: async () => ({ values: [["hello"]] }) };
      }
      return { ok: true, status: 200, json: async () => ({ updatedCells: 1 }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  // 1. Same-origin cookie refresh + 401 retry + Sheets adapter + createCoopSheet
  const sb = b2e.harness.createSandbox({
    location: { origin: "https://waymark.example.com", pathname: "/game/", search: "", hash: "", href: "https://waymark.example.com/game/" },
    storage,
    fetch: mockFetch,
  });
  sb.loadRuntime(["waymark-auth.js", "p2p-net.js"]);
  const auth = sb.sandbox.B2eWaymarkAuth.createAuthClient({ defaultReturnPath: "/game/" });
  const [t1, t2] = await Promise.all([auth.ensureToken(), auth.ensureToken()]);
  assert.equal(t1, t2, "concurrent ensureToken() calls must share one refresh");
  assert.equal(auth.getStatus().signedIn, true);
  assert.equal(auth.getStatus().sameOrigin, true);

  const adapter = auth.createSheetSignalAdapter();
  const rows = await adapter.readRange("sheet_abc123456789012345", "T2:T41");
  assert.deepEqual(rows, [["hello"]], "401 must trigger one token refresh and retry");
  assert.equal(await adapter.writeCell("sheet_abc123456789012345", "T2", "{}"), true);

  const created = await auth.createCoopSheet("Test Co-op");
  assert.equal(created.spreadsheetId, "sheet_abc123456789012345");
  assert.ok(created.waymarkUrl.includes("https://waymark.example.com/waymark/#/sheet/"));

  // Auto-wiring into B2eP2pNet
  const p2p = sb.sandbox.B2eP2pNet.createSession({
    mode: "sheet",
    roomId: "1PheyJMYOnCxNjmOZn56nnnAuHj3eAqYQNLve7HMMr3M",
    waymarkAuth: auth,
  });
  assert.equal(p2p.getSnapshot().hasWaymarkAuth, true);

  // 2. Cross-origin #waymark_blob + mobile-refresh rotation
  const sbWeb = b2e.harness.createSandbox({
    location: { origin: "https://other.example", pathname: "/", search: "", hash: "#waymark_blob=in_blob_1", href: "https://other.example/#waymark_blob=in_blob_1" },
    storage: b2e.harness.createMemoryStorage(),
    fetch: mockFetch,
  });
  sbWeb.loadRuntime(["waymark-auth.js"]);
  const webAuth = sbWeb.sandbox.B2eWaymarkAuth.createAuthClient({ blobStorageKey: "b2e.test.blob" });
  const webUser = await webAuth.init();
  assert.equal(webUser.name, "Tester");
  assert.equal(sbWeb.storage.getItem("b2e.test.blob"), "rot_blob_2");

  // 3. Native PocketWaymark bridge
  let nativeBlob = "";
  const sbNative = b2e.harness.createSandbox({
    location: { origin: "capacitor://localhost", pathname: "/", search: "", hash: "", href: "capacitor://localhost/" },
    storage: b2e.harness.createMemoryStorage(),
    fetch: mockFetch,
  });
  sbNative.sandbox.PocketWaymark = {
    startLogin: () => {},
    getBlob: () => nativeBlob,
    setBlob: (b) => { nativeBlob = b; },
    clearBlob: () => { nativeBlob = ""; },
    refreshBlob: async (b) => ({ ok: true, status: 200, access_token: "nat_tok", expires_in: 3600, blob: `${b}_rot` }),
  };
  sbNative.loadRuntime(["waymark-auth.js"]);
  const natAuth = sbNative.sandbox.B2eWaymarkAuth.createAuthClient();
  const loginP = natAuth.login();
  sbNative.sandbox.__POCKET_WAYMARK_BLOB__("nat_blob");
  const lr = await loginP;
  assert.equal(lr.ok, true);
  assert.equal(nativeBlob, "nat_blob_rot");
  assert.equal(natAuth.getCachedToken(), "nat_tok");
});

test("B2eDriveWorldStore: elected-host guard, checksum dedupe, revisions, conflicts, unload keepalive, rollback & offline fallback", async () => {
  let isHost = false;
  let signedIn = true;
  let keepaliveCalls = 0;
  const driveFiles = new Map();
  let folderId = "";
  let idSeq = 1;

  const mockAuth = {
    ensureToken: async () => (signedIn ? "tok_drive" : null),
    getCachedToken: () => (signedIn ? "tok_drive" : null),
    getStatus: () => ({ signedIn }),
    fetchAuthorized: async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || "GET").toUpperCase();
      if (u.includes("folder") && method === "GET") {
        return { ok: true, status: 200, json: async () => ({ files: folderId ? [{ id: folderId }] : [] }) };
      }
      if (u.includes("/drive/v3/files?fields=id") && method === "POST") {
        folderId = "fld_drive";
        return { ok: true, status: 200, json: async () => ({ id: folderId }) };
      }
      if (u.includes("uploadType=multipart") && method === "POST") {
        const fid = `drv_${idSeq++}`;
        const raw = String(init.body || "");
        const jsonPart = raw.split("\r\n\r\n")[2].split("\r\n--")[0];
        driveFiles.set(fid, JSON.parse(jsonPart));
        return { ok: true, status: 200, json: async () => ({ id: fid }) };
      }
      if (u.includes("uploadType=media") && method === "PATCH") {
        const fid = u.split("/files/")[1].split("?")[0];
        driveFiles.set(fid, JSON.parse(String(init.body || "{}")));
        return { ok: true, status: 200, json: async () => ({ id: fid }) };
      }
      if (u.includes("alt=media") && method === "GET") {
        const fid = u.split("/files/")[1].split("?")[0];
        const env = driveFiles.get(fid);
        return env ? { ok: true, status: 200, json: async () => env } : { ok: false, status: 404, json: async () => ({}) };
      }
      if (u.includes("/drive/v3/files?q=") && method === "GET") {
        const files = [...driveFiles.entries()].map(([id, env]) => ({ id, appProperties: { b2eWorldId: env.worldId, b2eChunkId: env.chunkId } }));
        return { ok: true, status: 200, json: async () => ({ files }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  };

  const store = b2e.driveWorldStore.createWorldStore({
    worldId: "boston-world",
    auth: mockAuth,
    isHost: () => isHost,
    getPeerId: () => (isHost ? "peer_a" : "peer_b"),
    storage: b2e.harness.createMemoryStorage(),
    fetchImpl: async (_url, init) => {
      if (init && init.keepalive) keepaliveCalls += 1;
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  // Guest blocked
  const blocked = await store.saveChunk("zone-1", { seed: 10 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "not-host");

  // Host save r1 -> dedupe -> r2 -> conflict
  isHost = true;
  const r1 = await store.saveChunk("zone-1", { seed: 10, floor: 1 });
  assert.equal(r1.ok, true);
  assert.equal(r1.source, "drive");
  assert.equal(r1.revision, 1);

  const dup = await store.saveChunk("zone-1", { floor: 1, seed: 10 });
  assert.equal(dup.ok, true);
  assert.equal(dup.unchanged, true);

  const r2 = await store.saveChunk("zone-1", { seed: 10, floor: 2 }, { expectedRevision: 1 });
  assert.equal(r2.revision, 2);

  const conflict = await store.saveChunk("zone-1", { seed: 10, floor: 3 }, { expectedRevision: 1 });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);

  // Unload keepalive
  const ul = store.saveOnUnload("zone-1", { seed: 10, floor: 3 });
  assert.equal(ul.ok, true);
  assert.equal(ul.keepaliveSent, true);
  assert.equal(keepaliveCalls, 1);

  // Offline fallback
  signedIn = false;
  const off = await store.saveChunk("zone-1", { seed: 10, floor: 4 });
  assert.equal(off.ok, true);
  assert.equal(off.source, "local-fallback");
  assert.equal(off.dirtyLocal, true);

  // Load local revision & rollback
  const loaded = await store.loadChunk("zone-1", { revision: 1 });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.state.floor, 1);
  const rb = await store.rollbackChunk("zone-1", 1);
  assert.equal(rb.ok, true);
  assert.equal(rb.envelope.state.floor, 1);
});

test("B2E Engine headless regression harness passes all suites", async () => {
  const report = await b2e.harness.runAllRegressionSuites();
  assert.equal(report.ok, true, JSON.stringify(report.suites.filter((s) => !s.ok)));
  assert.equal(report.failed, 0);
  assert.equal(report.suites.length, 4);
});

test("shared/cel-sheet delegates height-scale and cel-player to B2E Engine single source of truth", () => {
  assert.equal(celSheet.MAIN_CHARACTER_HEIGHT_M, b2e.heightScale.MAIN_CHARACTER_HEIGHT_M);
  assert.equal(celSheet.createCelPlayer, b2e.celPlayer.createCelPlayer);
  assert.equal(celSheet.sampleCelClip, b2e.celPlayer.sampleCelClip);
  assert.equal(celSheet.PLAYER_PATH, path.join(b2e.RUNTIME_DIR, "cel-player.js"));
});
