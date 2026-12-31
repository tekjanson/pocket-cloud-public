#!/usr/bin/env node
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..");
const { createVoiceClient } = require(path.join(REPO_ROOT, "apps/video-studio/lib/voice-client.js"));
const { ENVIRONMENTAL_VIGNETTES } = require(path.join(REPO_ROOT, "apps/blink-breaker/public/engine/book-vignettes.js"));

const OUT_DIR = path.join(REPO_ROOT, "apps/blink-breaker/public/assets/voice/barks");
const MANIFEST_PATH = path.join(OUT_DIR, "manifest.json");
const SCRATCH_DIR = path.join(REPO_ROOT, ".cache", "blink-voice-barks");

const args = process.argv.slice(2);
const FORCE = args.includes("--force");
const LIMIT_IDX = args.indexOf("--limit");
const LIMIT = LIMIT_IDX >= 0 ? parseInt(args[LIMIT_IDX + 1], 10) || 0 : 0;

// 4 distinct character cast voices enrolled from top Kokoro voices -> Chatterbox emotion cloning
const CAST = [
  {
    heroId: "rift-assassin",
    voiceId: "blink_marcy",
    name: "Marcy",
    kokoroVoice: "af_heart",
    seedSpeed: 1.0,
    baseSpeed: 1.0,
    seedText: "The city went quiet thirty-six winters ago, yet I still carry my mother's notebook down these stairs. Every brass hinge and rain-streaked window remembers someone who refused to quit.",
    defaultEmotion: "warm",
  },
  {
    heroId: "auto-striker",
    voiceId: "blink_lexi",
    name: "Lexi",
    kokoroVoice: "af_bella",
    seedSpeed: 1.04,
    baseSpeed: 1.03,
    seedText: "Look at the copper relay traces on that junction box. Whoever soldered this rig under candlelight knew their way around a live fault line. Stay sharp and watch the capacitors.",
    defaultEmotion: "curious",
  },
  {
    heroId: "bonk-knight",
    voiceId: "blink_arthur",
    name: "Arthur",
    kokoroVoice: "am_fenrir",
    seedSpeed: 0.94,
    baseSpeed: 0.96,
    seedText: "Iron holds the roof up, and good bearings outlast shiny glass screens. Wrap a loose joint twice with hemp twine, oil the ratchet, and keep your hands warm through the frost.",
    defaultEmotion: "serious",
  },
  {
    heroId: "data-breaker",
    voiceId: "blink_miller",
    name: "Dr. Miller",
    kokoroVoice: "bm_george",
    // User direction: "a man, a little slow, a little wise, a little sad, but not done yet."
    seedSpeed: 0.89,
    baseSpeed: 0.91,
    seedText: "I spent many quiet winters listening to the wind move past these old glass panes. Grief teaches you to slow down and pay attention, yet there are still good seeds waiting to be planted.",
    defaultEmotion: "calm",
  },
];

// Story-matched emotion direction for all 30 The End of Us vignettes
const VIGNETTE_EMOTIONS = {
  "vignette-curbbot": { default: "sad", "auto-striker": "curious", "bonk-knight": "warm", "data-breaker": "sad" },
  "vignette-mbta-sign": { default: "sad", "auto-striker": "curious", "data-breaker": "sad" },
  "vignette-porch-notebook": { default: "whisper", "rift-assassin": "sad", "bonk-knight": "warm", "data-breaker": "warm" },
  "vignette-channel-four-tv": { default: "skeptical", "auto-striker": "serious", "data-breaker": "skeptical" },
  "vignette-cookie-tin": { default: "warm", "rift-assassin": "warm", "data-breaker": "warm" },
  "vignette-wiring-diagram": { default: "curious", "auto-striker": "excited", "bonk-knight": "warm" },
  "vignette-rumor-board": { default: "serious", "rift-assassin": "passionate", "data-breaker": "calm" },
  "vignette-drone-reel": { default: "skeptical", "data-breaker": "sad" },
  "vignette-triage-placard": { default: "sad", "auto-striker": "skeptical", "data-breaker": "sad" },
  "vignette-garcia-wrench": { default: "warm", "auto-striker": "curious" },
  "vignette-porch-lantern": { default: "warm", "rift-assassin": "sad", "data-breaker": "sad" },
  "vignette-calendar-wall": { default: "serious", "rift-assassin": "sad", "data-breaker": "calm" },
  "vignette-freight-gate": { default: "whisper", "auto-striker": "skeptical", "data-breaker": "sad" },
  "vignette-library-stack": { default: "sad", "auto-striker": "skeptical", "data-breaker": "serious" },
  "vignette-gantry-badge": { default: "warm", "rift-assassin": "excited", "data-breaker": "sad" },
  "vignette-chess-table": { default: "warm", "rift-assassin": "warm" },
  "vignette-welding-arm": { default: "curious", "bonk-knight": "warm", "data-breaker": "calm" },
  "vignette-ice-splice": { default: "serious", "auto-striker": "excited", "data-breaker": "warm" },
  "vignette-seed-jar": { default: "warm", "data-breaker": "warm" },
  "vignette-tin-twine": { default: "warm", "auto-striker": "curious" },
  "vignette-bridge-plaque": { default: "calm", "auto-striker": "curious", "data-breaker": "sad" },
  "vignette-clover-sketch": { default: "warm", "rift-assassin": "warm" },
  "vignette-train-vitrine": { default: "serious", "rift-assassin": "sad", "data-breaker": "passionate" },
  "vignette-oat-tin": { default: "sad", "bonk-knight": "calm", "data-breaker": "sad" },
  "vignette-reactor-fin": { default: "serious", "auto-striker": "curious", "data-breaker": "sad" },
  "vignette-sealed-letter": { default: "whisper", "rift-assassin": "passionate", "data-breaker": "warm" },
  "vignette-rain-barrel": { default: "warm", "data-breaker": "calm" },
  "vignette-silent-transformer": { default: "calm", "rift-assassin": "sad", "data-breaker": "calm" },
  "vignette-tomato-planter": { default: "warm", "rift-assassin": "excited", "data-breaker": "warm" },
  "vignette-two-books": { default: "warm", "rift-assassin": "sad", "data-breaker": "passionate" },
};

const EMO_EXAG = {
  neutral: 0.56,
  warm: 0.66,
  curious: 0.72,
  passionate: 0.78,
  excited: 0.80,
  serious: 0.58,
  sad: 0.62,
  calm: 0.52,
  whisper: 0.48,
  skeptical: 0.60,
};

function findBin(name) {
  for (const cand of [path.join(os.homedir(), ".local/bin", name), `/usr/local/bin/${name}`, `/usr/bin/${name}`]) {
    if (fs.existsSync(cand)) return cand;
  }
  return name;
}

const FFMPEG = findBin("ffmpeg");
const FFPROBE = findBin("ffprobe");

function probeDuration(filePath) {
  const out = execFileSync(
    FFPROBE,
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
    { encoding: "utf8", timeout: 10000 }
  ).trim();
  const d = parseFloat(out);
  return Number.isFinite(d) ? Number(d.toFixed(3)) : 0;
}

function normalizeAndEncodeMp3(rawWavPath, outMp3Path) {
  fs.mkdirSync(path.dirname(outMp3Path), { recursive: true });
  execFileSync(
    FFMPEG,
    [
      "-y", "-hide_banner", "-loglevel", "error",
      "-i", rawWavPath,
      "-af", "highpass=f=75,silenceremove=start_periods=1:start_threshold=-42dB:start_silence=0.05,areverse,silenceremove=start_periods=1:start_threshold=-42dB:start_silence=0.08,areverse,loudnorm=I=-16.5:TP=-1.0:LRA=7",
      "-ac", "1", "-ar", "24000", "-b:a", "48k",
      outMp3Path,
    ],
    { timeout: 30000 }
  );
  return probeDuration(outMp3Path);
}

function cleanLineForTts(text) {
  return String(text || "")
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/\.\.\./g, ", ")
    .replace(/\s+/g, " ")
    .trim();
}

function expectedDurRange(text, speed) {
  const words = cleanLineForTts(text).split(/\s+/).filter(Boolean).length;
  const estSec = (words / Math.max(1.8, 2.55 * (speed || 1.0))) + 0.4;
  return { min: Math.max(0.8, estSec * 0.30), max: Math.max(4.5, estSec * 2.35 + 1.8) };
}

async function ensureCastEnrolled(vc) {
  const list = await vc.listVoices();
  if (!list.cloneOk) throw new Error("Chatterbox clone service is unavailable on " + vc.cloneBase);
  const existing = new Set((list.cloned || []).map((v) => v.id));
  for (const ch of CAST) {
    if (existing.has(ch.voiceId) && !FORCE) {
      console.log(`[cast] Already enrolled: ${ch.voiceId} (${ch.name})`);
      continue;
    }
    console.log(`[cast] Generating Kokoro seed for ${ch.name} (${ch.kokoroVoice} @ ${ch.seedSpeed}x)...`);
    const seedRes = await vc.synthesize({
      mode: "kokoro",
      voiceId: ch.kokoroVoice,
      text: ch.seedText,
      speed: ch.seedSpeed,
    });
    if (!seedRes || !seedRes.wavBuffer || !seedRes.wavBuffer.length) {
      throw new Error("Empty Kokoro seed for " + ch.voiceId);
    }
    const seedPath = path.join(SCRATCH_DIR, `${ch.voiceId}-seed.wav`);
    fs.writeFileSync(seedPath, seedRes.wavBuffer);
    console.log(`[cast] Enrolling ${ch.voiceId} on Chatterbox (${seedRes.wavBuffer.length} bytes)...`);
    await vc.enrollVoice({
      voiceId: ch.voiceId,
      name: ch.name,
      transcript: ch.seedText,
      audioBuffer: seedRes.wavBuffer,
      ext: ".wav",
    });
    console.log(`[cast] Enrolled ${ch.voiceId} ✓`);
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(SCRATCH_DIR, { recursive: true });
  const vc = createVoiceClient({ hostIp: process.env.GPU_HOST || "127.0.0.1" });
  const health = await vc.getHealth();
  console.log("[health]", JSON.stringify({ cloneOk: health.clone?.ok, kokoroOk: health.kokoro?.ok, cloneUrl: vc.cloneBase, kokoroUrl: vc.kokoroBase }));
  if (!health.clone?.ok || !health.kokoro?.ok) {
    throw new Error(`TTS stack not ready (clone=${health.clone?.ok}, kokoro=${health.kokoro?.ok})`);
  }

  await ensureCastEnrolled(vc);

  let manifest = { version: "3.0.42", generatedAt: new Date().toISOString(), clips: {} };
  if (fs.existsSync(MANIFEST_PATH)) {
    try {
      const prev = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
      if (prev && prev.clips) manifest.clips = prev.clips;
    } catch {}
  }

  const vigKeys = Object.keys(ENVIRONMENTAL_VIGNETTES);
  const jobs = [];
  for (const ch of CAST) {
    for (const vk of vigKeys) {
      const v = ENVIRONMENTAL_VIGNETTES[vk];
      const text = (v.barks && v.barks[ch.heroId]) || "";
      if (!text) continue;
      const eMap = VIGNETTE_EMOTIONS[vk] || {};
      const emotion = eMap[ch.heroId] || eMap.default || ch.defaultEmotion;
      jobs.push({ ch, vk, text, emotion });
    }
  }

  const targetJobs = LIMIT > 0 ? jobs.slice(0, LIMIT) : jobs;
  console.log(`[barks] Processing ${targetJobs.length}/${jobs.length} lines...`);

  let generated = 0;
  let skipped = 0;
  let failed = 0;
  for (let i = 0; i < targetJobs.length; i += 1) {
    const { ch, vk, text, emotion } = targetJobs[i];
    const relFile = `${ch.heroId}/${vk}.mp3`;
    const clipKey = `${ch.heroId}/${vk}`;
    const outPath = path.join(OUT_DIR, relFile);

    if (!FORCE && fs.existsSync(outPath) && fs.statSync(outPath).size > 2048 && manifest.clips[clipKey]) {
      skipped += 1;
      continue;
    }

    const spokenText = cleanLineForTts(text);
    // Dr. Miller stays gently slow/wise/reflective across emotions
    const emoSpeed = ch.heroId === "data-breaker"
      ? (emotion === "sad" || emotion === "calm" || emotion === "whisper" ? 0.90 : 0.93)
      : (emotion === "excited" || emotion === "passionate" ? Math.min(1.06, ch.baseSpeed + 0.03) : (emotion === "sad" || emotion === "whisper" ? Math.max(0.92, ch.baseSpeed - 0.04) : ch.baseSpeed));
    const exag = EMO_EXAG[emotion] || 0.60;
    const range = expectedDurRange(spokenText, emoSpeed);

    let ok = false;
    let bestDur = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const seed = 1000 + i * 13 + attempt * 101;
        const synth = await vc.synthesize({
          mode: "cloned",
          voiceId: ch.voiceId,
          engine: "chatterbox",
          text: spokenText,
          emotion,
          exaggeration: exag,
          speed: emoSpeed,
          seed,
          trimSilence: true,
        });
        if (!synth || synth.mode !== "cloned" || !synth.wavBuffer || !synth.wavBuffer.length) {
          throw new Error(`Unexpected synth mode=${synth?.mode} reason=${synth?.fallbackReason}`);
        }
        const rawWav = path.join(SCRATCH_DIR, `${ch.heroId}__${vk}.wav`);
        fs.writeFileSync(rawWav, synth.wavBuffer);
        const dur = normalizeAndEncodeMp3(rawWav, outPath);
        try { fs.unlinkSync(rawWav); } catch {}
        if (dur >= range.min && dur <= range.max) {
          bestDur = dur;
          ok = true;
          break;
        }
        console.warn(`[barks] Retry ${attempt + 1}/3 for ${clipKey}: dur=${dur}s outside [${range.min.toFixed(1)}, ${range.max.toFixed(1)}]`);
      } catch (err) {
        console.warn(`[barks] Retry ${attempt + 1}/3 error for ${clipKey}: ${err.message}`);
      }
    }

    if (ok) {
      manifest.clips[clipKey] = { file: relFile, dur: bestDur, emotion, voiceId: ch.voiceId };
      generated += 1;
      if (generated % 5 === 0 || i === targetJobs.length - 1) {
        manifest.generatedAt = new Date().toISOString();
        fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
        console.log(`[barks] Progress ${i + 1}/${targetJobs.length} (gen=${generated}, skip=${skipped}, fail=${failed}) last=${clipKey} (${bestDur}s, ${emotion})`);
      }
    } else {
      failed += 1;
      console.error(`[barks] FAIL ${clipKey}`);
    }
  }

  manifest.generatedAt = new Date().toISOString();
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
  console.log(`[barks] DONE: totalManifest=${Object.keys(manifest.clips).length} gen=${generated} skip=${skipped} fail=${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("[barks] FATAL:", err.message || err);
  process.exit(1);
});
