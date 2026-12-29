"use strict";

const { execFile } = require("child_process");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const { promisify } = require("util");

const {
  COMMANDS,
  normalizeCameraBase,
  sendNovatekCmd,
  probeNovatekCamera,
  extractSingleJpegFromMjpeg,
} = require("./novatek-protocol");

const execFileAsync = promisify(execFile);

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Cluster-Token");
}

function sendJson(res, statusCode, payload) {
  setCors(res);
  const body = Buffer.from(JSON.stringify(payload, null, 2) + "\n", "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function parseIwLink(output) {
  const raw = String(output || "");
  if (!raw || /Not connected\./i.test(raw)) {
    return { connected: false, ssid: null, bssid: null, freqMhz: null, signalDbm: null };
  }
  const bssid = (raw.match(/Connected to\s+([0-9a-f:]{17})/i) || [])[1] || null;
  const ssid = (raw.match(/SSID:\s*(.+)/i) || [])[1]?.trim() || null;
  const freq = (raw.match(/freq:\s*(\d+)/i) || [])[1];
  const sig = (raw.match(/signal:\s*(-?\d+)/i) || [])[1];
  return {
    connected: Boolean(ssid || bssid),
    ssid,
    bssid,
    freqMhz: freq ? Number(freq) : null,
    signalDbm: sig ? Number(sig) : null,
  };
}

function parseIpv4Addr(output) {
  const raw = String(output || "");
  const m = raw.match(/inet\s+(\d+\.\d+\.\d+\.\d+)\/(\d+)/);
  return m ? { ip: m[1], prefix: Number(m[2]) } : { ip: null, prefix: null };
}

function parseScanResults(output) {
  const results = [];
  const lines = String(output || "").split(/\r?\n/);
  for (const line of lines) {
    // wpa_cli scan_results format: bssid / frequency / signal level / flags / ssid
    const wpa = line.match(/^([0-9a-f:]{17})\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*)$/i);
    if (wpa) {
      const ssid = wpa[5].trim();
      if (ssid) {
        results.push({
          bssid: wpa[1],
          freqMhz: Number(wpa[2]),
          signalDbm: Number(wpa[3]),
          flags: wpa[4],
          ssid,
          isSjcamCandidate: /sjcam|c300|novatek|nvt/i.test(ssid),
        });
      }
      continue;
    }
    const iwSsid = line.match(/^\s*SSID:\s*(.+)$/);
    if (iwSsid) {
      const ssid = iwSsid[1].trim();
      if (ssid) {
        results.push({
          bssid: null,
          freqMhz: null,
          signalDbm: null,
          flags: "",
          ssid,
          isSjcamCandidate: /sjcam|c300|novatek|nvt/i.test(ssid),
        });
      }
    }
  }
  results.sort((a, b) => Number(b.isSjcamCandidate) - Number(a.isSjcamCandidate) || (b.signalDbm || -999) - (a.signalDbm || -999));
  return results;
}

function startTcpRelay(listenPort, targetHost, targetPort) {
  const server = net.createServer((clientSock) => {
    const remoteHost = String(targetHost || "192.168.1.254").replace(/^https?:\/\//i, "").split(":")[0];
    const upstream = net.connect({ host: remoteHost, port: targetPort });
    clientSock.pipe(upstream);
    upstream.pipe(clientSock);
    const cleanup = () => {
      clientSock.destroy();
      upstream.destroy();
    };
    clientSock.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSock.setTimeout(30000, cleanup);
    upstream.setTimeout(30000, cleanup);
  });
  server.on("error", () => {});
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, "0.0.0.0", () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });
}

function createBridgeServer(opts = {}) {
  const port = opts.port !== undefined ? Number(opts.port) : Number(process.env.PORT || 3720);
  const cameraHost = opts.cameraHost || process.env.CAMERA_HOST || "192.168.1.254";
  const cameraBase = normalizeCameraBase(cameraHost);
  const hostOnly = cameraHost.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").split(":")[0];
  const wifiIface = opts.wifiIface || process.env.WIFI_IFACE || "wlan0";
  const uvcDevice = opts.uvcDevice || process.env.UVC_DEVICE || "/dev/video0";
  const connectScript = opts.connectScript || path.join(__dirname, "connect-pi-wifi.sh");
  const enableRelays = opts.enableRelays !== undefined ? Boolean(opts.enableRelays) : true;
  const httpRelayPort = Number(opts.httpRelayPort ?? process.env.HTTP_RELAY_PORT ?? 3721);
  const mjpegRelayPort = Number(opts.mjpegRelayPort ?? process.env.MJPEG_RELAY_PORT ?? 3722);
  const rtspRelayPort = Number(opts.rtspRelayPort ?? process.env.RTSP_RELAY_PORT ?? 3724);
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const execFn = opts.execFn || execFileAsync;

  let lastProbe = null;
  let lastFrame = null;
  let lastFrameAt = null;
  let lastFrameSource = null;
  const relays = [];

  async function getWifiStatus() {
    try {
      const [iwOut, ipOut] = await Promise.all([
        execFn("iw", ["dev", wifiIface, "link"], { timeout: 2000 }).then((r) => r.stdout).catch(() => ""),
        execFn("ip", ["-4", "addr", "show", wifiIface], { timeout: 2000 }).then((r) => r.stdout).catch(() => ""),
      ]);
      const link = parseIwLink(iwOut);
      const addr = parseIpv4Addr(ipOut);
      return { iface: wifiIface, ...link, ...addr };
    } catch {
      return { iface: wifiIface, connected: false, ssid: null, ip: null };
    }
  }

  async function scanWifi() {
    try {
      await execFn("sudo", ["-n", "rfkill", "unblock", "wifi"], { timeout: 2000 }).catch(() => {});
      await execFn("sudo", ["-n", "ip", "link", "set", wifiIface, "up"], { timeout: 2000 }).catch(() => {});
      const wpaScan = await execFn("sudo", ["-n", "wpa_cli", "-i", wifiIface, "scan"], { timeout: 4000 }).catch(() => null);
      if (wpaScan) {
        await new Promise((r) => setTimeout(r, 1200));
        const res = await execFn("sudo", ["-n", "wpa_cli", "-i", wifiIface, "scan_results"], { timeout: 3000 });
        return parseScanResults(res.stdout);
      }
      const iwScan = await execFn("sudo", ["-n", "iw", "dev", wifiIface, "scan"], { timeout: 6000 });
      return parseScanResults(iwScan.stdout);
    } catch (err) {
      throw Object.assign(new Error(`Wi-Fi scan failed on ${wifiIface}: ${err.message || err}`), { statusCode: 500 });
    }
  }

  async function captureFrameOnce() {
    const mjpegUrl = `http://${hostOnly}:8192/`;
    try {
      const jpeg = await extractSingleJpegFromMjpeg(mjpegUrl, { timeoutMs: 2500, fetchFn });
      lastFrame = jpeg;
      lastFrameAt = new Date().toISOString();
      lastFrameSource = "mjpeg:8192";
      return { buf: jpeg, source: "mjpeg:8192" };
    } catch {
      // Wake up Novatek live view once if camera is idle, then retry MJPEG
      try {
        await sendNovatekCmd(cameraBase, COMMANDS.MOVIE_LIVEVIEW, { par: 1, timeoutMs: 1500 }, fetchFn);
        const jpeg = await extractSingleJpegFromMjpeg(mjpegUrl, { timeoutMs: 2500, fetchFn });
        lastFrame = jpeg;
        lastFrameAt = new Date().toISOString();
        lastFrameSource = "mjpeg:8192";
        return { buf: jpeg, source: "mjpeg:8192" };
      } catch {}
    }

    // Fallback to ffmpeg RTSP pull if ffmpeg is present
    const rtspCandidates = [
      `rtsp://${hostOnly}/sjcam.mov`,
      `rtsp://${hostOnly}/live`,
    ];
    for (const rtspUrl of rtspCandidates) {
      try {
        const { stdout } = await execFn(
          "ffmpeg",
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-rtsp_transport",
            "tcp",
            "-i",
            rtspUrl,
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "-",
          ],
          { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 6000 }
        );
        if (Buffer.isBuffer(stdout) && stdout.length > 100 && stdout[0] === 0xff && stdout[1] === 0xd8) {
          lastFrame = stdout;
          lastFrameAt = new Date().toISOString();
          lastFrameSource = rtspUrl;
          return { buf: stdout, source: rtspUrl };
        }
      } catch {}
    }

    throw Object.assign(
      new Error(`SJCAM camera unreachable at ${cameraHost}. Connect Wi-Fi AP on ${wifiIface} first.`),
      { statusCode: 503 }
    );
  }

  async function handleRequest(req, res) {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const p = urlObj.pathname;
      const method = (req.method || "GET").toUpperCase();

      if (method === "OPTIONS") {
        setCors(res);
        res.writeHead(204);
        return res.end();
      }

      if (p === "/api/health" && method === "GET") {
        const wifi = await getWifiStatus();
        return sendJson(res, 200, {
          ok: true,
          app: "sjcam-bridge",
          cameraHost,
          relays: { http: httpRelayPort, mjpeg: mjpegRelayPort, rtsp: rtspRelayPort },
          wifi,
          cameraOnline: Boolean(lastProbe && lastProbe.ok),
          lastFrameAt,
          lastFrameSource,
          uvcExists: fs.existsSync(uvcDevice),
        });
      }

      if (p === "/api/status" && method === "GET") {
        const wifi = await getWifiStatus();
        return sendJson(res, 200, {
          ok: true,
          app: "sjcam-bridge",
          cameraHost,
          wifi,
          relays: { http: httpRelayPort, mjpeg: mjpegRelayPort, rtsp: rtspRelayPort },
          lastProbe,
          lastFrameAt,
          lastFrameSource,
          lastFrameBytes: lastFrame ? lastFrame.length : 0,
        });
      }

      if (p === "/api/probe" && method === "POST") {
        const body = await readJsonBody(req);
        const host = body.cameraHost || cameraHost;
        lastProbe = await probeNovatekCamera(host, { fetchFn });
        return sendJson(res, 200, lastProbe);
      }

      if (p === "/api/cmd" && method === "POST") {
        const body = await readJsonBody(req);
        if (!body.cmd) return sendJson(res, 400, { ok: false, error: "Missing cmd" });
        const result = await sendNovatekCmd(cameraBase, body.cmd, { par: body.par, str: body.str }, fetchFn);
        return sendJson(res, result.ok ? 200 : 502, result);
      }

      if (p === "/api/wifi/scan" && method === "POST") {
        const networks = await scanWifi();
        return sendJson(res, 200, { ok: true, iface: wifiIface, networks });
      }

      if (p === "/api/wifi/connect" && method === "POST") {
        const body = await readJsonBody(req);
        const args = [];
        if (body.ssid) args.push("--ssid", String(body.ssid));
        if (body.password) args.push("--pass", String(body.password));
        args.push("--iface", wifiIface);
        const { stdout } = await execFn(connectScript, args, { timeout: 25000 });
        let parsed = null;
        try {
          parsed = JSON.parse(stdout.trim().split(/\r?\n/).pop());
        } catch {}
        return sendJson(res, 200, parsed || { ok: true, output: stdout.trim() });
      }

      if (p === "/snap.jpg" && method === "GET") {
        const { buf, source } = await captureFrameOnce();
        setCors(res);
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Content-Length": buf.length,
          "Cache-Control": "no-store",
          "X-Frame-Source": source,
        });
        return res.end(buf);
      }

      if (p === "/stream.mjpeg" && method === "GET") {
        setCors(res);
        res.writeHead(200, {
          "Content-Type": "multipart/x-mixed-replace; boundary=frame",
          "Cache-Control": "no-store",
          Connection: "close",
        });
        let closed = false;
        req.on("close", () => {
          closed = true;
        });
        while (!closed) {
          try {
            const { buf } = await captureFrameOnce();
            if (closed) break;
            res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
            res.write(buf);
            res.write("\r\n");
            await new Promise((r) => setTimeout(r, 120));
          } catch {
            break;
          }
        }
        return res.end();
      }

      return sendJson(res, 404, { ok: false, error: `Not found: ${method} ${p}` });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      return sendJson(res, code, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  const server = http.createServer(handleRequest);

  async function start() {
    if (enableRelays) {
      for (const [listenPort, targetPort] of [
        [httpRelayPort, 80],
        [mjpegRelayPort, 8192],
        [rtspRelayPort, 554],
      ]) {
        if (listenPort > 0) {
          try {
            const s = await startTcpRelay(listenPort, hostOnly, targetPort);
            relays.push(s);
          } catch (err) {
            console.warn(`[sjcam-bridge] relay port ${listenPort}->${targetPort} skipped: ${err.message}`);
          }
        }
      }
    }
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    return { port: addr ? addr.port : port };
  }

  async function stop() {
    for (const r of relays) {
      await new Promise((resolve) => r.close(() => resolve())).catch(() => {});
    }
    relays.length = 0;
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, start, stop, handleRequest };
}

if (require.main === module) {
  const app = createBridgeServer();
  app.start().then(({ port }) => {
    console.log(`[sjcam-bridge] listening on http://0.0.0.0:${port}`);
  });
}

module.exports = {
  createBridgeServer,
  parseIwLink,
  parseIpv4Addr,
  parseScanResults,
};
