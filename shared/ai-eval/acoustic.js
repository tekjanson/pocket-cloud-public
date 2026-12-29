"use strict";

const crypto = require("crypto");
const net = require("net");
const { createLocalAiClient } = require("../app-kit/local-ai");

function downsample24kTo16k(pcm24k) {
  const inSamples = Math.floor(pcm24k.length / 2);
  if (inSamples < 3) return Buffer.alloc(0);
  const outSamples = Math.floor((inSamples * 2) / 3);
  const out = Buffer.alloc(outSamples * 2);
  for (let i = 0; i < outSamples; i += 1) {
    const srcPos = i * 1.5;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = pcm24k.readInt16LE(Math.min(idx, inSamples - 1) * 2);
    const s1 = pcm24k.readInt16LE(Math.min(idx + 1, inSamples - 1) * 2);
    const sample = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
    out.writeInt16LE(sample, i * 2);
  }
  return out;
}

function pcm16ToWav(pcmBuf, sampleRate = 24000) {
  const pcm = Buffer.isBuffer(pcmBuf) ? pcmBuf : Buffer.alloc(0);
  const hdr = Buffer.alloc(44);
  hdr.write("RIFF", 0, "ascii");
  hdr.writeUInt32LE(36 + pcm.length, 4);
  hdr.write("WAVE", 8, "ascii");
  hdr.write("fmt ", 12, "ascii");
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(sampleRate * 2, 28);
  hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write("data", 36, "ascii");
  hdr.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([hdr, pcm]);
}

function normalizeWords(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function computeWer(reference, hypothesis) {
  const r = normalizeWords(reference);
  const h = normalizeWords(hypothesis);
  if (r.length === 0) return h.length === 0 ? 0 : 1;
  const dp = Array.from({ length: r.length + 1 }, () => new Array(h.length + 1).fill(0));
  for (let i = 0; i <= r.length; i += 1) dp[i][0] = i;
  for (let j = 0; j <= h.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= r.length; i += 1) {
    for (let j = 1; j <= h.length; j += 1) {
      const cost = r[i - 1] === h[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return Number((dp[r.length][h.length] / r.length).toFixed(3));
}

function buildMaskedWsFrame(opcode, payloadBuf) {
  const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ""), "utf8");
  const mask = crypto.randomBytes(4);
  const len = data.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.alloc(2);
    hdr[0] = 0x80 | (opcode & 0x0f);
    hdr[1] = 0x80 | len;
  } else if (len < 65536) {
    hdr = Buffer.alloc(4);
    hdr[0] = 0x80 | (opcode & 0x0f);
    hdr[1] = 0x80 | 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = 0x80 | (opcode & 0x0f);
    hdr[1] = 0x80 | 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.from(data);
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i & 3];
  return Buffer.concat([hdr, mask, masked]);
}

function decodeWsFrames(buf) {
  const frames = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const b0 = buf[off];
    const b1 = buf[off + 1];
    const opcode = b0 & 0x0f;
    let len = b1 & 0x7f;
    let ptr = off + 2;
    if (len === 126) {
      if (ptr + 2 > buf.length) break;
      len = buf.readUInt16BE(ptr);
      ptr += 2;
    } else if (len === 127) {
      if (ptr + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(ptr));
      ptr += 8;
    }
    if (ptr + len > buf.length) break;
    frames.push({ opcode, payload: buf.subarray(ptr, ptr + len) });
    off = ptr + len;
  }
  return { frames, rest: buf.subarray(off) };
}

function connectWs(port, wsPath) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(
        [
          `GET ${wsPath} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n")
      );
    });
    let handshakeDone = false;
    let recvBuf = Buffer.alloc(0);
    const messages = [];
    const binaryFrames = [];
    const waiters = [];

    function checkWaiters() {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].pred()) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve();
        }
      }
    }

    const client = {
      messages,
      binaryFrames,
      sendJson: (obj) => socket.write(buildMaskedWsFrame(0x1, JSON.stringify(obj))),
      sendBinary: (buf) => socket.write(buildMaskedWsFrame(0x2, buf)),
      waitFor: (pred, timeoutMs = 20000) =>
        new Promise((res, rej) => {
          if (pred()) return res();
          const entry = {
            pred,
            resolve: res,
            timer: setTimeout(() => {
              const idx = waiters.indexOf(entry);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error(`WS wait timeout after ${timeoutMs}ms`));
            }, timeoutMs),
          };
          waiters.push(entry);
        }),
      close: () => {
        try { socket.end(); } catch {}
      },
    };

    socket.on("data", (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (!handshakeDone) {
        const idx = recvBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const head = recvBuf.subarray(0, idx).toString("utf8");
        recvBuf = recvBuf.subarray(idx + 4);
        if (!head.includes("101 Switching Protocols")) {
          socket.destroy();
          return reject(new Error(`WS handshake failed: ${head.slice(0, 120)}`));
        }
        handshakeDone = true;
        resolve(client);
      }
      const { frames, rest } = decodeWsFrames(recvBuf);
      recvBuf = rest;
      for (const f of frames) {
        if (f.opcode === 0x1) {
          try { messages.push({ at: Date.now(), ...JSON.parse(f.payload.toString("utf8")) }); } catch {}
        } else if (f.opcode === 0x2) {
          binaryFrames.push({ at: Date.now(), payload: f.payload });
        } else if (f.opcode === 0x8) {
          socket.end();
        }
      }
      checkWaiters();
    });
    socket.on("error", (err) => {
      if (!handshakeDone) reject(err);
    });
  });
}

async function runAcousticRoundtrip({ port, callId, promptText, localAiOpts = {}, timeoutMs = 30000 } = {}) {
  const localAi = createLocalAiClient(localAiOpts);
  const ttsRes = await localAi.synthesizeSpeechStream({
    input: promptText,
    voice: "am_michael",
    speed: 1.0,
    responseFormat: "pcm",
    timeoutMs: 12000,
  });
  if (!ttsRes.ok || !ttsRes.stream) {
    return { ok: false, error: ttsRes.error || "Kokoro synthesis failed for user prompt" };
  }
  const userChunks = [];
  for await (const c of ttsRes.stream) userChunks.push(c);
  const userPcm16k = downsample24kTo16k(Buffer.concat(userChunks));
  if (userPcm16k.length < 3200) {
    return { ok: false, error: "Synthesized user PCM too short" };
  }

  const ws = await connectWs(port, `/pocket-call/ws?callId=${encodeURIComponent(callId)}`);
  try {
    await ws.waitFor(() => ws.messages.some((m) => m.type === "hello"), 5000);
    const startIdx = ws.messages.length;
    const binStartIdx = ws.binaryFrames.length;
    const tUtteranceEnd = Date.now();

    ws.sendJson({ type: "utterance_start", sampleRate: 16000 });
    for (let off = 0; off < userPcm16k.length; off += 1920) {
      ws.sendBinary(userPcm16k.subarray(off, Math.min(off + 1920, userPcm16k.length)));
    }
    const endSentAt = Date.now();
    ws.sendJson({ type: "utterance_end", sampleRate: 16000 });

    await ws.waitFor(
      () => ws.messages.slice(startIdx).some((m) => m.type === "turn_assistant" || m.type === "sense_dropped" || m.type === "turn_error"),
      timeoutMs
    );
    await new Promise((r) => setTimeout(r, 400));

    const turnMsgs = ws.messages.slice(startIdx);
    const asstMsg = turnMsgs.find((m) => m.type === "turn_assistant");
    const userMsg = turnMsgs.find((m) => m.type === "turn_user");
    const binFrames = ws.binaryFrames.slice(binStartIdx);
    const firstAudioAt = binFrames.length ? binFrames[0].at : 0;
    const pcmOutChunks = binFrames.map((f) => (f.payload.length > 4 ? f.payload.subarray(4) : Buffer.alloc(0)));
    const pcmOut = Buffer.concat(pcmOutChunks);

    let maxGapMs = 0;
    for (let i = 1; i < binFrames.length; i += 1) {
      maxGapMs = Math.max(maxGapMs, binFrames[i].at - binFrames[i - 1].at);
    }

    let whisperRoundtripText = "";
    let roundtripWer = null;
    if (pcmOut.length >= 3200) {
      const wavOut = pcm16ToWav(pcmOut, 24000);
      const sttRes = await localAi.transcribeAudio(wavOut, { timeoutMs: 15000 });
      if (sttRes.ok) {
        whisperRoundtripText = sttRes.text;
        if (asstMsg && asstMsg.text) {
          roundtripWer = computeWer(asstMsg.text, whisperRoundtripText);
        }
      }
    }

    ws.sendJson({ type: "playback_ended" });
    return {
      ok: Boolean(asstMsg),
      inputPrompt: promptText,
      heardUserText: userMsg ? userMsg.text : "",
      assistantText: asstMsg ? asstMsg.text : "",
      whisperRoundtripText,
      roundtripWer,
      measuredTtfaMs: firstAudioAt ? firstAudioAt - endSentAt : null,
      reportedLatency: asstMsg ? asstMsg.latency : null,
      audioBytesOut: pcmOut.length,
      maxInterFrameGapMs: maxGapMs,
      droppedReason: (turnMsgs.find((m) => m.type === "sense_dropped") || {}).reason || null,
      elapsedMs: Date.now() - tUtteranceEnd,
    };
  } finally {
    ws.close();
  }
}

module.exports = {
  runAcousticRoundtrip,
  downsample24kTo16k,
  pcm16ToWav,
  computeWer,
  connectWs,
};
