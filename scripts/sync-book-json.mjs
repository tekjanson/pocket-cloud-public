#!/usr/bin/env node
/**
 * Parse apps/blink-breaker/THE-END-OF-US.md into
 * apps/blink-breaker/public/assets/book/the-end-of-us.json
 * preserving the exact schema expected by book-reader.js and verify.test.js.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const MD_PATH = path.join(REPO, "apps", "blink-breaker", "THE-END-OF-US.md");
const JSON_PATH = path.join(REPO, "apps", "blink-breaker", "public", "assets", "book", "the-end-of-us.json");

const existing = JSON.parse(fs.readFileSync(JSON_PATH, "utf8"));
const md = fs.readFileSync(MD_PATH, "utf8");
const lines = md.split(/\r?\n/);

const chapters = [];
let cur = null;
let paraBuf = [];
let startedBody = false;

function flushPara() {
  if (!cur || !paraBuf.length) { paraBuf = []; return; }
  const text = paraBuf.join(" ").trim();
  paraBuf = [];
  if (!text) return;
  if (!cur.byline && !cur.paragraphs.length && /^\*[^*]+\*$/.test(text)) {
    cur.byline = text.slice(1, -1).trim();
    return;
  }
  cur.paragraphs.push(text);
}

for (const rawLine of lines) {
  const line = rawLine.trim();
  if (/^##\s+Prologue:\s+/.test(line)) startedBody = true;
  if (!startedBody) continue;
  if (/^##\s+/.test(line)) {
    flushPara();
    const title = line.replace(/^##\s+/, "").trim();
    const idx = chapters.length;
    const prev = existing.chapters[idx] || {};
    cur = {
      part: prev.part || 1,
      partRoman: prev.partRoman || "I",
      partTitle: prev.partTitle || "",
      title,
      byline: "",
      paragraphs: [],
    };
    chapters.push(cur);
    continue;
  }
  if (!line || line === "---") {
    flushPara();
    continue;
  }
  if (cur) paraBuf.push(line);
}
flushPara();

let totalWords = 0;
for (const ch of chapters) {
  const words = ch.paragraphs.join(" ").split(/\s+/).filter(Boolean).length;
  ch.wordCount = words;
  ch.readMin = Math.max(1, Math.round(words / 220));
  totalWords += words;
}

const out = {
  ...existing,
  totalChapters: chapters.length,
  totalWords,
  totalReadMin: Math.max(1, Math.round(totalWords / 220)),
  chapters,
};

fs.writeFileSync(JSON_PATH, JSON.stringify(out, null, 2));
console.log(`✅ Synced ${JSON_PATH}: ${chapters.length} chapters, ${totalWords} words`);
