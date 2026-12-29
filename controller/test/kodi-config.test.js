"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const APPLY_SCRIPT = path.join(REPO_ROOT, "scripts", "kodi-apply-config.py");

function runApply(kodiDir, extraArgs = []) {
  execFileSync(
    "python3",
    [APPLY_SCRIPT, "--kodi-dir", kodiDir, "--node-id", "test-pi", ...extraArgs],
    { encoding: "utf8" }
  );
}

test("kodi-apply-config defaults Kodi locale timezone to America/New_York and strips default=true", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kodi-tz-test-"));
  try {
    const userdataDir = path.join(tmpDir, "userdata");
    fs.mkdirSync(userdataDir, { recursive: true });
    fs.writeFileSync(
      path.join(userdataDir, "guisettings.xml"),
      `<settings version="2">
  <setting id="locale.country" default="true">UK (24h)</setting>
  <setting id="locale.timezonecountry" default="true">Britain (UK)</setting>
  <setting id="locale.timezone" default="true">Europe/London</setting>
</settings>
`,
      "utf8"
    );

    runApply(tmpDir);

    const xml = fs.readFileSync(path.join(userdataDir, "guisettings.xml"), "utf8");
    assert.match(xml, /<setting id="locale\.timezone">America\/New_York<\/setting>/);
    assert.match(xml, /<setting id="locale\.timezonecountry">United States<\/setting>/);
    assert.match(xml, /<setting id="locale\.country">USA \(12h\)<\/setting>/);
    assert.doesNotMatch(xml, /Europe\/London/);
    assert.doesNotMatch(xml, /Britain \(UK\)/);
    assert.ok(fs.existsSync(path.join(userdataDir, "advancedsettings.xml")));
    assert.ok(fs.existsSync(path.join(userdataDir, "favourites.xml")));
    assert.ok(fs.existsSync(path.join(userdataDir, "sources.xml")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("kodi-apply-config supports custom --timezone override", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kodi-tz-custom-"));
  try {
    runApply(tmpDir, ["--timezone", "America/Chicago"]);
    const xml = fs.readFileSync(path.join(tmpDir, "userdata", "guisettings.xml"), "utf8");
    assert.match(xml, /<setting id="locale\.timezone">America\/Chicago<\/setting>/);
    assert.match(xml, /<setting id="locale\.timezonecountry">United States<\/setting>/);
    assert.match(xml, /<setting id="locale\.country">USA \(12h\)<\/setting>/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
