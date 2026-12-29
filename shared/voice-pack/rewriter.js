"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { REGISTERS, getDefaultDataDir, findKidSafetyIssues } = require("./corpus");
const { runAgyText, MAX_CLI_PROMPT_BYTES } = require("./analyzer");

const SLOP_PATTERNS = Object.freeze([
  /\bdelve[sd]?\b/i,
  /\btapestry\b/i,
  /\btestament\b/i,
  /\bsymphony of\b/i,
  /\ba beacon of\b/i,
  /\bin conclusion\b/i,
  /\bunleash\w*\b/i,
  /\belevate[sd]?\b/i,
  /\bunderscore[sd]?\b/i,
  /\bin today['’]?s fast-?paced world\b/i,
  /\bmoreover,\b/i,
  /\bfurthermore,\b/i,
]);

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : " ";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : " ";
    });
}

function xhtmlToMarkdown(xhtml) {
  let s = String(xhtml || "");
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, (_, inner) => `\n\n# ${inner.replace(/<[^>]+>/g, " ").trim()}\n\n`);
  s = s.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, (_, inner) => `\n\n## ${inner.replace(/<[^>]+>/g, " ").trim()}\n\n`);
  s = s.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, (_, inner) => `\n\n### ${inner.replace(/<[^>]+>/g, " ").trim()}\n\n`);
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(?:p|div|li|blockquote|section|article)>/gi, "\n\n");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeHtmlEntities(s);
  s = s
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s;
}

function parseOpfManifestAndSpine(opfXml, opfDir = "") {
  const manifest = new Map();
  const itemRe = /<item\b([^>]*)\/?>/gi;
  let m;
  while ((m = itemRe.exec(opfXml)) !== null) {
    const attrs = m[1];
    const idMatch = attrs.match(/\bid=["']([^"']+)["']/i);
    const hrefMatch = attrs.match(/\bhref=["']([^"']+)["']/i);
    const mediaMatch = attrs.match(/\bmedia-type=["']([^"']+)["']/i);
    if (!idMatch || !hrefMatch) continue;
    const hrefDecoded = decodeURIComponent(hrefMatch[1]);
    const fullHref = opfDir ? path.posix.join(opfDir, hrefDecoded) : hrefDecoded;
    manifest.set(idMatch[1], {
      id: idMatch[1],
      href: fullHref,
      mediaType: mediaMatch ? mediaMatch[1] : "",
    });
  }

  const spineIds = [];
  const itemrefRe = /<itemref\b([^>]*)\/?>/gi;
  while ((m = itemrefRe.exec(opfXml)) !== null) {
    const attrs = m[1];
    const idrefMatch = attrs.match(/\bidref=["']([^"']+)["']/i);
    if (idrefMatch) spineIds.push(idrefMatch[1]);
  }

  const titleMatch = opfXml.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, "").trim()) : "";

  return {
    title,
    spineItems: spineIds.map((id) => manifest.get(id)).filter(Boolean),
  };
}

function loadEpubChapters(epubPath) {
  const readZipEntry = (entryPath) =>
    execFileSync("unzip", ["-p", epubPath, entryPath], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });

  const containerXml = readZipEntry("META-INF/container.xml");
  const rootfileMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
  if (!rootfileMatch) {
    throw new Error("Could not locate OPF rootfile in EPUB META-INF/container.xml");
  }
  const opfPath = rootfileMatch[1];
  const opfDir = path.posix.dirname(opfPath) === "." ? "" : path.posix.dirname(opfPath);
  const opfXml = readZipEntry(opfPath);
  const { title, spineItems } = parseOpfManifestAndSpine(opfXml, opfDir);

  const chapters = [];
  let idx = 0;
  for (const item of spineItems) {
    if (!/\.(?:x?html?|xml)$/i.test(item.href) && !/html/i.test(item.mediaType)) continue;
    // Skip obvious navigation / cover boilerplate filenames
    const base = path.posix.basename(item.href).toLowerCase();
    if (/^(?:toc|nav|cover|copyright|colophon|titlepage)\b/.test(base)) continue;

    let raw = "";
    try {
      raw = readZipEntry(item.href);
    } catch {
      continue;
    }
    const md = xhtmlToMarkdown(raw);
    const words = md.split(/\s+/).filter(Boolean).length;
    if (words < 25) continue;
    idx++;
    const headingMatch = md.match(/^#{1,2}\s+(.+)$/m);
    chapters.push({
      index: idx,
      title: headingMatch ? headingMatch[1].trim() : `Chapter ${idx}`,
      text: md,
      wordCount: words,
    });
  }

  return {
    title: title || path.basename(epubPath, path.extname(epubPath)),
    chapters,
  };
}

function splitTextIntoChapters(rawText, fallbackTitle = "Book") {
  const normalized = String(rawText || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return { title: fallbackTitle, chapters: [] };

  const lines = normalized.split("\n");
  const chapterStarts = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^#{1,2}\s+\S/.test(line) || /^(?:chapter|part|prologue|epilogue)\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b/i.test(line)) {
      chapterStarts.push({ lineIdx: i, title: line.replace(/^#{1,2}\s+/, "").trim() });
    }
  }

  let bookTitle = fallbackTitle;
  const chapters = [];

  if (chapterStarts.length >= 2 || (chapterStarts.length === 1 && chapterStarts[0].lineIdx <= 3)) {
    // Capture H1 title if it sits alone before multiple ## chapters
    if (lines[0] && /^#\s+\S/.test(lines[0].trim()) && chapterStarts.length >= 2 && /^##\s+/.test(lines[chapterStarts[1].lineIdx].trim())) {
      bookTitle = lines[0].trim().replace(/^#\s+/, "").trim();
    }

    for (let c = 0; c < chapterStarts.length; c++) {
      const start = chapterStarts[c].lineIdx;
      const end = c + 1 < chapterStarts.length ? chapterStarts[c + 1].lineIdx : lines.length;
      const bodyLines = lines.slice(start + 1, end);
      const body = bodyLines.join("\n").trim();
      const title = chapterStarts[c].title;
      // Skip empty top-level title heading line
      if (!body && c === 0 && chapterStarts.length > 1) {
        bookTitle = title;
        continue;
      }
      const text = body || title;
      chapters.push({
        index: chapters.length + 1,
        title,
        text,
        wordCount: text.split(/\s+/).filter(Boolean).length,
      });
    }
    return { title: bookTitle, chapters };
  }

  // Fallback: single chapter
  return {
    title: bookTitle,
    chapters: [
      {
        index: 1,
        title: fallbackTitle,
        text: normalized,
        wordCount: normalized.split(/\s+/).filter(Boolean).length,
      },
    ],
  };
}

function loadBookInput(inputPath) {
  const abs = path.resolve(inputPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Input file not found: ${abs}`);
  }
  const ext = path.extname(abs).toLowerCase();
  const fallbackTitle = path.basename(abs, ext);
  if (ext === ".epub") {
    return loadEpubChapters(abs);
  }
  if (ext === ".md" || ext === ".txt") {
    const raw = fs.readFileSync(abs, "utf8");
    return splitTextIntoChapters(raw, fallbackTitle);
  }
  throw new Error(`Unsupported input format "${ext}". Supported: .txt, .md, .epub`);
}

function parseChapterSelection(spec, maxChapter) {
  if (!spec) return null;
  const selected = new Set();
  for (const part of String(spec).split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const rangeMatch = trimmed.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const a = Math.max(1, Number(rangeMatch[1]));
      const b = Math.min(maxChapter, Number(rangeMatch[2]));
      for (let i = a; i <= b; i++) selected.add(i);
    } else if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (n >= 1 && n <= maxChapter) selected.add(n);
    }
  }
  return selected;
}

function chunkChapters(chapters, { maxChunkWords = 1800, chapterSpec = "" } = {}) {
  const filter = parseChapterSelection(chapterSpec, chapters.length);
  const chunks = [];
  let seq = 0;

  for (const ch of chapters) {
    if (filter && !filter.has(ch.index)) continue;
    const paragraphs = String(ch.text || "")
      .replace(/\r\n/g, "\n")
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);

    if (!paragraphs.length) continue;

    let partIdx = 0;
    let buf = [];
    let bufWords = 0;

    const flush = () => {
      if (!buf.length) return;
      partIdx++;
      seq++;
      const text = buf.join("\n\n");
      chunks.push({
        seq,
        id: `ch${String(ch.index).padStart(2, "0")}-p${String(partIdx).padStart(2, "0")}`,
        chapterIndex: ch.index,
        chapterTitle: ch.title,
        partIndex: partIdx,
        isFirstPartOfChapter: partIdx === 1,
        text,
        wordCount: bufWords,
      });
      buf = [];
      bufWords = 0;
    };

    for (const para of paragraphs) {
      const pw = para.split(/\s+/).filter(Boolean).length;
      if (bufWords + pw > maxChunkWords && buf.length > 0) {
        flush();
      }
      buf.push(para);
      bufWords += pw;
    }
    flush();
  }

  return chunks;
}

function loadVoicePackForRewrite(packPath) {
  const defaultDir = getDefaultDataDir();
  const candidates = packPath
    ? [path.resolve(packPath)]
    : [
        path.join(defaultDir, "voice-profile.json"),
        path.join(defaultDir, "my-voice-pack.md"),
      ];

  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    if (cand.endsWith(".json")) {
      const data = JSON.parse(fs.readFileSync(cand, "utf8"));
      return { kind: "json", path: cand, data };
    }
    const md = fs.readFileSync(cand, "utf8");
    return { kind: "markdown", path: cand, markdown: md };
  }
  throw new Error(
    `Voice Pack not found. Run "./scripts/clusterctl voice-pack build" first or pass --pack PATH.`
  );
}

function selectModeExemplars(pack, mode, limit = 18) {
  if (pack.kind !== "json" || !Array.isArray(pack.data.exemplars)) return [];
  const ex = pack.data.exemplars;
  const preferred = ex.filter((e) => e.register === mode);
  const others = ex.filter((e) => e.register !== mode);
  return [...preferred, ...others].slice(0, limit);
}

function composeRewritePrompt({ pack, chunk, mode = "narrative", simplify = false, continuity = {}, safetyRetry = false }) {
  const resolvedMode = REGISTERS.includes(mode) ? mode : "narrative";
  let voiceBlock = "";

  if (pack.kind === "json") {
    const p = pack.data.profile || {};
    const exemplars = selectModeExemplars(pack, resolvedMode, 16);
    const lines = [
      `VOICE SUMMARY: ${p.voiceSummary || ""}`,
      "",
      `ACTIVE MODE (${resolvedMode}): ${(p.modeGuides && p.modeGuides[resolvedMode]) || ""}`,
      "",
      "RHYTHM & INSTINCTS:",
      ...(p.rhythmAndCadence || []).slice(0, 5).map((x) => `- ${x}`),
      ...(p.storytellingInstincts || []).slice(0, 4).map((x) => `- ${x}`),
      "",
      "ANTI-AI-SLOP (STRICTLY FORBIDDEN):",
      ...(p.antiAiSlop || []).slice(0, 6).map((x) => `- ${x}`),
      "",
      "REAL VOICE EXEMPLARS (imitate cadence, warmth, and simplicity — NOT unrelated topics):",
      ...exemplars.map((e, i) => `${i + 1}. ${String(e.text || "").slice(0, 340)}`),
    ];
    voiceBlock = lines.join("\n");
  } else {
    voiceBlock = String(pack.markdown || "").slice(0, 18000);
  }

  const contLines = [];
  if (continuity.characters) contLines.push(`Characters/Names so far: ${continuity.characters}`);
  if (continuity.toneAnchors) contLines.push(`Tone anchors: ${continuity.toneAnchors}`);
  if (continuity.recentSummary) contLines.push(`What just happened: ${continuity.recentSummary}`);
  const contBlock = contLines.length ? contLines.join("\n") : "(Opening of book — establish the warm voice naturally.)";

  const simplifyRule = simplify
    ? "- TODDLER READ-ALOUD ADAPTATION: Simplify phrasing and pacing so a 2-year-old can happily follow every beat out loud. Use short musical sentences, concrete pictureable details, cozy gentle rhythm, and keep the heart of the scene."
    : "- FULL RETELLING: Preserve every plot beat, character, setting, and fact from the source chunk while retelling it completely in this voice (never summarize away the story).";

  const retryWarning = safetyRetry
    ? "\nIMPORTANT SAFETY RETRY: The previous draft contained words that are not 2-year-old friendly. Replace any rough, scary, harsh, or adult wording with gentle, cozy, toddler-safe language.\n"
    : "";

  const prompt = `You are rewriting a book/story passage in the EXACT natural voice described below.

ALWAYS-ON 2-YEAR-OLD-FRIENDLY CONTRACT:
- 100% safe, warm, gentle, and cozy for a 2-year-old listening out loud.
- Zero profanity, zero harsh anger, zero mean sarcasm, zero scary/violent/adult imagery.
- Soften frightening or rough moments into gentle, curious, comforting moments without breaking the story flow.
${simplifyRule}
${retryWarning}
${voiceBlock}

ROLLING CONTINUITY SHEET:
${contBlock}

OUTPUT FORMAT:
- Output ONLY the rewritten prose for this chunk (no preamble, no "Here is your rewrite", no meta-commentary).
- ${chunk.isFirstPartOfChapter ? `Start with the chapter heading: "## ${chunk.chapterTitle}"` : "Do NOT repeat the chapter heading; continue smoothly from the previous part."}
- At the very end, on its own line, append a compact continuity tag in this exact format:
<!-- CONTINUITY: {"characters":"comma list","recentSummary":"2 short sentences of what just happened"} -->

SOURCE CHUNK (${chunk.id} — ${chunk.chapterTitle}):
${chunk.text}`;

  // Guard strictly under MAX_CLI_PROMPT_BYTES
  if (Buffer.byteLength(prompt, "utf8") > MAX_CLI_PROMPT_BYTES - 4000) {
    return prompt.slice(0, MAX_CLI_PROMPT_BYTES - 4000);
  }
  return prompt;
}

function extractContinuityComment(rawText) {
  const s = String(rawText || "").trim();
  const match = s.match(/<!--\s*CONTINUITY:\s*([\s\S]*?)\s*-->\s*$/i);
  if (!match) return { text: s, continuity: null };

  const cleaned = s.slice(0, match.index).trim();
  let continuity = null;
  try {
    const parsed = JSON.parse(match[1]);
    if (parsed && typeof parsed === "object") {
      continuity = {
        characters: parsed.characters ? String(parsed.characters).trim() : "",
        recentSummary: parsed.recentSummary ? String(parsed.recentSummary).trim() : "",
      };
    }
  } catch {
    continuity = null;
  }
  return { text: cleaned, continuity };
}

function auditRewrittenChunk(text) {
  const safetyIssues = findKidSafetyIssues(text);
  const slopHits = [];
  for (const re of SLOP_PATTERNS) {
    const m = String(text || "").match(re);
    if (m) slopHits.push(m[0]);
  }
  return {
    ok: safetyIssues.length === 0,
    safetyIssues,
    slopHits,
  };
}

async function defaultCallLlm({ prompt, backend = "agy", model, localAi = null }) {
  if (backend === "agy") {
    const res = await runAgyText({ prompt, model, timeoutMs: 90000, expectJson: false });
    if (res.ok && res.text) return { ok: true, text: res.text, provider: `agy:${model || "default"}` };
    return { ok: false, text: "", error: res.error || "AGY rewrite failed" };
  }
  if (localAi && typeof localAi.generateText === "function") {
    const res = await localAi.generateText({ prompt, timeoutMs: 90000 });
    if (res && res.ok && res.text) return { ok: true, text: res.text, provider: "local-ollama" };
  }
  return { ok: false, text: "", error: `Backend "${backend}" unavailable` };
}

function saveJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

async function rewriteBook({
  inputPath,
  outputPath,
  packPath = "",
  mode = "narrative",
  simplify = false,
  chapterSpec = "",
  maxChunkWords = 1800,
  backend = "agy",
  model = undefined,
  force = false,
  dryRun = false,
  localAi = null,
  llmFn = null,
  onProgress = null,
} = {}) {
  const pack = loadVoicePackForRewrite(packPath);
  const book = loadBookInput(inputPath);
  const chunks = chunkChapters(book.chapters, { maxChunkWords, chapterSpec });

  const resolvedOut = path.resolve(outputPath);
  const workDir = `${resolvedOut}.work`;
  const chunksDir = path.join(workDir, "chunks");
  const statePath = path.join(workDir, "state.json");
  const continuityPath = path.join(workDir, "continuity.json");

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      bookTitle: book.title,
      chaptersTotal: book.chapters.length,
      chunksPlanned: chunks.length,
      totalSourceWords: chunks.reduce((s, c) => s + c.wordCount, 0),
      mode,
      simplify,
      packPath: pack.path,
      chunks: chunks.map((c) => ({ id: c.id, chapterTitle: c.chapterTitle, wordCount: c.wordCount })),
    };
  }

  fs.mkdirSync(chunksDir, { recursive: true });

  let state = { completed: {}, audits: {}, mode, simplify, bookTitle: book.title };
  if (!force && fs.existsSync(statePath)) {
    try {
      state = { ...state, ...JSON.parse(fs.readFileSync(statePath, "utf8")) };
    } catch {}
  }

  let continuity = { characters: "", toneAnchors: `2-year-old friendly, ${mode} mode`, recentSummary: "" };
  if (!force && fs.existsSync(continuityPath)) {
    try {
      continuity = { ...continuity, ...JSON.parse(fs.readFileSync(continuityPath, "utf8")) };
    } catch {}
  }

  const callLlm = typeof llmFn === "function" ? llmFn : defaultCallLlm;
  let rewrittenCount = 0;
  let resumedCount = 0;
  let retriedForSafety = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const chunkFile = path.join(chunksDir, `${String(chunk.seq).padStart(4, "0")}-${chunk.id}.md`);

    if (!force && state.completed[chunk.id] && fs.existsSync(chunkFile)) {
      resumedCount++;
      if (typeof onProgress === "function") {
        onProgress({ phase: "resume", index: i + 1, total: chunks.length, chunkId: chunk.id });
      }
      continue;
    }

    let prompt = composeRewritePrompt({ pack, chunk, mode, simplify, continuity, safetyRetry: false });
    let res = await callLlm({ prompt, backend, model, localAi, chunk });
    if (!res || !res.ok || !res.text) {
      throw new Error(`Rewrite failed on chunk ${chunk.id}: ${(res && res.error) || "empty output"}`);
    }

    let extracted = extractContinuityComment(res.text);
    let audit = auditRewrittenChunk(extracted.text);

    // One automatic safety clean-up retry if any non-toddler-friendly term slipped through
    if (!audit.ok) {
      retriedForSafety++;
      prompt = composeRewritePrompt({ pack, chunk, mode, simplify, continuity, safetyRetry: true });
      const retryRes = await callLlm({ prompt, backend, model, localAi, chunk, safetyRetry: true });
      if (retryRes && retryRes.ok && retryRes.text) {
        extracted = extractContinuityComment(retryRes.text);
        audit = auditRewrittenChunk(extracted.text);
      }
    }

    fs.writeFileSync(chunkFile, extracted.text + "\n", "utf8");
    state.completed[chunk.id] = path.basename(chunkFile);
    state.audits[chunk.id] = audit;

    if (extracted.continuity) {
      if (extracted.continuity.characters) continuity.characters = extracted.continuity.characters;
      if (extracted.continuity.recentSummary) continuity.recentSummary = extracted.continuity.recentSummary;
    }

    saveJsonAtomic(statePath, state);
    saveJsonAtomic(continuityPath, continuity);
    rewrittenCount++;

    if (typeof onProgress === "function") {
      onProgress({ phase: "done", index: i + 1, total: chunks.length, chunkId: chunk.id, ok: audit.ok });
    }
  }

  // Assemble final output book in order
  const parts = [`# ${book.title}`, ""];
  let totalOutputWords = 0;
  let totalSafetyIssues = 0;
  let totalSlopHits = 0;

  for (const chunk of chunks) {
    const fileName = state.completed[chunk.id];
    if (!fileName) continue;
    const chunkText = fs.readFileSync(path.join(chunksDir, fileName), "utf8").trim();
    parts.push(chunkText, "");
    totalOutputWords += chunkText.split(/\s+/).filter(Boolean).length;
    const audit = state.audits[chunk.id] || {};
    totalSafetyIssues += (audit.safetyIssues || []).length;
    totalSlopHits += (audit.slopHits || []).length;
  }

  const finalText = parts.join("\n").trim() + "\n";
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, finalText, "utf8");

  const report = {
    ok: totalSafetyIssues === 0,
    bookTitle: book.title,
    inputPath: path.resolve(inputPath),
    outputPath: resolvedOut,
    workDir,
    mode,
    simplify,
    chaptersTotal: book.chapters.length,
    chunksTotal: chunks.length,
    rewrittenCount,
    resumedCount,
    retriedForSafety,
    totalSourceWords: chunks.reduce((s, c) => s + c.wordCount, 0),
    totalOutputWords,
    totalSafetyIssues,
    totalSlopHits,
  };
  saveJsonAtomic(`${resolvedOut}.report.json`, report);
  return report;
}

module.exports = {
  SLOP_PATTERNS,
  decodeHtmlEntities,
  xhtmlToMarkdown,
  parseOpfManifestAndSpine,
  loadEpubChapters,
  splitTextIntoChapters,
  loadBookInput,
  parseChapterSelection,
  chunkChapters,
  loadVoicePackForRewrite,
  composeRewritePrompt,
  extractContinuityComment,
  auditRewrittenChunk,
  rewriteBook,
};
