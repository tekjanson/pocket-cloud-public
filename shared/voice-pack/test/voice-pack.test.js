"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { DatabaseSync } = require("node:sqlite");
const vp = require("../index");

function makeTmpDir(prefix = "vp-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFixtureSources(root) {
  const brainDir = path.join(root, "brain");
  const s1 = path.join(brainDir, "sess-1", ".system_generated", "logs");
  fs.mkdirSync(s1, { recursive: true });
  const brainLines = [
    JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: "2026-12-20T12:00:00Z",
      content: "<USER_REQUEST>\nThink about how wonderful it feels when a two-year-old walks slowly down the library aisle and picks a cozy storybook with her tiny hands.\n</USER_REQUEST>",
    }),
    JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: "2026-12-20T12:01:00Z",
      content: "<USER_REQUEST>\nOh my god this stupid fucking bug is infuriating garbage and I hate this.\n</USER_REQUEST>",
    }),
    JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: "2026-12-20T12:02:00Z",
      content: "<USER_REQUEST>\ndeploy it\n</USER_REQUEST>",
    }),
  ];
  fs.writeFileSync(path.join(s1, "transcript.jsonl"), brainLines.join("\n") + "\n", "utf8");

  // Automated session should be skipped
  const s2 = path.join(brainDir, "sess-auto", ".system_generated", "logs");
  fs.mkdirSync(s2, { recursive: true });
  fs.writeFileSync(
    path.join(s2, "transcript.jsonl"),
    JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: "2026-12-20T12:05:00Z",
      content: "<USER_REQUEST>\nYou are Polly, a helpful assistant speaking to the user.\n</USER_REQUEST>",
    }) + "\n",
    "utf8"
  );

  // agy-sessions.json
  const agySessionsPath = path.join(root, "agy-sessions.json");
  fs.writeFileSync(
    agySessionsPath,
    JSON.stringify([
      {
        id: "ui-1",
        source: "pocket-cloud-ui",
        messages: [
          {
            role: "user",
            createdAt: "2026-12-21T10:00:00Z",
            text: "Honestly, the best part of building playful projects at home is watching your kid smile when the glowing stars dance across the ceiling.",
          },
          {
            role: "assistant",
            text: "That sounds wonderful!",
          },
        ],
      },
    ]),
    "utf8"
  );

  // Pocket Call SQLite DB
  const callsDbPath = path.join(root, "calls.db");
  const cdb = new DatabaseSync(callsDbPath);
  cdb.exec("CREATE TABLE turns (call_id TEXT, role TEXT, text TEXT, created_at TEXT)");
  const insCall = cdb.prepare("INSERT INTO turns VALUES (?, ?, ?, ?)");
  insCall.run(
    "call-1",
    "user",
    "Here's the thing, we love making silly pancake stories together on Saturday mornings while everyone laughs around the kitchen table.",
    "2026-12-21T14:00:00Z"
  );
  insCall.run("call-1", "assistant", "I love Saturday pancake stories.", "2026-12-21T14:00:05Z");
  insCall.run("call-1", "user", "What the hell happened to the damned server?", "2026-12-21T14:01:00Z");
  cdb.close();

  // Lifelong transcript JSONL
  const lifelongTranscriptPath = path.join(root, "lifelong.jsonl");
  fs.writeFileSync(
    lifelongTranscriptPath,
    [
      JSON.stringify({
        ts: "2026-12-21T15:00:00Z",
        callId: "c1",
        listeningPaused: false,
        text: "What if the sleepy bear forgot where he tucked his cozy blue blanket before bedtime under the quiet moon?",
      }),
      JSON.stringify({
        ts: "2026-12-21T15:01:00Z",
        callId: "c1",
        listeningPaused: true,
        text: "This paused line should never be mined into the voice pack at all.",
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  // Riddle's Diary SQLite DB
  const diaryDbPath = path.join(root, "diary.db");
  const ddb = new DatabaseSync(diaryDbPath);
  ddb.exec("CREATE TABLE turns (page_id TEXT, role TEXT, content TEXT, created_at TEXT)");
  ddb.prepare("INSERT INTO turns VALUES (?, ?, ?, ?)").run(
    "page-1",
    "user",
    "Today we watched shiny raindrops slide down the living room window and counted every little puddle in the yard together.",
    "2026-12-22T09:00:00Z"
  );
  ddb.close();

  // Video Studio project input.md
  const videoProjectsDir = path.join(root, "video-projects");
  const vp1 = path.join(videoProjectsDir, "waffle-owls");
  const vp2 = path.join(videoProjectsDir, "empty-proj");
  fs.mkdirSync(vp1, { recursive: true });
  fs.mkdirSync(vp2, { recursive: true });
  fs.writeFileSync(
    path.join(vp1, "input.md"),
    `# Waffle Owls\n\n**Topic:** Waffle Owls\n\n## Ramble / Raw Notes\nTwo cheerful little squirrels flip warm toasted acorn waffles for a sleepy raccoon in a cozy bathrobe while Mr. Owl brings shiny bottle caps.\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(vp2, "input.md"),
    `# Empty\n\n## Ramble / Raw Notes\n_No raw ramble provided yet._\n`,
    "utf8"
  );

  // Blog draft
  const blogDraftsDir = path.join(root, "blog-drafts");
  fs.mkdirSync(blogDraftsDir, { recursive: true });
  fs.writeFileSync(
    path.join(blogDraftsDir, "magic.md"),
    `# Small Hands\n\nOn paper, building a simple button box looks like a tiny weekend project. In real life, handing small hands a glowing rainbow switch turns the whole living room into pure joyful magic.\n`,
    "utf8"
  );

  return {
    brainDir,
    agySessionsPath,
    callsDbPath,
    lifelongTranscriptPath,
    diaryDbPath,
    videoProjectsDir,
    blogDraftsDir,
  };
}

function createTempEpub(targetPath) {
  const py = `
import sys, zipfile
out = sys.argv[1]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("mimetype", "application/epub+zip")
    z.writestr("META-INF/container.xml", """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>""")
    z.writestr("OEBPS/content.opf", """<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Tiny Lantern Book</dc:title>
  </metadata>
  <manifest>
    <item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="nav"/>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>""")
    z.writestr("OEBPS/nav.xhtml", "<html><body><h1>Contents</h1><p>Table of contents.</p></body></html>")
    z.writestr("OEBPS/chapter1.xhtml", """<html><body><h1>Chapter One: The Lantern</h1>
<p>Once in a quiet green valley, a little fox found a warm glowing lantern resting beside a mossy stepping stone under tall whispering pine trees.</p>
<p>She picked it up gently with both paws and smiled because the soft golden light felt just like a cozy hug in the evening breeze.</p></body></html>""")
    z.writestr("OEBPS/chapter2.xhtml", """<html><body><h1>Chapter Two: Home Again</h1>
<p>The fox carried the friendly lantern along the winding garden path past sleepy daisies and tiny buzzing crickets getting ready to rest for the night.</p>
<p>When she reached her cozy burrow doorway, her family waved happily and everyone shared warm berry toast together before curling up for bedtime.</p></body></html>""")
`;
  execFileSync("python3", ["-c", py, targetPath]);
}

describe("voice-pack corpus & kid safety", () => {
  it("filters profanity, rants, and adult terms while keeping benign toddler phrases", () => {
    assert.equal(vp.isKidFriendly("Watch the shooting stars glow above our cozy blanket fort!"), true);
    assert.equal(vp.isKidFriendly("Hello, pass the seashells please, we're going to paint butterflies."), true);
    assert.equal(vp.isKidFriendly("This stupid fucking bug is infuriating garbage."), false);
    assert.equal(vp.isKidFriendly("A terrifying nightmare monster with blood and weapons."), false);
    assert.equal(vp.isKidFriendly("What the hell happened there?"), false);
  });

  it("mines all sources, skips paused/automated/unsafe/command noise, and deduplicates", () => {
    const root = makeTmpDir();
    try {
      const sources = createFixtureSources(root);
      const { passages, stats } = vp.mineAllSources(sources);

      assert.ok(passages.length >= 6, `expected >= 6 clean passages, got ${passages.length}`);
      assert.ok(stats.filteredUnsafe >= 2, `expected >= 2 unsafe filtered, got ${stats.filteredUnsafe}`);
      assert.equal(stats.skippedAutomated, 1);

      const joined = passages.map((p) => p.text).join("\n");
      assert.equal(joined.includes("paused line should never"), false);
      assert.equal(joined.includes("fucking"), false);
      assert.equal(joined.includes("damned"), false);
      assert.equal(joined.includes("library aisle"), true);
      assert.equal(joined.includes("acorn waffles"), true);
      assert.equal(joined.includes("rainbow switch"), true);
      assert.equal(joined.includes("pancake stories"), true);
      assert.equal(joined.includes("raindrops"), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("voice-pack builder & metrics", () => {
  it("builds a complete 2-year-old-friendly my-voice-pack.md and profile JSON", async () => {
    const root = makeTmpDir();
    const outDir = path.join(root, "out");
    try {
      const sources = createFixtureSources(root);
      const report = await vp.buildVoicePack({
        dataDir: outDir,
        sources,
        maxExemplars: 20,
        noLlm: true,
      });

      assert.equal(report.kidSafetyIssues.length, 0);
      assert.equal(report.synthesizedWith, "heuristic");
      assert.ok(fs.existsSync(report.packPath));
      assert.ok(fs.existsSync(report.profilePath));
      assert.ok(fs.existsSync(report.corpusPath));

      const md = fs.readFileSync(report.packPath, "utf8");
      for (const section of [
        "## 1. How to Use This Voice Pack",
        "## 2. 2-Year-Old-Friendly Contract",
        "## 3. Voice DNA & Rhythm Profile",
        "## 4. Anti-AI-Slop Blacklist",
        "## 5. Selectable Modes",
        "## 6. Before → After Calibration Pairs",
        "## 7. Curated Exemplar Bank",
        "## 8. Whole-Book Rewrite Protocol",
      ]) {
        assert.ok(md.includes(section), `Missing section: ${section}`);
      }
      assert.equal(vp.findKidSafetyIssues(md).length, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("voice-pack book loader & resumable rewriter", () => {
  it("loads markdown, text, and valid .epub chapters cleanly", () => {
    const root = makeTmpDir();
    try {
      const mdPath = path.join(root, "book.md");
      fs.writeFileSync(
        mdPath,
        "# My Little Book\n\n## Chapter 1: Morning\nA happy duck woke up early.\n\n## Chapter 2: Evening\nThe duck floated home to sleep.\n",
        "utf8"
      );
      const mdBook = vp.loadBookInput(mdPath);
      assert.equal(mdBook.title, "My Little Book");
      assert.equal(mdBook.chapters.length, 2);

      const epubPath = path.join(root, "tiny.epub");
      createTempEpub(epubPath);
      const epubBook = vp.loadBookInput(epubPath);
      assert.equal(epubBook.title, "Tiny Lantern Book");
      assert.equal(epubBook.chapters.length, 2);
      assert.ok(epubBook.chapters[0].text.includes("glowing lantern"));
      assert.ok(epubBook.chapters[1].text.includes("warm berry toast"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rewrites resumably, strips continuity comments, and retries on kid-safety violation", async () => {
    const root = makeTmpDir();
    const outDir = path.join(root, "pack");
    try {
      const sources = createFixtureSources(root);
      const buildRes = await vp.buildVoicePack({ dataDir: outDir, sources, noLlm: true });

      const inputPath = path.join(root, "story.md");
      fs.writeFileSync(
        inputPath,
        "# Sunny Bears\n\n## Chapter 1: Waking Up\nLittle Bear stretched his fuzzy paws and peeked out at the bright morning sky.\n\n## Chapter 2: Picnic\nHe shared sweet blueberries with Mama Bear under the big oak tree.\n",
        "utf8"
      );
      const outputPath = path.join(root, "rewritten.md");

      const calls = [];
      const mockLlm = async ({ chunk, safetyRetry }) => {
        calls.push({ id: chunk.id, safetyRetry: Boolean(safetyRetry) });
        if (chunk.id === "ch01-p01" && !safetyRetry) {
          return {
            ok: true,
            text: `## Chapter 1: Waking Up\nA terrifying nightmare woke Little Bear up!\n<!-- CONTINUITY: {"characters":"Little Bear","recentSummary":"Little Bear woke up."} -->`,
          };
        }
        if (chunk.id === "ch01-p01" && safetyRetry) {
          return {
            ok: true,
            text: `## Chapter 1: Waking Up\nA warm sunbeam tickled Little Bear's fuzzy nose, and he giggled right awake.\n<!-- CONTINUITY: {"characters":"Little Bear","recentSummary":"Little Bear woke up to a warm sunbeam."} -->`,
          };
        }
        return {
          ok: true,
          text: `## Chapter 2: Picnic\nLittle Bear and Mama Bear sat on a cozy checkered blanket and shared sweet blueberries together.\n<!-- CONTINUITY: {"characters":"Little Bear, Mama Bear","recentSummary":"They shared blueberries under the oak tree."} -->`,
        };
      };

      const r1 = await vp.rewriteBook({
        inputPath,
        outputPath,
        packPath: buildRes.profilePath,
        mode: "storytime",
        simplify: true,
        llmFn: mockLlm,
      });

      assert.equal(r1.ok, true);
      assert.equal(r1.rewrittenCount, 2);
      assert.equal(r1.retriedForSafety, 1);
      assert.equal(r1.totalSafetyIssues, 0);
      assert.equal(calls.length, 3);

      const outMd = fs.readFileSync(outputPath, "utf8");
      assert.equal(outMd.includes("CONTINUITY:"), false);
      assert.equal(outMd.includes("terrifying nightmare"), false);
      assert.equal(outMd.includes("warm sunbeam tickled Little Bear"), true);
      assert.equal(outMd.includes("sweet blueberries"), true);

      // Re-run without --force: should resume both chunks without calling LLM again
      const r2 = await vp.rewriteBook({
        inputPath,
        outputPath,
        packPath: buildRes.profilePath,
        mode: "storytime",
        simplify: true,
        llmFn: async () => {
          throw new Error("Should not be called on resume");
        },
      });
      assert.equal(r2.rewrittenCount, 0);
      assert.equal(r2.resumedCount, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
