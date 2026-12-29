"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  unwrapUserText,
  AUTOMATED_SESSION_RE,
  detectTranscriptSurface,
} = require("../user-twin/miner");

let sqliteMod = null;
try {
  sqliteMod = require("node:" + "sqlite");
} catch {
  sqliteMod = null;
}

const REGISTERS = Object.freeze([
  "storytime",
  "narrative",
  "explainer",
  "playful",
  "conversational",
]);

const DEFAULT_MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;

// Strict 2-year-old-friendly content filter.
// Word boundaries prevent false positives on benign words like "hello", "shell", "pass", "skill", "butterfly".
const KID_SAFETY_RULES = Object.freeze([
  {
    category: "profanity",
    re: /\b(?:fuck\w*|motherfuck\w*|shit\w*|bullshit|bitch\w*|bastard\w*|asshole\w*|jackass|dumbass|smartass|badass|dick\w*|cock\w*|pussy|cunt\w*|prick|twat|wanker|whore|slut|fag\w*|retard\w*|nigg\w*|nazi\w*|hitler|damn\w*|goddamn\w*|crap\w*|piss\w*|effing|wtf|stfu|lmfao|lmao|ffs|af|bs|hellish|what\s+the\s+hell|to\s+hell|go\s+to\s+hell|hell\s+no|hell\s+yeah)\b/i,
  },
  {
    category: "mild_harshness_or_rant",
    re: /\b(?:infuriat\w*|stupid\w*|idiot\w*|moron\w*|dumb(?:er|est)?|pathetic|worthless|garbage|trashy|sucks|sucked|sucking|gaslight\w*|hate\s+(?:this|it|that|you|my)|freaking|frigging|frickin|screw\s+(?:this|it|that|you)|screwed\s+up|oh\s+my\s+god|omg|jesus\s+christ|christ\s+almighty|shut\s+up)\b/i,
  },
  {
    category: "scary_or_violent",
    re: /\b(?:murder\w*|homicide|killing|killed|killer|gore|gory|bloody|bleed\w*|corpse\w*|dead\s+body|graveyard|zombie\w*|demon\w*|devil|satan\w*|nightmare\w*|terroriz\w*|horror|tortur\w*|stab\w*|gunshot|pistol|rifle|shotgun|ammo|bullet\w*|grenade|bomb\w*|suicide|self-?harm|abuse\w*|kidnap\w*|strangl\w*|poison\w*|weapon\w*|violence|violent)\b/i,
  },
  {
    category: "adult_or_substance",
    re: /\b(?:porn\w*|nsfw|erotic\w*|nude\w*|naked\s+(?:adult|woman|man)|fetish|sex(?:y|ual|ually)?|orgasm|horny|boobs?|tits|penis|vagina|drunk|hangover|wasted|vodka|whiskey|tequila|bourbon|liquor|booze|cocaine|heroin|meth|weed|marijuana|cannabis|vape|vaping|cigarette\w*|tobacco|gambl\w*|casino|strip\s*club|prostitut\w*)\b/i,
  },
]);

// Narrow exception patterns for innocent toddler/nature phrases before evaluating violent/adult matches.
const BENIGN_PHRASE_MASKS = [
  /\bshooting\s+stars?\b/gi,
  /\bkilling\s+time\b/gi,
  /\bdead\s+battery\b/gi,
  /\bbombardier\s+beetle\b/gi,
  /\bblood\s+pressure\b/gi,
];

function getDefaultDataDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".cluster", "data", "voice-pack");
}

function getDefaultSources(homeDir = os.homedir()) {
  return {
    brainDir: path.join(homeDir, ".gemini", "antigravity-cli", "brain"),
    agySessionsPath: path.join(homeDir, ".cluster", "agy-sessions.json"),
    callsDbPath: path.join(homeDir, ".cluster", "data", "pocket-call", "calls.db"),
    lifelongTranscriptPath: path.join(homeDir, ".cluster", "data", "pocket-call", "lifelong-transcript.jsonl"),
    diaryDbPath: path.join(homeDir, ".cluster", "data", "riddles-diary", "diary.db"),
    videoProjectsDir: path.join(homeDir, ".cluster", "data", "video-studio", "projects"),
    blogDraftsDir: path.join(homeDir, ".cluster", "blog-drafts"),
    extraPaths: [],
  };
}

function maskBenignPhrases(text) {
  let out = String(text || "");
  for (const re of BENIGN_PHRASE_MASKS) {
    out = out.replace(re, " ");
  }
  return out;
}

function findKidSafetyIssues(text) {
  const masked = maskBenignPhrases(text);
  const issues = [];
  if (!masked.trim()) return issues;

  for (const rule of KID_SAFETY_RULES) {
    const flags = rule.re.flags.includes("g") ? rule.re.flags : `${rule.re.flags}g`;
    const globalRe = new RegExp(rule.re.source, flags);
    let m;
    while ((m = globalRe.exec(masked)) !== null) {
      issues.push({ category: rule.category, match: m[0] });
      if (issues.length >= 25) return issues;
    }
  }
  return issues;
}

function isKidFriendly(text) {
  return findKidSafetyIssues(text).length === 0;
}

function cleanPassage(raw) {
  let s = String(raw || "").replace(/\r\n/g, "\n");
  if (!s.trim()) return "";

  // Drop fenced code blocks
  s = s.replace(/```[\s\S]*?```/g, " ");
  // Drop inline markdown image/file attachment notices
  s = s.replace(/^Attached images?:[\s\S]*?(?:\n\n|$)/gim, " ");
  s = s.replace(/\(Please use your read_file tool[\s\S]*?\)/gi, " ");
  s = s.replace(/^\s*-\s*\[[^\]]+\]\(file:\/\/[^)]+\)\s*$/gm, " ");
  // Drop markdown headings marker symbols only (keep words if substantial)
  s = s.replace(/^#{1,6}\s+/gm, "");
  // Drop raw URLs
  s = s.replace(/https?:\/\/\S+/g, " ");
  // Drop inline file paths with multiple segments
  s = s.replace(/(?:\/[\w.@+-]+){3,}/g, " ");
  // Drop raw JSON object blobs (lengthy brace chunks)
  s = s.replace(/\{[^{}]{40,}\}/g, " ");
  // Drop stack trace lines
  s = s.replace(/^\s*at\s+[\w.<>]+\s*\([^)]*\)\s*$/gm, " ");
  // Drop shell command lines starting with common CLI invocations
  s = s.replace(/^\s*(?:\$\s*)?(?:npm|node|git|ssh|scp|curl|sudo|ls|cd|grep|python3?|docker|adb|systemctl|journalctl|\.?\/scripts\/)\b.*$/gm, " ");
  // Drop parenthetical pure laughter markers alone
  s = s.replace(/^\s*\((?:laughing|sighing|coughing|silence|inaudible|music)\)\s*$/gim, " ");
  // Drop leading markdown bullet markers cleanly
  s = s.replace(/^\s*[-*]\s+/gm, "");
  // Light ASR punctuation & whitespace cleanup
  s = s.replace(/\s+\n\s+/g, " ");
  s = s.replace(/\n{2,}/g, " ");
  s = s.replace(/\n/g, " ");
  s = s.replace(/\s{2,}/g, " ").trim();
  // Clean orphaned markdown emphasis markers around whole chunks
  s = s.replace(/^[_*`]+|[_*`]+$/g, "").trim();
  return s;
}

const META_OR_SCRIPT_LEAK_RE =
  /<<<META>>>|<<<END_META>>>|<\/?untrusted_data>|\bMETRICS_JSON:|\bMEMORY_JSON:|\bEngineering\s+Instructions:|\bDaily\s+Topic\s*\/|\bUser\s+Review\s+Required\b|\[Component\s+Name\]|\bTarget:\s*\d+s\s+vertical\b|\bSummary:\s|\bStrictness\s+in\s+CI\b|^\[\d+\s*\|\s*(?:storytime|narrative|explainer|playful|conversational)\b|\b[UA]\[pocket-call\]:|\b(?:User|Assistant)\s*\(pocket-call\):|\bRecent\s+(?:turns|conversation):|\bLIVE\s+VOICE\s+TURN\s+GUARDRAILS|\[Cross-Surface\s+Continuity\s+Capsule\]|\[Relevant\s+Knowledge\s+Graph|\[Surface\s+State:|\bDomain:\s+\w+\s+\(|===\s*Candidate\s+[AB]\s*===|\bDraft:\s|->\s*User:|\bPast:\s*\d+\)|\bproposeWorkload\b|\bapprovalAction\b|\bLinked\s+workloads:|\bspokenSummary\b|\bToken\s+Burner\b|\bCurrent\s+Quality\s+Snapshot\b|\bcomposite=\d|\bfinal1080p\b|\bFormat:\s*(?:9:16|16:9)\b|<truncated\s+\d+\s+bytes>|file:\/\/|\b(?:Barry\s+Allen|Nora\s+West-Allen|meta-?humans?|Star\s+Labs|Dark\s+Ladder|Frankenstein|eugenic|reverse\s+flash|particle\s+accelerator|Thawne|Cisco\s+can't)\b|\b(?:You\s+are\s+@|You\s+are\s+a\s+general-purpose|A\s+new\s+unreplied\s+comment|What\s+Changed\s+in\s+v\d+|z2mDevice|Bunny\s+Button|I\s+can\s+create,\s+inspect,\s+search|Viewer\s+@|Responding\s+to\s+@|remove\s+all\s+PII)\b|\b(?:User|Assistant|Req|Expected):\s|\|\s*(?:Draft|User|Assistant|Req):|\bTask\s+Title:|\bAnalyze\s+the\s+following\b|(?:\?|\.|!)\s*-\s+[A-Z]|^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+|\b(?:reclaimable|workstation-1|node-tablet|node-phone|slopaioftheday|you\s+to\s+upload\s+to\s+YouTube|YouTube\s+Data\s+API|Project\s+Genie|world\s+model)\b/i;

const AUTOMATED_SESSION_SOURCE_RE = /^(?:agent_studio|video_token_burner|video_studio_daily|guardian|cron|auto|eval|system|benchmark|worker|subagent)/i;

function isMetaOrScriptLeak(text) {
  const s = String(text || "");
  if (!s) return true;
  if (META_OR_SCRIPT_LEAK_RE.test(s)) return true;
  // Catch raw multi-speaker closed-caption transcript bursts (e.g. "- Yes. - No.")
  const dashTurns = s.match(/(?:^|\s)-\s+[A-Z][a-z]/g);
  if (dashTurns && dashTurns.length >= 2) return true;
  // Catch pasted markdown / bullet lists of specs
  if ((s.match(/\*\*[A-Za-z ]+:\*\*/g) || []).length >= 2) return true;
  return false;
}

function isTechCommandNoise(text) {
  const s = String(text || "").trim();
  if (!s) return true;
  if (s.length < 36) return true;

  const words = s.split(/\s+/).filter(Boolean);
  if (words.length < 7) return true;

  // Skip terse command-only imperatives
  if (
    words.length <= 14 &&
    /^(?:please\s+)?(?:fix|deploy|run|check|restart|commit|push|pull|build|test|debug|update|install|delete|remove|open|close|show|list|sync|verify|audit|bump|merge|revert|kill|stop|start|enable|disable)\b/i.test(s)
  ) {
    return true;
  }

  // Count tech-jargon / identifier / flag / path tokens
  let techTokens = 0;
  for (const tok of words) {
    if (
      /^--?[a-z]/i.test(tok) ||
      /[\\/_=]{2,}/.test(tok) ||
      /\.[a-z]{1,4}\b/i.test(tok) && !/[.!?]$/.test(tok) && !/^(?:e\.g|i\.e|mr\.|mrs\.|ms\.|dr\.|etc\.)$/i.test(tok) ||
      /^[a-z]+(?:[A-Z][a-z]+)+$/.test(tok) ||
      /^[a-z0-9]+_[a-z0-9_]+$/i.test(tok) ||
      /^\d+\.\d+\.\d+/.test(tok) ||
      /^(?:json|yaml|yml|css|html|svg|sql|sqlite|ssh|adb|mqtt|tcp|udp|http|https|api|cli|mcp|dom|xhr|utf-8|env|pid|port|url|uri|sdk|apk|stl|step|glb|dfm|ip|dns|vpn|tls|ssl|cpu|gpu|ram|rom|usb|ble|wifi|nvr|z2m|esp32|tsx|jsx|mjs|cjs)$/i.test(tok.replace(/[^a-z0-9-]/gi, ""))
    ) {
      techTokens++;
    }
  }
  const techRatio = techTokens / words.length;
  if (techRatio > 0.22) return true;

  // Reject lines dominated by non-letter punctuation (logs, configs, tables)
  const letters = (s.match(/[a-z]/gi) || []).length;
  if (letters / s.length < 0.65) return true;

  return false;
}

function classifyRegister(text, source = "") {
  const s = String(text || "").toLowerCase();
  const src = String(source || "").toLowerCase();

  if (/\b(toddler|two-?year-?old|2-?year-?old|daughter|son|kids?|children|baby|bedtime|goodnight|storybooks?|picture\s+books?|library|magic|wonder|sparkles?|rainbow|snowflake|stars?|ceiling|christmas|cozy|cuddle|hug|tiny\s+hands|small\s+hands|gentle|calm\s+night|dream|castle|fairy|teddy)\b/.test(s)) {
    return "storytime";
  }
  if (/\b(squirrel|waffle|raccoon|owl|frog|duck|bear|bunny|rabbit|puppy|kitty|cat|dog|joke|funny|silly|goofy|giggle|laugh|whims|romance|scarf|adventure|treasure|acorn|bathrobe|comedy|bonk|dance|party|snack|pancake|cookie|cupcake)\b/.test(s)) {
    return "playful";
  }
  if (/\b(think\s+about|what\s+if|imagine|the\s+cool\s+part|the\s+best\s+part|how\s+it\s+works|basically|in\s+real\s+life|on\s+paper|simple\s+premise|for\s+example|the\s+reason|under\s+the\s+hood|it\s+comes\s+down\s+to|here['’]?s\s+how|because\s+when|that\s+way|makes\s+sense)\b/.test(s)) {
    return "explainer";
  }
  if (src === "blog_draft" || src === "video_ramble" || /\b(remember\s+when|one\s+day|when\s+we|together|living\s+room|couch|porch|walk\s+slowly|morning|evening|weekend|summer|winter|back\s+when|turning\s+it\s+into|every\s+time|years\s+ago|the\s+moment)\b/.test(s)) {
    return "narrative";
  }
  return "conversational";
}

function scoreExpressiveness(text, source = "") {
  const s = String(text || "").trim();
  const words = s.split(/\s+/).filter(Boolean);
  const wordCount = words.length;
  const sentences = s.split(/[.!?]+/).map((x) => x.trim()).filter(Boolean);
  const lower = s.toLowerCase();

  let score = 0;

  // Length sweet spot (20–180 words)
  if (wordCount >= 22 && wordCount <= 160) score += 3.0;
  else if (wordCount >= 14 && wordCount <= 220) score += 2.0;
  else if (wordCount >= 9) score += 0.8;

  // Multi-sentence rhythm
  if (sentences.length >= 2 && sentences.length <= 6) score += 1.8;
  else if (sentences.length > 6) score += 1.0;

  // Personal voice & warmth markers
  const warmMatches = lower.match(/\b(i|we|my|our|you|your|honestly|really|actually|love|fun|happy|cozy|wonder|smile|laugh|grin|magic|little|tiny|sweet|gentle|cool|awesome|kind\s+of|sort\s+of|feel|feels|heart|home|family|together|story|dream|imagine|think\s+about|what\s+if|the\s+best\s+part)\b/g);
  if (warmMatches) score += Math.min(3.5, warmMatches.length * 0.45);

  // Conversational cadence markers
  if (/[—–-]/.test(s)) score += 0.4;
  if (/\?/.test(s)) score += 0.4;
  if (/!/.test(s)) score += 0.25;
  if (/\b(?:it's|that's|don't|can't|won't|we're|i'm|you're|didn't|isn't|aren't|doesn't|there's|here's|what's)\b/i.test(s)) {
    score += 0.8;
  }

  // Gentle penalty for heavily cluster/software-focused phrasing so stories stay natural
  const clusterMatches = lower.match(/\b(cluster|server|node|termux|zigbee|tailscale|mqtt|android|usb|adb|linux|docker|daemon|endpoint|repo|commit|github|script|playwright|smoke\s+test|audit|deploy|restart|reboot|localhost|macbook|raspberry)\b/g);
  if (clusterMatches) score -= Math.min(2.8, clusterMatches.length * 0.55);

  // Source boost so natural spoken & long-form storytelling registers shine
  const srcBoost = {
    blog_draft: 2.2,
    video_ramble: 2.0,
    extra: 1.8,
    pocket_call: 1.2,
    lifelong_transcript: 0.9,
    riddles_diary: 0.9,
    pocket_cloud_ui: 0.2,
    even_g2: 0.4,
    agy_cli: 0.0,
  };
  score += srcBoost[source] || 0;

  return Number(Math.max(0, score).toFixed(3));
}

function makePassageId(source, text) {
  return crypto
    .createHash("sha1")
    .update(`${source}|${text.toLowerCase().slice(0, 140)}`)
    .digest("hex")
    .slice(0, 16);
}

function normalizeDedupKey(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);
}

function createPassage(rawText, { source, timestamp = "", sessionId = "" }, stats) {
  const cleaned = cleanPassage(rawText);
  if (!cleaned) return null;

  if (isMetaOrScriptLeak(cleaned)) {
    stats.filteredNoise++;
    return null;
  }
  if (!isKidFriendly(cleaned)) {
    stats.filteredUnsafe++;
    return null;
  }
  if (isTechCommandNoise(cleaned)) {
    stats.filteredNoise++;
    return null;
  }

  const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
  const register = classifyRegister(cleaned, source);
  const score = scoreExpressiveness(cleaned, source);
  return {
    id: makePassageId(source, cleaned),
    source,
    register,
    score,
    wordCount,
    charCount: cleaned.length,
    timestamp: String(timestamp || ""),
    sessionId: String(sessionId || ""),
    text: cleaned.slice(0, 1200),
  };
}

function splitMarkdownParagraphs(rawMd) {
  const blocks = String(rawMd || "")
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  const out = [];
  for (const b of blocks) {
    // Skip title-only heading lines or metadata lines
    if (/^#{1,6}\s+[^\n]+$/.test(b)) continue;
    if (/^\*\*(?:Topic|Format|Author|Date):\*\*/i.test(b)) continue;
    if (/^_?No raw ramble provided yet\._?$/i.test(b)) continue;
    // Split giant paragraphs gently on sentence boundaries if > 1100 chars
    if (b.length <= 1100) {
      out.push(b);
    } else {
      const sents = b.match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g) || [b];
      let buf = "";
      for (const s of sents) {
        if (buf.length + s.length > 900 && buf.length >= 120) {
          out.push(buf.trim());
          buf = s;
        } else {
          buf += s;
        }
      }
      if (buf.trim()) out.push(buf.trim());
    }
  }
  return out;
}

function mineBrainDir(brainDir, stats) {
  const out = [];
  if (!brainDir || !fs.existsSync(brainDir)) return out;

  let dirs = [];
  try {
    dirs = fs.readdirSync(brainDir);
  } catch {
    return out;
  }

  for (const dirName of dirs) {
    const tp = path.join(brainDir, dirName, ".system_generated", "logs", "transcript.jsonl");
    let st;
    try {
      st = fs.statSync(tp);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size === 0 || st.size > DEFAULT_MAX_TRANSCRIPT_BYTES) {
      if (st.size > DEFAULT_MAX_TRANSCRIPT_BYTES) stats.skippedOversize++;
      continue;
    }
    stats.brainFilesScanned++;

    let raw = "";
    try {
      raw = fs.readFileSync(tp, "utf8");
    } catch {
      continue;
    }

    const lines = raw.split("\n");
    const rawUserMsgs = [];
    const userEvents = [];

    for (const line of lines) {
      if (!line || !line.includes('"USER_INPUT"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type !== "USER_INPUT" || obj.source !== "USER_EXPLICIT") continue;
      const rawContent = String(obj.content || "");
      rawUserMsgs.push(rawContent);
      const unwrapped = unwrapUserText(rawContent);
      if (unwrapped) {
        userEvents.push({ text: unwrapped, ts: obj.created_at || "" });
      }
    }

    if (rawUserMsgs.length === 0) continue;
    const firstStripped = rawUserMsgs[0].replace(/^<USER_REQUEST>\s*/i, "").trim();
    if (AUTOMATED_SESSION_RE.test(firstStripped)) {
      stats.skippedAutomated++;
      continue;
    }

    const surface = detectTranscriptSurface(rawUserMsgs[0], rawUserMsgs);
    if (surface === "pocket_call_agy" || surface === "riddles_diary_agy") {
      stats.skippedAutomated++;
      continue;
    }

    for (const ev of userEvents) {
      for (const para of splitMarkdownParagraphs(ev.text)) {
        const rec = createPassage(para, { source: surface, timestamp: ev.ts, sessionId: dirName }, stats);
        if (rec) out.push(rec);
      }
    }
  }
  return out;
}

function mineAgySessionsFile(agySessionsPath, stats) {
  const out = [];
  if (!agySessionsPath || !fs.existsSync(agySessionsPath)) return out;

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(agySessionsPath, "utf8"));
  } catch {
    return out;
  }

  const sessions = Array.isArray(parsed) ? parsed : (parsed.sessions || Object.values(parsed || {}));
  for (const sess of sessions) {
    if (!sess || !Array.isArray(sess.messages)) continue;
    stats.agySessionsScanned++;
    const convId = String(sess.conversationId || sess.id || "");
    const rawSource = String(sess.source || "pocket-cloud-ui");
    const source = rawSource.replace(/-/g, "_");
    if (AUTOMATED_SESSION_SOURCE_RE.test(source)) {
      stats.skippedAutomated++;
      continue;
    }
    for (const m of sess.messages) {
      if (!m || m.role !== "user" || !m.text) continue;
      const clean = unwrapUserText(m.text);
      if (!clean || AUTOMATED_SESSION_RE.test(clean)) continue;
      for (const para of splitMarkdownParagraphs(clean)) {
        const rec = createPassage(para, { source, timestamp: m.createdAt || sess.updatedAt || "", sessionId: convId }, stats);
        if (rec) out.push(rec);
      }
    }
  }
  return out;
}

function mineSqliteTurns(dbPath, { source, table, textCol, tsCol, idCol, roleCol = "role", roleVal = "user" }, stats) {
  const out = [];
  if (!sqliteMod || !dbPath || !fs.existsSync(dbPath)) return out;

  let db;
  try {
    db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(`SELECT ${idCol} AS sid, ${textCol} AS txt, ${tsCol} AS ts FROM ${table} WHERE ${roleCol} = ? ORDER BY ${tsCol} ASC`)
      .all(roleVal);
    for (const r of rows) {
      if (!r || !r.txt) continue;
      const rec = createPassage(String(r.txt), { source, timestamp: r.ts || "", sessionId: r.sid || "" }, stats);
      if (rec) out.push(rec);
    }
  } catch {
    // ignore unreadable DB
  } finally {
    try {
      if (db) db.close();
    } catch {}
  }
  return out;
}

function mineLifelongTranscript(transcriptPath, stats) {
  const out = [];
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return out;

  let raw = "";
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return out;
  }

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.listeningPaused === true) continue;
    if (!obj.text || typeof obj.text !== "string") continue;
    const rec = createPassage(obj.text, { source: "lifelong_transcript", timestamp: obj.ts || "", sessionId: obj.callId || "" }, stats);
    if (rec) out.push(rec);
  }
  return out;
}

function mineVideoProjects(videoProjectsDir, stats) {
  const out = [];
  if (!videoProjectsDir || !fs.existsSync(videoProjectsDir)) return out;

  let entries = [];
  try {
    entries = fs.readdirSync(videoProjectsDir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const inputPath = path.join(videoProjectsDir, ent.name, "input.md");
    if (!fs.existsSync(inputPath)) continue;
    let raw = "";
    try {
      raw = fs.readFileSync(inputPath, "utf8");
    } catch {
      continue;
    }
    const rambleMatch = raw.match(/##\s*Ramble\s*\/\s*Raw Notes\s*\n([\s\S]*?)(?:\n##\s|$)/i);
    if (!rambleMatch || !rambleMatch[1]) continue;
    const body = rambleMatch[1].trim();
    if (!body || /^_?No raw ramble provided yet\._?$/i.test(body)) continue;
    stats.videoProjectsScanned++;
    for (const para of splitMarkdownParagraphs(body)) {
      const rec = createPassage(para, { source: "video_ramble", sessionId: ent.name }, stats);
      if (rec) out.push(rec);
    }
  }
  return out;
}

function mineTextOrDir(targetPath, source, stats) {
  const out = [];
  if (!targetPath || !fs.existsSync(targetPath)) return out;

  let st;
  try {
    st = fs.statSync(targetPath);
  } catch {
    return out;
  }

  const files = [];
  if (st.isFile() && /\.(?:md|txt)$/i.test(targetPath)) {
    files.push(targetPath);
  } else if (st.isDirectory()) {
    for (const ent of fs.readdirSync(targetPath, { withFileTypes: true })) {
      if (ent.isFile() && /\.(?:md|txt)$/i.test(ent.name)) {
        files.push(path.join(targetPath, ent.name));
      }
    }
  }

  for (const fp of files) {
    let raw = "";
    try {
      raw = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    if (source === "blog_draft") stats.blogDraftsScanned++;
    else stats.extraFilesScanned++;

    const fileId = path.basename(fp, path.extname(fp));
    for (const para of splitMarkdownParagraphs(raw)) {
      const rec = createPassage(para, { source, sessionId: fileId }, stats);
      if (rec) out.push(rec);
    }
  }
  return out;
}

function mineAllSources(sourceOverrides = {}) {
  const defaults = getDefaultSources();
  const sources = { ...defaults, ...sourceOverrides };
  const stats = {
    brainFilesScanned: 0,
    agySessionsScanned: 0,
    videoProjectsScanned: 0,
    blogDraftsScanned: 0,
    extraFilesScanned: 0,
    skippedAutomated: 0,
    skippedOversize: 0,
    filteredUnsafe: 0,
    filteredNoise: 0,
    duplicatesRemoved: 0,
    bySource: {},
    byRegister: {},
  };

  const rawPassages = [
    ...mineBrainDir(sources.brainDir, stats),
    ...mineAgySessionsFile(sources.agySessionsPath, stats),
    ...mineSqliteTurns(
      sources.callsDbPath,
      { source: "pocket_call", table: "turns", textCol: "text", tsCol: "created_at", idCol: "call_id" },
      stats
    ),
    ...mineLifelongTranscript(sources.lifelongTranscriptPath, stats),
    ...mineSqliteTurns(
      sources.diaryDbPath,
      { source: "riddles_diary", table: "turns", textCol: "content", tsCol: "created_at", idCol: "page_id" },
      stats
    ),
    ...mineVideoProjects(sources.videoProjectsDir, stats),
    ...mineTextOrDir(sources.blogDraftsDir, "blog_draft", stats),
  ];

  const extraPaths = Array.isArray(sources.extraPaths) ? sources.extraPaths : [];
  for (const ep of extraPaths) {
    rawPassages.push(...mineTextOrDir(ep, "extra", stats));
  }

  // Sort highest expressiveness first before deduplicating so richest version wins
  rawPassages.sort((a, b) => b.score - a.score || b.wordCount - a.wordCount);

  const seen = new Set();
  const passages = [];
  for (const p of rawPassages) {
    const key = normalizeDedupKey(p.text);
    if (!key || seen.has(key)) {
      stats.duplicatesRemoved++;
      continue;
    }
    seen.add(key);
    passages.push(p);
    stats.bySource[p.source] = (stats.bySource[p.source] || 0) + 1;
    stats.byRegister[p.register] = (stats.byRegister[p.register] || 0) + 1;
  }

  stats.rawAccepted = rawPassages.length;
  stats.keptPassages = passages.length;
  stats.totalWords = passages.reduce((sum, p) => sum + p.wordCount, 0);

  return { passages, stats };
}

module.exports = {
  REGISTERS,
  getDefaultDataDir,
  getDefaultSources,
  findKidSafetyIssues,
  isKidFriendly,
  isMetaOrScriptLeak,
  cleanPassage,
  isTechCommandNoise,
  classifyRegister,
  scoreExpressiveness,
  splitMarkdownParagraphs,
  mineAllSources,
};
