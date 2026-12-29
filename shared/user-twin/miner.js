"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

let sqliteMod = null;
try {
  sqliteMod = require("node:" + "sqlite");
} catch {
  sqliteMod = null;
}

const AUTOMATED_SESSION_RE =
  /^(You are an asynchronous Pocket Call|You are executing an approved|\[plan review\]|\[SUBAGENT|Task Title:|Score the following|Analyze the following|You are a judge|Cluster & Knowledge Graph overview:|You are Polly|You are Tom Riddle|You are Riddle|\[Live Pocket Call|\[Style anchor \(pocket-call\)|\[Auto-resumed after Pocket Cloud)/i;

const WARM_WRAPPER_RE =
  /^(?:You are (?:Polly|Tom Riddle|Riddle|Pocket Call|Pocket Cloud AI|an asynchronous|executing an approved)|Cluster & Knowledge Graph overview:|Relevant Knowledge Graph context:|Knowledge Graph Context for this turn:|Current Spec Brief:|Workloads:|Earlier Notebook Summary:|Recent conversation in|\[Auto-resumed after Pocket Cloud agent restart\]|\[Knowledge Graph Overview\]|First, immediately call view_file|"[A-Za-z0-9 ,.'?!-]+" \| Diary:)/i;

const REACTION_CLASSES = Object.freeze([
  "approve_ship",
  "pushback_quality",
  "pushback_bug_or_broken",
  "redirect_scope",
  "clarify_or_answer",
  "new_task_followup",
]);

function getDefaultSources(homeDir = os.homedir()) {
  return {
    brainDir: path.join(homeDir, ".gemini", "antigravity-cli", "brain"),
    agySessionsPath: path.join(homeDir, ".cluster", "agy-sessions.json"),
    callsDbPath: path.join(homeDir, ".cluster", "data", "pocket-call", "calls.db"),
    callFeedbackPath: path.join(homeDir, ".cluster", "data", "pocket-call", "call-feedback.jsonl"),
    diaryDbPath: path.join(homeDir, ".cluster", "data", "riddles-diary", "diary.db"),
  };
}

/**
 * Unwrap Antigravity CLI, Pocket Cloud UI, Pocket Call, Even G2, and Riddle's Diary prompt wrappers.
 */
function unwrapUserText(raw) {
  let text = String(raw || "").trim();
  if (!text) return "";

  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (reqMatch) {
    text = reqMatch[1].trim();
  }

  // Strip injected background context blocks from Pocket Cloud UI / cluster wrappers
  text = text.replace(/\[Background context[\s\S]*?End background context\]\s*/gi, "").trim();
  text = text.replace(/^\[Cross-Surface Continuity Capsule\][\s\S]*?\n\n/i, "").trim();
  text = text.replace(/^\[Surface handoff:[^\]]*\]\s*/i, "").trim();
  text = text.replace(/^\[Even Realities G2[^\]]*\]\s*/i, "").trim();
  text = text.replace(/^\[Style anchor[^\]]*\]\s*/i, "").trim();
  text = text.replace(/^\[Live Pocket Call[^\]]*\]\s*/i, "").trim();

  if (WARM_WRAPPER_RE.test(text)) {
    const marker = text.match(/(?:User(?:\s+said|\s+wrote|\s+message)?:\s*|Latest user message:\s*|Transcription:\s*)([\s\S]+)$/i);
    if (marker && marker[1]) {
      text = marker[1].split(/\n(?:Knowledge Graph|Workloads:|Current Spec Brief:|GRIP_AND_RIP_ACTIVE|Respond )/i)[0].trim();
    } else {
      return "";
    }
  }

  if (!text || WARM_WRAPPER_RE.test(text)) {
    return "";
  }

  return text.replace(/\r\n/g, "\n").trim();
}

function detectTranscriptSurface(firstRawText, allUserTexts = []) {
  const first = String(firstRawText || "");
  if (/\[Even Realities G2/i.test(first) || allUserTexts.some((t) => /\[Even Realities G2/i.test(t))) {
    return "even_g2";
  }
  if (/\[Background context|\[Cross-Surface Continuity Capsule\]|\[Surface handoff:/i.test(first)) {
    return "pocket_cloud_ui";
  }
  if (/You are Polly|\[Live Pocket Call|\[Style anchor \(pocket-call\)/i.test(first)) {
    return "pocket_call_agy";
  }
  if (/You are (?:Tom )?Riddle/i.test(first)) {
    return "riddles_diary_agy";
  }
  return "agy_cli";
}

function classifyDomain(text) {
  const s = String(text || "").toLowerCase();
  if (!s) return "general";
  if (/\b(3d\s*print|stl|step|cad|cad-studio|build123d|ams|filament|nozzle|bed|bambu|collar|bracket|enclosure|mount|peg|socket|dfm|overhang|support-free)\b/.test(s)) {
    return "cad";
  }
  if (/\b(video|youtube|render|voice\s*over|voice-clone|remotion|video-studio|godot|b-roll|narration|thumbnail|subtitle|asr|1080p|720p)\b/.test(s)) {
    return "video";
  }
  if (/\b(ui|ux|css|html|layout|mobile|keyboard|button|drawer|sidebar|panel|modal|app\s*draw|tab|theme|facelift|screenshot|desktop|responsive|font)\b/.test(s)) {
    return "ui";
  }
  if (/\b(zigbee|z2m|mqtt|home-hub|light|bulb|switch|lock|door|frigate|camera|sensor|christmas\s*tree|tree\s*light|thermostat|vacuum|roborock|room|floorplan)\b/.test(s)) {
    return "smart_home";
  }
  if (/\b(polly|pocket-call|voice|whisper|tts|kokoro|call\b|speaker|intercom|sound-caster|transcript|barge-in|latency|ttfa)\b/.test(s)) {
    return "voice";
  }
  if (/\b(skill|skills|hook|hooks|agent|subagent|eval|test|lint|gate|workflow|audit|automate|enshrine|playbook|knowledge\s*graph|waymark)\b/.test(s)) {
    return "skills_automation";
  }
  if (/\b(esp32|espcam|ble|bluetooth|gamepad|stadia|retroid|boox|riddles-diary|e-ink|even\s*g2|glasses|usb|serial|flash|battery)\b/.test(s)) {
    return "hardware";
  }
  if (/\b(cluster|ollama|tailscale|ssh|adb|termux|runit|watchdog|nginx|cloudflare|docker|dns|subnet|ip\b|node\b|deploy|offline|online|server)\b/.test(s)) {
    return "cluster_ops";
  }
  return "general";
}

function extractPushbackSignals(replyText) {
  const s = String(replyText || "").toLowerCase();
  const signals = [];

  if (/\b(permanently|permanent\s+fix|for\s+good|never\s+again|99\.999%|uptime|watchdog|root\s+cause|band-?aid)\b/.test(s)) {
    signals.push("permanent_fix");
  }
  if (/\b(enshrine|into\s+(?:the\s+)?(?:code|skills?)|update\s+(?:the\s+)?skills?|save\s+(?:this|that)\s+to\s+skills?|included\s+in\s+(?:the\s+)?skills?)\b/.test(s)) {
    signals.push("enshrine_in_skills");
  }
  if (/\b(3d\s*print|print\s+well|broken\s+up|split|support|too\s+small|too\s+tight|tolerance|collar|filament|ams|bed\s+is\s+clear)\b/.test(s)) {
    signals.push("dfm_printability");
  }
  if (/\b(trick\s+(?:a\s+)?(?:pass|test)|fake|cheating|mock|magic\s+dust|actually\s+works?|verify\s+real|not\s+actually)\b/.test(s)) {
    signals.push("anti_test_gaming");
  }
  if (/\b(don['’]?t\s+understand|confusing|mobile|keyboard|snap|space|ugly|overlap|clutter|facelift|hard\s+to\s+read|font\s+size|lag)\b/.test(s)) {
    signals.push("ux_clarity_mobile");
  }
  if (/\b(offline|went\s+down|keep\s+going\s+offline|isn['’]?t\s+coming\s+back|dropped|disconnect|timeout|crash)\b/.test(s)) {
    signals.push("reliability_uptime");
  }
  if (/\b(not\s+(?:working|printing|loading|showing|updating)|still\s+(?:broken|down|failing)|broken|doesn['’]?t\s+work|isn['’]?t\s+working|failed|error|what\s+is\s+wrong|crappy|shit)\b/.test(s)) {
    signals.push("not_working");
  }
  if (/\b(lack\s+of\s+life|movement|visuals?|images?|look(?:ed|s)?\s+(?:cool|better|off)|colors?|purple|animation)\b/.test(s)) {
    signals.push("visual_polish");
  }
  if (/\b(instead|actually|pivot|scratch\s+that|no[,\s]+(?:i\s+mean|do|use|make)|rather\s+than)\b/.test(s)) {
    signals.push("scope_redirect");
  }
  if (/\b(grip\s+it\s+and\s+rip\s+it|rip\s+kt|ship\s+it|kick\s+it\s+off|go\s+ahead|do\s+it|print\s+(?:it|the)|deploy\s+it)\b/.test(s)) {
    signals.push("action_bias");
  }

  return Array.from(new Set(signals));
}

function classifyReaction(replyText, prevAssistantText = "") {
  const raw = String(replyText || "").trim();
  const s = raw.toLowerCase();
  const signals = extractPushbackSignals(raw);

  // Explicit broken / failure / bug pushback
  const hasBrokenCue =
    signals.includes("not_working") ||
    signals.includes("reliability_uptime") ||
    /\b(still\s+not|broke|why\s+is\s+.+\s+down|why\s+does\s+it\s+keep|can['’]?t\s+connect|won['’]?t\s+(?:start|print|connect|load))\b/.test(s);

  // Quality / UX / DFM / anti-test-gaming / lack of polish pushback
  const hasQualityCue =
    signals.includes("anti_test_gaming") ||
    signals.includes("dfm_printability") && /\b(problem|too\s+small|too\s+big|won['’]?t\s+3-?d\s+print|broken\s+up|failed|doesn['’]?t\s+fit)\b/.test(s) ||
    signals.includes("ux_clarity_mobile") ||
    /\b(problem\s+with\s+this|lack\s+of|missing|not\s+good\s+enough|needs?\s+to\s+be\s+(?:better|broken\s+up|mobile|faster)|writes?\s+like\s+shit|too\s+(?:small|big|slow|long|verbose|cluttered))\b/.test(s);

  // Scope redirect / permanent fix / enshrine requirement
  const hasRedirectCue =
    signals.includes("scope_redirect") ||
    signals.includes("enshrine_in_skills") ||
    /\b(permanently\s+fixed|instead|don['’]?t\s+do|switch\s+to|change\s+it\s+to|re-?map|actually\s+i\s+want)\b/.test(s);

  // Explicit positive approval / ship
  const hasApproveCue =
    /^(?:yes|yeah|yep|yup|ok|okay|looks?\s+(?:good|great|awesome)|that['’]?s\s+awesome|way\s+better|love\s+it|perfect|ship\s+it|do\s+it|go\s+ahead|approved|sounds?\s+good)\b/.test(s) ||
    /\b(grip\s+it\s+and\s+rip|ship\s+it\s+to\s+youtube|looks?\s+great|way\s+better|that['’]?s\s+awesome)\b/.test(s);

  // Pure image attachment or short confirmation in answer to an action/question
  const isAttachmentOrConfirm =
    /^attached image:/i.test(raw) ||
    /^(?:i\s+did\s+it|done|ready|check\s+again|plugged\s+it\s+in|paired|restarted|power\s+cycled|try\s+again)\b/i.test(s);

  let reactionClass = "new_task_followup";
  let isPushback = false;

  if (hasBrokenCue && !hasApproveCue) {
    reactionClass = "pushback_bug_or_broken";
    isPushback = true;
  } else if (hasQualityCue && (!hasApproveCue || /\b(but|however|problem|lack|too\s+small|needs?\s+to)\b/.test(s))) {
    reactionClass = "pushback_quality";
    isPushback = true;
  } else if (hasRedirectCue && (!hasApproveCue || /\b(but|actually|instead|enshrine|permanently)\b/.test(s))) {
    reactionClass = "redirect_scope";
    isPushback = true;
  } else if (hasApproveCue && !/\b(but|problem|not\s+working|broken|too\s+small|lack\s+of)\b/.test(s)) {
    reactionClass = "approve_ship";
    isPushback = false;
  } else if (isAttachmentOrConfirm || (prevAssistantText && /\?\s*$/.test(prevAssistantText.trim()) && raw.length < 180)) {
    reactionClass = "clarify_or_answer";
    isPushback = false;
  } else if (signals.includes("dfm_printability") || signals.includes("visual_polish") || signals.includes("permanent_fix")) {
    reactionClass = "pushback_quality";
    isPushback = true;
  }

  return { reactionClass, isPushback, pushbackSignals: signals };
}

function makePairId(sessionId, turnIndex, replyText) {
  return crypto
    .createHash("sha1")
    .update(`${sessionId}|${turnIndex}|${String(replyText || "").slice(0, 120)}`)
    .digest("hex")
    .slice(0, 16);
}

function buildPairRecord({ sessionId, surface, timestamp, turnIndex, userRequest, assistantDraft, actualUserReply }) {
  const cleanReq = String(userRequest || "").trim();
  const cleanDraft = String(assistantDraft || "").trim();
  const cleanReply = String(actualUserReply || "").trim();
  if (!cleanReq || !cleanDraft || !cleanReply) return null;

  const domain = classifyDomain(`${cleanReq}\n${cleanReply}`);
  const { reactionClass, isPushback, pushbackSignals } = classifyReaction(cleanReply, cleanDraft);

  return {
    pairId: makePairId(sessionId, turnIndex, cleanReply),
    sessionId: String(sessionId),
    surface: String(surface || "agy_cli"),
    domain,
    timestamp: String(timestamp || new Date().toISOString()),
    turnIndex: Number(turnIndex) || 1,
    userRequest: cleanReq.slice(0, 2400),
    assistantDraft: cleanDraft.slice(0, 3200),
    actualUserReply: cleanReply.slice(0, 2000),
    reactionClass,
    isPushback: Boolean(isPushback),
    pushbackSignals,
  };
}

function mineBrainTranscripts(brainDir) {
  const pairs = [];
  const stats = { sessionsScanned: 0, multiTurnSessions: 0, skippedAutomated: 0 };
  if (!brainDir || !fs.existsSync(brainDir)) return { pairs, stats };

  let dirs = [];
  try {
    dirs = fs.readdirSync(brainDir);
  } catch {
    return { pairs, stats };
  }

  for (const dirName of dirs) {
    const tp = path.join(brainDir, dirName, ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(tp)) continue;
    stats.sessionsScanned++;

    let raw = "";
    try {
      raw = fs.readFileSync(tp, "utf8");
    } catch {
      continue;
    }

    const lines = raw.split("\n");
    const rawUserMsgs = [];
    const events = [];

    for (const line of lines) {
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type === "USER_INPUT" && obj.source === "USER_EXPLICIT") {
        const rawContent = String(obj.content || "");
        rawUserMsgs.push(rawContent);
        const unwrapped = unwrapUserText(rawContent);
        if (unwrapped) {
          events.push({ role: "user", text: unwrapped, raw: rawContent, ts: obj.created_at || "" });
        }
      } else if (obj.type === "PLANNER_RESPONSE" && obj.content) {
        const txt = String(obj.content || "").trim();
        if (txt) {
          events.push({ role: "assistant", text: txt, ts: obj.created_at || "" });
        }
      }
    }

    if (rawUserMsgs.length === 0) continue;
    const firstClean = unwrapUserText(rawUserMsgs[0]);
    if (!firstClean || AUTOMATED_SESSION_RE.test(rawUserMsgs[0].replace(/^<USER_REQUEST>\s*/i, "").trim())) {
      stats.skippedAutomated++;
      continue;
    }

    const userEvents = events.filter((e) => e.role === "user");
    if (userEvents.length < 2) continue;
    stats.multiTurnSessions++;

    const surface = detectTranscriptSurface(rawUserMsgs[0], rawUserMsgs);
    if (surface === "pocket_call_agy" || surface === "riddles_diary_agy") {
      stats.skippedAutomated++;
      continue;
    }

    let lastUser = null;
    let lastAssistant = null;
    let turnIdx = 0;

    for (const ev of events) {
      if (ev.role === "user") {
        if (lastUser && lastAssistant) {
          turnIdx++;
          const rec = buildPairRecord({
            sessionId: dirName,
            surface,
            timestamp: ev.ts || lastAssistant.ts || lastUser.ts,
            turnIndex: turnIdx,
            userRequest: lastUser.text,
            assistantDraft: lastAssistant.text,
            actualUserReply: ev.text,
          });
          if (rec) pairs.push(rec);
        }
        lastUser = ev;
        lastAssistant = null;
      } else if (ev.role === "assistant") {
        // Keep appending or keep latest substantive planner response in this turn
        if (!lastAssistant || ev.text.length >= 40) {
          lastAssistant = ev;
        }
      }
    }
  }

  return { pairs, stats };
}

function mineAgySessionsJson(agySessionsPath, seenKeys = new Set()) {
  const pairs = [];
  const stats = { sessionsScanned: 0, multiTurnSessions: 0, deduplicated: 0 };
  if (!agySessionsPath || !fs.existsSync(agySessionsPath)) return { pairs, stats };

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(agySessionsPath, "utf8"));
  } catch {
    return { pairs, stats };
  }

  const sessions = Array.isArray(parsed) ? parsed : (parsed.sessions || Object.values(parsed || {}));
  for (const sess of sessions) {
    if (!sess || !Array.isArray(sess.messages)) continue;
    stats.sessionsScanned++;

    const convId = String(sess.conversationId || sess.id || "");
    const source = String(sess.source || "pocket-cloud-ui").replace(/-/g, "_");
    const msgs = sess.messages;

    let lastUser = null;
    let lastAssistant = null;
    let turnIdx = 0;
    let hadPair = false;

    for (const m of msgs) {
      if (!m) continue;
      if (m.role === "user" && m.text) {
        const clean = unwrapUserText(m.text);
        if (!clean || AUTOMATED_SESSION_RE.test(clean)) {
          lastUser = null;
          continue;
        }
        if (lastUser && lastAssistant) {
          const dedupKey = `${convId}|${clean.slice(0, 80)}`;
          if (seenKeys.has(dedupKey)) {
            stats.deduplicated++;
          } else {
            seenKeys.add(dedupKey);
            turnIdx++;
            const rec = buildPairRecord({
              sessionId: convId || String(sess.id),
              surface: source,
              timestamp: m.createdAt || sess.updatedAt || sess.createdAt,
              turnIndex: turnIdx,
              userRequest: lastUser,
              assistantDraft: lastAssistant,
              actualUserReply: clean,
            });
            if (rec) {
              pairs.push(rec);
              hadPair = true;
            }
          }
        }
        lastUser = clean;
        lastAssistant = null;
      } else if (m.role === "assistant" && m.text && String(m.text).trim()) {
        lastAssistant = String(m.text).trim();
      }
    }

    if (hadPair) stats.multiTurnSessions++;
  }

  return { pairs, stats };
}

function minePocketCallDb(callsDbPath, callFeedbackPath) {
  const pairs = [];
  const stats = { callsScanned: 0, multiTurnCalls: 0, feedbackItems: 0 };

  if (sqliteMod && callsDbPath && fs.existsSync(callsDbPath)) {
    let db;
    try {
      db = new sqliteMod.DatabaseSync(callsDbPath, { readOnly: true });
      const rows = db
        .prepare("SELECT call_id, role, text, created_at FROM turns ORDER BY call_id, created_at ASC")
        .all();

      const byCall = new Map();
      for (const r of rows) {
        if (!byCall.has(r.call_id)) byCall.set(r.call_id, []);
        byCall.get(r.call_id).push(r);
      }
      stats.callsScanned = byCall.size;

      for (const [callId, turns] of byCall.entries()) {
        let lastUser = null;
        let lastAssistant = null;
        let turnIdx = 0;
        let hadPair = false;

        for (const t of turns) {
          const txt = String(t.text || "").trim();
          if (!txt) continue;
          if (t.role === "user") {
            if (lastUser && lastAssistant) {
              turnIdx++;
              const rec = buildPairRecord({
                sessionId: callId,
                surface: "pocket_call",
                timestamp: t.created_at,
                turnIndex: turnIdx,
                userRequest: lastUser,
                assistantDraft: lastAssistant,
                actualUserReply: txt,
              });
              if (rec) {
                pairs.push(rec);
                hadPair = true;
              }
            }
            lastUser = txt;
            lastAssistant = null;
          } else if (t.role === "assistant") {
            lastAssistant = txt;
          }
        }
        if (hadPair) stats.multiTurnCalls++;
      }
    } catch {
      // ignore unreadable DB
    } finally {
      try {
        if (db) db.close();
      } catch {}
    }
  }

  if (callFeedbackPath && fs.existsSync(callFeedbackPath)) {
    try {
      const lines = fs.readFileSync(callFeedbackPath, "utf8").split("\n").filter(Boolean);
      for (let i = 0; i < lines.length; i++) {
        let fb;
        try {
          fb = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        const note = String(fb.note || fb.category || "").trim();
        if (!note) continue;
        stats.feedbackItems++;
        const rec = buildPairRecord({
          sessionId: fb.callId || fb.feedbackId || `feedback-${i}`,
          surface: "pocket_call_feedback",
          timestamp: fb.createdAt,
          turnIndex: Number(fb.occurrence) || i + 1,
          userRequest: `Voice call session (${fb.category || "call_quality"})`,
          assistantDraft: `Polly call interaction rated ${fb.rating || "poor"}`,
          actualUserReply: `Call quality issue (${fb.category || "call_quality"}): ${note}`,
        });
        if (rec) {
          rec.reactionClass = "pushback_bug_or_broken";
          rec.isPushback = true;
          pairs.push(rec);
        }
      }
    } catch {}
  }

  return { pairs, stats };
}

function mineRiddlesDiaryDb(diaryDbPath) {
  const pairs = [];
  const stats = { notebooksScanned: 0, exchangesScanned: 0 };
  if (!sqliteMod || !diaryDbPath || !fs.existsSync(diaryDbPath)) return { pairs, stats };

  let db;
  try {
    db = new sqliteMod.DatabaseSync(diaryDbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT notebook_id, page_id, modality, transcription, voice_transcript, reply_text, created_at FROM turns ORDER BY notebook_id, created_at ASC"
      )
      .all();

    const byNb = new Map();
    for (const r of rows) {
      const key = `${r.notebook_id}:${r.page_id || "default"}`;
      if (!byNb.has(key)) byNb.set(key, []);
      byNb.get(key).push(r);
    }
    stats.notebooksScanned = byNb.size;

    for (const [key, exchanges] of byNb.entries()) {
      stats.exchangesScanned += exchanges.length;
      for (let i = 1; i < exchanges.length; i++) {
        const prev = exchanges[i - 1];
        const curr = exchanges[i];
        const prevUser = String(prev.transcription || prev.voice_transcript || "").trim();
        const prevReply = String(prev.reply_text || "").trim();
        const currUser = String(curr.transcription || curr.voice_transcript || "").trim();
        if (!prevUser || !prevReply || !currUser) continue;

        const rec = buildPairRecord({
          sessionId: `diary-${key}`,
          surface: "riddles_diary",
          timestamp: curr.created_at,
          turnIndex: i,
          userRequest: prevUser,
          assistantDraft: prevReply,
          actualUserReply: currUser,
        });
        if (rec) pairs.push(rec);
      }
    }
  } catch {
    // ignore unreadable DB
  } finally {
    try {
      if (db) db.close();
    } catch {}
  }

  return { pairs, stats };
}

/**
 * Mine all configured historical session sources into deduplicated interaction pairs.
 */
function mineAllSessions(opts = {}) {
  const defaults = getDefaultSources(opts.homeDir || os.homedir());
  const brainDir = opts.brainDir !== undefined ? opts.brainDir : defaults.brainDir;
  const agySessionsPath = opts.agySessionsPath !== undefined ? opts.agySessionsPath : defaults.agySessionsPath;
  const callsDbPath = opts.callsDbPath !== undefined ? opts.callsDbPath : defaults.callsDbPath;
  const callFeedbackPath = opts.callFeedbackPath !== undefined ? opts.callFeedbackPath : defaults.callFeedbackPath;
  const diaryDbPath = opts.diaryDbPath !== undefined ? opts.diaryDbPath : defaults.diaryDbPath;

  const brainRes = mineBrainTranscripts(brainDir);
  const seenKeys = new Set(
    brainRes.pairs.map((p) => `${p.sessionId}|${p.actualUserReply.slice(0, 80)}`)
  );

  const agyRes = mineAgySessionsJson(agySessionsPath, seenKeys);
  const callRes = minePocketCallDb(callsDbPath, callFeedbackPath);
  const diaryRes = mineRiddlesDiaryDb(diaryDbPath);

  const combined = [...brainRes.pairs, ...agyRes.pairs, ...callRes.pairs, ...diaryRes.pairs];
  const dedupedMap = new Map();
  for (const p of combined) {
    if (!dedupedMap.has(p.pairId)) dedupedMap.set(p.pairId, p);
  }
  const pairs = Array.from(dedupedMap.values()).sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  return {
    pairs,
    sources: {
      brain: { ...brainRes.stats, pairs: brainRes.pairs.length },
      agySessions: { ...agyRes.stats, pairs: agyRes.pairs.length },
      pocketCall: { ...callRes.stats, pairs: callRes.pairs.length },
      riddlesDiary: { ...diaryRes.stats, pairs: diaryRes.pairs.length },
    },
  };
}

module.exports = {
  REACTION_CLASSES,
  AUTOMATED_SESSION_RE,
  getDefaultSources,
  unwrapUserText,
  detectTranscriptSurface,
  classifyDomain,
  extractPushbackSignals,
  classifyReaction,
  buildPairRecord,
  mineBrainTranscripts,
  mineAgySessionsJson,
  minePocketCallDb,
  mineRiddlesDiaryDb,
  mineAllSessions,
};
