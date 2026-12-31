(function (root) {
  "use strict";

  var STATIC_APPS = [
    { name: "waymark", displayName: "Waymark", port: 3000, routePrefix: "/waymark", icon: "WM", color: "#0ea5e9" },
    { name: "home-hub", displayName: "Home Hub", port: 3100, routePrefix: "/home-hub", icon: "HH", color: "#10b981" },
    { name: "mqtt-profiler", displayName: "MQTT Profiler", port: 3200, routePrefix: "/mqtt-profiler", icon: "MP", color: "#06b6d4" },
    { name: "knowledge-graph", displayName: "Knowledge Graph", port: 3300, routePrefix: "/knowledge-graph", icon: "KG", color: "#8b5cf6" },
    { name: "game-caster", displayName: "Game Caster", port: 3400, routePrefix: "/game-caster", icon: "GC", color: "#f97316" },
    { name: "cad-studio", displayName: "CAD Studio", port: 3500, routePrefix: "/cad-studio", icon: "3D", color: "#38bdf8" },
    { name: "sound-caster", displayName: "Sound Caster", port: 3600, routePrefix: "/sound-caster", icon: "SC", color: "#ec4899" },
    { name: "vision-lab", displayName: "Vision Lab", port: 3700, routePrefix: "/vision-lab", icon: "VL", color: "#a855f7" },
    { name: "esp-flasher", displayName: "ESP Flasher", port: 3800, routePrefix: "/esp-flasher", icon: "EF", color: "#14b8a6" },
    { name: "media-caster", displayName: "Media Caster", port: 3900, routePrefix: "/media-caster", icon: "MC", color: "#f43f5e" },
    { name: "paper-caster", displayName: "Paper Caster", port: 4000, routePrefix: "/paper-caster", icon: "PC", color: "#94a3b8" },
    { name: "even-caster", displayName: "Even Caster", port: 4100, routePrefix: "/even-caster", icon: "EC", color: "#22c55e" },
    { name: "site-pulse", displayName: "Site Pulse", port: 4200, routePrefix: "/site-pulse", icon: "SP", color: "#eab308" },
    { name: "riddles-diary", displayName: "Riddle's Diary", port: 4300, routePrefix: "/riddles-diary", icon: "RD", color: "#c084fc" },
    { name: "pocket-call", displayName: "Pocket Call", port: 4400, routePrefix: "/pocket-call", icon: "CL", color: "#2dd4bf" },
    { name: "work-timeline", displayName: "Work Timeline", port: 4500, routePrefix: "/work-timeline", icon: "WT", color: "#60a5fa" },
    { name: "drone-caster", displayName: "Drone Caster", port: 4600, routePrefix: "/drone-caster", icon: "DC", color: "#34d399" },
    { name: "video-studio", displayName: "Video Studio", port: 4700, routePrefix: "/video-studio", icon: "VS", color: "#ef4444" },
    { name: "christmas-caster", displayName: "Christmas Caster", port: 4800, routePrefix: "/christmas-caster", icon: "CC", color: "#fb7185" },
    { name: "remote-caster", displayName: "Remote Caster", port: 4900, routePrefix: "/remote-caster", icon: "RC", color: "#fb923c" },
    { name: "agent-studio", displayName: "Agent Studio", port: 5100, routePrefix: "/agent-studio", icon: "AS", color: "#38bdf8" },
    { name: "game-studio", displayName: "Game Studio", port: 5300, routePrefix: "/game-studio", icon: "GS", color: "#6366f1" },
    { name: "blink-breaker", displayName: "Blink the End", port: 5400, routePrefix: "/blink-breaker", icon: "BE", color: "#d97706" },
    { name: "chrono-spark", displayName: "Chrono-Spark 3D", port: 5500, routePrefix: "/chrono-spark", icon: "CS", color: "#f59e0b" },
    { name: "qa-recon", displayName: "QA Recon", port: 5600, routePrefix: "/qa-recon", icon: "QR", color: "#14b8a6" },
    { name: "disc-caster", displayName: "Disc Caster", port: 8095, routePrefix: "/disc-caster", icon: "DV", color: "#818cf8" },
  ];

  var MAX_VISIBLE_EMBEDS = 4;
  var MAX_LIVE_3D_FRAMES = 4;
  var active3dLru = [];
  var celTimers = new Map();
  var embedSeq = 0;
  var embedObserver = null;
  var pickerState = { tab: "cad-studio", data: null, loading: false, error: "" };

  function escapeHtml(s) {
    if (typeof root.esc === "function") return root.esc(s);
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getAppCatalog() {
    var byName = new Map();
    var byPort = new Map();
    for (var i = 0; i < STATIC_APPS.length; i += 1) {
      var a = STATIC_APPS[i];
      byName.set(a.name, Object.assign({}, a));
      if (a.port) byPort.set(Number(a.port), a.name);
    }
    var liveApps = root.overview && Array.isArray(root.overview.apps) ? root.overview.apps : [];
    for (var j = 0; j < liveApps.length; j += 1) {
      var la = liveApps[j];
      if (!la || !la.name) continue;
      var prev = byName.get(la.name) || {
        name: la.name,
        displayName: la.displayName || la.name,
        port: Number(la.port) || 0,
        routePrefix: la.routePrefix || "/" + la.name,
        icon: (la.icon || la.name.slice(0, 2)).toUpperCase(),
        color: la.color || "#38bdf8",
      };
      var merged = {
        name: la.name,
        displayName: la.displayName || prev.displayName,
        port: Number(la.port) || prev.port,
        routePrefix: la.routePrefix || prev.routePrefix || "/" + la.name,
        icon: String(la.icon || prev.icon || la.name.slice(0, 2)).slice(0, 3).toUpperCase(),
        color: la.color || prev.color || "#38bdf8",
      };
      byName.set(merged.name, merged);
      if (merged.port) byPort.set(merged.port, merged.name);
    }
    return { byName: byName, byPort: byPort };
  }

  function getAppMeta(slug) {
    if (!slug) return { name: "app", displayName: "Pocket Cloud App", routePrefix: "/", icon: "PC", color: "#38bdf8" };
    if (slug === "cel-sheet") {
      return { name: "cel-sheet", displayName: "Cel Sheet Factory", routePrefix: "/video-studio/", icon: "CF", color: "#f59e0b" };
    }
    var cat = getAppCatalog();
    return cat.byName.get(slug) || {
      name: slug,
      displayName: slug,
      routePrefix: "/" + slug,
      icon: String(slug).slice(0, 2).toUpperCase(),
      color: "#38bdf8",
    };
  }

  function isUnsafeProtocol(url) {
    return /^(?:javascript|vbscript|data):/i.test(String(url || "").trim());
  }

  function isClusterHost(hostname) {
    var h = String(hostname || "").toLowerCase();
    if (!h) return false;
    if (h === "pocket-cloud.local" || h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]") return true;
    if (root.location && root.location.hostname && h === String(root.location.hostname).toLowerCase()) return true;
    if (/\.local$/.test(h) || /\.pocket-cloud\.dev$/.test(h)) return true;
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    var tsM = h.match(/^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
    if (tsM) {
      var oct = Number(tsM[1]);
      if (oct >= 64 && oct <= 127) return true;
    }
    return false;
  }

  function matchAppFromPath(pathname) {
    var p = String(pathname || "");
    var m = p.match(/^\/([a-z0-9-]+)(?:\/|$|\?|#)/i);
    if (!m) return null;
    var slug = m[1].toLowerCase();
    var cat = getAppCatalog();
    return cat.byName.has(slug) ? slug : null;
  }

  function normalizeClusterUrl(rawUrl) {
    var s = String(rawUrl || "").trim();
    if (!s || isUnsafeProtocol(s)) return null;
    if (s.startsWith("/") && !s.startsWith("//")) return s;
    if (/^file:\/\//i.test(s)) return toArtifactUrl(s);
    if (!/^https?:\/\//i.test(s)) return null;
    var u;
    try {
      u = new URL(s);
    } catch {
      return null;
    }
    if (!isClusterHost(u.hostname)) return null;
    var cat = getAppCatalog();
    var appFromPath = matchAppFromPath(u.pathname);
    var portNum = Number(u.port || 0);
    var appFromPort = portNum && cat.byPort.has(portNum) ? cat.byPort.get(portNum) : null;
    if (appFromPath) {
      return u.pathname + u.search + u.hash;
    }
    if (appFromPort) {
      var meta = cat.byName.get(appFromPort);
      var prefix = (meta && meta.routePrefix) || "/" + appFromPort;
      var suffix = u.pathname === "/" ? "/" : u.pathname;
      return prefix.replace(/\/+$/, "") + suffix + u.search + u.hash;
    }
    return null;
  }

  function toArtifactUrl(localPath) {
    var p = String(localPath || "").trim();
    if (!p) return "";
    if (/^file:\/\//i.test(p)) {
      p = p.replace(/^file:\/\//i, "");
    }
    var hashIdx = p.indexOf("#");
    if (hashIdx >= 0) p = p.slice(0, hashIdx);
    var qIdx = p.indexOf("?");
    if (qIdx >= 0) p = p.slice(0, qIdx);
    try {
      p = decodeURIComponent(p);
    } catch {}
    return "/api/agy/artifact?path=" + encodeURIComponent(p);
  }

  function safeUrlForAttr(rawUrl) {
    var s = String(rawUrl || "").trim();
    if (!s || isUnsafeProtocol(s)) return "";
    if (s.startsWith("/") && !s.startsWith("//")) return s;
    if (/^https?:\/\//i.test(s)) return s;
    return "";
  }

  function extOf(urlOrPath) {
    var clean = String(urlOrPath || "").split("#")[0].split("?")[0];
    var m = clean.match(/(\.[a-z0-9]{2,5})$/i);
    return m ? m[1].toLowerCase() : "";
  }

  function mediaCategoryForExt(ext) {
    if (/^\.(?:png|jpe?g|webp|gif|svg)$/.test(ext)) return "image";
    if (/^\.(?:mp4|webm|mov|m4v)$/.test(ext)) return "video";
    if (/^\.(?:mp3|wav|ogg|m4a|flac|aac)$/.test(ext)) return "audio";
    if (/^\.(?:glb|gltf|stl)$/.test(ext)) return "model-3d";
    return null;
  }

  function sanitizeId(raw) {
    return String(raw || "").trim().replace(/[^a-zA-Z0-9._-]/g, "");
  }

  function canonicalEmbedKey(spec) {
    if (!spec || typeof spec !== "object") return "";
    if (spec.kind === "cad-3d" && spec.projectId) return "cad-3d:" + spec.projectId + ":" + (spec.part || "");
    if (spec.kind === "model-3d") return "model-3d:" + (spec.src || spec.path || "");
    if (spec.kind === "video-stage") return "video-stage:" + spec.projectId + ":" + spec.sceneId;
    if (spec.kind === "video-project") return "video-project:" + spec.projectId;
    if (spec.kind === "cel-sheet") return "cel-sheet:" + (spec.sheetId || spec.path || "");
    if (spec.kind === "video") return "video:" + (spec.src || spec.path || "");
    if (spec.kind === "audio") return "audio:" + (spec.src || spec.path || "");
    if (spec.kind === "image") return "image:" + (spec.src || spec.path || "");
    if (spec.kind === "gallery") return "gallery:" + (spec.items || []).map(function (i) { return i.src || i.url || ""; }).join(",");
    if (spec.kind === "app-frame") return "app-frame:" + (spec.app || "") + ":" + (spec.url || "");
    return "";
  }

  function normalizeSpec(raw, defaultAutoLoad) {
    if (!raw || typeof raw !== "object") return null;
    var kind = String(raw.kind || raw.type || "").trim().toLowerCase();
    var app = String(raw.app || "").trim().toLowerCase();
    var title = raw.title ? String(raw.title).slice(0, 120) : "";
    var explicitAuto = typeof raw.autoLoad === "boolean" ? raw.autoLoad : defaultAutoLoad;

    // Infer kind from app / fields
    if (!kind) {
      if (app === "cad-studio" || raw.cadProject || raw.projectId && app === "cad-studio") kind = "cad-3d";
      else if (app === "video-studio" && raw.sceneId) kind = "video-stage";
      else if (app === "video-studio" && raw.projectId) kind = "video-project";
      else if (app === "cel-sheet" || raw.sheetId) kind = "cel-sheet";
      else if (Array.isArray(raw.items)) kind = "gallery";
      else if (raw.src || raw.path) {
        var c = mediaCategoryForExt(extOf(raw.src || raw.path));
        kind = c || "app-frame";
      } else if (raw.url) {
        kind = "app-frame";
      }
    }

    if (kind === "cad-3d" || kind === "cad") {
      var cadId = sanitizeId(raw.projectId || raw.project || raw.id);
      if (!cadId) return null;
      return {
        kind: "cad-3d",
        app: "cad-studio",
        projectId: cadId,
        part: raw.part ? String(raw.part).slice(0, 120) : "",
        title: title || cadId,
        spin: Boolean(raw.spin),
        autoLoad: true,
      };
    }
    if (kind === "model-3d" || kind === "model" || kind === "3d") {
      var mSrc = raw.src ? (normalizeClusterUrl(raw.src) || safeUrlForAttr(raw.src)) : (raw.path ? toArtifactUrl(raw.path) : "");
      if (!mSrc || isUnsafeProtocol(mSrc)) return null;
      return {
        kind: "model-3d",
        app: app || matchAppFromPath(mSrc) || "cad-studio",
        src: mSrc,
        format: raw.format ? String(raw.format).toLowerCase() : (extOf(raw.path || mSrc).replace(".", "") || "glb"),
        title: title || String(raw.path || mSrc).split("/").pop().split("?")[0] || "3D Model",
        spin: Boolean(raw.spin),
        autoLoad: true,
      };
    }
    if (kind === "video-stage" || kind === "stage") {
      var vpId = sanitizeId(raw.projectId || raw.project);
      var scId = String(raw.sceneId || raw.scene || "").trim().replace(/[^a-zA-Z0-9._-]/g, "");
      if (!vpId || !scId) return null;
      var stageUrl = raw.url ? (normalizeClusterUrl(raw.url) || safeUrlForAttr(raw.url)) : "";
      if (!stageUrl) {
        stageUrl = "/video-studio/stage-preview/" + encodeURIComponent(vpId) + "/" + encodeURIComponent(scId) + "/?autoplay=1&loop=1";
      }
      return {
        kind: "video-stage",
        app: "video-studio",
        projectId: vpId,
        sceneId: scId,
        url: stageUrl,
        title: title || vpId + " · " + scId,
        format: raw.format === "9:16" ? "9:16" : "16:9",
        autoLoad: true,
      };
    }
    if (kind === "video-project") {
      var vprojId = sanitizeId(raw.projectId || raw.project || raw.id);
      if (!vprojId) return null;
      return {
        kind: "video-project",
        app: "video-studio",
        projectId: vprojId,
        title: title || vprojId,
        autoLoad: true,
      };
    }
    if (kind === "cel-sheet" || kind === "cel") {
      var shId = sanitizeId(raw.sheetId || raw.id);
      var shPath = raw.path ? String(raw.path) : "";
      if (!shId && shPath) {
        var cm = shPath.match(/cel-sheets\/([^/]+)/);
        if (cm) shId = sanitizeId(cm[1]);
      }
      if (!shId) return null;
      return {
        kind: "cel-sheet",
        app: "cel-sheet",
        sheetId: shId,
        path: shPath,
        title: title || shId,
        fps: Number(raw.fps) || 12,
        autoLoad: true,
      };
    }
    if (kind === "video" || kind === "audio" || kind === "image") {
      var mediaSrc = raw.src ? (normalizeClusterUrl(raw.src) || safeUrlForAttr(raw.src)) : (raw.path ? toArtifactUrl(raw.path) : "");
      if (!mediaSrc || isUnsafeProtocol(mediaSrc)) return null;
      return {
        kind: kind,
        app: app || matchAppFromPath(mediaSrc) || "",
        src: mediaSrc,
        path: raw.path ? String(raw.path) : "",
        title: title || String(raw.path || mediaSrc).split("/").pop().split("?")[0] || kind,
        autoLoad: true,
      };
    }
    if (kind === "gallery" && Array.isArray(raw.items)) {
      var cleanItems = [];
      for (var i = 0; i < raw.items.length; i += 1) {
        var it = raw.items[i];
        if (typeof it === "string") {
          var sUrl = normalizeClusterUrl(it) || safeUrlForAttr(it);
          if (sUrl) cleanItems.push({ src: sUrl, title: sUrl.split("/").pop().split("?")[0] });
        } else if (it && typeof it === "object") {
          var oUrl = it.src || it.url ? (normalizeClusterUrl(it.src || it.url) || safeUrlForAttr(it.src || it.url)) : (it.path ? toArtifactUrl(it.path) : "");
          if (oUrl) cleanItems.push({ src: oUrl, title: String(it.title || it.alt || oUrl.split("/").pop().split("?")[0]) });
        }
      }
      if (!cleanItems.length) return null;
      return {
        kind: "gallery",
        app: app || "",
        items: cleanItems.slice(0, 16),
        title: title || "Gallery (" + cleanItems.length + ")",
        autoLoad: true,
      };
    }
    if (kind === "app-frame" || kind === "app") {
      var appUrl = raw.url ? (normalizeClusterUrl(raw.url) || (app ? "/" + encodeURIComponent(app) + "/" : "")) : (app ? "/" + encodeURIComponent(app) + "/" : "");
      if (!appUrl || !appUrl.startsWith("/") || appUrl.startsWith("//") || isUnsafeProtocol(appUrl)) return null;
      var resolvedApp = app || matchAppFromPath(appUrl) || "app";
      var meta = getAppMeta(resolvedApp);
      return {
        kind: "app-frame",
        app: resolvedApp,
        url: appUrl,
        title: title || meta.displayName,
        height: raw.height === "tall" ? "tall" : "compact",
        autoLoad: Boolean(explicitAuto),
      };
    }
    return null;
  }

  function encodeSpecAttr(spec) {
    return escapeHtml(JSON.stringify(spec));
  }

  function renderCardShellHtml(spec, bodyInnerHtml) {
    embedSeq += 1;
    var domId = "agy-emb-" + embedSeq;
    var meta = getAppMeta(spec.app);
    var openHref = spec.kind === "cad-3d"
      ? "/cad-studio/?project=" + encodeURIComponent(spec.projectId)
      : spec.kind === "video-stage"
        ? "/video-studio/stage-preview/" + encodeURIComponent(spec.projectId) + "/" + encodeURIComponent(spec.sceneId) + "/"
        : spec.kind === "video-project"
          ? "/video-studio/?project=" + encodeURIComponent(spec.projectId)
          : spec.kind === "app-frame"
            ? spec.url
            : (spec.src || "");

    var dlBtns = "";
    if (spec.kind === "cad-3d") {
      var pid = encodeURIComponent(spec.projectId);
      dlBtns =
        '<a class="agy-embed-btn" href="/cad-studio/api/projects/' + pid + '/files/model.stl?download=1" download title="Download STL">STL</a>' +
        '<a class="agy-embed-btn" href="/cad-studio/api/projects/' + pid + '/files/model.glb?download=1" download title="Download GLB">GLB</a>';
    } else if ((spec.kind === "video" || spec.kind === "audio" || spec.kind === "image" || spec.kind === "model-3d") && spec.src) {
      dlBtns = '<a class="agy-embed-btn" href="' + escapeHtml(spec.src) + '" download title="Download">Save</a>';
    }

    var openBtn = openHref
      ? '<a class="agy-embed-btn" href="' + escapeHtml(openHref) + '" target="_blank" rel="noopener noreferrer" title="Open in new tab">Open &#8599;</a>'
      : "";

    var sizeBtn = spec.kind === "app-frame"
      ? '<button type="button" class="agy-embed-btn" data-emb-action="toggle-size" title="Toggle frame height">Tall</button>'
      : "";

    var reloadBtn = (spec.kind === "cad-3d" || spec.kind === "model-3d" || spec.kind === "video-stage" || spec.kind === "app-frame")
      ? '<button type="button" class="agy-embed-btn" data-emb-action="reload" title="Reload preview">&#8635;</button>'
      : "";

    return (
      '<div class="agy-embed-card agy-embed-kind-' + escapeHtml(spec.kind) + '" id="' + domId + '" data-embed-spec="' + encodeSpecAttr(spec) + '" data-embed-key="' + escapeHtml(canonicalEmbedKey(spec)) + '">' +
        '<div class="agy-embed-head">' +
          '<div class="agy-embed-head-left">' +
            '<span class="agy-embed-badge" style="--emb-accent:' + escapeHtml(meta.color || "#38bdf8") + '">' + escapeHtml(meta.icon || "PC") + "</span>" +
            '<span class="agy-embed-title" title="' + escapeHtml(spec.title || meta.displayName) + '">' + escapeHtml(spec.title || meta.displayName) + "</span>" +
            '<span class="agy-embed-sub">' + escapeHtml(meta.displayName) + "</span>" +
          "</div>" +
          '<div class="agy-embed-actions">' +
            sizeBtn +
            reloadBtn +
            dlBtns +
            '<button type="button" class="agy-embed-btn" data-emb-action="expand" title="Expand fullscreen">Expand</button>' +
            openBtn +
          "</div>" +
        "</div>" +
        '<div class="agy-embed-body">' + (bodyInnerHtml || '<div class="agy-embed-placeholder">Loading preview&hellip;</div>') + "</div>" +
      "</div>"
    );
  }

  function renderFenceHtml(lang, rawCode, opts) {
    var cleanLang = String(lang || "").trim().toLowerCase();
    if (cleanLang !== "pocket-embed" && cleanLang !== "embed") return null;
    var options = opts || {};
    if (options.streaming && !options.closed) {
      return '<div class="agy-embed-card agy-embed-streaming"><div class="agy-embed-placeholder">Preparing interactive preview&hellip;</div></div>';
    }
    var parsed;
    try {
      parsed = JSON.parse(String(rawCode || "").trim());
    } catch {
      return null;
    }
    var list = Array.isArray(parsed) ? parsed : [parsed];
    var htmlParts = [];
    for (var i = 0; i < list.length; i += 1) {
      var spec = normalizeSpec(list[i], true);
      if (!spec) continue;
      htmlParts.push(renderCardShellHtml(spec, ""));
    }
    if (!htmlParts.length) return null;
    return '<div class="agy-embeds-strip agy-embeds-inline">' + htmlParts.join("") + "</div>";
  }

  function renderInlineMediaHtml(alt, rawUrl) {
    var label = String(alt || "").trim();
    var url = String(rawUrl || "").trim();
    if (!url || isUnsafeProtocol(url)) {
      return escapeHtml(label);
    }
    var resolved = "";
    var origPath = "";
    if (/^file:\/\//i.test(url)) {
      origPath = url.replace(/^file:\/\//i, "");
      resolved = toArtifactUrl(url);
    } else {
      resolved = normalizeClusterUrl(url) || safeUrlForAttr(url);
    }
    if (!resolved) return escapeHtml(label);

    var ext = extOf(origPath || url);
    var cat = mediaCategoryForExt(ext);
    if (cat === "model-3d") {
      var spec3d = normalizeSpec({ kind: "model-3d", src: resolved, path: origPath, title: label || undefined }, true);
      if (spec3d) return renderCardShellHtml(spec3d, "");
    }
    if (cat === "video") {
      return (
        '<div class="agy-inline-media-card">' +
          '<video class="agy-embed-video" controls playsinline preload="metadata" src="' + escapeHtml(resolved) + '"></video>' +
          (label ? '<div class="agy-inline-media-cap">' + escapeHtml(label) + "</div>" : "") +
        "</div>"
      );
    }
    if (cat === "audio") {
      return (
        '<div class="agy-inline-media-card agy-inline-audio-card">' +
          (label ? '<div class="agy-inline-media-cap">' + escapeHtml(label) + "</div>" : "") +
          '<audio class="agy-embed-audio" controls preload="metadata" src="' + escapeHtml(resolved) + '"></audio>' +
        "</div>"
      );
    }
    return (
      '<figure class="agy-inline-media-fig" data-inline-media-src="' + escapeHtml(resolved) + '">' +
        '<img src="' + escapeHtml(resolved) + '" alt="' + escapeHtml(label || "Preview image") + '" loading="lazy" data-img-title="' + escapeHtml(label || "Preview image") + '" onclick="if(typeof openAgyImageModal===\'function\') openAgyImageModal(this.src, this.getAttribute(\'data-img-title\'))" />' +
        (label ? "<figcaption>" + escapeHtml(label) + "</figcaption>" : "") +
      "</figure>"
    );
  }

  function stripFencedCode(text) {
    return String(text || "").replace(/(^|\n)[ \t]{0,3}(?:```+|~~~+)[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}(?:```+|~~~+)\s*(?=\n|$)|$)/g, "\n");
  }

  function collectExplicitKeysFromText(text) {
    var keys = new Set();
    var src = String(text || "");
    var fenceRe = /(^|\n)[ \t]{0,3}(?:```+|~~~+)[ \t]*(pocket-embed|embed)\b[^\n]*\n([\s\S]*?)\n[ \t]{0,3}(?:```+|~~~+)/gi;
    var fm;
    while ((fm = fenceRe.exec(src)) !== null) {
      try {
        var parsed = JSON.parse(fm[3].trim());
        var list = Array.isArray(parsed) ? parsed : [parsed];
        for (var i = 0; i < list.length; i += 1) {
          var s = normalizeSpec(list[i], true);
          if (s) keys.add(canonicalEmbedKey(s));
        }
      } catch {}
    }
    var imgRe = /!\[[^\]]*\]\(([^)]+)\)/g;
    var im;
    while ((im = imgRe.exec(src)) !== null) {
      var u = String(im[1] || "").trim();
      if (/^file:\/\//i.test(u)) {
        keys.add("image:" + toArtifactUrl(u));
        keys.add("video:" + toArtifactUrl(u));
        keys.add("audio:" + toArtifactUrl(u));
        keys.add("model-3d:" + toArtifactUrl(u));
      } else {
        var norm = normalizeClusterUrl(u) || safeUrlForAttr(u);
        if (norm) {
          keys.add("image:" + norm);
          keys.add("video:" + norm);
          keys.add("audio:" + norm);
          keys.add("model-3d:" + norm);
        }
      }
    }
    return keys;
  }

  function extractAutoEmbeds(message, existingKeys) {
    var seen = new Set(existingKeys || []);
    var results = [];
    var add = function (rawSpec) {
      var spec = normalizeSpec(rawSpec, false);
      if (!spec) return;
      var k = canonicalEmbedKey(spec);
      if (!k || seen.has(k)) return;
      seen.add(k);
      results.push(spec);
    };

    var rawText = String((message && message.text) || "");
    var explicitFromMsg = collectExplicitKeysFromText(rawText);
    explicitFromMsg.forEach(function (k) { seen.add(k); });

    var textNoFences = stripFencedCode(rawText);

    // 1. Inspect tool calls (cluster_cad, cluster_video)
    var tools = message && Array.isArray(message.tools) ? message.tools : [];
    for (var ti = 0; ti < tools.length; ti += 1) {
      var t = tools[ti];
      if (!t || !t.name) continue;
      var tName = String(t.name).toLowerCase();
      var tParams = String(t.params || "");
      if (tName.indexOf("cluster_cad") >= 0) {
        var cadActM = tParams.match(/"action"\s*:\s*"([^"]+)"/) || tParams.match(/action=([a-z]+)/i);
        var cadAct = cadActM ? cadActM[1].toLowerCase() : "";
        if (!cadAct || /^(?:build|create|update|get)$/.test(cadAct)) {
          var cadIdM = tParams.match(/"projectId"\s*:\s*"([^"]+)"/) || tParams.match(/projectId=([a-zA-Z0-9._-]+)/);
          if (cadIdM && cadIdM[1]) {
            add({ kind: "cad-3d", app: "cad-studio", projectId: cadIdM[1] });
          }
        }
      }
      if (tName.indexOf("cluster_video") >= 0) {
        var vidIdM = tParams.match(/"projectId"\s*:\s*"([^"]+)"/) || tParams.match(/projectId=([a-zA-Z0-9._-]+)/);
        if (vidIdM && vidIdM[1]) {
          add({ kind: "video-project", app: "video-studio", projectId: vidIdM[1] });
        }
      }
    }

    // 2. Scan HTTP(S) URLs and relative app URLs
    var urlCandidates = [];
    var httpRe = /https?:\/\/[^\s<>"')\]]+/gi;
    var hm;
    while ((hm = httpRe.exec(textNoFences)) !== null) {
      urlCandidates.push(hm[0].replace(/[.,;:!?)]+$/, ""));
    }
    var mdLinkRe = /\]\((\/[a-z0-9-]+[^)\s]*)\)/gi;
    var mlm;
    while ((mlm = mdLinkRe.exec(textNoFences)) !== null) {
      urlCandidates.push(mlm[1]);
    }
    var relAppRe = /(?:^|[\s(`"'])(\/(?:cad-studio|video-studio|vision-lab|waymark|home-hub|mqtt-profiler|knowledge-graph|game-caster|sound-caster|esp-flasher|media-caster|paper-caster|even-caster|site-pulse|riddles-diary|pocket-call|work-timeline|drone-caster|christmas-caster|remote-caster|agent-studio|game-studio|blink-breaker|chrono-spark|qa-recon|disc-caster)(?:\/[^\s<>"'`)\]]*|\?[^\s<>"'`)\]]*|#[^\s<>"'`)\]]*)?)/gi;
    var ram;
    while ((ram = relAppRe.exec(textNoFences)) !== null) {
      urlCandidates.push(ram[1].replace(/[.,;:!?)]+$/, ""));
    }

    for (var ui = 0; ui < urlCandidates.length; ui += 1) {
      var norm = normalizeClusterUrl(urlCandidates[ui]);
      if (!norm) continue;

      // CAD Studio project URLs
      var cadProjM = norm.match(/^\/cad-studio\/(?:api\/projects\/([^/?#]+)|\?[^#]*\bproject=([^&#]+)|#([a-zA-Z0-9._-]+))/i);
      if (cadProjM) {
        var cid = decodeURIComponent(cadProjM[1] || cadProjM[2] || cadProjM[3] || "");
        if (cid) {
          add({ kind: "cad-3d", app: "cad-studio", projectId: cid });
          continue;
        }
      }

      // Video Studio stage-preview
      var stageM = norm.match(/^\/video-studio\/stage-preview\/([^/?#]+)\/([^/?#]+)/i);
      if (stageM) {
        add({
          kind: "video-stage",
          app: "video-studio",
          projectId: decodeURIComponent(stageM[1]),
          sceneId: decodeURIComponent(stageM[2]),
          url: norm,
        });
        continue;
      }

      // Video Studio build artifacts & assets
      var buildMediaM = norm.match(/^\/video-studio\/api\/projects\/([^/?#]+)\/(?:builds|assets|cache)\/(.+)$/i);
      if (buildMediaM) {
        var vExt = extOf(buildMediaM[2]);
        var vCat = mediaCategoryForExt(vExt);
        if (vCat) {
          add({ kind: vCat, app: "video-studio", src: norm, title: decodeURIComponent(buildMediaM[2].split("/").pop().split("?")[0]) });
          continue;
        }
      }

      // Video Studio project URL
      var vProjM = norm.match(/^\/video-studio\/(?:\?[^#]*\bproject=([^&#]+)|#([a-zA-Z0-9._-]+))/i);
      if (vProjM) {
        var vid = decodeURIComponent(vProjM[1] || vProjM[2] || "");
        if (vid) {
          add({ kind: "video-project", app: "video-studio", projectId: vid });
          continue;
        }
      }

      // Vision Lab gallery/frame
      if (/^\/vision-lab\/api\/(?:gallery\/[^/?#]+|g2\/frame\.jpg)/i.test(norm)) {
        add({ kind: "image", app: "vision-lab", src: norm, title: "Vision Lab Image" });
        continue;
      }

      // Direct media URL on any cluster app
      var dCat = mediaCategoryForExt(extOf(norm));
      if (dCat) {
        add({ kind: dCat, app: matchAppFromPath(norm) || "", src: norm });
        continue;
      }

      // Universal Pocket Cloud App Frame (click-to-launch for auto-detected links)
      var matchedApp = matchAppFromPath(norm);
      if (matchedApp) {
        add({ kind: "app-frame", app: matchedApp, url: norm, autoLoad: false });
      }
    }

    // 3. Scan local paths (file:// or backticked absolute paths)
    var localPaths = [];
    var fileUriRe = /file:\/\/(\/[^\s<>"')\]]+)/gi;
    var fum;
    while ((fum = fileUriRe.exec(textNoFences)) !== null) {
      localPaths.push(fum[1].split("#")[0].replace(/[.,;:!?)]+$/, ""));
    }
    var btPathRe = /`((?:\/[^`\s]+|~\/\.cluster\/[^`\s]+))`/g;
    var btm;
    while ((btm = btPathRe.exec(textNoFences)) !== null) {
      localPaths.push(btm[1].split("#")[0]);
    }

    for (var li = 0; li < localPaths.length; li += 1) {
      var lp = localPaths[li];
      var cadLocalM = lp.match(/\/\.cluster\/cad-studio\/projects\/([^/]+)/);
      if (cadLocalM) {
        add({ kind: "cad-3d", app: "cad-studio", projectId: cadLocalM[1] });
        continue;
      }
      var celLocalM = lp.match(/\/\.cluster\/data\/cel-sheets\/([^/]+)/);
      if (celLocalM) {
        add({ kind: "cel-sheet", app: "cel-sheet", sheetId: celLocalM[1], path: lp });
        continue;
      }
      var lExt = extOf(lp);
      var lCat = mediaCategoryForExt(lExt);
      if (lCat) {
        var vsLocalM = lp.match(/\/\.cluster\/data\/video-studio\/projects\/([^/]+)/);
        add({
          kind: lCat,
          app: vsLocalM ? "video-studio" : "",
          path: lp,
          src: toArtifactUrl(lp),
          title: lp.split("/").pop(),
        });
      }
    }

    return results;
  }

  function renderAutoEmbedsHtml(message) {
    if (!message) return "";
    var list = extractAutoEmbeds(message);
    if (!list.length) return "";
    var visible = list.slice(0, MAX_VISIBLE_EMBEDS);
    var extra = list.slice(MAX_VISIBLE_EMBEDS);
    var html = '<div class="agy-embeds-strip">' + visible.map(function (s) { return renderCardShellHtml(s, ""); }).join("");
    if (extra.length) {
      html +=
        '<details class="agy-embeds-more">' +
          "<summary>Show " + extra.length + " more app preview" + (extra.length === 1 ? "" : "s") + "</summary>" +
          '<div class="agy-embeds-strip">' + extra.map(function (s) { return renderCardShellHtml(s, ""); }).join("") + "</div>" +
        "</details>";
    }
    html += "</div>";
    return html;
  }

  // --- WebGL 3D Context LRU Budget ---
  function touch3dLru(cardEl) {
    if (!cardEl || !cardEl.id) return;
    active3dLru = active3dLru.filter(function (id) { return id !== cardEl.id && document.getElementById(id); });
    active3dLru.push(cardEl.id);
    while (active3dLru.length > MAX_LIVE_3D_FRAMES) {
      var evictId = active3dLru.shift();
      var evictEl = document.getElementById(evictId);
      if (!evictEl) continue;
      var raw = evictEl.getAttribute("data-embed-spec");
      if (!raw) continue;
      try {
        var eSpec = JSON.parse(raw);
        var body = evictEl.querySelector(".agy-embed-body");
        if (body) mount3dPosterPrompt(evictEl, body, eSpec);
      } catch {}
    }
  }

  function mount3dPosterPrompt(cardEl, bodyEl, spec) {
    var poster = spec.kind === "cad-3d"
      ? "/cad-studio/api/projects/" + encodeURIComponent(spec.projectId) + "/files/preview.png"
      : "";
    bodyEl.innerHTML =
      '<div class="agy-embed-poster-wrap">' +
        (poster ? '<img class="agy-embed-poster" src="' + escapeHtml(poster) + '" alt="' + escapeHtml(spec.title || "3D preview") + '" onerror="this.style.display=\'none\'" />' : "") +
        '<button type="button" class="agy-embed-launch-btn" data-emb-action="load-3d">Load Interactive 3D</button>' +
      "</div>";
    var btn = bodyEl.querySelector("[data-emb-action='load-3d']");
    if (btn) {
      btn.addEventListener("click", function () { mount3dViewer(cardEl, bodyEl, spec); });
    }
  }

  function build3dViewerUrl(spec) {
    if (spec.kind === "cad-3d") {
      var q = "project=" + encodeURIComponent(spec.projectId);
      if (spec.part) q += "&part=" + encodeURIComponent(spec.part);
      if (spec.spin) q += "&spin=1";
      return "/agent-ui/agy-3d-viewer.html?" + q;
    }
    var mq = "src=" + encodeURIComponent(spec.src) + "&format=" + encodeURIComponent(spec.format || "glb") + "&title=" + encodeURIComponent(spec.title || "3D Model");
    if (spec.spin) mq += "&spin=1";
    return "/agent-ui/agy-3d-viewer.html?" + mq;
  }

  function mount3dViewer(cardEl, bodyEl, spec) {
    var viewerUrl = build3dViewerUrl(spec);
    bodyEl.innerHTML =
      '<iframe class="agy-embed-frame agy-embed-frame-3d" src="' + escapeHtml(viewerUrl) + '" title="' + escapeHtml(spec.title || "3D Viewer") + '" loading="lazy" allow="fullscreen"></iframe>';
    touch3dLru(cardEl);
  }

  function mountVideoStage(bodyEl, spec) {
    var portraitCls = spec.format === "9:16" ? " is-portrait" : "";
    bodyEl.innerHTML =
      '<iframe class="agy-embed-frame agy-embed-frame-stage' + portraitCls + '" src="' + escapeHtml(spec.url) + '" title="' + escapeHtml(spec.title || "Video Stage") + '" loading="lazy" allow="autoplay; fullscreen"></iframe>';
    if (spec.projectId && !spec._metaChecked) {
      spec._metaChecked = true;
      fetch("/video-studio/api/projects/" + encodeURIComponent(spec.projectId), { cache: "no-store" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          var proj = data && (data.project || data);
          var fmt = proj && ((proj.storyboard && proj.storyboard.format) || proj.format);
          var iframe = bodyEl.querySelector("iframe");
          if (iframe && fmt === "9:16") iframe.classList.add("is-portrait");
        })
        .catch(function () {});
    }
  }

  function mountVideoProject(cardEl, bodyEl, spec) {
    bodyEl.innerHTML = '<div class="agy-embed-placeholder">Loading Video Studio project&hellip;</div>';
    var pid = encodeURIComponent(spec.projectId);
    Promise.all([
      fetch("/video-studio/api/projects/" + pid, { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }),
      fetch("/video-studio/api/projects/" + pid + "/assets?recursive=1", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
    ]).then(function (resArr) {
      var data = resArr[0];
      var assetsData = resArr[1];
      if (!data) {
        bodyEl.innerHTML = '<div class="agy-embed-placeholder">Video Studio project unavailable.</div>';
        return;
      }
      var proj = data.project || data;
      var sb = proj.storyboard || {};
      var scenes = Array.isArray(sb.scenes) ? sb.scenes : (Array.isArray(proj.scenes) ? proj.scenes : []);
      var fmt = sb.format || proj.format || "16:9";
      var builds = Array.isArray(proj.builds) ? proj.builds : [];
      var latest = proj.latestBuild || (builds.length ? builds[builds.length - 1] : null);
      var latestVideoUrl = "";
      if (latest && (latest.videoUrl || latest.outputFile || latest.revision)) {
        latestVideoUrl = latest.videoUrl ||
          ("/video-studio/api/projects/" + pid + "/builds/" + encodeURIComponent(latest.revision || latest.id) + "/" + encodeURIComponent(latest.outputFile || "video.mp4"));
      }
      var assets = (assetsData && Array.isArray(assetsData.assets)) ? assetsData.assets : [];

      var titleEl = cardEl.querySelector(".agy-embed-title");
      if (titleEl && (proj.title || proj.name)) titleEl.textContent = proj.title || proj.name;

      var defaultTab = latestVideoUrl ? "render" : (scenes.length ? "scenes" : "assets");
      var tabsHtml =
        '<div class="agy-vs-tabs">' +
          '<button type="button" class="agy-vs-tab' + (defaultTab === "render" ? " active" : "") + '" data-vs-tab="render">Latest Render</button>' +
          '<button type="button" class="agy-vs-tab' + (defaultTab === "scenes" ? " active" : "") + '" data-vs-tab="scenes">Live Scenes (' + scenes.length + ")</button>" +
          '<button type="button" class="agy-vs-tab' + (defaultTab === "assets" ? " active" : "") + '" data-vs-tab="assets">Assets &amp; Rigs (' + assets.length + ")</button>" +
        "</div>" +
        '<div class="agy-vs-panel"></div>';
      bodyEl.innerHTML = tabsHtml;
      var panel = bodyEl.querySelector(".agy-vs-panel");

      var renderTab = function (tab) {
        if (tab === "render") {
          panel.innerHTML = latestVideoUrl
            ? '<video class="agy-embed-video" controls playsinline preload="metadata" src="' + escapeHtml(latestVideoUrl) + '"></video>'
            : '<div class="agy-embed-placeholder">No final MP4 rendered yet. Switch to <strong>Live Scenes</strong> to preview animations!</div>';
        } else if (tab === "scenes") {
          if (!scenes.length) {
            panel.innerHTML = '<div class="agy-embed-placeholder">No storyboard scenes found yet.</div>';
            return;
          }
          var sceneBtns = scenes.slice(0, 20).map(function (sc, idx) {
            var sid = sc.id || ("scene-" + idx);
            var sLabel = sc.title || sc.label || sid;
            return '<button type="button" class="agy-vs-scene-pill' + (idx === 0 ? " active" : "") + '" data-scene-id="' + escapeHtml(sid) + '">' + escapeHtml(sLabel) + "</button>";
          }).join("");
          var firstId = scenes[0].id || "scene-0";
          var firstUrl = "/video-studio/stage-preview/" + pid + "/" + encodeURIComponent(firstId) + "/?autoplay=1&loop=1";
          panel.innerHTML =
            '<div class="agy-vs-scenes">' + sceneBtns + "</div>" +
            '<iframe class="agy-embed-frame agy-embed-frame-stage' + (fmt === "9:16" ? " is-portrait" : "") + '" src="' + escapeHtml(firstUrl) + '" title="Scene preview" loading="lazy" allow="autoplay; fullscreen"></iframe>';
          var pills = panel.querySelectorAll(".agy-vs-scene-pill");
          for (var pi = 0; pi < pills.length; pi += 1) {
            pills[pi].addEventListener("click", function () {
              var chosen = this.getAttribute("data-scene-id");
              for (var k = 0; k < pills.length; k += 1) pills[k].classList.remove("active");
              this.classList.add("active");
              var ifr = panel.querySelector("iframe");
              if (ifr) ifr.src = "/video-studio/stage-preview/" + pid + "/" + encodeURIComponent(chosen) + "/?autoplay=1&loop=1";
            });
          }
        } else {
          if (!assets.length) {
            panel.innerHTML = '<div class="agy-embed-placeholder">No assets found in this project.</div>';
            return;
          }
          var gridItems = assets.slice(0, 24).map(function (a) {
            var rel = typeof a === "string" ? a : (a.path || a.relPath || a.name || "");
            if (!rel) return "";
            var aUrl = "/video-studio/api/projects/" + pid + "/assets/" + rel.split("/").map(encodeURIComponent).join("/");
            var e = extOf(rel);
            var c = mediaCategoryForExt(e);
            var shortName = rel.split("/").pop();
            if (c === "image") {
              return '<button type="button" class="agy-vs-thumb" data-img-src="' + escapeHtml(aUrl) + '" data-img-title="' + escapeHtml(shortName) + '"><img src="' + escapeHtml(aUrl) + '" alt="' + escapeHtml(shortName) + '" loading="lazy" /><span>' + escapeHtml(shortName) + "</span></button>";
            }
            if (c === "video") {
              return '<div class="agy-vs-thumb agy-vs-thumb-media"><video controls playsinline preload="metadata" src="' + escapeHtml(aUrl) + '"></video><span>' + escapeHtml(shortName) + "</span></div>";
            }
            if (c === "audio") {
              return '<div class="agy-vs-thumb agy-vs-thumb-media"><audio controls preload="metadata" src="' + escapeHtml(aUrl) + '"></audio><span>' + escapeHtml(shortName) + "</span></div>";
            }
            return '<a class="agy-vs-thumb agy-vs-thumb-file" href="' + escapeHtml(aUrl) + '" target="_blank" rel="noopener noreferrer"><span>' + escapeHtml(shortName) + "</span></a>";
          }).join("");
          panel.innerHTML = '<div class="agy-vs-grid">' + gridItems + "</div>";
          var imgBtns = panel.querySelectorAll("[data-img-src]");
          for (var ib = 0; ib < imgBtns.length; ib += 1) {
            imgBtns[ib].addEventListener("click", function () {
              if (typeof root.openAgyImageModal === "function") {
                root.openAgyImageModal(this.getAttribute("data-img-src"), this.getAttribute("data-img-title"));
              }
            });
          }
        }
      };

      var tabBtns = bodyEl.querySelectorAll(".agy-vs-tab");
      for (var tb = 0; tb < tabBtns.length; tb += 1) {
        tabBtns[tb].addEventListener("click", function () {
          var nextTab = this.getAttribute("data-vs-tab");
          for (var m = 0; m < tabBtns.length; m += 1) tabBtns[m].classList.remove("active");
          this.classList.add("active");
          renderTab(nextTab);
        });
      }
      renderTab(defaultTab);
    }).catch(function () {
      bodyEl.innerHTML = '<div class="agy-embed-placeholder">Could not reach Video Studio.</div>';
    });
  }

  function stopCelTimer(id) {
    if (celTimers.has(id)) {
      clearInterval(celTimers.get(id));
      celTimers.delete(id);
    }
  }

  function mountCelSheet(cardEl, bodyEl, spec) {
    bodyEl.innerHTML = '<div class="agy-embed-placeholder">Loading Cel Sheet&hellip;</div>';
    var basePath = spec.path
      ? spec.path.replace(/\/[^/]+$/, "")
      : "";
    var tryDiscover = function () {
      return fetch("/api/agy/app-outputs", { cache: "no-store" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          var sheets = d && Array.isArray(d.celSheets) ? d.celSheets : [];
          return sheets.find(function (s) { return s.id === spec.sheetId; }) || null;
        })
        .catch(function () { return null; });
    };

    tryDiscover().then(function (sheetInfo) {
      var dir = (sheetInfo && sheetInfo.dir) || basePath;
      var previewUrl = sheetInfo && sheetInfo.previewPath ? toArtifactUrl(sheetInfo.previewPath) : "";
      var sheetPngUrl = sheetInfo && sheetInfo.sheetPath ? toArtifactUrl(sheetInfo.sheetPath) : "";
      var metaJsonUrl = sheetInfo && sheetInfo.metaPath ? toArtifactUrl(sheetInfo.metaPath) : "";
      var qaUrl = sheetInfo && sheetInfo.qaPath ? toArtifactUrl(sheetInfo.qaPath) : "";
      var seedUrl = sheetInfo && sheetInfo.seedPath ? toArtifactUrl(sheetInfo.seedPath) : "";
      if (!previewUrl && dir) previewUrl = toArtifactUrl(dir + "/" + spec.sheetId + "-cel12-preview.webp");
      if (!sheetPngUrl && dir) sheetPngUrl = toArtifactUrl(dir + "/" + spec.sheetId + "-cel12.png");
      if (!metaJsonUrl && dir) metaJsonUrl = toArtifactUrl(dir + "/" + spec.sheetId + "-cel12.json");
      if (!qaUrl && dir) qaUrl = toArtifactUrl(dir + "/" + spec.sheetId + "-cel12-qa.png");
      if (!seedUrl && dir) seedUrl = toArtifactUrl(dir + "/seed.png");

      if (sheetInfo && sheetInfo.title) {
        var titleEl = cardEl.querySelector(".agy-embed-title");
        if (titleEl) titleEl.textContent = sheetInfo.title;
      }

      bodyEl.innerHTML =
        '<div class="agy-vs-tabs">' +
          '<button type="button" class="agy-vs-tab active" data-cel-tab="anim">Animation</button>' +
          (qaUrl ? '<button type="button" class="agy-vs-tab" data-cel-tab="qa">QA Sheet</button>' : "") +
          (seedUrl ? '<button type="button" class="agy-vs-tab" data-cel-tab="seed">Seed</button>' : "") +
        "</div>" +
        '<div class="agy-cel-stage agy-cel-checker"></div>' +
        '<div class="agy-cel-controls">' +
          '<button type="button" class="agy-embed-btn" data-cel-act="play">Pause</button>' +
          '<button type="button" class="agy-embed-btn" data-cel-act="step">Step</button>' +
          '<select class="agy-cel-fps" aria-label="Animation FPS">' +
            '<option value="6">6 fps</option>' +
            '<option value="12" selected>12 fps</option>' +
            '<option value="24">24 fps</option>' +
          "</select>" +
          '<button type="button" class="agy-embed-btn active" data-cel-act="checker">Checker</button>' +
        "</div>";

      var stageEl = bodyEl.querySelector(".agy-cel-stage");
      var controlsEl = bodyEl.querySelector(".agy-cel-controls");
      var playBtn = bodyEl.querySelector("[data-cel-act='play']");
      var stepBtn = bodyEl.querySelector("[data-cel-act='step']");
      var fpsSel = bodyEl.querySelector(".agy-cel-fps");
      var checkerBtn = bodyEl.querySelector("[data-cel-act='checker']");
      var currentTab = "anim";
      var playing = true;
      var fps = spec.fps || 12;
      if (fpsSel) fpsSel.value = String(fps === 6 || fps === 24 ? fps : 12);
      var frameIdx = 0;
      var frames = [];
      var spriteImg = null;
      var canvasEl = null;

      var drawFrame = function () {
        if (!canvasEl || !spriteImg || !frames.length) return;
        var fr = frames[frameIdx % frames.length];
        var ctx = canvasEl.getContext("2d");
        if (!ctx) return;
        var fw = fr.w || fr.width || 128;
        var fh = fr.h || fr.height || 128;
        if (canvasEl.width !== fw || canvasEl.height !== fh) {
          canvasEl.width = fw;
          canvasEl.height = fh;
        }
        ctx.clearRect(0, 0, fw, fh);
        ctx.drawImage(spriteImg, fr.x || 0, fr.y || 0, fw, fh, 0, 0, fw, fh);
      };

      var restartLoop = function () {
        stopCelTimer(cardEl.id);
        if (!playing || currentTab !== "anim" || !frames.length) return;
        var id = setInterval(function () {
          if (!document.getElementById(cardEl.id)) {
            stopCelTimer(cardEl.id);
            return;
          }
          frameIdx = (frameIdx + 1) % frames.length;
          drawFrame();
        }, Math.max(24, Math.round(1000 / fps)));
        celTimers.set(cardEl.id, id);
      };

      var showTab = function (tab) {
        currentTab = tab;
        stopCelTimer(cardEl.id);
        if (controlsEl) controlsEl.style.display = tab === "anim" && frames.length ? "flex" : "none";
        if (tab === "qa") {
          stageEl.innerHTML = '<img class="agy-cel-img" src="' + escapeHtml(qaUrl) + '" alt="Cel QA Sheet" onclick="if(typeof openAgyImageModal===\'function\') openAgyImageModal(this.src, \'Cel QA Sheet\')" />';
        } else if (tab === "seed") {
          stageEl.innerHTML = '<img class="agy-cel-img" src="' + escapeHtml(seedUrl) + '" alt="Seed image" onclick="if(typeof openAgyImageModal===\'function\') openAgyImageModal(this.src, \'Seed image\')" />';
        } else {
          if (frames.length && spriteImg) {
            stageEl.innerHTML = "";
            canvasEl = document.createElement("canvas");
            canvasEl.className = "agy-cel-canvas";
            stageEl.appendChild(canvasEl);
            drawFrame();
            restartLoop();
          } else if (previewUrl) {
            stageEl.innerHTML = '<img class="agy-cel-img" src="' + escapeHtml(previewUrl) + '" alt="' + escapeHtml(spec.title || spec.sheetId) + '" />';
          } else {
            stageEl.innerHTML = '<img class="agy-cel-img" src="' + escapeHtml(sheetPngUrl) + '" alt="' + escapeHtml(spec.title || spec.sheetId) + '" />';
          }
        }
      };

      var tabs = bodyEl.querySelectorAll("[data-cel-tab]");
      for (var t = 0; t < tabs.length; t += 1) {
        tabs[t].addEventListener("click", function () {
          for (var k = 0; k < tabs.length; k += 1) tabs[k].classList.remove("active");
          this.classList.add("active");
          showTab(this.getAttribute("data-cel-tab"));
        });
      }
      if (playBtn) {
        playBtn.addEventListener("click", function () {
          playing = !playing;
          playBtn.textContent = playing ? "Pause" : "Play";
          restartLoop();
        });
      }
      if (stepBtn) {
        stepBtn.addEventListener("click", function () {
          playing = false;
          if (playBtn) playBtn.textContent = "Play";
          stopCelTimer(cardEl.id);
          if (frames.length) {
            frameIdx = (frameIdx + 1) % frames.length;
            drawFrame();
          }
        });
      }
      if (fpsSel) {
        fpsSel.addEventListener("change", function () {
          fps = Number(fpsSel.value) || 12;
          restartLoop();
        });
      }
      if (checkerBtn) {
        checkerBtn.addEventListener("click", function () {
          stageEl.classList.toggle("agy-cel-checker");
          checkerBtn.classList.toggle("active");
        });
      }

      showTab("anim");

      // Attempt to upgrade to interactive canvas sprite-sheet player using *-cel12.json
      if (metaJsonUrl && sheetPngUrl) {
        fetch(metaJsonUrl, { cache: "no-store" })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (meta) {
            if (!meta || !Array.isArray(meta.frames) || !meta.frames.length) return;
            var img = new Image();
            img.onload = function () {
              spriteImg = img;
              frames = meta.frames;
              if (currentTab === "anim") showTab("anim");
            };
            img.src = sheetPngUrl;
          })
          .catch(function () {});
      }
    });
  }

  function mountAppFrame(cardEl, bodyEl, spec, forceLoad) {
    var meta = getAppMeta(spec.app);
    if (!forceLoad && !spec.autoLoad) {
      bodyEl.innerHTML =
        '<div class="agy-app-launcher">' +
          '<div class="agy-app-launcher-info">' +
            '<span class="agy-embed-badge" style="--emb-accent:' + escapeHtml(meta.color) + '">' + escapeHtml(meta.icon) + "</span>" +
            '<div><div class="agy-app-launcher-name">' + escapeHtml(meta.displayName) + '</div><div class="agy-app-launcher-url">' + escapeHtml(spec.url) + "</div></div>" +
          "</div>" +
          '<button type="button" class="agy-embed-launch-btn" data-emb-action="load-app">Load Live View</button>' +
        "</div>";
      var lBtn = bodyEl.querySelector("[data-emb-action='load-app']");
      if (lBtn) {
        lBtn.addEventListener("click", function () { mountAppFrame(cardEl, bodyEl, spec, true); });
      }
      return;
    }
    var tallCls = cardEl.classList.contains("is-tall") || spec.height === "tall" ? " is-tall" : "";
    bodyEl.innerHTML =
      '<iframe class="agy-embed-frame agy-embed-frame-app' + tallCls + '" src="' + escapeHtml(spec.url) + '" title="' + escapeHtml(spec.title || meta.displayName) + '" loading="lazy" allow="clipboard-read; clipboard-write; fullscreen"></iframe>';
  }

  function mountEmbedBody(cardEl, spec, forceLoad) {
    var bodyEl = cardEl.querySelector(".agy-embed-body");
    if (!bodyEl) return;
    if (spec.kind === "cad-3d" || spec.kind === "model-3d") {
      mount3dViewer(cardEl, bodyEl, spec);
    } else if (spec.kind === "video-stage") {
      mountVideoStage(bodyEl, spec);
    } else if (spec.kind === "video-project") {
      mountVideoProject(cardEl, bodyEl, spec);
    } else if (spec.kind === "cel-sheet") {
      mountCelSheet(cardEl, bodyEl, spec);
    } else if (spec.kind === "video") {
      bodyEl.innerHTML = '<video class="agy-embed-video" controls playsinline preload="metadata" src="' + escapeHtml(spec.src) + '"></video>';
    } else if (spec.kind === "audio") {
      bodyEl.innerHTML = '<audio class="agy-embed-audio" controls preload="metadata" src="' + escapeHtml(spec.src) + '"></audio>';
    } else if (spec.kind === "image") {
      bodyEl.innerHTML =
        '<div class="agy-embed-img-wrap agy-cel-checker">' +
          '<img class="agy-embed-img" src="' + escapeHtml(spec.src) + '" alt="' + escapeHtml(spec.title || "Image") + '" loading="lazy" onclick="if(typeof openAgyImageModal===\'function\') openAgyImageModal(this.src, \'' + escapeHtml(spec.title || "Image").replace(/'/g, "&#39;") + '\')" />' +
        "</div>";
    } else if (spec.kind === "gallery") {
      bodyEl.innerHTML =
        '<div class="agy-vs-grid">' +
          (spec.items || []).map(function (it) {
            return '<button type="button" class="agy-vs-thumb" data-img-src="' + escapeHtml(it.src) + '" data-img-title="' + escapeHtml(it.title || "Image") + '"><img src="' + escapeHtml(it.src) + '" alt="' + escapeHtml(it.title || "Image") + '" loading="lazy" /><span>' + escapeHtml(it.title || "Image") + "</span></button>";
          }).join("") +
        "</div>";
      var gBtns = bodyEl.querySelectorAll("[data-img-src]");
      for (var i = 0; i < gBtns.length; i += 1) {
        gBtns[i].addEventListener("click", function () {
          if (typeof root.openAgyImageModal === "function") {
            root.openAgyImageModal(this.getAttribute("data-img-src"), this.getAttribute("data-img-title"));
          }
        });
      }
    } else if (spec.kind === "app-frame") {
      mountAppFrame(cardEl, bodyEl, spec, forceLoad);
    }
  }

  function bindCardActions(cardEl, spec) {
    var btns = cardEl.querySelectorAll("[data-emb-action]");
    for (var i = 0; i < btns.length; i += 1) {
      btns[i].addEventListener("click", function () {
        var act = this.getAttribute("data-emb-action");
        if (act === "expand") {
          openExpandModal(spec);
        } else if (act === "reload") {
          mountEmbedBody(cardEl, spec, true);
        } else if (act === "toggle-size") {
          var isTall = cardEl.classList.toggle("is-tall");
          var ifr = cardEl.querySelector(".agy-embed-frame-app");
          if (ifr) ifr.classList.toggle("is-tall", isTall);
          this.textContent = isTall ? "Compact" : "Tall";
        }
      });
    }
  }

  function ensureObserver() {
    if (embedObserver || typeof IntersectionObserver === "undefined") return embedObserver;
    embedObserver = new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i += 1) {
        var entry = entries[i];
        if (!entry.isIntersecting) continue;
        var cardEl = entry.target;
        embedObserver.unobserve(cardEl);
        if (cardEl.getAttribute("data-mounted") === "1") continue;
        cardEl.setAttribute("data-mounted", "1");
        try {
          var spec = JSON.parse(cardEl.getAttribute("data-embed-spec") || "{}");
          mountEmbedBody(cardEl, spec, false);
        } catch {}
      }
    }, { rootMargin: "240px 0px" });
    return embedObserver;
  }

  function hydrateContainer(containerEl) {
    if (!containerEl || typeof containerEl.querySelectorAll !== "function") return;
    var cards = containerEl.querySelectorAll(".agy-embed-card[data-embed-spec]:not([data-hydrated='1'])");
    var obs = ensureObserver();
    for (var i = 0; i < cards.length; i += 1) {
      var cardEl = cards[i];
      cardEl.setAttribute("data-hydrated", "1");
      var spec;
      try {
        spec = JSON.parse(cardEl.getAttribute("data-embed-spec") || "{}");
      } catch {
        continue;
      }
      bindCardActions(cardEl, spec);
      if (spec.kind === "app-frame" && !spec.autoLoad) {
        cardEl.setAttribute("data-mounted", "1");
        mountEmbedBody(cardEl, spec, false);
      } else if (obs) {
        obs.observe(cardEl);
      } else {
        cardEl.setAttribute("data-mounted", "1");
        mountEmbedBody(cardEl, spec, false);
      }
    }
  }

  // --- Fullscreen Expand Modal ---
  function openExpandModal(spec) {
    var modal = document.getElementById("agyEmbedModal");
    var body = document.getElementById("agyEmbedModalBody");
    var titleEl = document.getElementById("agyEmbedModalTitle");
    var openLink = document.getElementById("agyEmbedModalOpenLink");
    if (!modal || !body) return;
    var meta = getAppMeta(spec.app);
    if (titleEl) titleEl.textContent = (spec.title || meta.displayName) + " — " + meta.displayName;
    var openHref = spec.kind === "cad-3d"
      ? "/cad-studio/?project=" + encodeURIComponent(spec.projectId)
      : spec.kind === "video-stage"
        ? "/video-studio/stage-preview/" + encodeURIComponent(spec.projectId) + "/" + encodeURIComponent(spec.sceneId) + "/"
        : spec.kind === "video-project"
          ? "/video-studio/?project=" + encodeURIComponent(spec.projectId)
          : spec.kind === "app-frame"
            ? spec.url
            : (spec.src || "");
    if (openLink) {
      if (openHref) {
        openLink.href = openHref;
        openLink.hidden = false;
      } else {
        openLink.hidden = true;
      }
    }
    var modalSpec = Object.assign({}, spec, { autoLoad: true });
    var wrap = document.createElement("div");
    wrap.className = "agy-embed-modal-inner";
    wrap.id = "agy-modal-emb-" + (++embedSeq);
    wrap.setAttribute("data-embed-spec", JSON.stringify(modalSpec));
    var innerBody = document.createElement("div");
    innerBody.className = "agy-embed-body agy-embed-modal-stage";
    wrap.appendChild(innerBody);
    body.innerHTML = "";
    body.appendChild(wrap);
    modal.style.display = "flex";
    mountEmbedBody(wrap, modalSpec, true);
  }

  function closeExpandModal() {
    var modal = document.getElementById("agyEmbedModal");
    var body = document.getElementById("agyEmbedModalBody");
    if (body) {
      var celWrap = body.querySelector("[id^='agy-modal-emb-']");
      if (celWrap) stopCelTimer(celWrap.id);
      body.innerHTML = "";
    }
    if (modal) modal.style.display = "none";
  }

  // --- Composer App Outputs Picker Modal ---
  function insertPromptRef(refText) {
    var inp = document.getElementById("agyPromptInput");
    if (!inp) return;
    var cur = inp.value || "";
    var sep = cur && !/\s$/.test(cur) ? "\n" : "";
    inp.value = cur + sep + refText;
    if (typeof root.agyUi === "object" && root.agyUi) root.agyUi.promptDraft = inp.value;
    if (typeof root.autoResizeAgyInput === "function") root.autoResizeAgyInput(inp);
    if (typeof root.updateAgyComposerActionOnly === "function") root.updateAgyComposerActionOnly();
    closeAppOutputPicker();
    inp.focus();
  }

  function renderPickerContent() {
    var body = document.getElementById("agyAppPickerBody");
    if (!body) return;
    var tab = pickerState.tab;
    var d = pickerState.data || {};
    var tabsHtml =
      '<div class="agy-picker-tabs">' +
        [
          ["cad-studio", "CAD Studio"],
          ["video-studio", "Video Studio"],
          ["cel-sheets", "Cel Sheets"],
          ["vision-lab", "Vision Lab"],
          ["all-apps", "All Apps"],
        ].map(function (t) {
          return '<button type="button" class="agy-vs-tab' + (tab === t[0] ? " active" : "") + '" data-picker-tab="' + t[0] + '">' + escapeHtml(t[1]) + "</button>";
        }).join("") +
      "</div>";

    var itemsHtml = "";
    if (pickerState.loading && tab !== "all-apps") {
      itemsHtml = '<div class="agy-embed-placeholder">Loading app outputs&hellip;</div>';
    } else if (tab === "cad-studio") {
      var cads = Array.isArray(d.cadProjects) ? d.cadProjects : [];
      itemsHtml = cads.length
        ? '<div class="agy-picker-grid">' + cads.map(function (cp) {
            var ref = "/cad-studio/?project=" + encodeURIComponent(cp.id);
            var spec = { kind: "cad-3d", app: "cad-studio", projectId: cp.id, title: cp.title || cp.id, autoLoad: true };
            var dims = cp.bbox ? (Math.round(cp.bbox.x) + "×" + Math.round(cp.bbox.y) + "×" + Math.round(cp.bbox.z) + " mm") : (cp.hasBuild ? "Built" : "Draft");
            return '<div class="agy-picker-item">' +
              '<div class="agy-picker-item-thumb">' +
                (cp.previewUrl ? '<img src="' + escapeHtml(cp.previewUrl) + '" alt="' + escapeHtml(cp.title) + '" loading="lazy" />' : '<span class="agy-embed-badge">3D</span>') +
              "</div>" +
              '<div class="agy-picker-item-info">' +
                '<div class="agy-picker-item-title">' + escapeHtml(cp.title || cp.id) + "</div>" +
                '<div class="agy-picker-item-sub">' + escapeHtml(dims) + "</div>" +
              "</div>" +
              '<div class="agy-picker-item-btns">' +
                '<button type="button" class="agy-embed-btn" data-pk-preview="' + encodeSpecAttr(spec) + '">Preview</button>' +
                '<button type="button" class="agy-embed-btn" data-pk-ref="' + escapeHtml(ref) + '">Reference</button>' +
              "</div>" +
            "</div>";
          }).join("") + "</div>"
        : '<div class="agy-embed-placeholder">No CAD Studio projects found on this host.</div>';
    } else if (tab === "video-studio") {
      var vids = Array.isArray(d.videoProjects) ? d.videoProjects : [];
      itemsHtml = vids.length
        ? '<div class="agy-picker-grid">' + vids.map(function (vp) {
            var ref = "/video-studio/?project=" + encodeURIComponent(vp.id);
            var spec = { kind: "video-project", app: "video-studio", projectId: vp.id, title: vp.title || vp.id, autoLoad: true };
            return '<div class="agy-picker-item">' +
              '<div class="agy-picker-item-thumb"><span class="agy-embed-badge" style="--emb-accent:#ef4444">VS</span></div>' +
              '<div class="agy-picker-item-info">' +
                '<div class="agy-picker-item-title">' + escapeHtml(vp.title || vp.id) + "</div>" +
                '<div class="agy-picker-item-sub">' + escapeHtml((vp.format || "16:9") + (vp.hasBuild ? " · Rendered" : " · Draft")) + "</div>" +
              "</div>" +
              '<div class="agy-picker-item-btns">' +
                '<button type="button" class="agy-embed-btn" data-pk-preview="' + encodeSpecAttr(spec) + '">Preview</button>' +
                '<button type="button" class="agy-embed-btn" data-pk-ref="' + escapeHtml(ref) + '">Reference</button>' +
              "</div>" +
            "</div>";
          }).join("") + "</div>"
        : '<div class="agy-embed-placeholder">No Video Studio projects found on this host.</div>';
    } else if (tab === "cel-sheets") {
      var cels = Array.isArray(d.celSheets) ? d.celSheets : [];
      itemsHtml = cels.length
        ? '<div class="agy-picker-grid">' + cels.map(function (cs) {
            var thumb = cs.previewPath ? toArtifactUrl(cs.previewPath) : (cs.seedPath ? toArtifactUrl(cs.seedPath) : "");
            var ref = "file://" + (cs.previewPath || cs.sheetPath || cs.dir || "");
            var spec = { kind: "cel-sheet", app: "cel-sheet", sheetId: cs.id, path: cs.dir || "", title: cs.title || cs.id, fps: cs.fps || 12, autoLoad: true };
            return '<div class="agy-picker-item">' +
              '<div class="agy-picker-item-thumb agy-cel-checker">' +
                (thumb ? '<img src="' + escapeHtml(thumb) + '" alt="' + escapeHtml(cs.title) + '" loading="lazy" />' : '<span class="agy-embed-badge" style="--emb-accent:#f59e0b">CF</span>') +
              "</div>" +
              '<div class="agy-picker-item-info">' +
                '<div class="agy-picker-item-title">' + escapeHtml(cs.title || cs.id) + "</div>" +
                '<div class="agy-picker-item-sub">' + escapeHtml((cs.frameCount || 12) + " frames · " + (cs.fps || 12) + " fps") + "</div>" +
              "</div>" +
              '<div class="agy-picker-item-btns">' +
                '<button type="button" class="agy-embed-btn" data-pk-preview="' + encodeSpecAttr(spec) + '">Preview</button>' +
                '<button type="button" class="agy-embed-btn" data-pk-ref="' + escapeHtml(ref) + '">Reference</button>' +
              "</div>" +
            "</div>";
          }).join("") + "</div>"
        : '<div class="agy-embed-placeholder">No Cel Sheets found in ~/.cluster/data/cel-sheets/.</div>';
    } else if (tab === "vision-lab") {
      var vis = Array.isArray(d.visionGallery) ? d.visionGallery : [];
      itemsHtml = vis.length
        ? '<div class="agy-picker-grid">' + vis.map(function (vi) {
            var u = vi.url || ("/vision-lab/api/gallery/" + encodeURIComponent(vi.id));
            var spec = { kind: "image", app: "vision-lab", src: u, title: vi.title || vi.id, autoLoad: true };
            return '<div class="agy-picker-item">' +
              '<div class="agy-picker-item-thumb"><img src="' + escapeHtml(u) + '" alt="' + escapeHtml(vi.title || vi.id) + '" loading="lazy" /></div>' +
              '<div class="agy-picker-item-info">' +
                '<div class="agy-picker-item-title">' + escapeHtml(vi.title || vi.id) + "</div>" +
                '<div class="agy-picker-item-sub">Vision Lab</div>' +
              "</div>" +
              '<div class="agy-picker-item-btns">' +
                '<button type="button" class="agy-embed-btn" data-pk-preview="' + encodeSpecAttr(spec) + '">Preview</button>' +
                '<button type="button" class="agy-embed-btn" data-pk-ref="' + escapeHtml(u) + '">Reference</button>' +
              "</div>" +
            "</div>";
          }).join("") + "</div>"
        : '<div class="agy-embed-placeholder">No Vision Lab gallery images found.</div>';
    } else {
      var cat = getAppCatalog();
      var allApps = Array.from(cat.byName.values());
      itemsHtml = '<div class="agy-picker-grid">' + allApps.map(function (a) {
        var url = (a.routePrefix || ("/" + a.name)).replace(/\/+$/, "") + "/";
        var spec = { kind: "app-frame", app: a.name, url: url, title: a.displayName, autoLoad: true };
        return '<div class="agy-picker-item">' +
          '<div class="agy-picker-item-thumb"><span class="agy-embed-badge" style="--emb-accent:' + escapeHtml(a.color) + '">' + escapeHtml(a.icon) + "</span></div>" +
          '<div class="agy-picker-item-info">' +
            '<div class="agy-picker-item-title">' + escapeHtml(a.displayName) + "</div>" +
            '<div class="agy-picker-item-sub">' + escapeHtml(url) + (a.port ? " · :" + a.port : "") + "</div>" +
          "</div>" +
          '<div class="agy-picker-item-btns">' +
            '<button type="button" class="agy-embed-btn" data-pk-preview="' + encodeSpecAttr(spec) + '">Preview</button>' +
            '<button type="button" class="agy-embed-btn" data-pk-ref="' + escapeHtml(url) + '">Reference</button>' +
          "</div>" +
        "</div>";
      }).join("") + "</div>";
    }

    body.innerHTML = tabsHtml + (pickerState.error ? '<div class="agy-embed-placeholder">' + escapeHtml(pickerState.error) + "</div>" : "") + itemsHtml;

    var tabBtns = body.querySelectorAll("[data-picker-tab]");
    for (var i = 0; i < tabBtns.length; i += 1) {
      tabBtns[i].addEventListener("click", function () {
        pickerState.tab = this.getAttribute("data-picker-tab");
        renderPickerContent();
      });
    }
    var prevBtns = body.querySelectorAll("[data-pk-preview]");
    for (var p = 0; p < prevBtns.length; p += 1) {
      prevBtns[p].addEventListener("click", function () {
        try {
          var s = JSON.parse(this.getAttribute("data-pk-preview"));
          closeAppOutputPicker();
          openExpandModal(s);
        } catch {}
      });
    }
    var refBtns = body.querySelectorAll("[data-pk-ref]");
    for (var r = 0; r < refBtns.length; r += 1) {
      refBtns[r].addEventListener("click", function () {
        insertPromptRef(this.getAttribute("data-pk-ref"));
      });
    }
  }

  function openAppOutputPicker() {
    var modal = document.getElementById("agyAppPickerModal");
    if (!modal) return;
    modal.style.display = "flex";
    pickerState.loading = true;
    pickerState.error = "";
    renderPickerContent();
    var headers = {};
    var pTok = typeof root.resolvePersistedToken === "function" ? root.resolvePersistedToken() : Promise.resolve("");
    Promise.resolve(pTok).then(function (tok) {
      if (tok) headers["X-Cluster-Token"] = tok;
      return fetch("/api/agy/app-outputs", { credentials: "same-origin", headers: headers, cache: "no-store" });
    }).then(function (res) {
      if (!res.ok) throw new Error("Could not load app outputs (HTTP " + res.status + ")");
      return res.json();
    }).then(function (data) {
      pickerState.data = data;
      pickerState.loading = false;
      renderPickerContent();
    }).catch(function (err) {
      pickerState.loading = false;
      pickerState.error = err && err.message ? err.message : "Failed to load app outputs";
      renderPickerContent();
    });
  }

  function closeAppOutputPicker() {
    var modal = document.getElementById("agyAppPickerModal");
    if (modal) modal.style.display = "none";
  }

  root.AgyEmbeds = {
    STATIC_APPS: STATIC_APPS,
    normalizeClusterUrl: normalizeClusterUrl,
    toArtifactUrl: toArtifactUrl,
    normalizeSpec: normalizeSpec,
    canonicalEmbedKey: canonicalEmbedKey,
    renderFenceHtml: renderFenceHtml,
    renderInlineMediaHtml: renderInlineMediaHtml,
    extractAutoEmbeds: extractAutoEmbeds,
    renderAutoEmbedsHtml: renderAutoEmbedsHtml,
    hydrateContainer: hydrateContainer,
    openExpandModal: openExpandModal,
    closeExpandModal: closeExpandModal,
    openAppOutputPicker: openAppOutputPicker,
    closeAppOutputPicker: closeAppOutputPicker,
  };
})(typeof window !== "undefined" ? window : globalThis);
