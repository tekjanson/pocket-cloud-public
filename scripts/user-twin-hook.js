#!/usr/bin/env node
"use strict";

const fs = require("fs");
const twin = require("../shared/user-twin");

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

async function main() {
  const raw = readStdin();
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  const event = String(payload.hookEventName || "");
  let result = {};
  if (event === "PreInvocation") {
    result = await twin.handlePreInvocation(payload);
  } else if (event === "Stop") {
    result = await twin.handleStop(payload);
  }

  process.stdout.write(JSON.stringify(result && typeof result === "object" ? result : {}) + "\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
