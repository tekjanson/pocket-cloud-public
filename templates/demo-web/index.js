const http = require("http");
const os = require("os");
const { exec } = require("child_process");

const PORT = parseInt(process.env.PORT, 10) || 8080;
const RAW_HOST = (process.env.MDNS_HOSTNAME || "node-android-1.local").trim();
const HOSTNAME = RAW_HOST.endsWith(".local") ? RAW_HOST : `${RAW_HOST}.local`;
const SVDIR = process.env.SVDIR || "/data/data/com.termux/files/usr/var/service";
const STARTED_AT = new Date().toISOString();

let cachedBattery = null;
let cachedServices = [];

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getLanIp() {
  const ifaces = os.networkInterfaces();
  if (ifaces.wlan0) {
    for (const addr of ifaces.wlan0) {
      if (addr.family === "IPv4" && !addr.internal) return addr.address;
    }
  }
  for (const name of Object.keys(ifaces)) {
    for (const addr of ifaces[name] || []) {
      if (addr.family === "IPv4" && !addr.internal) return addr.address;
    }
  }
  return "unknown";
}

function pollTelemetry() {
  exec("termux-battery-status", { timeout: 4000 }, (err, stdout) => {
    if (!err && stdout) {
      try {
        cachedBattery = JSON.parse(stdout);
      } catch {
        // ignore parse errors
      }
    }
  });

  exec(`sv status "${SVDIR}"/*`, { timeout: 4000 }, (err, stdout) => {
    if (stdout) {
      cachedServices = stdout
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const idx = line.indexOf(":");
          const state = idx > -1 ? line.slice(0, idx).trim() : "unknown";
          const rest = idx > -1 ? line.slice(idx + 1).trim() : line;
          const m = rest.match(/^([^:]+):\s*(.*)$/);
          const fullPath = m ? m[1].trim() : rest;
          const name = fullPath.split("/").pop() || fullPath;
          const detail = m ? m[2].trim() : "";
          return { name, state, detail };
        });
    } else if (err) {
      cachedServices = [];
    }
  });
}

pollTelemetry();
setInterval(pollTelemetry, 15000);

function buildStatus() {
  const osUptimeSec = Math.floor(os.uptime());
  const bootTimeApprox = new Date(Date.now() - osUptimeSec * 1000).toISOString();
  return {
    status: "online",
    hostname: HOSTNAME,
    ip: getLanIp(),
    port: PORT,
    startedAt: STARTED_AT,
    bootTimeApprox,
    osUptimeSec,
    nodeVersion: process.version,
    arch: process.arch,
    mem: {
      totalMB: Math.round(os.totalmem() / (1024 * 1024)),
      freeMB: Math.round(os.freemem() / (1024 * 1024)),
    },
    battery: cachedBattery,
    services: cachedServices,
    now: new Date().toISOString(),
  };
}

const SAFE_HOST = escapeHtml(HOSTNAME);
const HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${SAFE_HOST} — Android Server Node</title>
  <style>
    :root {
      --bg: #0b1020;
      --card: #131a2e;
      --border: #232d4b;
      --text: #e6ecff;
      --muted: #93a1c6;
      --green: #22c55e;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      padding: 24px;
    }
    .wrap { max-width: 880px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 20px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    h1 { margin: 0; font-size: 1.5rem; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 0.9rem; margin-top: 4px; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: rgba(34, 197, 94, 0.12);
      border: 1px solid rgba(34, 197, 94, 0.4);
      color: #86efac;
      padding: 6px 12px;
      border-radius: 999px;
      font-size: 0.85rem;
      font-weight: 600;
    }
    .dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--green);
      box-shadow: 0 0 8px var(--green);
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 14px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
    }
    .label { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.06em; }
    .val { font-size: 1.2rem; font-weight: 600; margin-top: 6px; word-break: break-word; }
    .small { color: var(--muted); font-size: 0.82rem; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); font-size: 0.9rem; }
    th { color: var(--muted); font-weight: 500; }
    .state-run { color: #86efac; font-weight: 600; }
    .state-down { color: var(--muted); }
    footer { margin-top: 18px; color: var(--muted); font-size: 0.8rem; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>${SAFE_HOST}:${PORT}</h1>
        <div class="sub">Android / Termux + runit — Headless Server Node</div>
      </div>
      <div class="badge"><span class="dot"></span><span id="onlineText">ONLINE</span></div>
    </header>

    <div class="grid">
      <div class="card">
        <div class="label">Network</div>
        <div class="val" id="ip">—</div>
        <div class="small" id="host">${SAFE_HOST}</div>
      </div>
      <div class="card">
        <div class="label">OS Uptime &amp; Last Boot</div>
        <div class="val" id="uptime">—</div>
        <div class="small" id="bootTime">—</div>
      </div>
      <div class="card">
        <div class="label">Battery</div>
        <div class="val" id="battery">—</div>
        <div class="small" id="batteryMeta">—</div>
      </div>
      <div class="card">
        <div class="label">Runtime &amp; RAM</div>
        <div class="val" id="runtime">—</div>
        <div class="small" id="ram">—</div>
      </div>
    </div>

    <div class="card">
      <div class="label">Supervised runit Services</div>
      <table>
        <thead><tr><th>Service</th><th>State</th><th>Details</th></tr></thead>
        <tbody id="servicesBody"><tr><td colspan="3">Loading...</td></tr></tbody>
      </table>
    </div>

    <footer>
      <span id="startedAt">Web server started: —</span>
      <span id="lastPoll">Auto-refresh: every 5s</span>
    </footer>
  </div>

  <script>
    function fmtUptime(sec) {
      const d = Math.floor(sec / 86400);
      const h = Math.floor((sec % 86400) / 3600);
      const m = Math.floor((sec % 3600) / 60);
      const s = sec % 60;
      const parts = [];
      if (d) parts.push(d + "d");
      if (h || d) parts.push(h + "h");
      parts.push(m + "m");
      parts.push(s + "s");
      return parts.join(" ");
    }

    async function refresh() {
      try {
        const res = await fetch("/api/status", { cache: "no-store" });
        const d = await res.json();
        document.getElementById("onlineText").textContent = "ONLINE";
        document.getElementById("ip").textContent = d.ip;
        document.getElementById("host").textContent = d.hostname + ":" + d.port;
        document.getElementById("uptime").textContent = fmtUptime(d.osUptimeSec);
        document.getElementById("bootTime").textContent = "Booted: " + new Date(d.bootTimeApprox).toLocaleString();
        if (d.battery) {
          document.getElementById("battery").textContent = d.battery.percentage + "% (" + d.battery.status + ")";
          document.getElementById("batteryMeta").textContent = d.battery.temperature + "°C • " + d.battery.plugged;
        } else {
          document.getElementById("battery").textContent = "Pending...";
        }
        document.getElementById("runtime").textContent = "Node " + d.nodeVersion + " (" + d.arch + ")";
        document.getElementById("ram").textContent = d.mem.freeMB + " MB free / " + d.mem.totalMB + " MB total";
        document.getElementById("startedAt").textContent = "Web server started: " + new Date(d.startedAt).toLocaleString();
        document.getElementById("lastPoll").textContent = "Updated: " + new Date(d.now).toLocaleTimeString();

        const tbody = document.getElementById("servicesBody");
        if (d.services && d.services.length) {
          tbody.innerHTML = d.services.map((s) =>
            "<tr><td><strong>" + s.name + "</strong></td><td class=\"state-" + s.state + "\">" + s.state + "</td><td>" + s.detail + "</td></tr>"
          ).join("");
        }
      } catch (e) {
        document.getElementById("onlineText").textContent = "RECONNECTING...";
      }
    }
    refresh();
    setInterval(refresh, 5000);
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("ok\n");
  }
  if (urlPath === "/api/status") {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    return res.end(JSON.stringify(buildStatus(), null, 2));
  }
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(HTML);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[demo-web] Listening on http://0.0.0.0:${PORT} (${HOSTNAME}:${PORT})`);
});
