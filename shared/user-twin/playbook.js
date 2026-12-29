"use strict";

const fs = require("fs");
const path = require("path");
const { getCorpusStats, ensureDir } = require("./store");

const SIGNAL_DESCRIPTIONS = Object.freeze({
  permanent_fix: "Rejects band-aid fixes; expects root-cause reliability, watchdogs, and permanent network/service fixes.",
  enshrine_in_skills: "Wants hard-won lessons codified immediately into repo skills, scripts, and automation flows.",
  dfm_printability: "3D models must split cleanly into support-free, well-tolerated, assemblable pieces with real fit margins.",
  anti_test_gaming: "Strictly rejects cosmetic/fake passes or superficial effects designed just to pass automated checks.",
  ux_clarity_mobile: "Wants uncluttered, mobile-first, readable UIs with working keyboard/focus ergonomics and zero confusion.",
  reliability_uptime: "Expects services/nodes to recover cleanly without manual intervention or repeated drops.",
  not_working: "Expects live verification before claiming something works; catches dead/broken endpoints or hardware immediately.",
  visual_polish: "Values genuine visual motion, life, and cohesive aesthetics over static slides or generic layouts.",
  scope_redirect: "Quickly pivots when an approach feels clunky or wrong-headed; prefers simple direct paths.",
  action_bias: "Prefers decisive execution ('grip it and rip it', print/deploy/ship now) over excessive back-and-forth.",
});

const BASELINE_DOMAIN_RULES = Object.freeze({
  cad: [
    "Split complex models into support-free, assemblable printable parts using pegs/sockets before reporting done.",
    "Verify physical clearances/fit tolerances (collars, ports, button icons) and Bambu AMS/filament readiness.",
  ],
  video: [
    "Pair strong generated visuals with genuine motion/animation, tight voiceover sync, and zero 'magic dust' filler.",
    "Enshrine visual/pipeline improvements back into video-studio code and skills after iteration.",
  ],
  ui: [
    "Verify mobile-first layout, keyboard snap/focus behavior, compact spacing, and real visual clarity before shipping.",
    "Audit what actually works on screen instead of assuming UI components are wired up.",
  ],
  smart_home: [
    "Configure Zigbee/MQTT/Home Hub automations end-to-end with watchdog recovery and clear physical device mappings.",
  ],
  cluster_ops: [
    "Fix root causes permanently (DNS/Tailscale/systemd/watchdogs) rather than temporary IP workarounds.",
    "Verify nodes, services, and Cloudflare/public endpoints are actually reachable end-to-end.",
  ],
  voice: [
    "Keep Polly replies concise, natural, and low-latency with accurate real-time cluster/device context.",
  ],
  hardware: [
    "Account for physical device state (USB/BT/e-ink lag/battery) and give crisp next verification checks.",
  ],
  skills_automation: [
    "Enshrine learnings into canonical skills, hooks, and deterministic gates — never tolerate fake/gamed test passes.",
  ],
  general: [
    "Verify changes end-to-end before claiming success, favor permanent fixes, and avoid unnecessary friction.",
  ],
});

function trimExcerpt(text, maxLen = 180) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function loadPlaybook(dataDir) {
  if (!dataDir) return null;
  const p = path.join(dataDir, "playbook.json");
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    }
  } catch {}
  return null;
}

function generateSessionReview(db, { dataDir = null } = {}) {
  const stats = getCorpusStats(db);
  const rows = db
    .prepare(
      "SELECT pair_id, surface, domain, timestamp, user_request, actual_user_reply, reaction_class, is_pushback, pushback_signals_json FROM interactions ORDER BY timestamp DESC"
    )
    .all();

  const signalCounts = new Map();
  const signalExamples = new Map();

  for (const r of rows) {
    let sigs = [];
    try {
      sigs = JSON.parse(r.pushback_signals_json || "[]");
    } catch {}
    for (const s of sigs) {
      signalCounts.set(s, (signalCounts.get(s) || 0) + 1);
      if (!signalExamples.has(s)) signalExamples.set(s, []);
      if (signalExamples.get(s).length < 3 && r.is_pushback) {
        signalExamples.get(s).push({
          domain: r.domain,
          surface: r.surface,
          date: String(r.timestamp || "").slice(0, 10),
          reply: trimExcerpt(r.actual_user_reply, 160),
        });
      }
    }
  }

  const topSignals = Array.from(signalCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([signal, count]) => ({
      signal,
      count,
      meaning: SIGNAL_DESCRIPTIONS[signal] || "",
      examples: signalExamples.get(signal) || [],
    }));

  const lines = [
    "# Pocket Cloud Historical Session Review",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    "## 1. Corpus Overview",
    `- **Total interaction pairs**: ${stats.totalPairs}`,
    `- **Embedded pairs**: ${stats.embeddedPairs}`,
    `- **Pushback / redirect pairs**: ${stats.pushbackCount} (${(stats.pushbackRate * 100).toFixed(1)}%)`,
    "",
    "## 2. Breakdown by Surface",
    "| Surface | Pairs | Pushbacks | Pushback Rate |",
    "|---|---:|---:|---:|",
  ];

  for (const s of stats.bySurface) {
    const rate = s.count > 0 ? ((s.pushbacks / s.count) * 100).toFixed(1) : "0.0";
    lines.push(`| ${s.surface} | ${s.count} | ${s.pushbacks} | ${rate}% |`);
  }

  lines.push("", "## 3. Breakdown by Domain", "| Domain | Pairs | Pushbacks | Pushback Rate |", "|---|---:|---:|---:|");
  for (const d of stats.byDomain) {
    const rate = d.count > 0 ? ((d.pushbacks / d.count) * 100).toFixed(1) : "0.0";
    lines.push(`| ${d.domain} | ${d.count} | ${d.pushbacks} | ${rate}% |`);
  }

  lines.push("", "## 4. Reaction Class Distribution", "| Reaction Class | Count |", "|---|---:|");
  for (const r of stats.byReaction) {
    lines.push(`| ${r.reactionClass} | ${r.count} |`);
  }

  lines.push("", "## 5. Top Recurring User Pushback Triggers");
  for (const ts of topSignals) {
    lines.push(`- **${ts.signal}** (${ts.count} hits): ${ts.meaning}`);
    for (const ex of ts.examples.slice(0, 2)) {
      lines.push(`  - [${ex.date} ${ex.domain}/${ex.surface}] "${ex.reply}"`);
    }
  }

  const markdown = lines.join("\n") + "\n";
  if (dataDir) {
    ensureDir(dataDir);
    fs.writeFileSync(path.join(dataDir, "session-review.md"), markdown, "utf8");
  }

  return { stats, topSignals, markdown };
}

async function distillPlaybook(db, { dataDir = null, localAi = null, model = "qwen2.5:3b" } = {}) {
  const stats = getCorpusStats(db);
  const domains = {};

  for (const dRow of stats.byDomain) {
    const dom = dRow.domain;
    const pushRows = db
      .prepare(
        "SELECT pair_id, user_request, actual_user_reply, pushback_signals_json, timestamp FROM interactions WHERE domain = ? AND is_pushback = 1 ORDER BY timestamp DESC LIMIT 12"
      )
      .all(dom);

    const sigMap = new Map();
    const examples = [];
    for (const r of pushRows) {
      let sigs = [];
      try {
        sigs = JSON.parse(r.pushback_signals_json || "[]");
      } catch {}
      for (const s of sigs) sigMap.set(s, (sigMap.get(s) || 0) + 1);
      if (examples.length < 4) {
        examples.push({
          pairId: r.pair_id,
          request: trimExcerpt(r.user_request, 120),
          reply: trimExcerpt(r.actual_user_reply, 170),
        });
      }
    }

    const topSignals = Array.from(sigMap.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([sig]) => sig);

    const baseline = BASELINE_DOMAIN_RULES[dom] || BASELINE_DOMAIN_RULES.general;
    const signalRules = topSignals.map((s) => SIGNAL_DESCRIPTIONS[s]).filter(Boolean);

    let firstTryExpectations = Array.from(new Set([...baseline, ...signalRules])).slice(0, 5);
    let avoid = [];

    if (localAi && typeof localAi.extractJson === "function" && pushRows.length >= 2) {
      const sampleText = pushRows
        .slice(0, 6)
        .map((r, i) => `${i + 1}. Req: "${trimExcerpt(r.user_request, 90)}" -> User pushed back: "${trimExcerpt(r.actual_user_reply, 140)}"`)
        .join("\n");
      const res = await localAi.extractJson({
        model,
        timeoutMs: 8000,
        system:
          "You distill concise engineering expectations from a user's historical pushback messages. Return strict JSON: {\"expectations\":[string],\"avoid\":[string]}. Max 4 short bullets each.",
        prompt: `Domain: ${dom}\nRecent user pushbacks:\n${sampleText}`,
      });
      if (res.ok && res.data) {
        if (Array.isArray(res.data.expectations) && res.data.expectations.length) {
          firstTryExpectations = res.data.expectations.map((x) => String(x).trim()).filter(Boolean).slice(0, 5);
        }
        if (Array.isArray(res.data.avoid) && res.data.avoid.length) {
          avoid = res.data.avoid.map((x) => String(x).trim()).filter(Boolean).slice(0, 4);
        }
      }
    }

    if (!avoid.length) {
      avoid = [
        "Claiming a fix or test passed without live end-to-end verification.",
        "Offering band-aid workarounds instead of permanent root-cause or skill updates.",
      ];
    }

    domains[dom] = {
      domain: dom,
      totalPairs: dRow.count,
      pushbacks: dRow.pushbacks,
      pushbackRate: dRow.count > 0 ? Number((dRow.pushbacks / dRow.count).toFixed(3)) : 0,
      topSignals,
      firstTryExpectations,
      avoid,
      examples,
    };
  }

  const playbook = {
    version: 1,
    generatedAt: new Date().toISOString(),
    totalPairs: stats.totalPairs,
    pushbackRate: stats.pushbackRate,
    globalRules: [
      "Fix root causes permanently and verify live before reporting completion.",
      "Never game checks/tests or ship cosmetic shortcuts that fail real use.",
      "Enshrine non-obvious lessons directly into code, skills, and automated gates.",
      "Keep UI mobile-first, uncluttered, and crisp; act decisively when intent is clear.",
    ],
    domains,
  };

  const mdLines = [
    "# User Twin Behavioral Playbook",
    "",
    `Generated: ${playbook.generatedAt} | Pairs analyzed: ${playbook.totalPairs} | Overall pushback rate: ${(playbook.pushbackRate * 100).toFixed(1)}%`,
    "",
    "## Global First-Try Principles",
    ...playbook.globalRules.map((r) => `- ${r}`),
    "",
    "## Domain Playbooks",
  ];

  for (const dom of Object.keys(domains)) {
    const d = domains[dom];
    mdLines.push(`### ${dom} (${d.pushbacks}/${d.totalPairs} pushbacks, ${(d.pushbackRate * 100).toFixed(1)}%)`);
    mdLines.push("**First-Try Expectations:**");
    for (const e of d.firstTryExpectations) mdLines.push(`- ${e}`);
    mdLines.push("**Avoid:**");
    for (const a of d.avoid) mdLines.push(`- ${a}`);
    if (d.examples.length) {
      mdLines.push("**Historical Pushback Samples:**");
      for (const ex of d.examples.slice(0, 2)) {
        mdLines.push(`- "${ex.reply}"`);
      }
    }
    mdLines.push("");
  }

  const markdown = mdLines.join("\n");
  if (dataDir) {
    ensureDir(dataDir);
    fs.writeFileSync(path.join(dataDir, "playbook.json"), JSON.stringify(playbook, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(dataDir, "playbook.md"), markdown, "utf8");
  }

  return { playbook, markdown };
}

function exportLoraDataset(db, outPath) {
  const rows = db
    .prepare(
      "SELECT pair_id, surface, domain, user_request, assistant_draft, actual_user_reply, reaction_class, is_pushback FROM interactions ORDER BY timestamp ASC"
    )
    .all();

  ensureDir(path.dirname(outPath));
  const lines = [];
  for (const r of rows) {
    const sys =
      "You are the User Twin simulator. Given the user's request and the AI assistant's draft response, predict the user's reaction class, whether they will push back, and how they will respond.";
    const usr = `[Surface: ${r.surface} | Domain: ${r.domain}]\nUser Request: ${trimExcerpt(r.user_request, 600)}\n\nAssistant Draft: ${trimExcerpt(r.assistant_draft, 800)}`;
    const asst = JSON.stringify({
      reaction: r.reaction_class,
      isPushback: Boolean(r.is_pushback),
      predictedUserReply: r.actual_user_reply,
    });
    lines.push(
      JSON.stringify({
        messages: [
          { role: "system", content: sys },
          { role: "user", content: usr },
          { role: "assistant", content: asst },
        ],
      })
    );
  }

  fs.writeFileSync(outPath, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
  return { count: lines.length, outPath };
}

module.exports = {
  SIGNAL_DESCRIPTIONS,
  BASELINE_DOMAIN_RULES,
  loadPlaybook,
  generateSessionReview,
  distillPlaybook,
  exportLoraDataset,
};
