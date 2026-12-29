#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const REPO_URL = "https://github.com/tekjanson/pocket-cloud-civic-voice.git";
const defaultRepoDir = path.resolve(__dirname, "..", "..", "pocket-cloud-civic-voice");
const civicRepoDir = process.env.CIVIC_VOICE_REPO
  ? path.resolve(process.env.CIVIC_VOICE_REPO)
  : defaultRepoDir;
const binPath = path.join(civicRepoDir, "bin", "civic-voice.js");

if (!fs.existsSync(binPath)) {
  console.error(`ERROR: civic-voice CLI not found at ${binPath}`);
  console.error(`Clone it next to Pocket Cloud (or set CIVIC_VOICE_REPO):`);
  console.error(`  git clone ${REPO_URL} "${defaultRepoDir}"`);
  console.error(`  node "${defaultRepoDir}/bin/civic-voice.js" install --harness agy --mcp-only`);
  process.exit(1);
}

const res = spawnSync(process.execPath, [binPath, ...process.argv.slice(2)], {
  cwd: civicRepoDir,
  stdio: "inherit",
});
process.exit(res.status ?? 1);
