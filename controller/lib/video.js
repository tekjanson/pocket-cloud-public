"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const { getNode, loadInventory } = require("./cluster");

async function resolveVideoStudioUrl() {
  const envUrl = process.env.VIDEO_STUDIO_URL && process.env.VIDEO_STUDIO_URL.trim();
  if (envUrl) return envUrl.replace(/\/+$/, "");

  const localUrl = "http://127.0.0.1:4700/video-studio";
  try {
    const res = await fetch(`${localUrl}/api/health`, { signal: AbortSignal.timeout(1200) });
    if (res.ok) return localUrl;
  } catch {}

  try {
    const inv = loadInventory();
    const nodes = (inv && inv.nodes) || [];
    const host = nodes.find((n) => (n.roles || []).includes("controller") || (n.roles || []).includes("workstation")) || getNode("workstation-1");
    const ip = (host && (host.lanIp || host.tailscaleIp)) || "127.0.0.1";
    return `http://${ip}:4700/video-studio`;
  } catch {
    return localUrl;
  }
}

async function callVideoStudio(method, relPath, body, { baseUrl = null, timeoutMs = 180000 } = {}) {
  const url = `${baseUrl || (await resolveVideoStudioUrl())}${relPath}`;
  const isBuffer = Buffer.isBuffer(body);

  // Node fetch (undici) enforces a 300s headersTimeout, so long renders (>4m) use http/https directly
  if (timeoutMs > 240000) {
    const parsed = new URL(url);
    const mod = parsed.protocol === "https:" ? https : http;
    const payload = body !== undefined ? (isBuffer ? body : Buffer.from(JSON.stringify(body), "utf8")) : null;
    return await new Promise((resolve, reject) => {
      const headers = {};
      if (payload) {
        headers["Content-Type"] = isBuffer ? "application/octet-stream" : "application/json";
        headers["Content-Length"] = String(payload.length);
      }
      const req = mod.request(parsed, { method, headers, timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const ct = String(res.headers["content-type"] || "");
          if (ct.includes("application/json")) {
            let json = {};
            try {
              json = JSON.parse(buf.toString("utf8"));
            } catch {}
            if (res.statusCode >= 400 || json.ok === false) {
              return reject(new Error(json.error || `Video Studio HTTP ${res.statusCode}`));
            }
            return resolve(json);
          }
          if (res.statusCode >= 400) {
            return reject(new Error(`Video Studio HTTP ${res.statusCode}`));
          }
          return resolve(buf);
        });
      });
      req.on("timeout", () => req.destroy(new Error(`Video Studio request timed out after ${timeoutMs}ms`)));
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  const res = await fetch(url, {
    method,
    headers:
      body !== undefined
        ? isBuffer
          ? { "Content-Type": "application/octet-stream" }
          : { "Content-Type": "application/json" }
        : undefined,
    body: body !== undefined ? (isBuffer ? body : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) {
      throw new Error(json.error || `Video Studio HTTP ${res.status}`);
    }
    return json;
  }
  if (!res.ok) {
    throw new Error(`Video Studio HTTP ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

function getFlag(args, name, fallback = "") {
  const idx = args.indexOf(name);
  if (idx >= 0 && args[idx + 1] !== undefined && !String(args[idx + 1]).startsWith("--")) {
    return String(args[idx + 1]);
  }
  return fallback;
}

function hasFlag(args, name) {
  return args.includes(name);
}

function positionalArgs(args, valueFlags = []) {
  const out = [];
  const valSet = new Set(valueFlags);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      if (valSet.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

async function handleVideoCommand(args = []) {
  const sub = String(args[0] || "list").toLowerCase();
  const rest = args.slice(1);
  const asJson = hasFlag(args, "--json");

  if (sub === "status") {
    const [health, voices, yt] = await Promise.all([
      callVideoStudio("GET", "/api/health"),
      callVideoStudio("GET", "/api/voices/health").catch((e) => ({ ok: false, error: e.message })),
      callVideoStudio("GET", "/api/youtube/status").catch((e) => ({ ok: false, error: e.message })),
    ]);
    const payload = { ok: true, studio: health, voice: voices, youtube: yt.youtube || yt };
    if (asJson) return console.log(JSON.stringify(payload, null, 2));
    console.log(`Video Studio: ${health.ok ? "ONLINE" : "DOWN"} (${health.projectCount || 0} projects)`);
    console.log(`Voice Clone GPU: ${voices.clone && voices.clone.ok ? `${voices.clone.gpuName} (${voices.clone.voiceCount} voices)` : "offline"}`);
    console.log(`YouTube OAuth: ${payload.youtube && payload.youtube.connected ? payload.youtube.channelTitle || "connected" : "not connected"}`);
    return;
  }

  if (sub === "list") {
    const data = await callVideoStudio("GET", "/api/projects");
    if (asJson) return console.log(JSON.stringify(data, null, 2));
    if (!data.projects.length) return console.log("No video projects yet.");
    for (const p of data.projects) {
      console.log(`${p.id}\t${p.format}\t${p.latestRevision || "-"}\t${p.durationSec || 0}s\tnotes:${p.openNotes || 0}\t${p.title}`);
    }
    return;
  }

  if (sub === "create") {
    const pos = positionalArgs(rest, ["--ramble", "--format", "--voice", "--voice-mode", "--id", "--blog-doc"]);
    const title = pos.join(" ").trim() || getFlag(rest, "--title");
    if (!title) throw new Error("Usage: clusterctl video create <topic> [--ramble \"...\"] [--format 16:9|9:16]");
    const ramble = getFlag(rest, "--ramble", "");
    const format = getFlag(rest, "--format", "16:9");
    const voiceId = getFlag(rest, "--voice", "");
    const voiceMode = getFlag(rest, "--voice-mode", voiceId ? "cloned" : "kokoro");
    const id = getFlag(rest, "--id", "");
    const blogDocId = getFlag(rest, "--blog-doc", "");
    const out = await callVideoStudio("POST", "/api/projects", {
      id: id || undefined,
      title,
      topic: title,
      ramble,
      format,
      voiceId,
      voiceMode,
      blogDocId,
    });
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    console.log(`Created project '${out.project.id}' (${out.project.format})`);
    return;
  }

  if (sub === "voices") {
    const action = String(rest[0] || "list").toLowerCase();
    if (action === "list") {
      const data = await callVideoStudio("GET", "/api/voices");
      if (asJson) return console.log(JSON.stringify(data, null, 2));
      console.log("Cloned voices:", (data.cloned || []).map((v) => `${v.id} (${v.durationSec}s)`).join(", ") || "none");
      console.log("Kokoro voices:", (data.kokoro || []).slice(0, 10).map((v) => v.id).join(", ") || "none");
      return;
    }
    if (action === "enroll") {
      const wavPath = rest[1];
      if (!wavPath || !fs.existsSync(wavPath)) throw new Error("Usage: clusterctl video voices enroll <audio-file> --name <name>");
      const name = getFlag(rest, "--name", path.basename(wavPath, path.extname(wavPath)));
      const transcript = getFlag(rest, "--transcript", "");
      const out = await callVideoStudio("POST", "/api/voices", {
        name,
        transcript,
        audioBase64: fs.readFileSync(wavPath).toString("base64"),
        ext: path.extname(wavPath) || ".wav",
      });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Enrolled voice '${out.voice.id}' (${out.voice.durationSec}s)`);
      return;
    }
    if (action === "test") {
      const voiceId = rest[1] || "am_michael";
      const text = rest.slice(2).filter((a) => !a.startsWith("--")).join(" ") || "Hello from Pocket Cloud Video Studio.";
      const outPath = getFlag(rest, "--out", "/tmp/video-voice-test.wav");
      const buf = await callVideoStudio("POST", "/api/voices/test", {
        voiceId,
        mode: hasFlag(rest, "--kokoro") ? "kokoro" : "cloned",
        text,
      });
      fs.writeFileSync(outPath, buf);
      console.log(`Saved test WAV (${buf.length} bytes) to ${outPath}`);
      return;
    }
    throw new Error(`Unknown voices subcommand '${action}'`);
  }

  if (sub === "render") {
    const projectId = positionalArgs(rest, ["--quality", "--voice-mode", "--voice", "--note"])[0];
    if (!projectId) throw new Error("Usage: clusterctl video render <projectId> [--quality draft|final]");
    const out = await callVideoStudio(
      "POST",
      `/api/projects/${encodeURIComponent(projectId)}/build`,
      {
        quality: getFlag(rest, "--quality", "draft"),
        voiceMode: getFlag(rest, "--voice-mode", "") || undefined,
        voiceId: getFlag(rest, "--voice", "") || undefined,
        note: getFlag(rest, "--note", ""),
      },
      { timeoutMs: 900000 }
    );
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    console.log(`Rendered ${projectId} ${out.build.revision} (${out.build.durationSec}s, cached: audio ${out.build.cachedAudioCount}/${out.build.sceneCount}, video ${out.build.cachedVideoCount}/${out.build.sceneCount})`);
    return;
  }

  if (sub === "feedback") {
    const projectId = positionalArgs(rest, ["--at", "--scene", "--note"])[0];
    const text = getFlag(rest, "--note");
    if (!projectId || !text) throw new Error("Usage: clusterctl video feedback <projectId> --at <sec> --note \"...\"");
    const out = await callVideoStudio("POST", `/api/projects/${encodeURIComponent(projectId)}/feedback`, {
      timestampSec: parseFloat(getFlag(rest, "--at", "0")) || 0,
      sceneId: getFlag(rest, "--scene", ""),
      text,
    });
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    console.log(`Queued note ${out.note.id} at ${out.note.timestampSec}s (${out.note.sceneId || "global"})`);
    return;
  }

  if (sub === "revise") {
    const projectId = positionalArgs(rest, ["--model"])[0];
    if (!projectId) throw new Error("Usage: clusterctl video revise <projectId>");
    const out = await callVideoStudio("POST", `/api/projects/${encodeURIComponent(projectId)}/agy/revise`, {
      model: getFlag(rest, "--model", "") || undefined,
    });
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    console.log(`Started AGY revision run ${out.runId} for '${projectId}' (${out.noteCount} notes)`);
    return;
  }

  if (sub === "youtube-status") {
    const accountId = getFlag(rest, "--account", "");
    const q = accountId ? `?accountId=${encodeURIComponent(accountId)}` : "";
    const out = await callVideoStudio("GET", `/api/youtube/status${q}`);
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    const yt = out.youtube || {};
    console.log(`Default Account: ${yt.defaultAccountId || "(none)"} | Active: ${yt.accountId || "(none)"} | Connected: ${yt.connected}`);
    for (const a of yt.accounts || []) {
      console.log(`  - ${a.id}${a.isDefault ? " [DEFAULT]" : ""}: ${a.label || a.email || a.id}${a.email ? ` <${a.email}>` : ""} (${a.connected ? "connected" : "pending OAuth"})`);
    }
    return;
  }

  if (sub === "youtube-default") {
    const accountId = positionalArgs(rest, ["--email", "--label"])[0] || "";
    const email = getFlag(rest, "--email", "");
    const label = getFlag(rest, "--label", "");
    if (!accountId && !email) {
      throw new Error("Usage: clusterctl video youtube-default <accountId> [--email EMAIL] [--label LABEL]");
    }
    const out = await callVideoStudio("POST", "/api/youtube/accounts/default", {
      accountId: accountId || undefined,
      email: email || undefined,
      label: label || undefined,
    });
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    const yt = out.youtube || {};
    console.log(`Default YouTube account set to '${yt.defaultAccountId}' (${yt.accountEmail || yt.accountLabel || "pending OAuth"})`);
    return;
  }

  if (sub === "youtube-connect") {
    const clientId = getFlag(rest, "--client-id", process.env.YOUTUBE_CLIENT_ID || "");
    const clientSecret = getFlag(rest, "--client-secret", process.env.YOUTUBE_CLIENT_SECRET || "");
    const redirectUri = getFlag(rest, "--redirect-uri", "");
    const accountId = getFlag(rest, "--account", "");
    const email = getFlag(rest, "--email", "");
    const label = getFlag(rest, "--label", "");
    const out = await callVideoStudio("POST", "/api/youtube/connect", {
      accountId: accountId || undefined,
      email: email || undefined,
      label: label || undefined,
      setDefault: !hasFlag(rest, "--no-default"),
      clientId: clientId || undefined,
      clientSecret: clientSecret || undefined,
      redirectUri: redirectUri || undefined,
    });
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    console.log(`Account: ${out.accountId || "primary"}${out.email ? ` <${out.email}>` : ""} | Source: ${out.source || "manual"} | Redirect URI: ${out.redirectUri} | Listener: ${out.listenerActive ? "active" : "manual-paste"}`);
    console.log(`Open this URL to authorize YouTube upload:\n${out.authUrl}`);
    console.log(`If authorizing from another device, paste the redirected URL into:\n./scripts/clusterctl video youtube-exchange "<callback-url>"`);
    return;
  }

  if (sub === "youtube-exchange") {
    const pos = positionalArgs(rest, ["--redirect-uri", "--account", "--email", "--label"]);
    const codeOrUrl = pos[0] || getFlag(rest, "--url", "") || getFlag(rest, "--code", "");
    if (!codeOrUrl) throw new Error("Usage: clusterctl video youtube-exchange <callback-url-or-code>");
    const out = await callVideoStudio("POST", "/api/youtube/exchange-code", {
      codeOrUrl,
      redirectUri: getFlag(rest, "--redirect-uri", "") || undefined,
      accountId: getFlag(rest, "--account", "") || undefined,
      email: getFlag(rest, "--email", "") || undefined,
      label: getFlag(rest, "--label", "") || undefined,
      setDefault: hasFlag(rest, "--no-default") ? false : undefined,
    });
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    console.log(`Connected YouTube channel (${out.accountId}): ${out.channelTitle || out.channelId || "Authorized"}`);
    return;
  }

  if (sub === "publish") {
    const projectId = positionalArgs(rest, ["--privacy", "--revision", "--account"])[0];
    if (!projectId) throw new Error("Usage: clusterctl video publish <projectId> [--privacy unlisted|private|public] [--account ID] [--allow-public] [--allow-2d] [--force]");
    const out = await callVideoStudio("POST", `/api/projects/${encodeURIComponent(projectId)}/publish/youtube`, {
      privacyStatus: getFlag(rest, "--privacy", "unlisted"),
      revision: getFlag(rest, "--revision", "") || undefined,
      accountId: getFlag(rest, "--account", "") || undefined,
      allowPublic: hasFlag(rest, "--allow-public"),
      allowLegacy2d: hasFlag(rest, "--allow-2d") || undefined,
      force: hasFlag(rest, "--force") || undefined,
    });
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    console.log(`Uploaded ${out.privacyStatus} YouTube draft (${out.accountId || "default"}): ${out.url} (Studio: ${out.studioUrl})`);
    return;
  }

  if (sub === "update-youtube") {
    const projectId = positionalArgs(rest, [
      "--video-id",
      "--title",
      "--description",
      "--tags",
      "--hashtags",
      "--blog-url",
      "--repo-url",
      "--related-video",
      "--revision",
      "--privacy",
      "--account",
    ])[0];
    if (!projectId) {
      throw new Error(
        "Usage: clusterctl video update-youtube <projectId> [--video-id ID] [--title T] [--description D] [--tags a,b] [--hashtags '#A,#B'] [--blog-url URL] [--repo-url URL] [--related-video URL] [--revision vN] [--rerender-thumbnail] [--no-thumbnail]"
      );
    }
    const splitCsv = (raw) =>
      String(raw || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const body = {
      videoId: getFlag(rest, "--video-id", "") || undefined,
      accountId: getFlag(rest, "--account", "") || undefined,
      title: hasFlag(rest, "--title") ? getFlag(rest, "--title", "") : undefined,
      description: hasFlag(rest, "--description") ? getFlag(rest, "--description", "") : undefined,
      tags: hasFlag(rest, "--tags") ? splitCsv(getFlag(rest, "--tags", "")) : undefined,
      hashtags: hasFlag(rest, "--hashtags") ? splitCsv(getFlag(rest, "--hashtags", "")) : undefined,
      blogUrl: getFlag(rest, "--blog-url", "") || undefined,
      repoUrl: getFlag(rest, "--repo-url", "") || undefined,
      relatedVideoUrl: hasFlag(rest, "--related-video") ? getFlag(rest, "--related-video", "") : undefined,
      revision: getFlag(rest, "--revision", "") || undefined,
      privacyStatus: getFlag(rest, "--privacy", "") || undefined,
      allowPublic: hasFlag(rest, "--allow-public") || undefined,
      rerenderThumbnail: hasFlag(rest, "--rerender-thumbnail") || undefined,
      uploadThumbnail: hasFlag(rest, "--no-thumbnail") ? false : undefined,
    };
    const out = await callVideoStudio("PATCH", `/api/projects/${encodeURIComponent(projectId)}/publish/youtube`, body);
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    console.log(
      `Updated YouTube video ${out.videoId}: ${out.url} (thumbnailUpdated=${Boolean(out.thumbnailUpdated)}, warnings=${(out.warnings || []).length}, Studio: ${out.studioUrl})`
    );
    return;
  }

  if (sub === "render-thumbnail") {
    const projectId = positionalArgs(rest, ["--revision"])[0];
    if (!projectId) throw new Error("Usage: clusterctl video render-thumbnail <projectId> [--revision vN]");
    const out = await callVideoStudio("POST", `/api/projects/${encodeURIComponent(projectId)}/thumbnail`, {
      revision: getFlag(rest, "--revision", "") || undefined,
    });
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    console.log(`Rendered thumbnail for ${projectId} (${out.revision}): ${out.thumbnailPath}`);
    return;
  }

  if (sub === "packaging") {
    const projectId = positionalArgs(rest, ["--revision", "--min-score"])[0];
    if (!projectId) throw new Error("Usage: clusterctl video packaging <projectId> [--revision vN] [--strict] [--min-score 80]");
    const revision = getFlag(rest, "--revision", "");
    const strict = hasFlag(args, "--strict");
    const minScore = parseFloat(getFlag(rest, "--min-score", "80")) || 80;
    const q = revision ? `?revision=${encodeURIComponent(revision)}` : "";
    const out = await callVideoStudio("GET", `/api/projects/${encodeURIComponent(projectId)}/packaging${q}`);
    const pkg = out.packaging || {};
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(
        `YouTube Packaging (${projectId} ${out.revision || "preflight"}): ${pkg.passed ? "PASS" : "FAIL"} score=${pkg.score}/100 fails=${pkg.failCount} warns=${pkg.warnCount}`
      );
      for (const c of pkg.checks || []) {
        console.log(`  [${String(c.severity).toUpperCase()}][${c.category}] (${c.scope}) ${c.message}`);
      }
    }
    if (strict && (!pkg.passed || pkg.score < minScore)) {
      const err = new Error(`YouTube packaging audit failed strict threshold (${pkg.score}/${minScore}, fails=${pkg.failCount})`);
      err.exitCode = 1;
      throw err;
    }
    return;
  }

  if (sub === "truth") {
    const projectId = positionalArgs(rest, ["--min-score"])[0];
    if (!projectId) throw new Error("Usage: clusterctl video truth <projectId> [--strict] [--min-score 80]");
    const strict = hasFlag(args, "--strict");
    const minScore = parseFloat(getFlag(rest, "--min-score", "80")) || 80;
    const out = await callVideoStudio("GET", `/api/projects/${encodeURIComponent(projectId)}/truth`);
    const tr = out.truth || {};
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(
        `Truth Engine (${projectId}): ${tr.passed ? "PASS" : "FAIL"} score=${tr.score}/100 fails=${tr.failCount} warns=${tr.warnCount} fingerprint=${tr.scriptFingerprint || "-"}`
      );
      if (Array.isArray(tr.factualSceneIds) && tr.factualSceneIds.length) {
        console.log(`  Factual scenes: ${tr.factualSceneIds.join(", ")}`);
      }
      if (Array.isArray(tr.extractedNumbers) && tr.extractedNumbers.length) {
        console.log(`  Numeric claims: ${tr.extractedNumbers.join(", ")}`);
      }
      for (const c of tr.checks || []) {
        console.log(`  [${String(c.severity).toUpperCase()}][${c.id}] (${c.scope}) ${c.message}`);
      }
    }
    if (strict && (!tr.passed || tr.score < minScore)) {
      const err = new Error(`Truth Engine audit failed strict threshold (${tr.score}/${minScore}, fails=${tr.failCount})`);
      err.exitCode = 1;
      throw err;
    }
    return;
  }

  if (sub === "github") {
    const action = String(rest[0] || "inspect").toLowerCase();
    const gRest = rest.slice(1);
    const splitCsv = (raw) =>
      String(raw || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

    if (action === "inspect") {
      const pos = positionalArgs(gRest, ["--mode", "--from", "--to", "--repos", "--focus"]);
      const repo = pos[0] || getFlag(gRest, "--repo", "");
      const repos = hasFlag(gRest, "--repos") ? splitCsv(getFlag(gRest, "--repos", "")) : undefined;
      if (!repo && !repos) {
        throw new Error("Usage: clusterctl video github inspect <repo|url> [--mode overview|changelog|coach] [--from REF] [--to REF]");
      }
      const out = await callVideoStudio("POST", "/api/github/inspect", {
        repo: repo || undefined,
        repos,
        mode: getFlag(gRest, "--mode", "overview"),
        fromRef: getFlag(gRest, "--from", "") || undefined,
        toRef: getFlag(gRest, "--to", "") || undefined,
        focus: getFlag(gRest, "--focus", "") || undefined,
      });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      const list = Array.isArray(out.inspections) && out.inspections.length ? out.inspections : out.inspection ? [out.inspection] : [];
      for (const insp of list) {
        const r = insp.repo || {};
        const rel = insp.releases && insp.releases[0] ? insp.releases[0].tag : "-";
        console.log(`${r.slug} (★ ${r.stars}, ${r.language || "mixed"}, latest=${rel})`);
        if (r.description) console.log(`  ${r.description}`);
        if (insp.compare) {
          console.log(`  Diff ${insp.compare.base}...${insp.compare.head}: ${insp.compare.totalCommits} commits, ${insp.compare.filesChanged} files (+${insp.compare.additions}/-${insp.compare.deletions})`);
        }
      }
      if (out.brief) console.log(`\n${out.brief}`);
      return;
    }

    if (action === "run") {
      const pos = positionalArgs(gRest, [
        "--repos",
        "--mode",
        "--from",
        "--to",
        "--focus",
        "--formats",
        "--voice",
        "--voice-mode",
        "--account",
        "--privacy",
      ]);
      const repo = pos[0] || getFlag(gRest, "--repo", "");
      const repos = hasFlag(gRest, "--repos") ? splitCsv(getFlag(gRest, "--repos", "")) : undefined;
      if (!repo && !repos) {
        throw new Error(
          "Usage: clusterctl video github run <repo|url> [--repos a/b,c/d] [--mode overview|changelog|coach|digest] [--from REF] [--to REF] [--focus \"...\"] [--formats 16:9,9:16] [--dry-run]"
        );
      }
      const body = {
        repo: repo || undefined,
        repos,
        mode: getFlag(gRest, "--mode", "") || undefined,
        fromRef: getFlag(gRest, "--from", "") || undefined,
        toRef: getFlag(gRest, "--to", "") || undefined,
        focus: getFlag(gRest, "--focus", "") || undefined,
        formats: hasFlag(gRest, "--formats") ? splitCsv(getFlag(gRest, "--formats", "")) : undefined,
        voiceId: getFlag(gRest, "--voice", "") || undefined,
        voiceMode: getFlag(gRest, "--voice-mode", "") || undefined,
        accountId: getFlag(gRest, "--account", "") || undefined,
        privacyStatus: getFlag(gRest, "--privacy", "") || undefined,
        allowPublic: hasFlag(gRest, "--allow-public") || undefined,
        autoPublish: hasFlag(gRest, "--auto-publish") || undefined,
        dryRun: hasFlag(gRest, "--dry-run"),
      };
      const out = await callVideoStudio("POST", "/api/github/run", body, { timeoutMs: 120000 });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      if (out.dryRun) {
        console.log(`Dry-run GitHub inspection (${out.mode}):`);
        console.log(out.brief || "");
        return;
      }
      console.log(`Started GitHub ${out.mode} pipeline for ${(out.run.repos || []).join(", ")}:`);
      for (const r of out.run.runs || []) {
        console.log(`  - ${r.format}: project=${r.projectId} runId=${r.runId}`);
      }
      return;
    }

    if (action === "watch") {
      const wAct = String(gRest[0] || "list").toLowerCase();
      const wRest = gRest.slice(1);
      if (wAct === "list") {
        const out = await callVideoStudio("GET", "/api/github/config");
        if (asJson) return console.log(JSON.stringify(out, null, 2));
        const list = (out.config && out.config.watchlist) || [];
        if (!list.length) return console.log("GitHub watchlist is empty.");
        for (const w of list) {
          console.log(`${w.slug}\tmode=${w.mode}\tlastTag=${w.lastSeenTag || "-"}\tlastSha=${(w.lastSeenSha || "").slice(0, 7) || "-"}`);
        }
        return;
      }
      if (wAct === "add") {
        const pos = positionalArgs(wRest, ["--mode", "--focus"]);
        const repo = pos[0] || getFlag(wRest, "--repo", "");
        if (!repo) throw new Error("Usage: clusterctl video github watch add <repo|url> [--mode changelog] [--focus \"...\"]");
        const out = await callVideoStudio("POST", "/api/github/watchlist", {
          repo,
          mode: getFlag(wRest, "--mode", "changelog"),
          focus: getFlag(wRest, "--focus", ""),
        });
        if (asJson) return console.log(JSON.stringify(out, null, 2));
        console.log(`Added '${repo}' to GitHub watchlist (${out.config.watchlist.length} total)`);
        return;
      }
      if (wAct === "remove") {
        const slug = positionalArgs(wRest)[0];
        if (!slug) throw new Error("Usage: clusterctl video github watch remove <owner/repo>");
        const out = await callVideoStudio("DELETE", `/api/github/watchlist?slug=${encodeURIComponent(slug)}`);
        if (asJson) return console.log(JSON.stringify(out, null, 2));
        console.log(`Removed '${slug}' from GitHub watchlist (${out.config.watchlist.length} remaining)`);
        return;
      }
      if (wAct === "check") {
        const out = await callVideoStudio("POST", "/api/github/watchlist/check", {});
        if (asJson) return console.log(JSON.stringify(out, null, 2));
        for (const it of out.items || []) {
          console.log(`${it.hasUpdate ? "[UPDATE]" : "[OK]    "} ${it.slug}\t${it.reason}\t${it.latestTag || (it.latestSha || "").slice(0, 7)}`);
        }
        return;
      }
      throw new Error(`Unknown github watch subcommand '${wAct}'`);
    }

    throw new Error(`Unknown github subcommand '${action}'`);
  }

  if (sub === "daily") {
    const action = String(rest[0] || "status").toLowerCase();
    const dRest = rest.slice(1);
    if (action === "status") {
      const out = await callVideoStudio("GET", "/api/daily/config");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      const cfg = out.config || {};
      console.log(`Topic: ${cfg.topic}`);
      console.log(`Formats: ${(cfg.formats || []).join(", ")} | Account: ${cfg.accountId || "(default)"} | Privacy: ${cfg.privacyStatus} | AutoPublish: ${cfg.autoPublish}`);
      console.log(`Cooldown: ${cfg.cooldownUntil || "none (active)"}`);
      console.log(
        `Long-Form Hub: enabled=${cfg.longFormEnabled !== false} | days=[${(cfg.longFormDays || []).join(",")}] | ${cfg.longFormTargetMinSec || 540}-${cfg.longFormTargetMaxSec || 660}s @ ${cfg.longFormPublishTime || "14:00"} ${cfg.scheduleTimezone || "America/New_York"} (${cfg.longFormVisualEngine || "hybrid-local-paper"}, ${cfg.longFormPrivacyStatus || "unlisted"})`
      );
      console.log(`Active Hub: ${cfg.activeHubProjectId || "(none)"} | Playlist: "${cfg.seriesPlaylistTitle || "Weird Nature Deep Dives & Shorts"}"`);
      console.log(`Sources: ${(cfg.sources || []).join(", ") || "(Google News + Hacker News)"}`);
      return;
    }
    if (action === "config") {
      const patch = {};
      if (hasFlag(dRest, "--topic")) patch.topic = getFlag(dRest, "--topic");
      if (hasFlag(dRest, "--formats")) patch.formats = getFlag(dRest, "--formats").split(",").map((s) => s.trim()).filter(Boolean);
      if (hasFlag(dRest, "--account")) patch.accountId = getFlag(dRest, "--account");
      if (hasFlag(dRest, "--privacy")) patch.privacyStatus = getFlag(dRest, "--privacy");
      if (hasFlag(dRest, "--allow-public")) patch.allowPublic = true;
      if (hasFlag(dRest, "--auto-publish")) {
        const v = getFlag(dRest, "--auto-publish", "true").toLowerCase();
        patch.autoPublish = v !== "false" && v !== "0";
      }
      if (hasFlag(dRest, "--sources")) {
        patch.sources = getFlag(dRest, "--sources").split(",").map((s) => s.trim()).filter(Boolean);
      }
      if (hasFlag(dRest, "--voice")) patch.voiceId = getFlag(dRest, "--voice");
      if (hasFlag(dRest, "--voice-mode")) patch.voiceMode = getFlag(dRest, "--voice-mode");
      if (hasFlag(dRest, "--clear-cooldown")) patch.cooldownUntil = "";
      if (hasFlag(dRest, "--cooldown")) patch.cooldownUntil = getFlag(dRest, "--cooldown", "");
      if (hasFlag(dRest, "--longform-enabled")) {
        const v = getFlag(dRest, "--longform-enabled", "true").toLowerCase();
        patch.longFormEnabled = v !== "false" && v !== "0";
      }
      if (hasFlag(dRest, "--longform-days")) {
        patch.longFormDays = getFlag(dRest, "--longform-days").split(",").map((s) => s.trim()).filter(Boolean);
      }
      if (hasFlag(dRest, "--longform-engine")) patch.longFormVisualEngine = getFlag(dRest, "--longform-engine");
      if (hasFlag(dRest, "--longform-privacy")) patch.longFormPrivacyStatus = getFlag(dRest, "--longform-privacy");
      if (hasFlag(dRest, "--longform-time")) patch.longFormPublishTime = getFlag(dRest, "--longform-time");
      if (hasFlag(dRest, "--active-hub")) patch.activeHubProjectId = getFlag(dRest, "--active-hub", "");
      if (hasFlag(dRest, "--playlist")) patch.seriesPlaylistTitle = getFlag(dRest, "--playlist", "");
      const out = await callVideoStudio("PUT", "/api/daily/config", patch);
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Updated Daily Slop config: topic="${out.config.topic}" formats=[${out.config.formats.join(",")}] cooldown=${out.config.cooldownUntil || "none"} longForm=${out.config.longFormEnabled} days=[${(out.config.longFormDays || []).join(",")}] activeHub=${out.config.activeHubProjectId || "none"}`);
      return;
    }
    if (action === "research") {
      const out = await callVideoStudio("POST", "/api/daily/research", {
        topic: getFlag(dRest, "--topic", "") || undefined,
        maxItems: hasFlag(dRest, "--max") ? Number(getFlag(dRest, "--max", "6")) : undefined,
      });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      const r = out.research || {};
      console.log(`Research for "${r.topic}" (${(r.items || []).length} stories from ${(r.sourcesChecked || []).join(", ")}):`);
      for (const [i, it] of (r.items || []).entries()) {
        console.log(`  ${i + 1}. [${it.source}] ${it.title}\n     ${it.url}`);
      }
      return;
    }
    if (action === "run") {
      const body = {
        topic: getFlag(dRest, "--topic", "") || undefined,
        formats: hasFlag(dRest, "--formats") ? getFlag(dRest, "--formats").split(",").map((s) => s.trim()).filter(Boolean) : undefined,
        accountId: getFlag(dRest, "--account", "") || undefined,
        privacyStatus: getFlag(dRest, "--privacy", "") || undefined,
        allowPublic: hasFlag(dRest, "--allow-public") || undefined,
        includeLongForm: hasFlag(dRest, "--include-longform"),
        dryRun: hasFlag(dRest, "--dry-run"),
      };
      const out = await callVideoStudio("POST", "/api/daily/run", body, { timeoutMs: 120000 });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      if (out.dryRun) {
        console.log(`Dry-run research for "${out.research.topic}": ${(out.research.items || []).length} stories`);
        for (const [i, it] of (out.research.items || []).entries()) {
          console.log(`  ${i + 1}. [${it.source}] ${it.title}`);
        }
        return;
      }
      if (out.skipped) {
        console.log(out.message || `Skipped Daily Slop pipeline (${out.reason || "skipped"})`);
        return;
      }
      if (!out.run) {
        console.log(out.message || "Daily Slop pipeline did not start a run.");
        return;
      }
      console.log(`Started Daily Slop pipeline for "${out.run.topic}":`);
      for (const r of out.run.runs || []) {
        console.log(`  - ${r.format}: project=${r.projectId} runId=${r.runId}`);
      }
      if (out.longFormRun) {
        if (out.longFormRun.ok) {
          console.log(`  - 16:9 Hub (due today): project=${out.longFormRun.projectId} runId=${out.longFormRun.runId}`);
        } else {
          console.log(`  - 16:9 Hub error: ${out.longFormRun.error || "failed"}`);
        }
      }
      return;
    }
    if (action === "longform") {
      const body = {
        topic: getFlag(dRest, "--topic", "") || undefined,
        title: getFlag(dRest, "--title", "") || undefined,
        companionShortIds: hasFlag(dRest, "--companions")
          ? getFlag(dRest, "--companions").split(",").map((s) => s.trim()).filter(Boolean)
          : [],
        spawnCompanionShorts: hasFlag(dRest, "--spawn-shorts") ? Number(getFlag(dRest, "--spawn-shorts", "0")) : 0,
        visualEngine: getFlag(dRest, "--engine", "") || undefined,
        privacyStatus: getFlag(dRest, "--privacy", "") || undefined,
        allowPublic: hasFlag(dRest, "--allow-public") || undefined,
        dryRun: hasFlag(dRest, "--dry-run"),
      };
      const out = await callVideoStudio("POST", "/api/daily/run-longform", body, { timeoutMs: 120000 });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      if (out.dryRun) {
        console.log(`Dry-run 10-min Hub for "${out.topic}" (${out.targetMinSec}-${out.targetMaxSec}s, ${out.visualEngine}):`);
        console.log(`  Companions: ${(out.companionShorts || []).map((s) => s.id).join(", ") || "none"}`);
        return;
      }
      if (out.skipped) {
        console.log(out.message || `Skipped long-form hub (${out.reason || "skipped"})`);
        return;
      }
      console.log(`Started 10-Min Long-Form Hub: project=${out.projectId} runId=${out.runId} engine=${out.visualEngine}`);
      console.log(`  Linked companions: ${(out.companionShorts || []).map((s) => s.id).join(", ") || "none"}`);
      if (Array.isArray(out.queuedSpokeIdeas) && out.queuedSpokeIdeas.length) {
        console.log(`  Queued spoke Short ideas: ${out.queuedSpokeIdeas.map((i) => i.title).join(" | ")}`);
      }
      return;
    }
    throw new Error(`Unknown daily subcommand '${action}'`);
  }

  if (sub === "link-hub") {
    const longProjectId = String(rest[0] || "").trim();
    if (!longProjectId) throw new Error("Usage: clusterctl video link-hub <longProjectId> [--shorts id1,id2] [--playlist TITLE]");
    const lRest = rest.slice(1);
    const out = await callVideoStudio("POST", "/api/youtube/link-hub", {
      longProjectId,
      shortProjectIds: hasFlag(lRest, "--shorts")
        ? getFlag(lRest, "--shorts").split(",").map((s) => s.trim()).filter(Boolean)
        : [],
      playlistTitle: getFlag(lRest, "--playlist", "") || undefined,
    }, { timeoutMs: 60000 });
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    console.log(`Linked hub '${out.longProjectId}' (${out.longVideoId || "unpublished"}) <-> ${(out.linkedShorts || []).length} Short(s)`);
    if (out.playlist) console.log(`  Playlist: ${out.playlist.title} (${out.playlist.url})`);
    if (Array.isArray(out.updatedDescriptions) && out.updatedDescriptions.length) {
      console.log(`  Updated live descriptions: ${out.updatedDescriptions.map((u) => `${u.projectId}(${u.direction})`).join(", ")}`);
    }
    if (Array.isArray(out.studioChecklist) && out.studioChecklist.length) {
      console.log(`  YouTube Studio 'Related video' checklist:`);
      for (const item of out.studioChecklist) {
        console.log(`    - ${item.shortTitle}: ${item.studioEditUrl} -> select "${item.targetLongTitle}"`);
      }
    }
    return;
  }

  if (sub === "benchmark") {
    const action = String(rest[0] || "status").toLowerCase();
    const bRest = rest.slice(1);
    if (action === "status") {
      const out = await callVideoStudio("GET", "/api/benchmark/status");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(
        `Shorts Benchmark: enabled=${out.enabled} stale=${out.isStale} lastRun=${out.lastRunAt || "never"} (age=${out.ageDays ?? "-"}d / max=${out.staleAfterDays}d)`
      );
      console.log(`  Runs: ${out.freshRunCount} fresh, ${out.staleRunCount} stale | Videos Analyzed: ${out.uniqueVideosAnalyzed} | Active Rules: ${out.ruleCount}`);
      if (out.targets) {
        console.log(
          `  Targets: dur=${out.targets.durationMinSec}-${out.targets.durationMaxSec}s (target ${out.targets.targetDurationSec}s) | hook<=${out.targets.hookMaxSec}s | title<=${out.targets.titleMaxChars} chars (${out.targets.titleIdealWords}w) | patterns=[${(out.targets.preferredTitlePatterns || []).join(", ")}]`
        );
      }
      return;
    }
    if (action === "config") {
      const patch = {};
      if (hasFlag(bRest, "--queries")) {
        patch.queries = getFlag(bRest, "--queries").split(",").map((s) => s.trim()).filter(Boolean);
      }
      if (hasFlag(bRest, "--sample")) patch.sampleSize = Number(getFlag(bRest, "--sample"));
      if (hasFlag(bRest, "--days")) patch.publishedWithinDays = Number(getFlag(bRest, "--days"));
      if (hasFlag(bRest, "--min-views")) patch.minViews = Number(getFlag(bRest, "--min-views"));
      if (hasFlag(bRest, "--stale-days")) patch.staleAfterDays = Number(getFlag(bRest, "--stale-days"));
      if (hasFlag(bRest, "--account")) patch.accountId = getFlag(bRest, "--account");
      const out = Object.keys(patch).length
        ? await callVideoStudio("PUT", "/api/benchmark/config", patch)
        : await callVideoStudio("GET", "/api/benchmark/config");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Benchmark Config: sampleSize=${out.config.sampleSize} minViews=${out.config.minViews} days=${out.config.publishedWithinDays} staleAfter=${out.config.staleAfterDays}d`);
      console.log(`  Queries: ${(out.config.queries || []).join(" | ")}`);
      return;
    }
    if (action === "run") {
      const body = {
        ...(hasFlag(bRest, "--queries") ? { queries: getFlag(bRest, "--queries").split(",").map((s) => s.trim()).filter(Boolean) } : {}),
        ...(hasFlag(bRest, "--sample") ? { sampleSize: Number(getFlag(bRest, "--sample")) } : {}),
        ...(hasFlag(bRest, "--days") ? { publishedWithinDays: Number(getFlag(bRest, "--days")) } : {}),
        ...(hasFlag(bRest, "--min-views") ? { minViews: Number(getFlag(bRest, "--min-views")) } : {}),
        ...(hasFlag(bRest, "--max-deep") ? { maxDeepVideos: Number(getFlag(bRest, "--max-deep")) } : {}),
        ...(hasFlag(bRest, "--no-media") ? { deepMedia: false } : {}),
        ...(hasFlag(bRest, "--vision-critique") ? { visionCritique: true } : {}),
        ...(hasFlag(bRest, "--account") ? { accountId: getFlag(bRest, "--account") } : {}),
      };
      const out = await callVideoStudio("POST", "/api/benchmark/run", body, { timeoutMs: 240000 });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      const rep = out.report || {};
      const c = rep.comparison || {};
      const b = c.benchmarkSummary || {};
      const o = c.ourSummary || {};
      console.log(`Benchmark Run '${rep.id}': pulled ${rep.highPerformerCount} high-performer Shorts vs ${rep.ourShortCount} of ours`);
      if (rep.compareSheetPath) console.log(`  Comparison Sheet: ${rep.compareSheetPath}`);
      if (c.benchmarkSummary && c.ourSummary) {
        console.log(
          `  Top Performers: dur=${b.medianDurationSec}s | title=${b.medianTitleLen}c (${b.medianTitleWords}w) | move=${b.medianMovementScore ?? "-"}/100 | cuts=${b.medianCutsPerMin ?? "-"}/m | art=${(b.topArtStyles[0] && b.topArtStyles[0].key) || "-"} (luma=${b.medianMeanLuma ?? "-"}, sat=${b.medianMeanSaturation ?? "-"}) | topic=${(b.topTopicClusters[0] && b.topTopicClusters[0].key) || "-"} | views=${b.medianViews}`
        );
        console.log(
          `  Our Shorts:     dur=${o.medianDurationSec}s | title=${o.medianTitleLen}c (${o.medianTitleWords}w) | move=${o.medianMovementScore ?? "-"}/100 | cuts=${o.medianCutsPerMin ?? "-"}/m | art=${(o.topArtStyles[0] && o.topArtStyles[0].key) || "-"} (luma=${o.medianMeanLuma ?? "-"}, sat=${o.medianMeanSaturation ?? "-"}) | topic=${(o.topTopicClusters[0] && o.topTopicClusters[0].key) || "-"} | views=${o.medianViews}`
        );
      }
      for (const g of c.gaps || []) {
        console.log(`  [${String(g.severity || "").toUpperCase()}][${g.dimension || "general"}/${g.id}] ${g.message}`);
      }
      return;
    }
    if (action === "report") {
      const out = await callVideoStudio("GET", "/api/benchmark/report");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      const rep = out.report;
      if (!rep) return console.log("No Shorts benchmark runs recorded yet.");
      const c = rep.comparison || {};
      const b = c.benchmarkSummary || {};
      const o = c.ourSummary || {};
      console.log(`Latest Benchmark Report (${rep.id} @ ${rep.ranAt}):`);
      console.log(`  High performers=${rep.highPerformerCount} | Our Shorts=${rep.ourShortCount}${rep.compareSheetPath ? ` | Sheet=${rep.compareSheetPath}` : ""}`);
      if (c.benchmarkSummary && c.ourSummary) {
        console.log(`  7D Summary (Bench vs Ours):`);
        console.log(`    - Duration/WPM:  ${b.medianDurationSec}s (WPM=${b.medianSpokenWpm ?? "-"}) vs ${o.medianDurationSec}s (WPM=${o.medianSpokenWpm ?? "-"})`);
        console.log(`    - Movement/Cuts: score=${b.medianMovementScore ?? "-"}/100 cuts=${b.medianCutsPerMin ?? "-"}/m vs score=${o.medianMovementScore ?? "-"}/100 cuts=${o.medianCutsPerMin ?? "-"}/m`);
        console.log(`    - Art/Color DNA: art=${(b.topArtStyles[0] && b.topArtStyles[0].key) || "-"} luma=${b.medianMeanLuma ?? "-"} sat=${b.medianMeanSaturation ?? "-"} capPop=${b.medianCaptionBandScore ?? "-"} vs art=${(o.topArtStyles[0] && o.topArtStyles[0].key) || "-"} luma=${o.medianMeanLuma ?? "-"} sat=${o.medianMeanSaturation ?? "-"} capPop=${o.medianCaptionBandScore ?? "-"}`);
        console.log(`    - Topics/Hooks:  topics=[${(b.topTopicClusters || []).slice(0, 3).map((x) => x.key).join(", ")}] hooks=[${(b.topHookTechniques || []).slice(0, 3).map((x) => x.key).join(", ")}]`);
      }
      for (const v of (rep.highPerformers || []).slice(0, 6)) {
        console.log(`  - [${v.durationSec}s | ${v.views} views | move=${v.movementScore ?? "-"} | ${v.artStyleClass || "-"} | ${v.topicCluster || "-"}] ${v.title}`);
      }
      for (const g of c.gaps || []) {
        console.log(`  [${String(g.severity || "").toUpperCase()}][${g.dimension || "general"}/${g.id}] ${g.message}`);
      }
      return;
    }
    if (action === "runs") {
      const out = await callVideoStudio("GET", "/api/benchmark/runs");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      for (const r of out.runs || []) {
        console.log(`- ${r.id} (${r.ranAt}) high=${r.highPerformerCount} ours=${r.ourShortCount} gaps=${(r.comparison && r.comparison.gaps ? r.comparison.gaps.length : 0)}`);
      }
      return;
    }
    if (action === "rules" || action === "refresh-rules") {
      const out =
        action === "refresh-rules"
          ? await callVideoStudio("POST", "/api/benchmark/refresh-rules", {})
          : await callVideoStudio("GET", "/api/benchmark/rules");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      const rules = out.rules || {};
      console.log(
        `Extracted Shorts Benchmark Rules (freshRuns=${rules.freshRunCount}, staleDropped=${rules.staleRunCount}, videos=${rules.uniqueVideosAnalyzed}):`
      );
      for (const d of rules.promptDirectives || []) {
        console.log(`  - ${d}`);
      }
      return;
    }
    if (action === "graph") {
      const rebuild = hasFlag(bRest, "--rebuild");
      const out = rebuild
        ? await callVideoStudio("POST", "/api/benchmark/graph/rebuild", {}, { timeoutMs: 120000 })
        : await callVideoStudio("GET", "/api/benchmark/graph");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      const g = out.graph || {};
      const s = g.summary || {};
      const bp = g.nextVideoBlueprint || {};
      console.log(`Video Learning Intelligence Graph: videos=${s.totalVideosGraphed || 0} (bench=${s.benchmarkVideoCount || 0}, ours=${s.ownVideoCount || 0}) nodes=${s.nodeCount || 0} edges=${s.edgeCount || 0}`);
      if (out.learningDashboardPath) console.log(`  Dashboard PNG: ${out.learningDashboardPath}`);
      if (Array.isArray(g.ourProgress) && g.ourProgress.length) {
        console.log("  Channel Trajectory:");
        for (const p of g.ourProgress) {
          console.log(`    - ${p.projectId}: dur=${p.durationSec}s move=${p.movementScore ?? "-"}/100 cuts=${p.cutsPerMin ?? "-"}/m luma=${p.meanLuma ?? "-"} art=${p.artStyleClass || "-"} dof=${p.heroDof ?? "-"}`);
        }
      }
      if (bp && bp.topicCluster) {
        console.log(`  Next-Video Blueprint: topic=${bp.topicCluster} | arch=${bp.narrativeArchetype} | dur~${bp.targetDurationSec}s | luma=${(bp.targetLumaRange || []).join("-")} | move>=${bp.minMovementScore} | cuts>=${bp.targetCutsPerMin}/m`);
      }
      return;
    }
    throw new Error(`Unknown benchmark subcommand '${action}'`);
  }

  if (sub === "audit") {
    const projectId = positionalArgs(rest, ["--revision", "--min-score"])[0];
    if (!projectId) throw new Error("Usage: clusterctl video audit <projectId> [--revision vN] [--strict] [--min-score 80]");
    const revision = getFlag(rest, "--revision", "");
    const strict = hasFlag(args, "--strict");
    const minScore = parseFloat(getFlag(rest, "--min-score", "80")) || 80;
    const out = await callVideoStudio("POST", `/api/projects/${encodeURIComponent(projectId)}/audit`, {
      revision: revision || undefined,
    });
    const audit = out.audit || out;
    if (asJson) {
      console.log(JSON.stringify(audit, null, 2));
    } else {
      console.log(`Consistency Audit (${projectId} ${audit.revision || "preflight"}): ${audit.passed ? "PASS" : "FAIL"} score=${audit.score}/100 grade=${audit.grade} fails=${audit.failCount} warns=${audit.warnCount}`);
      if (audit.summaryMetrics) {
        const m = audit.summaryMetrics;
        console.log(`  Metrics: maxAdjF0Drift=${m.maxAdjF0DriftSt ?? 0}st | maxIntraF0Drift=${m.maxIntraF0DriftSt ?? 0}st | maxAdjRmsDrift=${m.maxAdjRmsDriftDb ?? 0}dB | minAsrRecall=${Math.round((m.minAsrRecall ?? 1) * 100)}%`);
      }
      for (const c of (audit.checks || [])) {
        console.log(`  [${String(c.severity).toUpperCase()}][${c.category}] (${c.scope}) ${c.message}`);
      }
    }
    if (strict && (!audit.passed || audit.score < minScore)) {
      const err = new Error(`Consistency audit failed strict threshold (${audit.score}/${minScore}, fails=${audit.failCount})`);
      err.exitCode = 1;
      throw err;
    }
    return;
  }

  if (sub === "sniff" || sub === "scooby-sniff") {
    const projectId = positionalArgs(rest, ["--revision", "--min-score"])[0];
    if (!projectId) throw new Error("Usage: clusterctl video sniff <projectId> [--revision vN] [--strict] [--min-score 80]");
    const revision = getFlag(rest, "--revision", "");
    const strict = hasFlag(args, "--strict");
    const minScore = parseFloat(getFlag(rest, "--min-score", "80")) || 80;
    const out = await callVideoStudio("POST", `/api/projects/${encodeURIComponent(projectId)}/scooby-sniff`, {
      revision: revision || undefined,
    });
    const sniff = out.sniff || out;
    if (asJson) {
      console.log(JSON.stringify(sniff, null, 2));
    } else {
      console.log(
        `Scooby-Doo Sniff Test (${projectId} ${sniff.revision || "-"}): ${sniff.passed ? "PASS" : "FAIL"} score=${sniff.score}/100 grade=${sniff.grade} fails=${sniff.failCount} warns=${sniff.warnCount}`
      );
      if (sniff.metrics) {
        const m = sniff.metrics;
        console.log(
          `  Metrics: avgShot=${m.avgShotSec ?? "-"}s (${m.cutsPerMin ?? 0} cuts/min) | localizedCel=${m.localizedCelMotionPct ?? 0}% | chromeScenes=${m.powerpointChromeScenes ?? 0} | foley=${m.foleyEventsPerMin ?? 0}/min (${m.uniqueFoleyTypes ?? 0} types) | music=${m.musicTrack || "none"}`
        );
      }
      for (const c of sniff.checks || []) {
        console.log(`  [${String(c.severity).toUpperCase()}][${c.id}] ${c.message}`);
      }
    }
    if (strict && (!sniff.passed || sniff.score < minScore)) {
      const err = new Error(`Scooby-Doo Sniff Test failed strict threshold (${sniff.score}/${minScore}, fails=${sniff.failCount})`);
      err.exitCode = 1;
      throw err;
    }
    return;
  }

  if (sub === "qa") {
    const projectId = positionalArgs(rest, ["--revision", "--samples", "--seed", "--min-score"])[0];
    if (!projectId) {
      throw new Error(
        "Usage: clusterctl video qa <projectId> [--revision vN] [--samples N] [--seed N] [--no-pipe] [--include-warnings] [--agent] [--auto-revise] [--strict] [--min-score 80]"
      );
    }
    const revision = getFlag(rest, "--revision", "");
    const samplesRaw = getFlag(rest, "--samples", "");
    const seed = getFlag(rest, "--seed", "");
    const strict = hasFlag(args, "--strict");
    const minScore = parseFloat(getFlag(rest, "--min-score", "80")) || 80;
    const out = await callVideoStudio("POST", `/api/projects/${encodeURIComponent(projectId)}/qa`, {
      revision: revision || undefined,
      sampleCount: samplesRaw ? Number(samplesRaw) : undefined,
      seed: seed || undefined,
      pipeFeedback: !hasFlag(rest, "--no-pipe"),
      includeWarnings: hasFlag(rest, "--include-warnings"),
      launchAgent: hasFlag(rest, "--agent"),
      autoRevise: hasFlag(rest, "--auto-revise"),
    });
    const qa = out.qa || {};
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(
        `Random-Sampling QA (${projectId} ${qa.revision || "-"}): ${String(qa.verdict || "unknown").toUpperCase()} score=${qa.score}/100 grade=${qa.grade} samples=${qa.sampleCount} seed=${qa.seed} fails=${qa.failCount} warns=${qa.warnCount}`
      );
      for (const f of qa.findings || []) {
        console.log(`  [${String(f.severity).toUpperCase()}][${f.category}] @ ${f.timestampSec}s (${f.sceneId || "global"}) ${f.message}`);
      }
      if (out.pipedNotes && out.pipedNotes.length) {
        console.log(`  Piped ${out.pipedNotes.length} QA note(s) to feedback queue: ${out.pipedNotes.map((n) => n.id).join(", ")}`);
      }
      if (out.agyQaRun && out.agyQaRun.runId) {
        console.log(`  Started AGY Visual QA Spot-Check: runId=${out.agyQaRun.runId}`);
      }
      if (out.revisionRun && out.revisionRun.runId) {
        console.log(`  Started AGY Auto-Revision: runId=${out.revisionRun.runId}`);
      }
    }
    if (strict && (!qa.passed || qa.score < minScore)) {
      const err = new Error(`Random-sampling QA failed strict threshold (${qa.score}/${minScore}, fails=${qa.failCount})`);
      err.exitCode = 1;
      throw err;
    }
    return;
  }

  if (sub === "colab") {
    const colabAct = String(rest[0] || "status").toLowerCase();
    const colabRest = rest.slice(1);
    if (colabAct === "status") {
      const out = await callVideoStudio("GET", "/api/colab/status");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Colab CLI: ${out.installed ? `v${out.version || "?"}` : "NOT INSTALLED"} (${out.binPath || "-"})`);
      console.log(`Auth: ${out.authenticated ? `CONNECTED (${out.tokenSource || "oauth2"})` : out.expired ? "EXPIRED" : "NOT CONNECTED"}`);
      if (out.activeSessions && out.activeSessions.length) {
        console.log(`Active VMs: ${out.activeSessions.map((s) => s.name).join(", ")}`);
      }
      if (out.usageText) console.log(out.usageText);
      return;
    }
    if (colabAct === "connect") {
      const out = await callVideoStudio("POST", "/api/colab/connect", {});
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log("Open this Google OAuth URL in your browser and approve access:");
      console.log(`  ${out.authUrl}`);
      console.log("Then complete sign-in with:");
      console.log('  ./scripts/clusterctl video colab exchange-code "<CODE_OR_URL>"');
      return;
    }
    if (colabAct === "exchange-code" || colabAct === "exchange") {
      const codeOrUrl = positionalArgs(colabRest, [])[0] || getFlag(colabRest, "--code", "");
      if (!codeOrUrl) throw new Error('Usage: clusterctl video colab exchange-code "<CODE_OR_URL>"');
      const out = await callVideoStudio("POST", "/api/colab/exchange-code", { codeOrUrl });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Google Colab connected (${out.storage || "oauth2"}).`);
      return;
    }
    if (colabAct === "stop") {
      const sessionName = getFlag(colabRest, "--session", "");
      const out = await callVideoStudio("POST", "/api/colab/stop", {
        sessionName: sessionName || undefined,
        all: hasFlag(colabRest, "--all") || !sessionName,
      });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(sessionName ? `Stopped Colab VM '${sessionName}'.` : "Stopped all active Colab VMs.");
      return;
    }
    if (colabAct === "render") {
      const projectId = positionalArgs(colabRest, ["--gpu", "--engine", "--quality", "--session", "--scenes"])[0];
      if (!projectId) {
        throw new Error(
          "Usage: clusterctl video colab render <projectId> [--gpu H100|A100|L4|T4] [--engine ltx2-i2v|wan22-i2v|ltx2-t2v|ltx-i2v|wan-i2v] [--quality draft|final] [--force] [--keep]"
        );
      }
      const gpu = getFlag(colabRest, "--gpu", "");
      const engine = getFlag(colabRest, "--engine", "");
      const quality = getFlag(colabRest, "--quality", "draft");
      const sessionName = getFlag(colabRest, "--session", "");
      const scenesRaw = getFlag(colabRest, "--scenes", "");
      const sceneIds = scenesRaw ? scenesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const out = await callVideoStudio(
        "POST",
        `/api/projects/${encodeURIComponent(projectId)}/colab/render`,
        {
          ...(gpu ? { gpu } : {}),
          ...(engine ? { engine } : {}),
          quality,
          ...(sessionName ? { sessionName } : {}),
          ...(sceneIds ? { sceneIds } : {}),
          force: hasFlag(colabRest, "--force"),
          keepSession: hasFlag(colabRest, "--keep"),
        },
        { timeoutMs: 1800000 }
      );
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      if (out.skipped) {
        console.log(`All ${out.cachedCount} Colab clip(s) already cached for '${projectId}'. Pass --force to re-render.`);
      } else {
        console.log(`Rendered ${out.renderedCount} Colab clip(s) on ${out.gpu} (${out.engine}); VM stopped=${out.stopped}.`);
      }
      return;
    }
    throw new Error(`Unknown colab subcommand '${colabAct}' (expected status|connect|exchange-code|render|stop)`);
  }

  if (sub === "analytics") {
    const startDate = getFlag(rest, "--start", "");
    const endDate = getFlag(rest, "--end", "");
    const accountId = getFlag(rest, "--account", "");
    const qs = new URLSearchParams();
    if (accountId) qs.set("accountId", accountId);
    if (startDate) qs.set("startDate", startDate);
    if (endDate) qs.set("endDate", endDate);
    const out = await callVideoStudio("GET", `/api/youtube/analytics${qs.toString() ? "?" + qs.toString() : ""}`);
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    if (!out.ok) {
      console.log(`YouTube Analytics unavailable: ${out.error}`);
      if (out.needsEnable && out.enableUrl) console.log(`  Enable API: ${out.enableUrl}`);
      if (out.needsReconnect) console.log(`  Reconnect OAuth: ./scripts/clusterctl video youtube-connect --account slopaioftheday`);
      return;
    }
    console.log(`YouTube Analytics (${out.startDate} .. ${out.endDate}): ${(out.rows || []).length} videos`);
    for (const r of (out.rows || []).slice(0, 15)) {
      console.log(`  - ${r.video}: views=${r.views} avgDur=${r.averageViewDuration}s avgPct=${r.averageViewPercentage}% subs+=${r.subscribersGained}`);
    }
    return;
  }

  if (sub === "engage") {
    const act = String(rest[0] || "status").toLowerCase();
    const eRest = rest.slice(1);
    if (act === "status") {
      const out = await callVideoStudio("GET", "/api/engage/status");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(
        `Community Engager: enabled=${out.enabled} autoOnBench=${out.autoEngageOnBenchmark} account=${out.accountId} commentsToday=${out.commentsToday}/${out.maxCommentsPerDay} likesToday=${out.likesToday}/${out.maxLikesPerDay} totalCommented=${out.totalCommentedVideos}`
      );
      return;
    }
    if (act === "config") {
      const patch = {};
      if (hasFlag(eRest, "--enabled")) patch.enabled = getFlag(eRest, "--enabled") !== "false";
      if (hasFlag(eRest, "--auto")) patch.autoEngageOnBenchmark = getFlag(eRest, "--auto") !== "false";
      if (hasFlag(eRest, "--like")) patch.likeInspiringVideos = getFlag(eRest, "--like") !== "false";
      if (hasFlag(eRest, "--max-comments")) patch.maxCommentsPerDay = Number(getFlag(eRest, "--max-comments"));
      if (hasFlag(eRest, "--max-likes")) patch.maxLikesPerDay = Number(getFlag(eRest, "--max-likes"));
      if (hasFlag(eRest, "--min-views")) patch.minViewsThreshold = Number(getFlag(eRest, "--min-views"));
      if (hasFlag(eRest, "--account")) patch.accountId = getFlag(eRest, "--account");
      const out = Object.keys(patch).length
        ? await callVideoStudio("PUT", "/api/engage/config", patch)
        : await callVideoStudio("GET", "/api/engage/config");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(JSON.stringify(out.config, null, 2));
      return;
    }
    if (act === "preview" || act === "run") {
      const limit = hasFlag(eRest, "--limit") ? Number(getFlag(eRest, "--limit")) : undefined;
      const accountId = getFlag(eRest, "--account", "");
      const body = {
        ...(limit ? { limit } : {}),
        ...(accountId ? { accountId } : {}),
        ...(act === "preview" || hasFlag(eRest, "--dry-run") ? { dryRun: true } : {}),
      };
      const ep = act === "preview" ? "/api/engage/preview" : "/api/engage/run";
      const out = await callVideoStudio("POST", ep, body, { timeoutMs: 180000 });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Community Engage (${out.dryRun ? "PREVIEW" : "LIVE"}): attempted=${out.attempted || 0} posted=${out.posted || 0} liked=${out.liked || 0}${out.reason ? ` reason=${out.reason}` : ""}`);
      for (const r of out.results || []) {
        console.log(`  - [${r.ok ? "OK" : "SKIP"}] ${r.videoId} (${r.channelTitle || "-"}): ${r.commentText || r.reason || r.commentError || ""}`);
      }
      return;
    }
    if (act === "reply-own") {
      const limit = hasFlag(eRest, "--limit") ? Number(getFlag(eRest, "--limit")) : undefined;
      const dryRun = hasFlag(eRest, "--dry-run");
      const out = await callVideoStudio("POST", "/api/engage/reply-own", { ...(limit ? { limit } : {}), dryRun }, { timeoutMs: 120000 });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Reply Own Comments (${out.dryRun ? "PREVIEW" : "LIVE"}): replied=${out.repliedCount || 0} checked=${(out.results || []).length}`);
      for (const r of out.results || []) {
        console.log(`  - [${r.ok ? "OK" : "FAIL"}] ${r.videoId} (${r.author || "-"}): ${r.replyText || r.error || ""}`);
      }
      return;
    }
    if (act === "history") {
      const limit = hasFlag(eRest, "--limit") ? Number(getFlag(eRest, "--limit")) : 20;
      const out = await callVideoStudio("GET", `/api/engage/history?limit=${limit}`);
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      for (const e of out.history || []) {
        console.log(`  - [${e.action}] ${e.at} ${e.videoId} (${e.source || "-"}): ${e.text || e.title || ""}`);
      }
      return;
    }
    throw new Error(`Unknown engage subcommand '${act}' (expected status|config|preview|run|reply-own|history)`);
  }

  if (sub === "series") {
    const first = String(rest[0] || "status").toLowerCase();
    if (first === "cel" || getFlag(rest, "--series", "") === "cel") {
      const cRest = first === "cel" ? rest.slice(1) : rest;
      const act = String(cRest[0] || "status").toLowerCase();
      const sRest = cRest.slice(1);
      if (act === "status") {
        const out = await callVideoStudio("GET", "/api/series/cel");
        if (asJson) return console.log(JSON.stringify(out, null, 2));
        console.log(`Series: ${out.series.name} (${out.series.id})`);
        console.log(`Cast Sheets: ${out.readiness.qaPassingCount}/${out.readiness.totalSheets} QA-passing (${out.readiness.castRegistryCount} registered)`);
        console.log(`Premises: ${out.readiness.unusedPremiseCount}/${out.readiness.totalPremises} unused · Next Episode: ${out.state.nextEpisodeNumber}`);
        return;
      }
      if (act === "create") {
        const body = {
          ...(getFlag(sRest, "--ep", "") ? { episodeNumber: Number(getFlag(sRest, "--ep", "")) } : {}),
          ...(getFlag(sRest, "--id", "") ? { projectId: getFlag(sRest, "--id", "") } : {}),
          ...(getFlag(sRest, "--premise", "") ? { premiseId: getFlag(sRest, "--premise", "") } : {}),
          ...(getFlag(sRest, "--title", "") ? { title: getFlag(sRest, "--title", "") } : {}),
          format: getFlag(sRest, "--format", "9:16"),
        };
        const out = await callVideoStudio("POST", "/api/series/cel/episodes", body, { timeoutMs: 120000 });
        if (asJson) return console.log(JSON.stringify(out, null, 2));
        console.log(`Created ${out.episode.projectId} (Ep ${out.episode.episodeNumber}): ${out.episode.title}`);
        console.log(`Duration: ${out.episode.durationSec}s · Backdrops: ${out.episode.backdropCount} · Snapshots: ${out.snapshots.length}`);
        return;
      }
      if (act === "reroll-beat") {
        const projectId = String(sRest[0] || getFlag(sRest, "--project", ""));
        const sceneId = getFlag(sRest, "--scene", "");
        if (!projectId || !sceneId) throw new Error("Usage: clusterctl video series cel reroll-beat <projectId> --scene <sceneId> [--headline \"...\"] [--narration \"...\"]");
        const beatPatch = {};
        if (getFlag(sRest, "--headline", "")) beatPatch.headline = getFlag(sRest, "--headline", "");
        if (getFlag(sRest, "--narration", "")) beatPatch.narration = getFlag(sRest, "--narration", "");
        if (getFlag(sRest, "--clip-a", "")) beatPatch.clipA = getFlag(sRest, "--clip-a", "");
        if (getFlag(sRest, "--clip-b", "")) beatPatch.clipB = getFlag(sRest, "--clip-b", "");
        const out = await callVideoStudio("POST", `/api/series/cel/episodes/${encodeURIComponent(projectId)}/reroll-beat`, { sceneId, beatPatch });
        if (asJson) return console.log(JSON.stringify(out, null, 2));
        console.log(`Rerolled beat ${out.sceneId} in ${out.projectId} -> ${out.htmlSrc}`);
        return;
      }
      throw new Error(`Unknown cel series subcommand '${act}' (expected status|create|reroll-beat)`);
    }
    const act = first;
    const sRest = rest.slice(1);
    if (act === "status") {
      const out = await callVideoStudio("GET", "/api/series/aquarium");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Series: ${out.series.name} (${out.series.id}) · humor=${out.series.humorPolicy}`);
      console.log(`Cast (${out.series.cast.length}): ${out.series.cast.map((c) => c.id).join(", ")}`);
      console.log(`Assets: ${out.assets.readyAssets.length}/${out.assets.totalRequired} ready${out.assets.missingAssets.length ? ` (missing: ${out.assets.missingAssets.join(", ")})` : ""}`);
      console.log(`Jokes: ${out.series.unusedJokeCount}/${out.series.totalJokesInBank} unused · Next Episode: ${out.state.nextEpisodeNumber}`);
      if (out.state.episodes && out.state.episodes.length) {
        for (const ep of out.state.episodes.slice(0, 10)) {
          console.log(`  - Ep ${ep.episodeNumber}: ${ep.projectId} — ${ep.title} [${(ep.sketchIds || []).join(", ")}]`);
        }
      }
      return;
    }
    if (act === "create") {
      const epRaw = getFlag(sRest, "--ep", "");
      const projectId = getFlag(sRest, "--id", "");
      const title = getFlag(sRest, "--title", "");
      const format = getFlag(sRest, "--format", "9:16");
      const voiceId = getFlag(sRest, "--voice", "");
      const voiceMode = getFlag(sRest, "--voice-mode", "cloned");
      const sketchCount = Number(getFlag(sRest, "--count", "4")) || 4;
      const body = {
        ...(epRaw ? { episodeNumber: Number(epRaw) } : {}),
        ...(projectId ? { projectId } : {}),
        ...(title ? { title } : {}),
        format,
        sketchCount,
        ...(voiceId ? { voice: { voiceId, mode: voiceMode } } : {}),
      };
      const out = await callVideoStudio("POST", "/api/series/aquarium/episodes", body, { timeoutMs: 120000 });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Created ${out.episode.projectId} (Ep ${out.episode.episodeNumber}): ${out.episode.title}`);
      console.log(`Sketches: ${(out.episode.sketchIds || []).join(", ")}`);
      console.log(`Missing assets: ${out.assets.missingAssets.length ? out.assets.missingAssets.join(", ") : "none"}`);
      if (hasFlag(sRest, "--render")) {
        const quality = getFlag(sRest, "--quality", "draft");
        const rendered = await callVideoStudio(
          "POST",
          `/api/projects/${encodeURIComponent(out.episode.projectId)}/build`,
          { quality, note: `Series Ep ${out.episode.episodeNumber} ${quality} render` },
          { timeoutMs: 900000 }
        );
        console.log(`Rendered ${out.episode.projectId} ${rendered.build ? rendered.build.revision : ""} (${quality}).`);
      }
      return;
    }
    throw new Error(`Unknown series subcommand '${act}' (expected status|create)`);
  }

  if (sub === "burner") {
    const act = String(rest[0] || "status").toLowerCase();
    const bRest = rest.slice(1);
    if (act === "status") {
      const refresh = hasFlag(bRest, "--refresh");
      const out = await callVideoStudio("GET", `/api/burner/status${refresh ? "?refresh=1" : ""}`);
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Token Burner: ${out.enabled ? "ENABLED" : "PAUSED"} · loop=${out.loopRunning ? "on" : "off"} · last=${out.lastResult || "-"}`);
      console.log(`Plan: ${out.plan ? out.plan.summary : "-"}`);
      for (const p of Object.values((out.plan && out.plan.pools) || {})) {
        const wk = p.weeklyPct !== null && p.weeklyPct !== undefined ? `${p.weeklyPct}% (${p.weeklyHoursLeft ?? "?"}h left)` : "n/a";
        const fh = p.fiveHourPct !== null && p.fiveHourPct !== undefined ? `${p.fiveHourPct}%` : "n/a";
        const hasPace = p.expectedWeeklyPct !== null && p.expectedWeeklyPct !== undefined && p.weeklySurplusPct !== null && p.weeklySurplusPct !== undefined;
        const surplusVal = hasPace ? Number(p.weeklySurplusPct) : null;
        const pacePart = hasPace ? `, pace=${p.expectedWeeklyPct}% surplus=${surplusVal >= 0 ? "+" : ""}${surplusVal}%` : "";
        console.log(`  - ${p.pool.toUpperCase()} [${p.status}]: weekly=${wk}${pacePart}, 5h=${fh}, burnable=${p.burnableWeeklyPct ?? 0}%/${p.burnable5hPct ?? 0}%, passesNow=${p.estimatedPassesNow ?? 0}, model=${p.recommendedModel || "-"}, cooldown=${p.recommendedCooldownSec ?? "-"}s`);
      }
      if (out.activeJob) {
        console.log(`Active Spin #${out.activeJob.spinNumber} [${out.activeJob.phase}]: ${out.activeJob.projectId} via ${out.activeJob.model} (${out.activeJob.status})`);
      } else if (out.activeProjectId) {
        const q = out.activeProjectQuality;
        console.log(`Target Project: ${out.activeProjectId}${q ? ` (composite=${q.compositeScore}, audit=${q.auditScore ?? "?"}, truth=${q.truthScore ?? "?"}, pkg=${q.packagingScore ?? "?"}, fails=${q.totalFailCount})` : ""}`);
      }
      if (out.history && out.history.length) {
        console.log("Recent Spins:");
        for (const h of out.history.slice(0, 5)) {
          console.log(`  - ${h.projectId} #${h.spinNumber} [${h.phase}] ${h.model}: ${h.status} score=${h.scoreBefore ?? "?"}->${h.scoreAfter ?? "?"} dWk=${h.weeklyDeltaPct ?? "?"}%`);
        }
      }
      return;
    }
    if (act === "start") {
      const projectId = getFlag(bRest, "--project", "");
      const spinNow = !hasFlag(bRest, "--no-spin");
      const out = await callVideoStudio("POST", "/api/burner/start", {
        ...(projectId ? { projectId } : {}),
        spinNow,
      });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Token Burner ENABLED.${out.tick ? ` Action: ${out.tick.action}${out.tick.activeJob ? ` (${out.tick.activeJob.projectId} [${out.tick.activeJob.phase}] via ${out.tick.activeJob.model})` : ` (${out.tick.reason || ""})`}` : ""}`);
      return;
    }
    if (act === "stop") {
      const cancelActive = hasFlag(bRest, "--cancel");
      const out = await callVideoStudio("POST", "/api/burner/stop", { cancelActive });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Token Burner PAUSED.${cancelActive ? " Cancelled active spin if running." : ""}`);
      return;
    }
    if (act === "spin") {
      const projectId = getFlag(bRest, "--project", "");
      const dryRun = hasFlag(bRest, "--dry-run");
      const out = await callVideoStudio("POST", "/api/burner/tick", {
        force: !dryRun,
        dryRun,
        ...(projectId ? { projectId } : {}),
      });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      if (dryRun) {
        if (out.action === "would_enqueue") {
          console.log(`DRY RUN: would spin #${out.spinNumber} [${out.phase}] on '${out.projectId}' (${out.selectionReason}) using ${out.model} (${out.pool}, tier=${out.tier})`);
          console.log(`Plan: ${out.plan ? out.plan.summary : "-"}`);
        } else {
          console.log(`DRY RUN: ${out.action} (${out.reason || "ok"})`);
        }
        return;
      }
      console.log(`Burner spin result: ${out.action}${out.activeJob ? ` — #${out.activeJob.spinNumber} [${out.activeJob.phase}] on ${out.activeJob.projectId} via ${out.activeJob.model} (job ${out.activeJob.jobId})` : ` (${out.reason || ""})`}`);
      return;
    }
    if (act === "config") {
      const patch = {};
      const parseBool = (v) => /^(1|true|yes|on)$/i.test(String(v));
      if (hasFlag(bRest, "--reserve-weekly")) patch.reserveWeeklyPct = Number(getFlag(bRest, "--reserve-weekly"));
      if (hasFlag(bRest, "--reserve-5h")) patch.reserve5hPct = Number(getFlag(bRest, "--reserve-5h"));
      if (hasFlag(bRest, "--min-reserve")) patch.minReserveFloorPct = Number(getFlag(bRest, "--min-reserve"));
      if (hasFlag(bRest, "--sprint-hours")) patch.weeklySprintHours = Number(getFlag(bRest, "--sprint-hours"));
      if (hasFlag(bRest, "--conserve-on-deficit")) patch.conserveOnDeficit = parseBool(getFlag(bRest, "--conserve-on-deficit"));
      if (hasFlag(bRest, "--min-weekly-surplus")) patch.minWeeklySurplusPct = Number(getFlag(bRest, "--min-weekly-surplus"));
      if (hasFlag(bRest, "--cross-pool-buffer")) patch.crossPoolScarcityBufferPct = Number(getFlag(bRest, "--cross-pool-buffer"));
      if (hasFlag(bRest, "--min-spins")) patch.minSpinsPerVideo = Number(getFlag(bRest, "--min-spins"));
      if (hasFlag(bRest, "--max-spins")) patch.maxSpinsPerVideo = Number(getFlag(bRest, "--max-spins"));
      if (hasFlag(bRest, "--perfection")) patch.perfectionScore = Number(getFlag(bRest, "--perfection"));
      if (hasFlag(bRest, "--format")) patch.defaultFormat = getFlag(bRest, "--format");
      if (hasFlag(bRest, "--pools")) patch.allowedPools = getFlag(bRest, "--pools").split(",").map((s) => s.trim()).filter(Boolean);
      if (hasFlag(bRest, "--sources")) patch.sources = getFlag(bRest, "--sources").split(",").map((s) => s.trim()).filter(Boolean);
      if (hasFlag(bRest, "--pin")) patch.pinnedProjectId = getFlag(bRest, "--pin");
      if (hasFlag(bRest, "--unpin")) patch.pinnedProjectId = "";
      if (hasFlag(bRest, "--yield")) patch.yieldToInteractive = parseBool(getFlag(bRest, "--yield"));
      if (hasFlag(bRest, "--auto-publish")) patch.autoPublish = parseBool(getFlag(bRest, "--auto-publish"));
      const out = Object.keys(patch).length
        ? await callVideoStudio("PUT", "/api/burner/config", patch)
        : await callVideoStudio("GET", "/api/burner/config");
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(JSON.stringify(out.config, null, 2));
      return;
    }
    if (act === "queue") {
      const qAct = String(bRest[0] || "list").toLowerCase();
      const qRest = bRest.slice(1);
      if (qAct === "list") {
        const out = await callVideoStudio("GET", "/api/burner/config");
        const q = (out.config && out.config.topicQueue) || [];
        if (asJson) return console.log(JSON.stringify({ ok: true, topicQueue: q }, null, 2));
        if (!q.length) return console.log("Token Burner topic queue is empty.");
        for (const item of q) console.log(`  - [${item.id}] (${item.format}) ${item.title}`);
        return;
      }
      if (qAct === "add") {
        const title = positionalArgs(qRest, ["--ramble", "--format", "--style"]).join(" ").trim();
        if (!title) throw new Error('Usage: clusterctl video burner queue add "<title>" [--ramble "..."] [--format 9:16|16:9]');
        const out = await callVideoStudio("POST", "/api/burner/queue", {
          title,
          ramble: getFlag(qRest, "--ramble", ""),
          format: getFlag(qRest, "--format", "9:16"),
          style: getFlag(qRest, "--style", "layered-2d"),
        });
        if (asJson) return console.log(JSON.stringify(out, null, 2));
        console.log(`Queued [${out.item.id}]: ${out.item.title} (${out.item.format})`);
        return;
      }
      if (qAct === "remove") {
        const tid = String(qRest[0] || "").trim();
        if (!tid) throw new Error("Usage: clusterctl video burner queue remove <id>");
        const out = await callVideoStudio("DELETE", `/api/burner/queue/${encodeURIComponent(tid)}`);
        if (asJson) return console.log(JSON.stringify(out, null, 2));
        console.log(`Removed queued topic '${tid}'.`);
        return;
      }
      throw new Error(`Unknown burner queue subcommand '${qAct}' (expected list|add|remove)`);
    }
    if (act === "reset-project") {
      const pid = String(bRest[0] || "").trim();
      if (!pid) throw new Error("Usage: clusterctl video burner reset-project <projectId>");
      const out = await callVideoStudio("POST", "/api/burner/reset-project", { projectId: pid });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Reset burner spin state for '${pid}'.`);
      return;
    }
    throw new Error(`Unknown burner subcommand '${act}' (expected status|start|stop|spin|config|queue|reset-project)`);
  }

  if (sub === "motion-ref") {
    const act = String(rest[0] || "list").toLowerCase();
    const mRest = rest.slice(1);
    if (act === "list") {
      const qs = new URLSearchParams();
      if (hasFlag(mRest, "--q")) qs.set("q", getFlag(mRest, "--q"));
      if (hasFlag(mRest, "--family")) qs.set("family", getFlag(mRest, "--family"));
      const suf = qs.toString() ? `?${qs.toString()}` : "";
      const out = await callVideoStudio("GET", `/api/motion-refs${suf}`);
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      const items = Array.isArray(out.items) ? out.items : [];
      if (!items.length) return console.log("No motion reference clips in library.");
      for (const it of items) {
        console.log(`  - [${it.id}] ${it.label || it.id} (${it.durationSec || "?"}s, ${it.dominantHz || 0}Hz, ${it.extractorTier || "local-tier1"})`);
      }
      return;
    }
    if (act === "search") {
      const query = positionalArgs(mRest, ["--creature", "--action", "--family", "--limit"]).join(" ").trim();
      const body = {
        query,
        creature: getFlag(mRest, "--creature", "") || undefined,
        action: getFlag(mRest, "--action", "") || undefined,
        family: getFlag(mRest, "--family", "") || undefined,
        limit: hasFlag(mRest, "--limit") ? Number(getFlag(mRest, "--limit", "8")) : 8,
      };
      const out = await callVideoStudio("POST", "/api/motion-refs/search", body);
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Motion ref search "${out.query}" (channels: ${(out.channels || []).join(", ") || "none"}):`);
      for (const it of out.items || []) {
        console.log(`  - [${it.source}] ${it.title} (${it.durationSec || "?"}s) -> ${it.url}`);
      }
      return;
    }
    if (act === "import") {
      const target = positionalArgs(mRest, ["--label", "--creature", "--action", "--family", "--trim-start", "--trim-end", "--tier"])[0];
      if (!target) {
        throw new Error(
          "Usage: clusterctl video motion-ref import <url-or-file> [--label ...] [--creature ...] [--action ...] [--family ...] [--trim-start N] [--trim-end N] [--flip]"
        );
      }
      const isUrl = /^https?:\/\//i.test(target);
      const body = {
        sourceType: isUrl ? "url" : "upload",
        label: getFlag(mRest, "--label", "") || undefined,
        creature: getFlag(mRest, "--creature", "") || undefined,
        action: getFlag(mRest, "--action", "") || undefined,
        family: getFlag(mRest, "--family", "") || undefined,
        trimStartSec: hasFlag(mRest, "--trim-start") ? Number(getFlag(mRest, "--trim-start", "0")) : 0,
        trimEndSec: hasFlag(mRest, "--trim-end") ? Number(getFlag(mRest, "--trim-end")) : null,
        flipRefX: hasFlag(mRest, "--flip"),
        tier: getFlag(mRest, "--tier", "local"),
      };
      if (isUrl) {
        body.url = target;
      } else {
        const abs = path.resolve(target);
        if (!fs.existsSync(abs)) throw new Error(`Reference file not found: ${abs}`);
        body.filename = path.basename(abs);
        body.videoBase64 = fs.readFileSync(abs).toString("base64");
      }
      const out = await callVideoStudio("POST", "/api/motion-refs/import", body, { timeoutMs: 120000 });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Imported motion ref [${out.meta.id}] ${out.meta.label} (${out.meta.durationSec}s, ${out.meta.dominantHz || 0}Hz, tier=${out.meta.extractorTier})`);
      return;
    }
    if (act === "extract") {
      const refId = String(mRest[0] || "").trim();
      if (!refId) throw new Error("Usage: clusterctl video motion-ref extract <refId> [--tier local|gpu|auto] [--flip]");
      const body = {
        tier: getFlag(mRest, "--tier", "local"),
        ...(hasFlag(mRest, "--flip") ? { flipRefX: true } : {}),
      };
      const out = await callVideoStudio("POST", `/api/motion-refs/${encodeURIComponent(refId)}/extract`, body, { timeoutMs: 120000 });
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Re-extracted [${out.meta.id}]: dominantHz=${out.meta.dominantHz || 0} tier=${out.meta.extractorTier}`);
      return;
    }
    if (act === "delete") {
      const refId = String(mRest[0] || "").trim();
      if (!refId) throw new Error("Usage: clusterctl video motion-ref delete <refId>");
      const out = await callVideoStudio("DELETE", `/api/motion-refs/${encodeURIComponent(refId)}`);
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Deleted motion ref '${refId}'.`);
      return;
    }
    throw new Error(`Unknown motion-ref subcommand '${act}' (expected list|search|import|extract|delete)`);
  }

  if (sub === "motion-fit") {
    const act = String(rest[0] || "run").toLowerCase();
    const mRest = rest.slice(1);
    const projectId = getFlag(mRest, "--project", "");
    const sceneId = getFlag(mRest, "--scene", "");
    const actorId = getFlag(mRest, "--actor", "");
    const refId = getFlag(mRest, "--ref", "");

    if (act === "evaluate") {
      if (!projectId || !sceneId || !actorId || !refId) {
        throw new Error("Usage: clusterctl video motion-fit evaluate --project <id> --scene <sid> --actor <aid> --ref <refId>");
      }
      const out = await callVideoStudio(
        "POST",
        `/api/projects/${encodeURIComponent(projectId)}/manual/scenes/${encodeURIComponent(sceneId)}/motion-fit/evaluate`,
        { actorId, refId }
      );
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Motion Fit Score (${actorId} vs ${refId}): ${out.fitScore}/100 ${JSON.stringify(out.subScores)}`);
      return;
    }
    if (act === "run") {
      if (!projectId || !sceneId || !actorId || !refId) {
        throw new Error("Usage: clusterctl video motion-fit run --project <id> --scene <sid> --actor <aid> --ref <refId> [--iters 60] [--cadence] [--approve]");
      }
      const iters = hasFlag(mRest, "--iters") ? Number(getFlag(mRest, "--iters", "60")) : 60;
      const out = await callVideoStudio(
        "POST",
        `/api/projects/${encodeURIComponent(projectId)}/manual/scenes/${encodeURIComponent(sceneId)}/motion-fit/optimize`,
        {
          actorId,
          refId,
          maxIterations: iters,
          allowCadenceTune: hasFlag(mRest, "--cadence"),
          sync: true,
        },
        { timeoutMs: 180000 }
      );
      let approved = null;
      if (hasFlag(mRest, "--approve") && out && out.result) {
        approved = await callVideoStudio(
          "POST",
          `/api/projects/${encodeURIComponent(projectId)}/manual/scenes/${encodeURIComponent(sceneId)}/motion-fit/approve`,
          { actorId }
        );
      }
      if (asJson) return console.log(JSON.stringify({ ...out, approved }, null, 2));
      const r = out.result || {};
      const bScore = r.baseline ? r.baseline.fitScore : 0;
      const fScore = r.best ? r.best.fitScore : 0;
      console.log(`Motion Fit (${actorId} vs ${refId}): ${bScore} -> ${fScore}/100 (${r.iterations || 0} iters, ${r.elapsedMs || 0}ms)${approved ? " [APPROVED]" : ""}`);
      if (r.best && r.best.subScores) console.log(`  Sub-scores: ${JSON.stringify(r.best.subScores)}`);
      return;
    }
    if (act === "approve") {
      if (!projectId || !sceneId || !actorId) {
        throw new Error("Usage: clusterctl video motion-fit approve --project <id> --scene <sid> --actor <aid>");
      }
      const out = await callVideoStudio(
        "POST",
        `/api/projects/${encodeURIComponent(projectId)}/manual/scenes/${encodeURIComponent(sceneId)}/motion-fit/approve`,
        { actorId }
      );
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Approved motion-fit overrides for ${projectId}/${sceneId}/${actorId} (${out.diff ? out.diff.changeCount : 0} changes).`);
      return;
    }
    if (act === "compare") {
      if (!projectId || !sceneId || !refId) {
        throw new Error("Usage: clusterctl video motion-fit compare --project <id> --scene <sid> --ref <refId> [--actor <aid>]");
      }
      const out = await callVideoStudio(
        "POST",
        `/api/projects/${encodeURIComponent(projectId)}/manual/scenes/${encodeURIComponent(sceneId)}/motion-fit/render-compare`,
        { actorId, refId },
        { timeoutMs: 180000 }
      );
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log(`Rendered side-by-side comparison MP4 (labeled=${out.labeled}): ${out.videoUrl}`);
      return;
    }
    throw new Error(`Unknown motion-fit subcommand '${act}' (expected evaluate|run|approve|compare)`);
  }

  if (sub === "workbench-sync") {
    const out = await callVideoStudio("POST", "/api/workbench/sync", {});
    if (asJson) return console.log(JSON.stringify(out, null, 2));
    console.log(`Synced ${out.rowCount} videos to Waymark Workbench: ${out.waymarkUrl}`);
    return;
  }

  throw new Error(`Unknown video subcommand '${sub}'`);
}

module.exports = {
  resolveVideoStudioUrl,
  callVideoStudio,
  handleVideoCommand,
};
