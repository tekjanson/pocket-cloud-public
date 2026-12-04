#!/usr/bin/env node
"use strict";

/* ============================================================
   interaction-audit.js — Behavioral-parity & DOM safety guard
   for Pocket Cloud frontend apps & Agent UI.
   ============================================================ */

const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..");

function collectTargets() {
  const jsFiles = [];
  const htmlFiles = [];
  const cssFiles = [];

  const appsDir = path.join(REPO_ROOT, "apps");
  if (fs.existsSync(appsDir)) {
    for (const ent of fs.readdirSync(appsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const pub = path.join(appsDir, ent.name, "public");
      if (!fs.existsSync(pub)) continue;
      for (const f of fs.readdirSync(pub, { withFileTypes: true })) {
        if (!f.isFile()) continue;
        const full = path.join(pub, f.name);
        if (f.name.endsWith(".js") || f.name.endsWith(".mjs")) jsFiles.push(full);
        else if (f.name.endsWith(".html")) htmlFiles.push(full);
        else if (f.name.endsWith(".css")) cssFiles.push(full);
      }
    }
  }

  const agentPub = path.join(REPO_ROOT, "agent", "public");
  if (fs.existsSync(agentPub)) {
    for (const f of fs.readdirSync(agentPub, { withFileTypes: true })) {
      if (!f.isFile()) continue;
      const full = path.join(agentPub, f.name);
      if (f.name.endsWith(".js")) jsFiles.push(full);
      else if (f.name.endsWith(".html")) htmlFiles.push(full);
      else if (f.name.endsWith(".css")) cssFiles.push(full);
    }
  }
  return { jsFiles, htmlFiles, cssFiles };
}

function runInteractionAudit() {
  const issues = [];
  const { jsFiles, htmlFiles, cssFiles } = collectTargets();

  // 1. Agent UI modular split check
  if (fs.existsSync(path.join(REPO_ROOT, "agent", "ui.html"))) {
    issues.push("agent/ui.html: legacy monolith must remain split into agent/public/{index.html,styles.css,app.js}");
  }
  for (const reqFile of ["index.html", "styles.css", "app.js"]) {
    if (!fs.existsSync(path.join(REPO_ROOT, "agent", "public", reqFile))) {
      issues.push(`agent/public/${reqFile}: missing split agent UI file`);
    }
  }

  // 2. HTTP-safe clipboard parity + unescaped dynamic innerHTML check
  const DIRECT_CLIPBOARD = /navigator\s*\.\s*clipboard\s*\.\s*writeText\s*\(/;
  const SAFE_EXPR_RE = /\b(?:esc|escapeHtml|escHtml|encodeURIComponent|Number|Math\.|fmt[A-Z]|format[A-Z]|render[A-Z])|Html\b|Rows\b|Items\b|Cards\b|Chips\b|List\b/;

  for (const file of jsFiles) {
    const rel = path.relative(REPO_ROOT, file);
    const src = fs.readFileSync(file, "utf8");
    const lines = src.split("\n");

    for (let i = 0; i < lines.length; i += 1) {
      if (DIRECT_CLIPBOARD.test(lines[i])) {
        const ctx = lines.slice(Math.max(0, i - 4), Math.min(lines.length, i + 4)).join("\n");
        if (!ctx.includes("fallbackCopyText") && !ctx.includes("copyTextToClipboard")) {
          issues.push(`${rel}:${i + 1}: direct navigator.clipboard.writeText() fails on http://pocket-cloud.local; use PocketUI.copyTextToClipboard() or fallback`);
        }
      }
    }

    const re = /\.innerHTML\s*=\s*`([^`]*)`/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const body = m[1];
      const exprs = [...body.matchAll(/\$\{([^}]+)\}/g)].map((x) => x[1].trim());
      for (const expr of exprs) {
        if (SAFE_EXPR_RE.test(expr)) continue;
        // Allow pure string ternary expressions (including chained ternaries)
        if (/^(?:[^?:]+\?\s*["'][^"']*["']\s*:\s*)+["'][^"']*["']$/.test(expr)) continue;
        // Allow pre-built array .join(...) expressions and static lookup maps
        if (/\.join\(["'][^"']*["']\)/.test(expr) || /^[A-Z_]+\[[^\]]+\]\s*\|\|\s*["']#[0-9a-fA-F]+["']$/.test(expr)) continue;
        // Allow numeric/count/status expressions and arithmetic sums
        if (/^[a-zA-Z0-9_.]+(?:\s*\+\s*[a-zA-Z0-9_.]+)+$/.test(expr)) continue;
        if (/^(?:[a-zA-Z0-9_.]+\.(?:length|port|count|portCount|version|verificationPct|verifiedCount|totalNodes|connectedComponents|inferredEdgeCount|durationSec)|w|h|pts|minV|maxV|BASE|kind|Date\.now\(\))$/.test(expr)) continue;
        if (/\?\?\s*(?:0|"-")/.test(expr) || /\|\|\s*0\b/.test(expr)) continue;
        const ln = src.slice(0, m.index).split("\n").length;
        issues.push(`${rel}:${ln}: dynamic innerHTML interpolates unescaped expression '${expr.slice(0, 60)}' — wrap with esc()/escHtml()`);
      }
    }
  }

  // 3. Shared tokens load order + canonical --bg check
  for (const htmlFile of htmlFiles) {
    const rel = path.relative(REPO_ROOT, htmlFile);
    if (rel.startsWith("agent/") || rel.endsWith("/player.html")) continue;
    const html = fs.readFileSync(htmlFile, "utf8");
    const tokIdx = html.indexOf("shared-ui/tokens.css");
    const styIdx = html.indexOf("styles.css");
    if (tokIdx < 0) {
      issues.push(`${rel}: missing ./shared-ui/tokens.css link`);
    } else if (styIdx >= 0 && tokIdx > styIdx) {
      issues.push(`${rel}: ./shared-ui/tokens.css must be linked BEFORE ./styles.css`);
    }
  }

  for (const cssFile of cssFiles) {
    const rel = path.relative(REPO_ROOT, cssFile);
    if (rel.startsWith("agent/") || rel.endsWith("/player.css")) continue;
    const css = fs.readFileSync(cssFile, "utf8");
    const bgMatch = css.match(/^\s*--bg\s*:\s*(#[0-9a-fA-F]{3,8})\s*;/m);
    if (bgMatch && bgMatch[1].toLowerCase() !== "#050811") {
      issues.push(`${rel}: drifted --bg value '${bgMatch[1]}' (inherit canonical #050811 from shared-ui/tokens.css)`);
    }
  }

  return {
    ok: issues.length === 0,
    checked: { js: jsFiles.length, html: htmlFiles.length, css: cssFiles.length },
    issues,
  };
}

function main() {
  const jsonOut = process.argv.includes("--json");
  const res = runInteractionAudit();
  if (jsonOut) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.ok) {
    console.log(`✅ Interaction & DOM safety audit passed (${res.checked.js} JS, ${res.checked.html} HTML, ${res.checked.css} CSS).`);
  } else {
    console.error(`❌ Interaction audit found ${res.issues.length} issue(s):`);
    for (const iss of res.issues) console.error(`  - ${iss}`);
  }
  if (!res.ok) process.exit(1);
}

if (require.main === module) {
  main();
}

module.exports = { runInteractionAudit };
