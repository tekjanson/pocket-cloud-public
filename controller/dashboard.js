"use strict";

const http = require("http");
const crypto = require("crypto");
const { getNode, nodeRequest, getClusterConfig } = require("./lib/cluster");
const { getFleetStatus, broadcastCommand } = require("./lib/ops");
const { updateCluster, getOtaManifest } = require("./lib/updater");

function timingSafeMatch(a, b) {
  const ha = crypto.createHash("sha256").update(String(a || "")).digest();
  const hb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function isAuthorizedOtaRequest(req) {
  const remote = String((req.socket && req.socket.remoteAddress) || "");
  if (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1") {
    return true;
  }
  const { clusterToken } = getClusterConfig();
  if (!clusterToken) return false;
  let tok = req.headers["x-cluster-token"] || "";
  if (!tok && typeof req.headers.authorization === "string") {
    const m = req.headers.authorization.match(/^Bearer\s+(.+)$/i);
    if (m) tok = m[1].trim();
  }
  return Boolean(tok && timingSafeMatch(tok, clusterToken));
}

function sendJson(res, code, data) {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data, null, 2));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const s = Buffer.concat(chunks).toString("utf8").trim();
      if (!s) return resolve({});
      try {
        resolve(JSON.parse(s));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Android Compute Cluster — Fleet Dashboard</title>
  <style>
    :root { --bg:#070b14; --card:#10182b; --border:#22304f; --text:#e6ecff; --muted:#91a2c7; --green:#22c55e; --red:#ef4444; --blue:#3b82f6; --amber:#f59e0b; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text); padding:22px; }
    .wrap { max-width:1200px; margin:0 auto; }
    header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; padding-bottom:14px; border-bottom:1px solid var(--border); margin-bottom:18px; }
    h1 { margin:0; font-size:1.5rem; }
    .sub { color:var(--muted); font-size:0.86rem; margin-top:4px; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(175px,1fr)); gap:12px; margin-bottom:18px; }
    .nodes { display:grid; grid-template-columns:repeat(auto-fit,minmax(340px,1fr)); gap:14px; margin-bottom:18px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:15px; }
    .label { color:var(--muted); font-size:0.74rem; text-transform:uppercase; letter-spacing:0.06em; }
    .val { font-size:1.2rem; font-weight:700; margin-top:5px; }
    .small { color:var(--muted); font-size:0.82rem; margin-top:4px; }
    .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
    .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:0.75rem; font-weight:600; border:1px solid var(--border); }
    .pill-on { color:#86efac; border-color:rgba(34,197,94,0.4); background:rgba(34,197,94,0.12); }
    .pill-off { color:#fca5a5; border-color:rgba(239,68,68,0.4); background:rgba(239,68,68,0.12); }
    .pill-sleep { color:#cbd5e1; border-color:rgba(148,163,184,0.35); background:rgba(100,116,139,0.16); }
    button, input, select { background:#0b1222; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:7px 10px; font-size:0.84rem; }
    button { cursor:pointer; font-weight:600; }
    button:hover { border-color:var(--blue); }
    .btn-primary { background:rgba(59,130,246,0.2); border-color:rgba(59,130,246,0.55); }
    .btn-sm { padding:4px 8px; font-size:0.76rem; }
    pre { background:#050810; border:1px solid var(--border); border-radius:8px; padding:12px; max-height:300px; overflow:auto; font-size:0.8rem; white-space:pre-wrap; }
    .svc-row { display:flex; justify-content:space-between; align-items:center; padding:5px 0; border-bottom:1px solid rgba(35,48,79,0.5); font-size:0.83rem; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Android Compute Cluster</h1>
        <div class="sub" id="clusterSub">Loading inventory...</div>
      </div>
      <div class="row">
        <button onclick="loadFleet()">Refresh</button>
        <button class="btn-primary" onclick="updateClusterAll()">Push Full OTA All Nodes</button>
      </div>
    </header>

    <div class="grid">
      <div class="card"><div class="label">Nodes Online</div><div class="val" id="sumNodes">—</div></div>
      <div class="card"><div class="label">Cluster CPU Cores</div><div class="val" id="sumCores">—</div></div>
      <div class="card"><div class="label">Available / Total RAM</div><div class="val" id="sumRam">—</div></div>
      <div class="card"><div class="label">Lowest Battery</div><div class="val" id="sumBatt">—</div></div>
      <div class="card"><div class="label">Max Battery Temp</div><div class="val" id="sumTemp">—</div></div>
    </div>

    <div class="nodes" id="nodesGrid"></div>

    <div class="card" style="margin-bottom:16px">
      <div class="label" style="margin-bottom:8px">Cluster Exec / Broadcast</div>
      <div class="row">
        <select id="targetSelect"><option value="all">All Nodes (Broadcast)</option></select>
        <input id="cmdInput" placeholder="uname -m && uptime -p" style="flex:1;min-width:240px" onkeydown="if(event.key==='Enter') runCmd()" />
        <button class="btn-primary" onclick="runCmd()">Execute</button>
      </div>
      <pre id="outPre">Ready.</pre>
    </div>
  </div>
  <script>
    const out = document.getElementById("outPre");
    async function api(url, method="GET", body=null) {
      const opts = { method, headers: { "Content-Type": "application/json" } };
      if (body !== null) opts.body = JSON.stringify(body);
      const res = await fetch(url, opts);
      return await res.json();
    }
    async function loadFleet() {
      const d = await api("/api/fleet");
      document.getElementById("clusterSub").textContent = "Tailscale + LAN mDNS + Bluetooth Mesh Control Plane";
      document.getElementById("sumNodes").textContent = d.endpointNodes > 0
        ? (d.onlineWorkerNodes + " / " + d.workerNodes + " cloud · " + d.activeEndpoints + "/" + d.endpointNodes + " VIP")
        : (d.onlineNodes + " / " + d.totalNodes);
      document.getElementById("sumCores").textContent = d.totalCores;
      document.getElementById("sumRam").textContent = d.availRamMB + " / " + d.totalRamMB + " MB";
      document.getElementById("sumBatt").textContent = d.lowestBatteryPct !== null ? d.lowestBatteryPct + "%" : "—";
      document.getElementById("sumTemp").textContent = d.maxTempC !== null ? d.maxTempC + "°C" : "—";

      const sel = document.getElementById("targetSelect");
      const cur = sel.value;
      sel.innerHTML = '<option value="all">All Nodes (Broadcast)</option>' +
        d.nodes.map(n => '<option value="' + n.nodeId + '">' + n.nodeId + '</option>').join("");
      if ([...sel.options].some(o => o.value === cur)) sel.value = cur;

      document.getElementById("nodesGrid").innerHTML = d.nodes.map(n => {
        const s = n.status || {};
        const batt = s.battery ? (s.battery.percentage + "% • " + s.battery.temperature + "°C") : "—";
        const svcs = (s.services || []).map(sv =>
          '<div class="svc-row"><span><strong>' + sv.name + '</strong> (' + sv.state + ')</span>' +
          '<span class="row">' +
          '<button class="btn-sm" onclick="svc(\\'' + n.nodeId + '\\',\\'' + sv.name + '\\',\\'restart\\')">Restart</button>' +
          '<button class="btn-sm" onclick="logs(\\'' + n.nodeId + '\\',\\'' + sv.name + '\\')">Logs</button>' +
          '</span></div>'
        ).join("");
        const b = s.bridge || {};
        const otaBadge = !b.available
          ? "LEGACY"
          : (b.silentSelfUpdateReady || b.isDeviceOwner)
            ? "SILENT OTA"
            : b.canRequestPackageInstalls
              ? "1-TAP"
              : "LEGACY";
        const isEp = Boolean(n.isEndpoint || n.nodeClass === "endpoint");
        const pillCls = isEp ? (n.online ? "pill-on" : "pill-sleep") : (n.online ? "pill-on" : "pill-off");
        const pillTxt = isEp ? (n.online ? ("ACTIVE via " + n.via) : "ASLEEP (endpoint)") : (n.online ? ("ONLINE via " + n.via) : "OFFLINE");
        return '<div class="card">' +
          '<div class="row" style="justify-content:space-between">' +
            '<strong>' + n.nodeId + '</strong>' +
            '<span class="pill ' + pillCls + '">' + pillTxt + '</span>' +
          '</div>' +
          '<div class="small">Model: ' + (n.inventory.model || "?") + ' • Roles: ' + (n.inventory.roles || []).join(",") + '</div>' +
          '<div class="small">Tailscale: ' + (s.tailscaleIp || n.inventory.tailscaleIp || "—") + ' • LAN: ' + (s.lanIp || n.inventory.lanIp || "—") + '</div>' +
          '<div class="small">RAM: ' + (s.mem ? (s.mem.availableMB + "/" + s.mem.totalMB + " MB") : "—") + ' • Battery: ' + batt + '</div>' +
          '<div class="small">Bridge: ' + (b.available ? ("v" + b.version + " • BT peers: " + (s.btPeerCount || 0) + ' • <span class="pill ' + (otaBadge === "SILENT OTA" ? "pill-on" : "") + '">' + otaBadge + '</span>') : "offline") + '</div>' +
          '<div style="margin:10px 0">' + svcs + '</div>' +
          '<div class="row">' +
            '<button class="btn-sm" onclick="hwLocate(\\'' + n.nodeId + '\\')">Locate</button>' +
            '<button class="btn-sm btn-primary" onclick="updateNode(\\'' + n.nodeId + '\\')">Push Full OTA Update</button>' +
          '</div>' +
        '</div>';
      }).join("");
    }
    async function svc(id, name, action) {
      out.textContent = JSON.stringify(await api("/api/nodes/" + id + "/services/" + name + "/" + action, "POST", {}), null, 2);
      loadFleet();
    }
    async function logs(id, name) {
      const r = await api("/api/nodes/" + id + "/services/" + name + "/logs");
      out.textContent = r.lines || JSON.stringify(r, null, 2);
    }
    async function hwLocate(id) {
      out.textContent = JSON.stringify(await api("/api/nodes/" + id + "/hardware/locate", "POST", {}), null, 2);
    }
    async function updateNode(id) {
      out.textContent = "Pushing full OTA to " + id + "...";
      out.textContent = JSON.stringify(await api("/api/nodes/" + id + "/update", "POST", { components: ["all"] }), null, 2);
      loadFleet();
    }
    async function updateClusterAll() {
      out.textContent = "Pushing full OTA across all nodes...";
      out.textContent = JSON.stringify(await api("/api/cluster/update", "POST", { components: ["all"] }), null, 2);
      loadFleet();
    }
    async function runCmd() {
      const target = document.getElementById("targetSelect").value;
      const command = document.getElementById("cmdInput").value.trim();
      if (!command) return;
      out.textContent = "Executing...";
      const url = target === "all" ? "/api/broadcast" : ("/api/nodes/" + target + "/exec");
      out.textContent = JSON.stringify(await api(url, "POST", { command }), null, 2);
    }
    loadFleet();
    setInterval(loadFleet, 10000);
  </script>
</body>
</html>`;

function startDashboard(port = 9090, host = "127.0.0.1") {
  const { clusterName } = getClusterConfig();
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const p = u.pathname;

      if (p === "/" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(DASHBOARD_HTML);
      }
      if (p === "/api/fleet" && req.method === "GET") {
        const fleet = await getFleetStatus();
        return sendJson(res, 200, { clusterName, ...fleet });
      }
      if (p === "/api/ota/manifest" && req.method === "GET") {
        return sendJson(res, 200, getOtaManifest());
      }
      if (p === "/api/ota/request" && req.method === "POST") {
        if (!isAuthorizedOtaRequest(req)) {
          return sendJson(res, 401, { error: "Unauthorized: valid X-Cluster-Token required for remote OTA request" });
        }
        const body = await readJson(req);
        const r = await updateCluster({
          nodeId: body.nodeId || "all",
          components: body.components || ["all"],
          continueOnError: Boolean(body.continueOnError),
        });
        return sendJson(res, r.ok ? 200 : 500, r);
      }
      if (p === "/api/broadcast" && req.method === "POST") {
        const body = await readJson(req);
        return sendJson(res, 200, await broadcastCommand(body.command, body));
      }
      if (p === "/api/cluster/update" && req.method === "POST") {
        const body = await readJson(req);
        const r = await updateCluster({
          nodeId: "all",
          components: body.components || ["all"],
          continueOnError: Boolean(body.continueOnError),
        });
        return sendJson(res, r.ok ? 200 : 500, r);
      }

      const execMatch = p.match(/^\/api\/nodes\/([^/]+)\/exec$/);
      if (execMatch && req.method === "POST") {
        const body = await readJson(req);
        const r = await nodeRequest(decodeURIComponent(execMatch[1]), "POST", "/api/exec", body, { timeoutMs: 65000 });
        return sendJson(res, r.status, r.data);
      }

      const svcMatch = p.match(/^\/api\/nodes\/([^/]+)\/services\/([^/]+)\/([^/]+)$/);
      if (svcMatch && req.method === "POST") {
        const r = await nodeRequest(
          decodeURIComponent(svcMatch[1]),
          "POST",
          `/api/services/${encodeURIComponent(svcMatch[2])}/${encodeURIComponent(svcMatch[3])}`,
          {}
        );
        return sendJson(res, r.status, r.data);
      }

      const logsMatch = p.match(/^\/api\/nodes\/([^/]+)\/services\/([^/]+)\/logs$/);
      if (logsMatch && req.method === "GET") {
        const r = await nodeRequest(
          decodeURIComponent(logsMatch[1]),
          "GET",
          `/api/services/${encodeURIComponent(logsMatch[2])}/logs?lines=80`
        );
        return sendJson(res, r.status, r.data);
      }

      const hwMatch = p.match(/^\/api\/nodes\/([^/]+)\/hardware\/([^/]+)$/);
      if (hwMatch && req.method === "POST") {
        const body = await readJson(req);
        const r = await nodeRequest(
          decodeURIComponent(hwMatch[1]),
          "POST",
          `/api/hardware/${encodeURIComponent(hwMatch[2])}`,
          body
        );
        return sendJson(res, r.status, r.data);
      }

      const updMatch = p.match(/^\/api\/nodes\/([^/]+)\/update$/);
      if (updMatch && req.method === "POST") {
        const body = await readJson(req);
        const r = await updateCluster({
          nodeId: decodeURIComponent(updMatch[1]),
          components: body.components || ["all"],
        });
        return sendJson(res, r.ok ? 200 : 500, r);
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  });

  server.listen(port, host, () => {
    console.log(`[cluster-dashboard] Listening on http://${host}:${port}`);
  });
  return server;
}

if (require.main === module) {
  const port = parseInt(process.argv[2] || process.env.PORT || "9090", 10) || 9090;
  const host = process.argv[3] || process.env.HOST || "127.0.0.1";
  startDashboard(port, host);
}

module.exports = { startDashboard };
