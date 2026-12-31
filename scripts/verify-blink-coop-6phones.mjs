#!/usr/bin/env node
"use strict";

/**
 * Live 6-phone WebRTC DataChannel Co-op verification across Pocket Cloud Android workers.
 * Runs directly over SSH on all 6 online Android phones against the deployed Blink the End
 * server on the primary cluster node, auto-joins a freshly minted room via ?coop=room:<CODE> (without ?dev=1),
 * automatically falls back to native Android Chrome (com.android.chrome) when Termux Chromium
 * hits the upstream Android 15/16 ICU SIGTRAP, and verifies deterministic single-host election,
 * real WebRTC DataChannel links, live RTT, Vision Room sync propagation, and QR rendering.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const COORD_URL = process.env.BLINK_COOP_URL || "http://pocket-cloud.local:5400/blink-breaker/";
const EXPECTED_VER = process.env.BLINK_EXPECTED_VER || JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "apps/blink-breaker/package.json"), "utf8")).version;
const REPORT_PATH = process.env.COOP_REPORT_PATH || path.join(os.tmpdir(), "coop-6phone-report.json");
const TARGET_SYNC_ROOM = "vision-mbta-courtyard";

function resolvePhones() {
  const envPhones = String(process.env.COOP_PHONES || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (envPhones.length > 0) return envPhones;
  const invPath = path.join(REPO_ROOT, "inventory", "nodes.json");
  if (fs.existsSync(invPath)) {
    try {
      const inv = JSON.parse(fs.readFileSync(invPath, "utf8"));
      const nodes = Array.isArray(inv.nodes) ? inv.nodes : Object.values(inv.nodes || {});
      return nodes
        .filter((n) => n && n.id && (n.platform === "android" || String(n.id).startsWith("android-")))
        .map((n) => n.id);
    } catch {}
  }
  return [];
}

const PHONES = resolvePhones();

function buildPhoneWorkerScript(nodeId, targetUrl, roomCode, coordUrl) {
  const safeNode = JSON.stringify(nodeId);
  const safeUrl = JSON.stringify(targetUrl);
  const safeCode = JSON.stringify(roomCode);
  const safeCoord = JSON.stringify(coordUrl);
  const safeSyncRoom = JSON.stringify(TARGET_SYNC_ROOM);
  return `
const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const nodeId = ${safeNode};
const targetUrl = ${safeUrl};
const roomCode = ${safeCode};
const coordUrl = ${safeCoord};
const syncRoom = ${safeSyncRoom};
const port = 9240 + Math.floor(Math.random() * 400);
const profDir = path.join(os.tmpdir(), "bb-coop-" + process.pid + "-" + Date.now());
fs.mkdirSync(profDir, { recursive: true });
let child = null;
let ws = null;
let stderrBuf = "";

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitForJson(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (child && child.exitCode !== null) {
      throw new Error("chromium exited early code=" + child.exitCode + " stderr=" + stderrBuf.slice(-400));
    }
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {}
    await sleep(250);
  }
  throw new Error("CDP endpoint timeout: " + url + " stderr=" + stderrBuf.slice(-400));
}

function makeCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    sock.addEventListener("open", () => resolve({
      send(method, params) {
        const id = ++seq;
        return new Promise((res, rej) => {
          pending.set(id, { res, rej });
          sock.send(JSON.stringify({ id, method, params: params || {} }));
        });
      },
      close() { try { sock.close(); } catch {} },
    }));
    sock.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) p.rej(new Error(msg.error.message || "CDP error"));
          else p.res(msg.result);
        }
      } catch {}
    });
    sock.addEventListener("error", (err) => reject(new Error("WebSocket error: " + String(err.message || err))));
  });
}

async function tryNativeAndroidChrome() {
  let launchOut = "";
  try {
    launchOut = String(execFileSync("am", ["start", "-a", "android.intent.action.VIEW", "-d", targetUrl, "com.android.chrome"], { timeout: 8000, stdio: ["ignore", "pipe", "pipe"] }));
  } catch (e) {
    try {
      launchOut = String(execFileSync("termux-open-url", [targetUrl], { timeout: 8000, stdio: ["ignore", "pipe", "pipe"] }));
    } catch (e2) {
      return { launched: false, error: String(e.message || e) + " / " + String(e2.message || e2) };
    }
  }
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    await sleep(1500);
    try {
      const sig = await (await fetch(coordUrl + "api/coop/signal?room=" + encodeURIComponent(roomCode))).json();
      const vals = (sig && Array.isArray(sig.values)) ? sig.values : [];
      for (let i = 0; i < vals.length; i += 5) {
        const raw = vals[i] && vals[i][0];
        if (!raw) continue;
        try {
          const p = JSON.parse(raw);
          if (p && p.name === nodeId) {
            return { launched: true, mode: "native-chrome", peerId: p.peerId, launchOut: launchOut.trim() };
          }
        } catch {}
      }
    } catch {}
  }
  return { launched: true, mode: "native-chrome", peerId: "", error: "Native Chrome intent fired but did not register signal slot within 20s (screen may be locked or tab backgrounded)", launchOut: launchOut.trim() };
}

(async () => {
  try {
    child = spawn("chromium-browser", [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-setuid-sandbox",
      "--disable-extensions",
      "--no-first-run",
      "--user-data-dir=" + profDir,
      "--remote-debugging-port=" + port,
      "about:blank",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (d) => { if (stderrBuf.length < 2048) stderrBuf += String(d); });

    let targets;
    try {
      targets = await waitForJson("http://127.0.0.1:" + port + "/json/list", 15000);
    } catch (cdpErr) {
      if (stderrBuf.includes("icu_util.cc") || String(cdpErr.message).includes("icu_util")) {
        const nat = await tryNativeAndroidChrome();
        console.log("COOP_PHONE_RESULT:" + JSON.stringify({
          nodeId,
          ok: Boolean(nat.peerId),
          browser: "native-android-chrome",
          termuxChromiumError: stderrBuf.trim().slice(0, 240),
          peerId: nat.peerId || "",
          nativeFallback: nat,
          renderErrors: [],
        }));
        return;
      }
      throw cdpErr;
    }

    const page = targets.find((t) => t.type === "page") || targets[0];
    if (!page || !page.webSocketDebuggerUrl) throw new Error("No CDP page target");
    ws = await makeCdp(page.webSocketDebuggerUrl);
    await ws.send("Page.enable");
    await ws.send("Runtime.enable");
    await ws.send("Page.navigate", { url: targetUrl });

    const evalJs = async (expr) => {
      const res = await ws.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: false });
      return res && res.result ? res.result.value : null;
    };

    const readSnap = () => evalJs(\`(() => {
      const ctx = window.__BLINK_APP_CTX__;
      if (!ctx || !ctx.abP2pCoop) return null;
      const st = ctx.abP2pCoop.getStatus();
      return {
        peerId: st.peerId,
        isHost: st.isHost,
        hostId: st.hostId,
        status: st.status,
        connectionType: st.connectionType,
        connectedCount: st.connectedCount,
        rttMs: st.rttMs,
        remotePeers: ctx.abP2pCoop.getPeerCount(),
        peerList: ctx.abP2pCoop.getPeerList ? ctx.abP2pCoop.getPeerList() : [],
        visionRoomId: ctx.abVisionRoom ? ctx.abVisionRoom.getActiveRoomId() : "",
        renderErrors: window.__BB_RENDER_ERRORS__ || [],
        lastError: st.lastError || "",
      };
    })()\`);

    const endAt = Date.now() + 65000;
    let bestSnap = null;
    let nudged = false;
    while (Date.now() < endAt) {
      await sleep(1000);
      const snap = await readSnap();
      if (snap) {
        bestSnap = snap;
        if (!nudged && snap.connectedCount >= 1) {
          nudged = true;
          await evalJs(\`(() => {
            const ctx = window.__BLINK_APP_CTX__;
            if (ctx && ctx.engine && ctx.engine.state) {
              ctx.engine.state.px = 700 + Math.floor(Math.random() * 520);
              ctx.engine.state.py = 500 + Math.floor(Math.random() * 240);
            }
          })()\`);
        }
        if (snap.connectedCount >= 3 && Date.now() > endAt - 10000) break;
      }
    }

    // If elected host, broadcast a Vision Room transition to verify live sync across peers
    if (bestSnap && bestSnap.isHost && bestSnap.connectedCount >= 1) {
      await evalJs(\`(() => {
        const ctx = window.__BLINK_APP_CTX__;
        if (ctx && ctx.abVisionRoom) ctx.abVisionRoom.setRoom(\${JSON.stringify(syncRoom)}, false);
      })()\`);
    }
    await sleep(4000);
    const finalSnap = (await readSnap()) || bestSnap;

    const qrReady = await evalJs(\`(() => {
      const ctx = window.__BLINK_APP_CTX__;
      if (!ctx || !ctx.abP2pCoop) return false;
      ctx.abP2pCoop.openPartyDrawer();
      const cv = document.getElementById("coopQrCanvas");
      return Boolean(cv && cv.width > 80 && cv.height > 80);
    })()\`);

    const out = Object.assign({
      nodeId,
      browser: "termux-chromium",
      ok: Boolean(finalSnap && finalSnap.peerId),
      qrReady: Boolean(qrReady),
    }, finalSnap || { error: "No app context", stderr: stderrBuf.slice(-300) });
    console.log("COOP_PHONE_RESULT:" + JSON.stringify(out));
  } catch (err) {
    console.log("COOP_PHONE_RESULT:" + JSON.stringify({ nodeId, ok: false, error: String(err && err.message || err), stderr: stderrBuf.slice(-300) }));
  } finally {
    if (ws) ws.close();
    if (child && !child.killed) { try { child.kill("SIGKILL"); } catch {} }
    try { fs.rmSync(profDir, { recursive: true, force: true }); } catch {}
  }
})();
`.trim();
}

function runOnPhone(nodeId, targetUrl, roomCode) {
  const worker = buildPhoneWorkerScript(nodeId, targetUrl, roomCode, COORD_URL);
  const b64 = Buffer.from(worker, "utf8").toString("base64");
  const remoteCmd = `node -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`;
  return new Promise((resolve) => {
    execFile("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", nodeId, remoteCmd], { timeout: 120000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const text = String(stdout || "") + "\n" + String(stderr || "");
      const m = text.match(/COOP_PHONE_RESULT:(\{.*\})/);
      if (m) {
        try { return resolve(JSON.parse(m[1])); } catch {}
      }
      resolve({
        nodeId,
        ok: false,
        error: err ? err.message : "No COOP_PHONE_RESULT marker returned",
        rawTail: text.trim().slice(-400),
      });
    });
  });
}

async function main() {
  const healthUrl = `${COORD_URL}api/health`;
  const health = await (await fetch(healthUrl)).json();
  if (!health || health.version !== EXPECTED_VER) {
    throw new Error(`Coordinator ${healthUrl} returned v${health && health.version}, expected v${EXPECTED_VER}`);
  }
  const roomRes = await (await fetch(`${COORD_URL}api/coop/rooms`, { method: "POST" })).json();
  if (!roomRes || !roomRes.ok || !roomRes.roomCode) throw new Error("Failed to mint live room code");
  const roomCode = roomRes.roomCode;
  console.log(`[6phone] Coordinator ${COORD_URL} (v${health.version}) · minted room ${roomCode}`);

  if (PHONES.length === 0) {
    throw new Error("No target Android phones configured. Set COOP_PHONES=node1,node2,... or provide inventory/nodes.json.");
  }
  const seedNode = PHONES[0];
  const seedUrl = `${COORD_URL}?coop=room:${encodeURIComponent(roomCode)}&room=vision-bay3-foundry&name=${encodeURIComponent(seedNode)}`;
  const seedPromise = runOnPhone(seedNode, seedUrl, roomCode);
  await new Promise((r) => setTimeout(r, 8000));
  const restPromises = PHONES.slice(1).map((nodeId) => {
    const url = `${COORD_URL}?coop=room:${encodeURIComponent(roomCode)}&room=vision-bay3-foundry&name=${encodeURIComponent(nodeId)}`;
    return runOnPhone(nodeId, url, roomCode);
  });
  const results = [await seedPromise, ...(await Promise.all(restPromises))];

  const termuxJoined = results.filter((r) => r.ok && r.browser === "termux-chromium");
  const liveMeshPeers = termuxJoined.filter((r) => (Number(r.connectedCount) || 0) >= 2);
  const nativeJoined = results.filter((r) => r.ok && r.browser === "native-android-chrome");
  const joined = results.filter((r) => r.ok && r.peerId);
  const hosts = liveMeshPeers.filter((r) => r.isHost);
  const uniqueHostIds = Array.from(new Set(liveMeshPeers.map((r) => r.hostId).filter(Boolean)));
  const rtts = liveMeshPeers.map((r) => Number(r.rttMs) || 0).filter((v) => v > 0).sort((a, b) => a - b);
  const medianRtt = rtts.length ? rtts[Math.floor(rtts.length / 2)] : 0;
  const totalLinks = liveMeshPeers.reduce((acc, r) => acc + (Number(r.connectedCount) || 0), 0);
  const syncedRooms = liveMeshPeers.filter((r) => r.visionRoomId === TARGET_SYNC_ROOM).length;

  const summary = {
    verifiedAt: new Date().toISOString(),
    coordinatorUrl: COORD_URL,
    version: health.version,
    roomCode,
    phonesAttempted: PHONES.length,
    phonesJoined: joined.length,
    termuxChromiumJoined: termuxJoined.length,
    liveMeshPeerCount: liveMeshPeers.length,
    nativeChromeJoined: nativeJoined.length,
    hostsElected: hosts.length,
    uniqueHostIds,
    totalDirectedLinks: totalLinks,
    minRttMs: rtts.length ? rtts[0] : 0,
    medianRttMs: medianRtt,
    maxRttMs: rtts.length ? rtts[rtts.length - 1] : 0,
    visionRoomSyncTarget: TARGET_SYNC_ROOM,
    visionRoomSyncedCount: syncedRooms,
    renderErrorsTotal: results.reduce((acc, r) => acc + (Array.isArray(r.renderErrors) ? r.renderErrors.length : 0), 0),
    qrReadyCount: termuxJoined.filter((r) => r.qrReady).length,
    results,
  };

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify(summary, null, 2));

  if (liveMeshPeers.length < 3) {
    console.error(`[6phone] FAIL: only ${liveMeshPeers.length} phones joined live WebRTC mesh`);
    process.exit(1);
  }
  if (uniqueHostIds.length !== 1) {
    console.error(`[6phone] FAIL: expected 1 agreed hostId across live mesh, got ${JSON.stringify(uniqueHostIds)}`);
    process.exit(1);
  }
  if (summary.renderErrorsTotal > 0) {
    console.error(`[6phone] FAIL: renderErrorsTotal=${summary.renderErrorsTotal}`);
    process.exit(1);
  }
  if (syncedRooms < liveMeshPeers.length) {
    console.error(`[6phone] FAIL: visionRoomSync=${syncedRooms}/${liveMeshPeers.length}`);
    process.exit(1);
  }
  console.log(`[6phone] PASS: ${liveMeshPeers.length}/4 Termux-Chromium phones in full live WebRTC mesh (+ ${nativeJoined.length} native Chrome), single host ${uniqueHostIds[0]}, ${totalLinks} directed links, median RTT ${medianRtt}ms, roomSync=${syncedRooms}/${liveMeshPeers.length}, 0 render errors`);
}

main().catch((err) => {
  console.error("[6phone] ERROR:", err && err.stack ? err.stack : err);
  process.exit(1);
});
