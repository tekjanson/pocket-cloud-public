#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { execFileSync, spawnSync } = require("child_process");
const { runInteractionAudit } = require("./interaction-audit");

const REPO_ROOT = path.resolve(__dirname, "..");

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function collectFiles(dir, exts, skipDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectFiles(full, exts, skipDirs, out);
    } else if (ent.isFile() && exts.some((e) => ent.name.endsWith(e))) {
      out.push(full);
    }
  }
  return out;
}

function runAudit({ runGates = false } = {}) {
  const issues = [];
  const checks = [];

  const catalogPath = path.join(REPO_ROOT, "apps", "catalog.json");
  const catalog = fs.existsSync(catalogPath) ? JSON.parse(fs.readFileSync(catalogPath, "utf8")) : { apps: {} };
  const apps = catalog.apps || {};
  const nativeApps = Object.entries(apps).filter(([, spec]) => {
    if (!spec || !spec.sourceDir || spec.sourceDir.startsWith("..")) return false;
    return fs.existsSync(path.resolve(REPO_ROOT, spec.sourceDir));
  });

  const loaderHashes = new Map();

  for (const [name, spec] of nativeApps) {
    const appDir = path.resolve(REPO_ROOT, spec.sourceDir);
    const relApp = path.relative(REPO_ROOT, appDir);

    // 1. Canonical file layout
    const requiredFiles = [
      "package.json",
      "server.js",
      "lib/shared-loader.js",
      "public/index.html",
      "public/styles.css",
      "public/app.js",
      "test/verify.test.js",
    ];
    for (const rel of requiredFiles) {
      const p = path.join(appDir, rel);
      if (!fs.existsSync(p)) {
        issues.push(`${relApp}: missing required file '${rel}'`);
      }
    }

    // 2. Catalog <-> package.json & sharedLibs parity
    const pkgPath = path.join(appDir, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg.version !== spec.version) {
        issues.push(`${relApp}/package.json: version '${pkg.version}' !== catalog '${spec.version}'`);
      }
      if (!pkg.scripts || !pkg.scripts.test) {
        issues.push(`${relApp}/package.json: missing scripts.test`);
      }
    }
    const libs = Array.isArray(spec.sharedLibs) ? spec.sharedLibs : [];
    for (const reqLib of ["app-kit", "ui-kit"]) {
      if (!libs.includes(reqLib)) {
        issues.push(`apps/catalog.json (${name}): sharedLibs missing '${reqLib}'`);
      }
    }

    // 3. Shared loader identity
    const slPath = path.join(appDir, "lib", "shared-loader.js");
    if (fs.existsSync(slPath)) {
      const h = sha256(slPath);
      if (!loaderHashes.has(h)) loaderHashes.set(h, []);
      loaderHashes.get(h).push(name);
    }

    // 4. Server app-kit adoption
    const srvPath = path.join(appDir, "server.js");
    if (fs.existsSync(srvPath)) {
      const srv = fs.readFileSync(srvPath, "utf8");
      if (!srv.includes('loadShared("app-kit")') && !srv.includes("loadShared('app-kit')")) {
        issues.push(`${relApp}/server.js: must load shared 'app-kit'`);
      }
      if (!srv.includes("serveSharedUiAsset") && !srv.includes("createStaticHandler")) {
        issues.push(`${relApp}/server.js: must mount /shared-ui/* via appKit.serveSharedUiAsset or createStaticHandler`);
      }
    }

    // 5. HTML split & shared-ui token adoption
    const htmlPath = path.join(appDir, "public", "index.html");
    if (fs.existsSync(htmlPath)) {
      const html = fs.readFileSync(htmlPath, "utf8");
      if (/<style\b/i.test(html)) {
        issues.push(`${relApp}/public/index.html: inline <style> forbidden (move styles to public/styles.css)`);
      }
      const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter((m) => {
        const attrs = m[1] || "";
        const body = (m[2] || "").trim();
        if (/\bsrc\s*=/.test(attrs)) return false;
        if (/type\s*=\s*["'](?:importmap|application\/json)["']/i.test(attrs)) return false;
        return body.length > 0;
      });
      if (inlineScripts.length > 0) {
        issues.push(`${relApp}/public/index.html: inline logic <script> forbidden (move JS to public/app.js)`);
      }
      if (!html.includes("shared-ui/tokens.css")) {
        issues.push(`${relApp}/public/index.html: must link './shared-ui/tokens.css'`);
      }
    }
  }

  if (loaderHashes.size > 1) {
    issues.push(`apps/*/lib/shared-loader.js has ${loaderHashes.size} diverging variants (expected 1 canonical file)`);
  }
  checks.push(`Checked ${nativeApps.length} native catalog apps`);

  // 6. JS syntax check across shared/, controller/, apps/ (non-vendor), and scripts/
  const skipJs = new Set(["node_modules", ".git", ".cache", ".cluster", "vendor", "build", "tmp"]);
  const jsFiles = [
    ...collectFiles(path.join(REPO_ROOT, "shared"), [".js"], skipJs),
    ...collectFiles(path.join(REPO_ROOT, "controller"), [".js"], skipJs),
    ...collectFiles(path.join(REPO_ROOT, "scripts"), [".js"], skipJs),
  ];
  for (const [, spec] of nativeApps) {
    const appDir = path.resolve(REPO_ROOT, spec.sourceDir);
    jsFiles.push(path.join(appDir, "server.js"));
    jsFiles.push(...collectFiles(path.join(appDir, "lib"), [".js"], skipJs));
    jsFiles.push(...collectFiles(path.join(appDir, "public"), [".js"], skipJs));
  }
  const uniqueJs = Array.from(new Set(jsFiles.filter((f) => fs.existsSync(f))));
  for (const f of uniqueJs) {
    try {
      const code = fs.readFileSync(f, "utf8").replace(/^#!.*\n/, "\n");
      if (/^\s*(?:import|export)\s+/m.test(code)) {
        execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
      } else {
        new vm.Script(code, { filename: path.relative(REPO_ROOT, f) });
      }
    } catch (err) {
      const msg = err && err.stderr ? err.stderr.toString("utf8").split("\n")[0] : err.message;
      issues.push(`Syntax error in ${path.relative(REPO_ROOT, f)}: ${msg}`);
    }
  }
  checks.push(`Syntax-checked ${uniqueJs.length} JS files`);

  // 7. Repo root stray artifact check & conflict markers
  for (const ent of fs.readdirSync(REPO_ROOT)) {
    if (ent.endsWith(".log") || ent === "tmp" && fs.existsSync(path.join(REPO_ROOT, "tmp", "house-tours"))) {
      if (ent.endsWith(".log")) {
        issues.push(`Stray log file at repo root: ${ent}`);
      }
    }
  }

  const scanRoots = [
    path.join(REPO_ROOT, "shared"),
    path.join(REPO_ROOT, "controller"),
    ...(fs.existsSync(path.join(REPO_ROOT, "apps")) ? [path.join(REPO_ROOT, "apps")] : []),
    path.join(REPO_ROOT, "scripts"),
    path.join(REPO_ROOT, "agent"),
  ];
  const textFiles = [];
  for (const sr of scanRoots) {
    textFiles.push(...collectFiles(sr, [".js", ".mjs", ".css", ".html", ".sh", ".py", ".json"], skipJs));
  }
  for (const tf of textFiles) {
    const txt = fs.readFileSync(tf, "utf8");
    if (/^(<{7}\s|={7}$|>{7}\s)/m.test(txt)) {
      issues.push(`Merge conflict marker in ${path.relative(REPO_ROOT, tf)}`);
    }
  }
  checks.push(`Scanned ${textFiles.length} source files for conflict markers`);

  // 8. Interaction & DOM safety audit (XSS escaping, clipboard helper parity, clean HTML/CSS)
  const interaction = runInteractionAudit();
  checks.push(
    `Interaction & DOM safety audit (${interaction.checked.js} JS, ${interaction.checked.html} HTML, ${interaction.checked.css} CSS)`
  );
  issues.push(...interaction.issues);

  // 9. Optional external --strict gates (cbg, dbg, drift, sbg)
  if (runGates) {
    const gatesDir = process.env.POCKET_CLOUD_GATES_DIR
      ? path.resolve(process.env.POCKET_CLOUD_GATES_DIR)
      : path.resolve(REPO_ROOT, "..", ["Spam", "Apply1"].join(""));
    const runStrictGate = (label, pyDir, modArgs, targets = ["."], extraArgs = []) => {
      for (const target of targets) {
        const res = spawnSync("python3", ["-m", ...modArgs, target, ...extraArgs, "--strict"], {
          cwd: REPO_ROOT,
          env: { ...process.env, PYTHONPATH: pyDir },
          encoding: "utf8",
        });
        if (res.status !== 0) {
          issues.push(`${label} (${target}) failed:\n${(res.stdout || res.stderr || "").trim()}`);
          return;
        }
      }
      checks.push(`${label} --strict passed`);
    };

    const cbgDir = path.join(gatesDir, "chaos-be-gone");
    if (fs.existsSync(cbgDir) && fs.existsSync(path.join(REPO_ROOT, ".github", "workflows", "ci.yml"))) {
      runStrictGate("Strict Gate cbg", cbgDir, ["cbg.cli", "check"]);
    } else {
      checks.push("Strict Gate cbg skipped (not installed)");
    }

    const dbgTargets = ["apps", "shared", "controller", "agent"].filter((d) => fs.existsSync(path.join(REPO_ROOT, d)));
    const dbgDir = path.join(gatesDir, "design-be-gone");
    if (fs.existsSync(dbgDir) && fs.existsSync(path.join(REPO_ROOT, "dbg-manifest.json"))) {
      runStrictGate(
        "Strict Gate dbg",
        dbgDir,
        ["dbg.cli", "check"],
        dbgTargets,
        ["--manifest", "dbg-manifest.json"]
      );
    } else {
      checks.push("Strict Gate dbg skipped (not installed)");
    }

    const driftDir = path.join(gatesDir, "drift-be-gone");
    if (fs.existsSync(driftDir) && fs.existsSync(path.join(REPO_ROOT, "drift-manifest.json"))) {
      runStrictGate(
        "Strict Gate drift",
        driftDir,
        ["drift.cli", "check"],
        ["shared", "controller", "agent"],
        ["--manifest", "drift-manifest.json"]
      );
    } else {
      checks.push("Strict Gate drift skipped (not installed)");
    }

    const sbgSrc = path.join(gatesDir, "slop-be-gone", "src");
    if (fs.existsSync(sbgSrc) && fs.existsSync(path.join(REPO_ROOT, "sbg-manifest.json"))) {
      runStrictGate("Strict Gate sbg", sbgSrc, ["sbg.cli", "check"], ["."], ["--manifest", "sbg-manifest.json"]);
    } else {
      checks.push("Strict Gate sbg skipped (not installed)");
    }
  }

  return { ok: issues.length === 0, issues, checks };
}

function main() {
  const args = process.argv.slice(2);
  const runGates = args.includes("--gates");
  const jsonOut = args.includes("--json");
  const res = runAudit({ runGates });

  if (jsonOut) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    for (const c of res.checks) console.log(`  ✓ ${c}`);
    if (res.ok) {
      console.log("✅ Pocket Cloud audit passed (0 violations).");
    } else {
      console.error(`\n❌ Pocket Cloud audit found ${res.issues.length} violation(s):`);
      for (const iss of res.issues) console.error(`  - ${iss}`);
    }
  }
  if (!res.ok) process.exit(1);
}

if (require.main === module) {
  main();
}

module.exports = { runAudit };
