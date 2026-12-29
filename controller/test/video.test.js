"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { handleVideoCommand } = require("../lib/video");

test("clusterctl video validates required arguments", async () => {
  await assert.rejects(() => handleVideoCommand(["create"]), /Usage: clusterctl video create/);
  await assert.rejects(() => handleVideoCommand(["render"]), /Usage: clusterctl video render/);
  await assert.rejects(() => handleVideoCommand(["feedback", "demo"]), /Usage: clusterctl video feedback/);
  await assert.rejects(() => handleVideoCommand(["publish"]), /Usage: clusterctl video publish/);
  await assert.rejects(() => handleVideoCommand(["unknown-sub"]), /Unknown video subcommand/);
});
