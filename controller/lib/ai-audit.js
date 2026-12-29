"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createLocalAiClient } = require("../../shared/app-kit/local-ai");
const { classifyTranscriptPrompt, computeUsageBreakdown } = require("../../shared/agent-harness/usage-breakdown");

function readJsonSafe(filePath, fallback) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function summarizeQuotas(usageData) {
  const groups = usageData && Array.isArray(usageData.groups) ? usageData.groups : [];
  const pools = [];
  let geminiWeeklyPct = null;
  let claudeWeeklyPct = null;
  for (const g of groups) {
    const name = String((g && g.name) || "Quota Group");
    const buckets = Array.isArray(g && g.buckets) ? g.buckets : [];
    const mapped = buckets.map((b) => ({
      id: b.id,
      name: b.name,
      window: b.window,
      remainingPct: b.remainingPct,
      usedPct: b.usedPct,
      resetTime: b.resetTime || null,
    }));
    pools.push({ name, buckets: mapped });
    for (const b of mapped) {
      if (b.window === "weekly" && /gemini/i.test(name)) geminiWeeklyPct = b.remainingPct;
      if (b.window === "weekly" && /claude|gpt/i.test(name)) claudeWeeklyPct = b.remainingPct;
    }
  }
  return {
    fetchedAt: (usageData && usageData.fetchedAt) || null,
    geminiWeeklyPct,
    claudeWeeklyPct,
    pools,
  };
}

function scanBrainTranscripts({ brainDir, cutoffMs, nowMs }) {
  const categories = {};
  const heaviest = [];
  let totalConvs = 0;
  let totalBytes = 0;

  if (!brainDir || !fs.existsSync(brainDir)) {
    return { totalConvs: 0, totalKB: 0, categories: {}, heaviest: [] };
  }

  let entries = [];
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return { totalConvs: 0, totalKB: 0, categories: {}, heaviest: [] };
  }

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const tPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
    let st;
    try {
      st = fs.statSync(tPath);
    } catch {
      continue;
    }
    if (st.mtimeMs < cutoffMs) continue;

    let raw = "";
    try {
      raw = fs.readFileSync(tPath, "utf8");
    } catch {
      continue;
    }

    let firstPrompt = "";
    let userTurns = 0;
    let userChars = 0;
    for (const line of raw.split("\n")) {
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev && (ev.source === "USER" || ev.type === "USER_INPUT")) {
        userTurns += 1;
        const c = String(ev.content || "");
        userChars += c.length;
        if (!firstPrompt) firstPrompt = c;
      }
    }

    const category = classifyTranscriptPrompt(firstPrompt);
    const kb = Math.round(st.size / 1024);
    const is24h = nowMs - st.mtimeMs <= 86400000;
    if (!categories[category]) {
      categories[category] = { convs: 0, convs24h: 0, kb: 0, kb24h: 0, userTurns: 0, userChars: 0 };
    }
    const cat = categories[category];
    cat.convs += 1;
    cat.kb += kb;
    cat.userTurns += userTurns;
    cat.userChars += userChars;
    if (is24h) {
      cat.convs24h += 1;
      cat.kb24h += kb;
    }

    totalConvs += 1;
    totalBytes += st.size;
    heaviest.push({
      id: ent.name,
      category,
      kb,
      userTurns,
      avgPromptChars: userTurns > 0 ? Math.round(userChars / userTurns) : 0,
      updatedAt: new Date(st.mtimeMs).toISOString(),
    });
  }

  for (const cat of Object.values(categories)) {
    cat.avgPromptChars = cat.userTurns > 0 ? Math.round(cat.userChars / cat.userTurns) : 0;
  }

  heaviest.sort((a, b) => b.kb - a.kb);
  return {
    totalConvs,
    totalKB: Math.round(totalBytes / 1024),
    categories,
    heaviest: heaviest.slice(0, 8),
  };
}

function scanClusterSessions(sessionsData, cutoffMs) {
  const arr = Array.isArray(sessionsData)
    ? sessionsData
    : sessionsData && Array.isArray(sessionsData.sessions)
      ? sessionsData.sessions
      : Object.values(sessionsData || {});
  const byModel = {};
  const bySource = {};
  let messages = 0;

  for (const s of arr) {
    if (!s || typeof s !== "object") continue;
    const src = String(s.source || "unknown");
    const msgs = Array.isArray(s.messages) ? s.messages : [];
    for (const m of msgs) {
      if (!m) continue;
      const ts = Date.parse(m.at || m.ts || m.createdAt || s.updatedAt || 0) || 0;
      if (ts < cutoffMs) continue;
      const model = String(m.model || s.model || "unknown");
      byModel[model] = (byModel[model] || 0) + 1;
      bySource[src] = (bySource[src] || 0) + 1;
      messages += 1;
    }
  }
  return { sessionCount: arr.length, messages, byModel, bySource };
}

function scanPocketCallDb(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  try {
    const sqliteMod = require("node:" + "sqlite");
    const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    try {
      const turnsByModel = db
        .prepare("SELECT model, COUNT(*) AS count FROM turns WHERE role='assistant' GROUP BY model")
        .all();
      const workloadsByKindModel = db
        .prepare("SELECT kind, model, COUNT(*) AS count FROM workloads GROUP BY kind, model")
        .all();
      return {
        turnsByModel: turnsByModel.map((r) => ({ model: r.model || "", count: Number(r.count || 0) })),
        workloadsByKindModel: workloadsByKindModel.map((r) => ({
          kind: r.kind || "",
          model: r.model || "",
          count: Number(r.count || 0),
        })),
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function scanGuardianRuns(runsData, guardianCfg) {
  const arr = Array.isArray(runsData) ? runsData : runsData && Array.isArray(runsData.runs) ? runsData.runs : [];
  const totalRuns = arr.length;
  const failedRuns = arr.filter((r) => r && r.error).length;
  const lastRun = totalRuns ? arr[totalRuns - 1] : null;
  const staleModel = Boolean(
    guardianCfg &&
      typeof guardianCfg.model === "string" &&
      /^(?:gemini-3\.8-flash|gemini-4-hydrogen-low)/i.test(guardianCfg.model)
  );
  return {
    totalRuns,
    failedRuns,
    configuredModel: (guardianCfg && guardianCfg.model) || null,
    staleModel,
    lastRunAt: (lastRun && (lastRun.finishedAt || lastRun.startedAt)) || null,
    lastRunModel: (lastRun && lastRun.model) || null,
    lastRunError: (lastRun && lastRun.error) || null,
  };
}

function buildFindings({ quotas, localAi, transcripts, sessions, pocketCall, guardian, breakdown }) {
  const findings = [];
  if (
    quotas.geminiWeeklyPct !== null &&
    quotas.geminiWeeklyPct <= 20 &&
    quotas.claudeWeeklyPct !== null &&
    quotas.claudeWeeklyPct >= 40
  ) {
    findings.push({
      severity: "high",
      code: "quota_imbalance",
      summary: `Gemini weekly quota is ${quotas.geminiWeeklyPct}% while Claude weekly is ${quotas.claudeWeeklyPct}% — enable/keep Economy cross-pool routing active.`,
    });
  }
  if (breakdown && breakdown.windows && quotas.geminiWeeklyPct !== null && quotas.geminiWeeklyPct <= 35) {
    const win =
      (breakdown.windows["24h"] && (breakdown.windows["24h"].total.tokens > 0 || breakdown.windows["24h"].total.calls > 0)
        ? breakdown.windows["24h"]
        : breakdown.windows["7d"]) || null;
    if (win && win.automation && win.automation.sharePct >= 65) {
      const topAuto = (win.sources || []).find((s) => s.bucket === "automation");
      const topDesc = topAuto ? ` Top driver: ${topAuto.label} (${topAuto.sharePct}%).` : "";
      findings.push({
        severity: "high",
        code: "high_automation_share",
        summary: `Automation drove ${win.automation.sharePct}% of usage (${win.window}) while Gemini weekly quota is ${quotas.geminiWeeklyPct}%.${topDesc}`,
      });
    }
  }
  const pcVoice = transcripts.categories["pocket-call-voice"];
  if (pcVoice && pcVoice.avgPromptChars > 2500) {
    findings.push({
      severity: "high",
      code: "voice_prompt_bloat",
      summary: `Pocket Call voice prompts average ${pcVoice.avgPromptChars} chars/turn across ${pcVoice.convs} convs (${pcVoice.kb} KB).`,
    });
  }
  if (guardian.staleModel || (guardian.failedRuns > 0 && guardian.lastRunError && /not recognized as a known model/i.test(guardian.lastRunError))) {
    findings.push({
      severity: "high",
      code: "guardian_stale_model",
      summary: `Guardian model '${guardian.configuredModel || guardian.lastRunModel}' is invalid (${guardian.failedRuns}/${guardian.totalRuns} recent runs failed).`,
    });
  }
  if (localAi && localAi.ollama && localAi.ollama.ok) {
    const evalCat = transcripts.categories["ai-eval-judge"];
    if (evalCat && evalCat.convs > 10) {
      findings.push({
        severity: "medium",
        code: "eval_cloud_offload",
        summary: `Local GPU Ollama (${(localAi.ollama.models || []).join(", ")}) is online; ${evalCat.convs} AI eval judge runs can run locally at zero cloud quota.`,
      });
    }
  }
  const heavyOrch = sessions.byModel["gemini-pro-orchestrator-neon"] || 0;
  if (sessions.messages > 0 && heavyOrch / sessions.messages >= 0.7) {
    findings.push({
      severity: "medium",
      code: "orchestrator_default_heavy",
      summary: `${heavyOrch}/${sessions.messages} cluster AGY messages used heavy gemini-pro-orchestrator-neon.`,
    });
  }
  if (pocketCall && Array.isArray(pocketCall.workloadsByKindModel)) {
    const heavyExplore = pocketCall.workloadsByKindModel.filter(
      (w) => (w.kind === "explore" || w.kind === "cluster_action") && /orchestrator|neon-high/i.test(w.model)
    );
    const totalHeavyExplore = heavyExplore.reduce((acc, x) => acc + x.count, 0);
    if (totalHeavyExplore > 0) {
      findings.push({
        severity: "low",
        code: "heavy_light_workloads",
        summary: `${totalHeavyExplore} read-only/light Pocket Call workloads used heavy orchestrator instead of fastModel.`,
      });
    }
  }
  return findings;
}

async function runAiUsageAudit({
  days = 7,
  homeDir = os.homedir(),
  clusterDir = path.join(os.homedir(), ".cluster"),
  ollamaUrl = null,
} = {}) {
  const windowDays = Math.max(1, Math.min(30, Number(days) || 7));
  const nowMs = Date.now();
  const cutoffMs = nowMs - windowDays * 86400000;

  const usageData = readJsonSafe(path.join(clusterDir, "agy-usage.json"), {});
  const sessionsData = readJsonSafe(path.join(clusterDir, "agy-sessions.json"), []);
  const guardianRuns = readJsonSafe(path.join(clusterDir, "guardian-runs.json"), []);
  const guardianCfg = readJsonSafe(path.join(clusterDir, "guardian-config.json"), {});
  const brainDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain");
  const pcDbPath = path.join(clusterDir, "data", "pocket-call", "calls.db");

  const quotas = summarizeQuotas(usageData);
  const transcripts = scanBrainTranscripts({ brainDir, cutoffMs, nowMs });
  const sessions = scanClusterSessions(sessionsData, cutoffMs);
  const pocketCall = scanPocketCallDb(pcDbPath);
  const guardian = scanGuardianRuns(guardianRuns, guardianCfg);
  const breakdown = computeUsageBreakdown({ homeDir, clusterDir, sessions: sessionsData, nowMs });

  let localAi = null;
  try {
    localAi = await createLocalAiClient(ollamaUrl ? { ollamaUrl } : {}).health({ timeoutMs: 2500 });
  } catch (err) {
    localAi = { ok: false, error: err && err.message ? err.message : "health check failed" };
  }

  const findings = buildFindings({ quotas, localAi, transcripts, sessions, pocketCall, guardian, breakdown });

  return {
    ok: true,
    generatedAt: new Date(nowMs).toISOString(),
    windowDays,
    quotas,
    localAi,
    transcripts,
    sessions,
    pocketCall,
    guardian,
    breakdown,
    findings,
  };
}

function formatAiUsageAuditText(report) {
  const lines = [];
  lines.push(`Pocket Cloud AI Usage Audit (last ${report.windowDays}d)`);
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push("");
  lines.push("Quotas:");
  for (const p of report.quotas.pools || []) {
    const bits = (p.buckets || []).map((b) => `${b.window || b.name}: ${b.remainingPct}% left`).join(", ");
    lines.push(`  - ${p.name}: ${bits}`);
  }
  const ol = report.localAi && report.localAi.ollama;
  lines.push(
    `Local GPU Ollama: ${ol && ol.ok ? `ONLINE (${report.localAi.ollamaUrl}, models=[${(ol.models || []).join(", ")}])` : "OFFLINE"}`
  );
  if (report.breakdown && report.breakdown.windows) {
    lines.push("");
    lines.push("Manual vs Automation Breakdown:");
    const fmtTok = (n) => {
      const v = Number(n || 0);
      if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
      if (v >= 1e3) return `${Math.round(v / 1e3)}k`;
      return String(v);
    };
    for (const wk of ["5h", "24h", "7d"]) {
      const w = report.breakdown.windows[wk];
      if (!w) continue;
      lines.push(
        `  - ${wk.padEnd(3)} Manual ${w.manual.sharePct}% (${fmtTok(w.manual.tokens)} tok, ${w.manual.calls} calls) | Automation ${w.automation.sharePct}% (${fmtTok(w.automation.tokens)} tok, ${w.automation.calls} calls)`
      );
    }
    const topSources = (report.breakdown.windows["24h"] && report.breakdown.windows["24h"].sources) || [];
    if (topSources.length) {
      lines.push("  Top 24h sources:");
      for (const s of topSources.slice(0, 6)) {
        const tag = s.bucket === "automation" ? "AUTO" : "MANUAL";
        lines.push(`    - [${tag}] ${s.label}: ${fmtTok(s.tokens)} tok (${s.sharePct}%, ${s.calls} calls)`);
      }
    }
  }
  lines.push("");
  lines.push(`CLI Brain Transcripts: ${report.transcripts.totalConvs} convs, ${report.transcripts.totalKB} KB`);
  const sortedCats = Object.entries(report.transcripts.categories || {}).sort((a, b) => b[1].kb - a[1].kb);
  for (const [cat, v] of sortedCats) {
    lines.push(
      `  - ${cat.padEnd(22)} convs=${String(v.convs).padStart(4)} (24h:${String(v.convs24h).padStart(3)})  kb=${String(v.kb).padStart(6)}  avgPrompt=${v.avgPromptChars}ch`
    );
  }
  if (report.guardian) {
    lines.push("");
    lines.push(
      `Guardian: runs=${report.guardian.totalRuns}, failed=${report.guardian.failedRuns}, lastModel=${report.guardian.lastRunModel || "-"}`
    );
  }
  if (report.findings && report.findings.length) {
    lines.push("");
    lines.push("Findings:");
    for (const f of report.findings) {
      lines.push(`  [${f.severity.toUpperCase()}] ${f.code}: ${f.summary}`);
    }
  } else {
    lines.push("");
    lines.push("Findings: none (healthy token posture)");
  }
  return lines.join("\n");
}

module.exports = {
  runAiUsageAudit,
  formatAiUsageAuditText,
  classifyTranscriptPrompt,
};
