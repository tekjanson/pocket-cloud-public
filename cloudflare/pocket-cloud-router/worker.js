const RESERVED_HANDLES = new Set([
  "www", "api", "app", "admin", "auth", "login", "portal", "remote",
  "docs", "status", "health", "mail", "smtp", "imap", "pop", "ns1", "ns2",
  "cdn", "static", "assets", "billing", "support", "security", "pocket-cloud",
  "cloudflare", "metrics", "grafana", "mqtt", "test", "staging", "dev", "root",
]);

function validateHandle(raw) {
  const handle = String(raw || "").trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/.test(handle)) {
    return { ok: false, error: "Handle must be 3-32 lowercase letters, digits, or hyphens" };
  }
  if (handle.includes("--")) {
    return { ok: false, error: "Handle cannot contain consecutive hyphens" };
  }
  if (RESERVED_HANDLES.has(handle)) {
    return { ok: false, error: `Handle '${handle}' is reserved` };
  }
  return { ok: true, handle };
}

function isReservedHandle(handle) {
  return RESERVED_HANDLES.has(String(handle || "").trim().toLowerCase());
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text || ""));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeHexEqual(aHex, bHex) {
  const a = String(aHex || "");
  const b = String(bHex || "");
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function timingSafeBearerMatch(authHeader, expectedSecret) {
  if (!expectedSecret || typeof authHeader !== "string") return false;
  const m = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const ha = await sha256Hex(m[1].trim());
  const hb = await sha256Hex(expectedSecret);
  return timingSafeHexEqual(ha, hb);
}

function randomHex(byteCount = 16) {
  const arr = new Uint8Array(byteCount);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomBase64(byteCount = 32) {
  const arr = new Uint8Array(byteCount);
  crypto.getRandomValues(arr);
  let bin = "";
  for (const b of arr) bin += String.fromCharCode(b);
  return btoa(bin);
}

function jsonRes(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      ...extraHeaders,
    },
  });
}

function htmlRes(status, html, extraFrameSrc = "") {
  const frameDirective = extraFrameSrc ? `; frame-src ${extraFrameSrc}` : "";
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "same-origin",
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Content-Security-Policy":
        `default-src 'self'; img-src 'self'; media-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'${frameDirective}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    },
  });
}

function normalizeYoutubeId(raw) {
  const s = String(raw || "").trim();
  return /^[A-Za-z0-9_-]{11}$/.test(s) ? s : "";
}

function contentTypeForAsset(pathname, fallbackType = "application/octet-stream") {
  const p = String(pathname || "").toLowerCase();
  if (p.endsWith(".mp4")) return "video/mp4";
  if (p.endsWith(".webm")) return "video/webm";
  if (p.endsWith(".png")) return "image/png";
  if (p.endsWith(".svg")) return "image/svg+xml";
  if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
  if (p.endsWith(".json")) return "application/json; charset=utf-8";
  return fallbackType;
}

function parseByteRangeHeader(rangeHeader, total) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader || "").trim());
  if (!m) return { ok: false };
  const rawStart = m[1];
  const rawEnd = m[2];
  if (rawStart === "" && rawEnd === "") return { ok: false };
  let start = 0;
  let end = total - 1;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false };
    start = Math.max(0, total - suffix);
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? total - 1 : Math.min(total - 1, Number(rawEnd));
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
    return { ok: false };
  }
  return { ok: true, start, end };
}

async function handleStaticAsset(request, env, pathname) {
  const upstreamUrl = new URL(pathname, request.url).toString();
  const upstream = await env.ASSETS.fetch(new Request(upstreamUrl, { method: "GET" }));
  if (!upstream.ok) return upstream;

  const buf = await upstream.arrayBuffer();
  const total = buf.byteLength;
  const contentType = contentTypeForAsset(pathname, upstream.headers.get("Content-Type") || "application/octet-stream");
  const etag = upstream.headers.get("ETag");

  const baseHeaders = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=86400",
    "X-Content-Type-Options": "nosniff",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    ...(etag ? { ETag: etag } : {}),
  };

  if (request.method.toUpperCase() === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, "Content-Length": String(total) },
    });
  }

  const rangeHeader = request.headers.get("Range");
  if (rangeHeader) {
    const parsed = parseByteRangeHeader(rangeHeader, total);
    if (!parsed.ok) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
      });
    }
    const { start, end } = parsed;
    const chunk = buf.slice(start, end + 1);
    return new Response(chunk, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Content-Length": String(chunk.byteLength),
      },
    });
  }

  return new Response(buf, {
    status: 200,
    headers: { ...baseHeaders, "Content-Length": String(total) },
  });
}

function renderPortalHtml(domain, tourYoutubeId = "") {
  const safeDomain = String(domain || "pocket-cloud.dev").replace(/[^a-z0-9.-]/gi, "");
  const ytId = normalizeYoutubeId(tourYoutubeId);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Pocket Cloud — Self-Hosted Heterogeneous Compute &amp; Smart-Home Cluster</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #080d16;
    --panel: #101827;
    --panel-alt: #0c1320;
    --border: #23324b;
    --text: #e7eef9;
    --muted: #9eb1cd;
    --accent: #3b82f6;
    --accent-hover: #5b9bff;
    --teal: #34d399;
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0;
    min-height: 100vh;
    background: radial-gradient(circle at top center, #14243e 0%, var(--bg) 52%);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    line-height: 1.55;
  }
  a { color: #8dc2ff; }
  .container {
    width: 100%;
    max-width: 1040px;
    margin: 0 auto;
    padding: 0 20px;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 20px 0;
    border-bottom: 1px solid rgba(35, 50, 75, 0.7);
  }
  .brand {
    font-size: 1.05rem;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: var(--text);
    text-decoration: none;
  }
  nav { display: flex; gap: 18px; flex-wrap: wrap; align-items: center; }
  nav a { color: var(--muted); text-decoration: none; font-size: 0.92rem; font-weight: 500; }
  nav a:hover { color: var(--text); }
  .hero {
    padding: 52px 0 36px;
    display: grid;
    grid-template-columns: minmax(0, 1.2fr) minmax(0, 0.95fr);
    gap: 28px;
    align-items: start;
  }
  @media (max-width: 820px) {
    .hero { grid-template-columns: 1fr; padding-top: 32px; }
  }
  .eyebrow {
    display: inline-block;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(52, 211, 153, 0.12);
    border: 1px solid rgba(52, 211, 153, 0.35);
    color: var(--teal);
    font-size: 0.78rem;
    font-weight: 600;
    margin-bottom: 14px;
  }
  h1 {
    margin: 0 0 14px;
    font-size: clamp(2rem, 4vw, 2.75rem);
    line-height: 1.12;
    letter-spacing: -0.03em;
  }
  .lead {
    margin: 0 0 22px;
    color: var(--muted);
    font-size: 1.04rem;
    max-width: 56ch;
  }
  .cta-row { display: flex; gap: 12px; flex-wrap: wrap; }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 11px 18px;
    border-radius: 9px;
    font-size: 0.94rem;
    font-weight: 600;
    text-decoration: none;
    border: 1px solid transparent;
    cursor: pointer;
  }
  .btn-primary { background: var(--accent); color: #fff; }
  .btn-primary:hover { background: var(--accent-hover); }
  .btn-secondary { background: var(--panel); border-color: var(--border); color: var(--text); }
  .btn-secondary:hover { border-color: #4b658f; }
  .card {
    background: rgba(16, 24, 39, 0.95);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 24px;
    box-shadow: 0 18px 45px rgba(0, 0, 0, 0.38);
  }
  .card h2 { margin: 0 0 8px; font-size: 1.15rem; }
  .card p { margin: 0 0 14px; color: var(--muted); font-size: 0.92rem; }
  label { display: block; margin-bottom: 6px; font-size: 0.85rem; font-weight: 600; color: #c7d5ea; }
  .input-row { display: flex; align-items: stretch; margin-bottom: 12px; }
  input {
    flex: 1;
    min-width: 0;
    padding: 11px 13px;
    border-radius: 9px 0 0 9px;
    border: 1px solid #2e4261;
    background: var(--panel-alt);
    color: #f4f7fc;
    font-size: 0.98rem;
  }
  .suffix {
    display: flex;
    align-items: center;
    padding: 0 12px;
    background: #172438;
    border: 1px solid #2e4261;
    border-left: 0;
    border-radius: 0 9px 9px 0;
    color: var(--muted);
    font-size: 0.9rem;
    white-space: nowrap;
  }
  .err {
    margin-top: 10px;
    padding: 9px 12px;
    border-radius: 8px;
    background: rgba(239, 68, 68, 0.14);
    border: 1px solid rgba(239, 68, 68, 0.4);
    color: #fca5a5;
    font-size: 0.86rem;
    display: none;
  }
  .err.show { display: block; }
  .recent { margin-top: 16px; display: none; }
  .recent.show { display: block; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
  .chip {
    display: inline-flex;
    padding: 5px 11px;
    border-radius: 999px;
    background: #172338;
    border: 1px solid #2b4060;
    color: #cfe1fb;
    text-decoration: none;
    font-size: 0.84rem;
  }
  .section { padding: 34px 0; border-top: 1px solid rgba(35, 50, 75, 0.55); }
  .section h2 { margin: 0 0 10px; font-size: 1.45rem; letter-spacing: -0.02em; }
  .section-intro { margin: 0 0 22px; color: var(--muted); max-width: 68ch; }
  .grid-3 {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 16px;
  }
  @media (max-width: 820px) { .grid-3 { grid-template-columns: 1fr; } }
  .tile {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px;
  }
  .tile h3 { margin: 0 0 6px; font-size: 1rem; color: #f0f5fc; }
  .tile p { margin: 0; color: var(--muted); font-size: 0.9rem; }
  .apps-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 12px;
  }
  .app-link {
    display: block;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px;
    text-decoration: none;
    color: var(--text);
  }
  .app-link:hover { border-color: var(--accent); }
  .app-link strong { display: block; font-size: 0.95rem; margin-bottom: 4px; }
  .app-link span { display: block; font-size: 0.83rem; color: var(--muted); }
  pre {
    margin: 10px 0 0;
    padding: 14px;
    border-radius: 10px;
    background: var(--panel-alt);
    border: 1px solid var(--border);
    overflow-x: auto;
    font-size: 0.84rem;
    color: #9dd1ff;
  }
  footer {
    padding: 28px 0 42px;
    border-top: 1px solid rgba(35, 50, 75, 0.55);
    color: var(--muted);
    font-size: 0.86rem;
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
  }
  .tour-shell {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 16px;
    overflow: hidden;
    box-shadow: 0 22px 55px rgba(0, 0, 0, 0.48);
  }
  .tour-stage {
    position: relative;
    background: #050911;
    aspect-ratio: 16 / 9;
    width: 100%;
  }
  .tour-stage video,
  .tour-stage iframe.tour-yt {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
    border: 0;
    background: #050911;
  }
  .tour-caption {
    padding: 12px 18px;
    background: var(--panel-alt);
    border-top: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
    font-size: 0.94rem;
    color: #d9e7fa;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .tour-badge {
    display: inline-block;
    padding: 2px 9px;
    border-radius: 999px;
    background: rgba(59, 130, 246, 0.16);
    border: 1px solid rgba(59, 130, 246, 0.4);
    color: #93c5fd;
    font-size: 0.78rem;
    font-weight: 600;
    margin-right: 8px;
  }
  .tour-controls {
    padding: 14px 18px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .tour-bar-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .tour-btn {
    padding: 8px 13px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: #172338;
    color: var(--text);
    font-size: 0.86rem;
    font-weight: 600;
    cursor: pointer;
  }
  .tour-btn:hover { border-color: var(--accent); }
  .tour-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .tour-btn.active { background: rgba(52, 211, 153, 0.18); border-color: rgba(52, 211, 153, 0.5); color: #6ee7b7; }
  .tour-scrub-wrap {
    flex: 1;
    min-width: 160px;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .tour-scrub-wrap label { margin: 0; font-size: 0.78rem; color: var(--muted); white-space: nowrap; }
  .tour-scrub-wrap input[type="range"] {
    width: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    accent-color: var(--accent);
    cursor: pointer;
  }
  .tour-time {
    font-variant-numeric: tabular-nums;
    font-size: 0.84rem;
    color: var(--muted);
    white-space: nowrap;
  }
  .tour-chapters {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 8px;
  }
  .chap-pill {
    text-align: left;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--panel-alt);
    color: var(--muted);
    font-size: 0.8rem;
    cursor: pointer;
  }
  .chap-pill:hover { border-color: #4b658f; color: var(--text); }
  .chap-pill.active {
    background: rgba(59, 130, 246, 0.15);
    border-color: var(--accent);
    color: #eaf2ff;
  }
  .chap-pill strong { display: block; font-size: 0.75rem; color: #7cb8ff; }
  .grid-2x2 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
  }
  @media (max-width: 760px) { .grid-2x2 { grid-template-columns: 1fr; } }
  .stat-strip {
    margin-top: 16px;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 12px;
  }
  .stat-box {
    background: var(--panel-alt);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px;
  }
  .stat-box strong { display: block; font-size: 1.25rem; color: var(--teal); }
  .stat-box span { font-size: 0.82rem; color: var(--muted); }
</style>
</head>
<body>
  <div class="container">
    <header>
      <a class="brand" href="/">Pocket Cloud</a>
      <nav aria-label="Primary">
        <a href="#tour">Video Tour</a>
        <a href="#junk-hardware">Junk Hardware</a>
        <a href="#what-is">What It Is</a>
        <a href="#isolation">Isolation</a>
        <a href="#ecosystem">Apps</a>
        <a href="https://github.com/tekjanson/pocket-cloud-public" rel="noopener noreferrer">GitHub</a>
      </nav>
    </header>

    <section class="hero">
      <div>
        <span class="eyebrow">Open Architecture · Zero Central Lock-In</span>
        <h1>Turn spare phones &amp; junk-drawer hardware into your own private cloud.</h1>
        <p class="lead">
          Pocket Cloud links unrooted retired Android phones, old Raspberry Pis, spare Linux desktops, laptops, and ESP32 boards into one
          self-healing compute &amp; smart-home mesh—accessible locally over mDNS/Tailscale or remotely through your own encrypted tunnel.
        </p>
        <div class="cta-row">
          <a class="btn btn-primary" href="#tour">Watch the Video Tour</a>
          <a class="btn btn-secondary" href="#connect">Open My Pocket Cloud</a>
          <a class="btn btn-secondary" href="https://github.com/tekjanson/pocket-cloud-public" rel="noopener noreferrer">GitHub</a>
        </div>
      </div>

      <aside id="connect" class="card">
        <h2>Sign In to Your Cluster</h2>
        <p>Enter your cluster handle to jump directly to your private subdomain. Credentials stay 100% on your own hardware.</p>
        <form id="portal-form">
          <label for="handle-input">Cluster Handle</label>
          <div class="input-row">
            <input id="handle-input" type="text" placeholder="my-home" pattern="[a-zA-Z0-9-]{3,32}" autocomplete="off" required />
            <span class="suffix">.${safeDomain}</span>
          </div>
          <button id="go-btn" class="btn btn-primary" type="submit">Go to My Pocket Cloud</button>
          <div id="err-box" class="err" role="alert"></div>
        </form>
        <div id="recent-sec" class="recent">
          <label for="recent-chips">Recent Handles on This Browser</label>
          <div id="recent-chips" class="chips"></div>
        </div>
      </aside>
    </section>

    <section id="tour" class="section">
      <h2>Pocket Cloud Walkthrough Montage (Recorded Live in Playwright)</h2>
      <p class="section-intro">
        Real browser capture of the Pocket Cloud control plane, Smart Home Hub, 3D CAD Studio, Vision Lab, Knowledge Graph, Paper Caster, ESP Flasher, and Fail-Closed QR 2FA Remote Gateway—recorded against isolated synthetic fixtures.
      </p>
      <div class="tour-shell">
        <div class="tour-stage">
          ${ytId
            ? `<iframe id="tour-youtube" class="tour-yt" src="https://www.youtube-nocookie.com/embed/${ytId}?rel=0&amp;modestbranding=1" title="Pocket Cloud Walkthrough Montage" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>`
            : `<video id="tour-video" controls playsinline webkit-playsinline preload="metadata" poster="/assets/tour-poster.png">
            <source src="/assets/pocket-cloud-tour.mp4" type="video/mp4" />
            <source src="/assets/pocket-cloud-tour.webm" type="video/webm" />
            <a href="/assets/pocket-cloud-tour.mp4">Download MP4 walkthrough</a>
          </video>`}
        </div>
        <div class="tour-caption">
          <div><span id="tour-chap-badge" class="tour-badge">Chapter 1/6</span><span id="tour-caption-text">Heterogeneous fleet overview, mDNS HA failover, and standalone modular app routing.</span></div>
          <span id="tour-timecode" class="tour-time">0:00 / 0:39</span>
        </div>
        <div class="tour-controls">
          <div class="tour-bar-row">
            <button id="tour-play" class="tour-btn primary" type="button"${ytId ? " hidden" : ""}>Play Walkthrough</button>
            <button id="tour-prev" class="tour-btn" type="button">Prev Chapter</button>
            <button id="tour-next" class="tour-btn" type="button">Next Chapter</button>
          </div>
          <div id="tour-chapters" class="tour-chapters"></div>
        </div>
      </div>
    </section>

    <section id="junk-hardware" class="section">
      <h2>Junk Hardware, Made Awesome</h2>
      <p class="section-intro">
        Modern discarded electronics already have multi-core ARM CPUs, battery UPS backups, cameras, microphones, Bluetooth radios, and flash storage. Pocket Cloud turns existing hardware into self-hosted infrastructure without root or vendor lock-in.
      </p>
      <div class="grid-2x2">
        <article class="tile">
          <h3>Drawer Phones → Cluster Compute</h3>
          <p>Retired Android 12–15 phones run unrooted inside Termux + <code>runit</code> with built-in battery backup. When a device warms up or drops in charge, the Battery Balancer shifts web services automatically so aging batteries can rest.</p>
        </article>
        <article class="tile">
          <h3>Old Pis &amp; Spare Hosts → Media &amp; AI</h3>
          <p>Repurposed Raspberry Pi 3Bs become local cast receivers, spare Linux workstations run build123d 3D CAD slicing and AI orchestration, and existing optical drives stream discs across the local mesh.</p>
        </article>
        <article class="tile">
          <h3>ESP32 Boards → Tactile House Screens</h3>
          <p>E-paper displays and voice satellites talk over local MQTT and can be flashed straight from the browser via ESP Flasher—no cloud hubs required.</p>
        </article>
        <article class="tile">
          <h3>Bluetooth Mesh &amp; Zero-USB Upgrades</h3>
          <p>The open-source <code>ClusterBridge</code> companion APK relays encrypted commands over BLE/L2CAP if Wi-Fi drops and pushes zero-USB wireless APK upgrades across the fleet.</p>
        </article>
      </div>
      <div class="stat-strip">
        <div class="stat-box"><strong>Zero Root</strong><span>Runs unrooted on stock Android &amp; Linux hardware</span></div>
        <div class="stat-box"><strong>Zero Cloud Fees</strong><span>Self-hosted without vendor subscriptions</span></div>
        <div class="stat-box"><strong>11 Modular Apps</strong><span>Run standalone or behind the cluster proxy</span></div>
        <div class="stat-box"><strong>100% Local Data</strong><span>Private MQTT, Vault &amp; auth stay inside your LAN</span></div>
      </div>
    </section>

    <section id="what-is" class="section">
      <h2>What Is Pocket Cloud?</h2>
      <p class="section-intro">
        Instead of throwing old phones in a drawer or paying monthly fees to third-party IoT clouds, Pocket Cloud turns
        everyday hardware into a coordinated, zero-dependency private compute fabric.
      </p>
      <div class="grid-3">
        <article class="tile">
          <h3>Heterogeneous Node Mesh</h3>
          <p>Runs natively in Termux + runit on unrooted Android 12–15 alongside Linux systemd and macOS hosts with automatic mDNS HA VIP failover.</p>
        </article>
        <article class="tile">
          <h3>Local-First Hardware &amp; AI</h3>
          <p>Dispatches workloads across healthy nodes, bridges BLE/Zigbee/MQTT telemetry, drives ESP32 signage, and protects critical power plugs.</p>
        </article>
        <article class="tile">
          <h3>Standalone Modular Apps</h3>
          <p>Every companion application—Home Hub, CAD Studio, Vision Lab, Media Caster, and more—lives in its own clean repo backed by the zero-dep SDK.</p>
        </article>
      </div>
    </section>

    <section id="isolation" class="section">
      <h2>How Isolation Works — Streams Never Cross</h2>
      <p class="section-intro">
        <code>${safeDomain}</code> acts purely as a thin subdomain router. Every user's traffic, cookies, and authentication stay strictly isolated end-to-end.
      </p>
      <div class="grid-3">
        <article class="tile">
          <h3>Dedicated Outbound Tunnel</h3>
          <p>Each cluster opens its own outbound <code>cloudflared</code> tunnel directly into a loopback fail-closed gateway—no shared upstream proxy or open router ports.</p>
        </article>
        <article class="tile">
          <h3>Origin &amp; Cookie Isolation</h3>
          <p>Host-only <code>__Host-pc_remote</code> cookies never set a wildcard domain, LAN tokens never leave your network, and responses enforce <code>private, no-store</code>.</p>
        </article>
        <article class="tile">
          <h3>Zero Central Passwords</h3>
          <p>Passphrases (<code>scrypt</code> &ge; 16 chars) and TOTP 2FA secrets never leave your home hardware—<code>${safeDomain}</code> cannot read or reset your login.</p>
        </article>
      </div>
    </section>

    <section id="ecosystem" class="section">
      <h2>Modular Pocket Cloud Ecosystem</h2>
      <p class="section-intro">Core infrastructure plus 11 independent companion repositories:</p>
      <div class="apps-grid">
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-public" rel="noopener noreferrer"><strong>pocket-cloud-public</strong><span>Platform control plane, ClusterBridge APK &amp; zero-dep SDK</span></a>
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-home-hub" rel="noopener noreferrer"><strong>home-hub</strong><span>Smart-home dashboard, Z2M lights/locks &amp; 3D mesh BIM</span></a>
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-cad-studio" rel="noopener noreferrer"><strong>cad-studio</strong><span>Parametric 3D CAD workspace (build123d + slicer monitor)</span></a>
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-vision-lab" rel="noopener noreferrer"><strong>vision-lab</strong><span>Distributed Android YOLO, SAM, Depth &amp; VLM inference</span></a>
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-media-caster" rel="noopener noreferrer"><strong>media-caster</strong><span>Unified streaming TV remote &amp; room-to-room handoff</span></a>
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-disc-caster" rel="noopener noreferrer"><strong>disc-caster</strong><span>Optical DVD/CD drive streamer across cluster nodes</span></a>
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-game-caster" rel="noopener noreferrer"><strong>game-caster</strong><span>Cloud/LAN game launcher &amp; Stadia Bluetooth routing</span></a>
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-sound-caster" rel="noopener noreferrer"><strong>sound-caster</strong><span>Whole-house speaker intercom &amp; PA announcements</span></a>
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-paper-caster" rel="noopener noreferrer"><strong>paper-caster</strong><span>Live e-paper dashboard composer &amp; scheduler</span></a>
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-esp-flasher" rel="noopener noreferrer"><strong>esp-flasher</strong><span>Cluster &amp; Web Serial ESP32 firmware flasher</span></a>
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-mqtt-profiler" rel="noopener noreferrer"><strong>mqtt-profiler</strong><span>MQTT usage intelligence &amp; Zigbee RF health profiler</span></a>
        <a class="app-link" href="https://github.com/tekjanson/pocket-cloud-knowledge-graph" rel="noopener noreferrer"><strong>knowledge-graph</strong><span>Cluster topology explorer &amp; dependency audit</span></a>
      </div>
    </section>

    <section id="self-host" class="section">
      <h2>Connect Your Own Cluster</h2>
      <p class="section-intro">Clone the platform repo, set up your local nodes, and bind your own remote handle in two commands:</p>
      <pre>git clone https://github.com/tekjanson/pocket-cloud-public.git &amp;&amp; cd pocket-cloud-public
./scripts/clusterctl remote connect --handle my-home --invite &lt;invite-code&gt;
./scripts/clusterctl remote set-passphrase --totp</pre>
    </section>

    <footer>
      <span>Pocket Cloud — Open Personal Infrastructure</span>
      <span>Domain router for <code>*.${safeDomain}</code> · Local auth stays on your cluster</span>
    </footer>
  </div>
  <script>
  (function () {
    const STORAGE_KEY = "pocketCloudRecentHandles";
    const domain = ${JSON.stringify(safeDomain)};
    const form = document.getElementById("portal-form");
    const input = document.getElementById("handle-input");
    const errBox = document.getElementById("err-box");
    const recentSec = document.getElementById("recent-sec");
    const recentChips = document.getElementById("recent-chips");

    function loadRecent() {
      try {
        const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
        return Array.isArray(raw) ? raw.filter((x) => typeof x === "string") : [];
      } catch { return []; }
    }
    function saveRecent(h) {
      const next = [h, ...loadRecent().filter((x) => x !== h)].slice(0, 6);
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch {}
    }
    function renderRecent() {
      const list = loadRecent();
      if (!list.length) return;
      recentSec.classList.add("show");
      recentChips.textContent = "";
      for (const h of list) {
        const a = document.createElement("a");
        a.className = "chip";
        a.href = "https://" + h + "." + domain + "/";
        a.textContent = h + "." + domain;
        recentChips.appendChild(a);
      }
    }
    renderRecent();

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      errBox.classList.remove("show");
      const h = input.value.trim().toLowerCase();
      try {
        const res = await fetch("/api/handles/" + encodeURIComponent(h) + "/check");
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          errBox.textContent = data.error || "Invalid cluster handle";
          errBox.classList.add("show");
          return;
        }
        saveRecent(data.handle);
        window.location.assign(data.url);
      } catch {
        errBox.textContent = "Unable to look up handle right now.";
        errBox.classList.add("show");
      }
    });

    // Chapter navigation wired directly to the recorded Playwright walkthrough video
    const CHAPTERS = [
      { title: "Cluster Control Plane", badge: "Chapter 1/6", startSec: 0, caption: "Heterogeneous fleet overview, mDNS HA failover, and standalone modular app routing." },
      { title: "Home Hub Overlay", badge: "Chapter 2/6", startSec: 7.44, caption: "Local Zigbee2MQTT lights, door locks, room panels, and critical plug guards." },
      { title: "Parametric 3D CAD Studio", badge: "Chapter 3/6", startSec: 13.05, caption: "Interactive build123d Three.js viewer running locally on your workstation." },
      { title: "Android Vision Lab", badge: "Chapter 4/6", startSec: 20.0, caption: "Distributed on-device YOLO, SAM, Depth & VLM routing across Android nodes." },
      { title: "Graph, Paper & ESP Flasher", badge: "Chapter 5/6", startSec: 25.34, caption: "Knowledge Graph impact explorer, e-paper board composer & ESP32 USB/OTA flasher." },
      { title: "Remote Login & QR 2FA", badge: "Chapter 6/6", startSec: 32.59, caption: "Fail-closed 127.0.0.1:8089 gateway unlock + scannable Authenticator QR 2FA setup." },
    ];

    const ytEmbedId = "${ytId}";
    const video = document.getElementById("tour-video");
    const ytFrame = document.getElementById("tour-youtube");
    const playBtn = document.getElementById("tour-play");
    const prevBtn = document.getElementById("tour-prev");
    const nextBtn = document.getElementById("tour-next");
    const chapBadge = document.getElementById("tour-chap-badge");
    const chapText = document.getElementById("tour-caption-text");
    const timecodeEl = document.getElementById("tour-timecode");
    const chaptersEl = document.getElementById("tour-chapters");

    function fmtTime(s) {
      const n = Math.max(0, Math.floor(s || 0));
      return Math.floor(n / 60) + ":" + String(n % 60).padStart(2, "0");
    }

    let currentIdx = 0;

    function seekToChapter(idx) {
      currentIdx = (idx + CHAPTERS.length) % CHAPTERS.length;
      const ch = CHAPTERS[currentIdx];
      chapBadge.textContent = ch.badge;
      chapText.textContent = ch.caption;
      chapBtns.forEach((b, i) => b.classList.toggle("active", i === currentIdx));
      ${ytId ? `
      if (ytFrame && ytEmbedId) {
        timecodeEl.textContent = fmtTime(ch.startSec) + " / 0:39";
        ytFrame.src = "https://www.youtube-nocookie.com/embed/" + ytEmbedId + "?start=" + Math.floor(ch.startSec) + "&autoplay=1&rel=0&modestbranding=1";
        return;
      }` : ""}
      if (video) {
        video.currentTime = ch.startSec;
        video.play().catch(() => {});
        syncChapter();
      }
    }

    const chapBtns = CHAPTERS.map((ch, idx) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chap-pill" + (idx === 0 ? " active" : "");
      const st = document.createElement("strong");
      st.textContent = fmtTime(ch.startSec) + " · " + ch.badge;
      const sp = document.createElement("span");
      sp.textContent = ch.title;
      b.appendChild(st);
      b.appendChild(sp);
      b.addEventListener("click", () => seekToChapter(idx));
      chaptersEl.appendChild(b);
      return b;
    });

    function syncChapter() {
      if (!video) return;
      const t = Number(video.currentTime || 0);
      let idx = 0;
      for (let i = 0; i < CHAPTERS.length; i += 1) {
        if (t + 0.25 >= CHAPTERS[i].startSec) idx = i;
      }
      currentIdx = idx;
      const ch = CHAPTERS[idx];
      chapBadge.textContent = ch.badge;
      chapText.textContent = ch.caption;
      chapBtns.forEach((b, i) => b.classList.toggle("active", i === idx));
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 39;
      timecodeEl.textContent = fmtTime(t) + " / " + fmtTime(dur);
      playBtn.textContent = video.paused ? "Play Walkthrough" : "Pause Walkthrough";
    }

    if (ytFrame) {
      playBtn.hidden = true;
    } else if (video) {
      playBtn.addEventListener("click", () => {
        if (video.paused) video.play().catch(() => {});
        else video.pause();
      });
      video.addEventListener("timeupdate", syncChapter);
      video.addEventListener("play", syncChapter);
      video.addEventListener("pause", syncChapter);
      video.addEventListener("loadedmetadata", syncChapter);
      video.addEventListener("error", () => {
        chapText.textContent = "Video stream failed to decode in this browser. Direct download: /assets/pocket-cloud-tour.mp4";
      });
      syncChapter();
    }

    prevBtn.addEventListener("click", () => seekToChapter(currentIdx - 1));
    nextBtn.addEventListener("click", () => seekToChapter(currentIdx + 1));
  })();
  </script>
</body>
</html>`;
}

async function cfApi(env, method, apiPath, body = null, fetchImpl = fetch) {
  const token = env.CF_PROVISION_TOKEN;
  if (!token) throw new Error("Server missing CF_PROVISION_TOKEN");
  const res = await fetchImpl(`https://api.cloudflare.com/client/v4${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    const msg = (data.errors && data.errors[0] && data.errors[0].message) || `Cloudflare API HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data.result;
}

function isValidByoTarget(rawTarget, domain) {
  const clean = String(rawTarget || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!/^[a-z0-9][a-z0-9.-]{2,250}[a-z0-9]$/.test(clean)) return false;
  if (clean === domain || clean.endsWith(`.${domain}`)) return false;
  return clean.includes(".");
}

async function writeAudit(env, action, handle, detail, ip) {
  try {
    const ipHash = ip ? (await sha256Hex(ip)).slice(0, 16) : null;
    await env.DB.prepare(
      "INSERT INTO audit_log (action, handle, detail, ip_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5)"
    )
      .bind(action, handle || null, detail || null, ipHash, new Date().toISOString())
      .run();
  } catch {}
}

async function handleClaim(request, env, domain, fetchImpl) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonRes(400, { ok: false, error: "Invalid JSON body" });
  }

  const hv = validateHandle(body.handle);
  if (!hv.ok) return jsonRes(400, { ok: false, error: hv.error });
  const handle = hv.handle;
  const inviteCode = String(body.inviteCode || "").trim();
  if (!inviteCode) return jsonRes(400, { ok: false, error: "Missing inviteCode" });
  const mode = body.mode === "byo" ? "byo" : "managed";

  let cnameTarget = "";
  if (mode === "byo") {
    cnameTarget = String(body.cnameTarget || "").trim().toLowerCase().replace(/\.+$/, "");
    if (!isValidByoTarget(cnameTarget, domain)) {
      return jsonRes(400, { ok: false, error: "Invalid cnameTarget for BYO mode" });
    }
  }

  const existing = await env.DB.prepare("SELECT handle FROM handles WHERE handle = ?1").bind(handle).first();
  if (existing) {
    return jsonRes(409, { ok: false, error: `Handle '${handle}' is already claimed` });
  }

  const codeHash = await sha256Hex(inviteCode);
  const invite = await env.DB.prepare("SELECT id, max_uses, uses, expires_at, revoked FROM invites WHERE code_hash = ?1")
    .bind(codeHash)
    .first();
  if (!invite || invite.revoked) {
    return jsonRes(403, { ok: false, error: "Invalid or revoked invite code" });
  }
  if (invite.expires_at && Date.parse(invite.expires_at) <= Date.now()) {
    return jsonRes(403, { ok: false, error: "Invite code has expired" });
  }
  const claimSlot = await env.DB.prepare(
    "UPDATE invites SET uses = uses + 1 WHERE id = ?1 AND uses < max_uses AND revoked = 0"
  )
    .bind(invite.id)
    .run();
  if (!claimSlot.meta || claimSlot.meta.changes !== 1) {
    return jsonRes(403, { ok: false, error: "Invite code has reached its usage limit" });
  }

  const fqdn = `${handle}.${domain}`;
  let tunnelId = null;
  let tunnelToken = null;
  let dnsRecordId = null;

  try {
    if (mode === "managed") {
      const created = await cfApi(
        env,
        "POST",
        `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel`,
        { name: `pc-${handle}`, tunnel_secret: randomBase64(32), config_src: "cloudflare" },
        fetchImpl
      );
      tunnelId = created.id;
      tunnelToken = created.token || (await cfApi(env, "GET", `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}/token`, null, fetchImpl));
      cnameTarget = `${tunnelId}.cfargotunnel.com`;

      await cfApi(
        env,
        "PUT",
        `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}/configurations`,
        {
          config: {
            ingress: [
              { hostname: fqdn, service: "http://127.0.0.1:8089" },
              { service: "http_status:404" },
            ],
          },
        },
        fetchImpl
      );
    }

    const dnsRes = await cfApi(
      env,
      "POST",
      `/zones/${env.CF_ZONE_ID}/dns_records`,
      { type: "CNAME", name: fqdn, content: cnameTarget, proxied: true, ttl: 1 },
      fetchImpl
    );
    dnsRecordId = dnsRes.id;

    const manageToken = randomHex(24);
    const ownerHash = await sha256Hex(manageToken);
    await env.DB.prepare(
      "INSERT INTO handles (handle, mode, tunnel_id, dns_record_id, cname_target, owner_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
    )
      .bind(handle, mode, tunnelId, dnsRecordId, cnameTarget, ownerHash, new Date().toISOString())
      .run();

    const ip = request.headers.get("CF-Connecting-IP") || "";
    await writeAudit(env, "handle.claim", handle, `mode=${mode}`, ip);

    return jsonRes(201, {
      ok: true,
      handle,
      mode,
      url: `https://${fqdn}`,
      tunnelToken,
      manageToken,
    });
  } catch (err) {
    // Roll back invite use & partially provisioned Cloudflare resources
    try {
      await env.DB.prepare("UPDATE invites SET uses = MAX(0, uses - 1) WHERE id = ?1").bind(invite.id).run();
    } catch {}
    if (dnsRecordId) {
      try { await cfApi(env, "DELETE", `/zones/${env.CF_ZONE_ID}/dns_records/${dnsRecordId}`, null, fetchImpl); } catch {}
    }
    if (tunnelId) {
      try { await cfApi(env, "DELETE", `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}?cascade=true`, null, fetchImpl); } catch {}
    }
    return jsonRes(500, { ok: false, error: err.message || "Failed to provision handle" });
  }
}

async function handleDeleteHandle(request, env, handle, fetchImpl) {
  const hv = validateHandle(handle);
  if (!hv.ok) return jsonRes(400, { ok: false, error: hv.error });
  const row = await env.DB.prepare("SELECT * FROM handles WHERE handle = ?1").bind(hv.handle).first();
  if (!row) return jsonRes(404, { ok: false, error: "Handle not found" });

  const adminOk = await timingSafeBearerMatch(request.headers.get("Authorization"), env.ADMIN_API_SECRET);
  const manageTok = request.headers.get("X-Manage-Token") || "";
  const ownerOk = manageTok && timingSafeHexEqual(await sha256Hex(manageTok), row.owner_hash);
  if (!adminOk && !ownerOk) {
    return jsonRes(401, { ok: false, error: "Unauthorized to delete handle" });
  }

  if (row.dns_record_id) {
    try {
      await cfApi(env, "DELETE", `/zones/${env.CF_ZONE_ID}/dns_records/${row.dns_record_id}`, null, fetchImpl);
    } catch {}
  }
  if (row.mode === "managed" && row.tunnel_id) {
    try {
      await cfApi(env, "DELETE", `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${row.tunnel_id}?cascade=true`, null, fetchImpl);
    } catch {}
  }

  await env.DB.prepare("DELETE FROM handles WHERE handle = ?1").bind(hv.handle).run();
  await writeAudit(env, "handle.delete", hv.handle, row.mode, request.headers.get("CF-Connecting-IP") || "");
  return jsonRes(200, { ok: true, deleted: hv.handle });
}

async function handleAdminInvites(request, env, p) {
  const adminOk = await timingSafeBearerMatch(request.headers.get("Authorization"), env.ADMIN_API_SECRET);
  if (!adminOk) {
    return jsonRes(401, { ok: false, error: "Unauthorized" });
  }

  if (p === "/api/admin/invites" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const id = randomHex(8);
    const inviteCode = `pc_${randomHex(12)}`;
    const codeHash = await sha256Hex(inviteCode);
    const label = String(body.label || "").slice(0, 80);
    const maxUses = Math.max(1, Math.min(100, Number(body.maxUses || 1) || 1));
    const ttlDays = Math.max(1, Math.min(365, Number(body.ttlDays || 14) || 14));
    const expiresAt = new Date(Date.now() + ttlDays * 86400 * 1000).toISOString();
    const createdAt = new Date().toISOString();

    await env.DB.prepare(
      "INSERT INTO invites (id, code_hash, label, max_uses, uses, expires_at, revoked, created_at) VALUES (?1, ?2, ?3, ?4, 0, ?5, 0, ?6)"
    )
      .bind(id, codeHash, label, maxUses, expiresAt, createdAt)
      .run();

    return jsonRes(201, { ok: true, id, inviteCode, label, maxUses, expiresAt });
  }

  if (p === "/api/admin/invites" && request.method === "GET") {
    const res = await env.DB.prepare(
      "SELECT id, label, max_uses, uses, expires_at, revoked, created_at FROM invites ORDER BY created_at DESC LIMIT 100"
    ).all();
    return jsonRes(200, { ok: true, invites: res.results || [] });
  }

  const delMatch = p.match(/^\/api\/admin\/invites\/([^/]+)$/);
  if (delMatch && request.method === "DELETE") {
    const id = decodeURIComponent(delMatch[1]);
    const upd = await env.DB.prepare("UPDATE invites SET revoked = 1 WHERE id = ?1").bind(id).run();
    if (!upd.meta || upd.meta.changes === 0) {
      return jsonRes(404, { ok: false, error: "Invite not found" });
    }
    return jsonRes(200, { ok: true, revoked: id });
  }

  return jsonRes(405, { ok: false, error: "Method not allowed" });
}

export async function handleRequest(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);
  const domain = String((env && env.CF_DOMAIN) || "pocket-cloud.dev").toLowerCase();
  const host = url.hostname.toLowerCase();

  if (host === `www.${domain}`) {
    return Response.redirect(`https://${domain}${url.pathname}${url.search}`, 301);
  }

  const p = url.pathname;
  const method = request.method.toUpperCase();

  if (p === "/api/health" && method === "GET") {
    return jsonRes(200, { ok: true, service: "pocket-cloud-router", domain });
  }

  const checkMatch = p.match(/^\/api\/handles\/([^/]+)\/check$/);
  if (checkMatch && method === "GET") {
    const hv = validateHandle(decodeURIComponent(checkMatch[1]));
    if (!hv.ok) return jsonRes(400, { ok: false, error: hv.error });
    // Validate handle syntax only (no D1 lookup / enumeration oracle)
    return jsonRes(200, {
      ok: true,
      handle: hv.handle,
      valid: true,
      url: `https://${hv.handle}.${domain}/`,
    });
  }

  if (p === "/api/handles/claim" && method === "POST") {
    return await handleClaim(request, env, domain, fetchImpl);
  }

  const delHandleMatch = p.match(/^\/api\/handles\/([^/]+)$/);
  if (delHandleMatch && method === "DELETE") {
    return await handleDeleteHandle(request, env, decodeURIComponent(delHandleMatch[1]), fetchImpl);
  }

  if (p === "/api/admin/invites" || p.startsWith("/api/admin/invites/")) {
    return await handleAdminInvites(request, env, p);
  }

  if (p === "/robots.txt" && (method === "GET" || method === "HEAD")) {
    const body = "User-agent: *\nAllow: /\n";
    return new Response(method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
      },
    });
  }

  if (p === "/.well-known/security.txt" && (method === "GET" || method === "HEAD")) {
    const body =
      `Contact: https://github.com/tekjanson/pocket-cloud-public/security\n` +
      `Policy: https://github.com/tekjanson/pocket-cloud-public/blob/main/SECURITY.md\n` +
      `Canonical: https://${domain}/.well-known/security.txt\n` +
      `Expires: 2028-12-31T00:00:00.000Z\n`;
    return new Response(method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
      },
    });
  }

  if (p === "/favicon.ico" && (method === "GET" || method === "HEAD")) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#080d16"/><rect x="4" y="4" width="24" height="24" rx="5" fill="#101827" stroke="#3b82f6" stroke-width="2"/><path d="M11 22V10h6a4 4 0 0 1 0 8h-3v4h-3zm3-7h3a1.5 1.5 0 0 0 0-3h-3v3z" fill="#60a5fa"/></svg>';
    return new Response(method === "HEAD" ? null : svg, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (p.startsWith("/assets/") && (method === "GET" || method === "HEAD") && env && env.ASSETS) {
    return await handleStaticAsset(request, env, p);
  }

  if ((p === "/" || p === "/index.html") && (method === "GET" || method === "HEAD")) {
    const ytId = normalizeYoutubeId(env && env.TOUR_YOUTUBE_ID);
    const frameSrc = ytId ? "https://www.youtube-nocookie.com" : "";
    return htmlRes(200, renderPortalHtml(domain, ytId), frameSrc);
  }

  return jsonRes(404, { ok: false, error: "Not found" });
}

export default {
  async fetch(request, env) {
    return await handleRequest(request, env);
  },
};

export { validateHandle, isReservedHandle };
