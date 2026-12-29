"use strict";

const crypto = require("crypto");

const PREFIX_U32 = 0x000055aa;
const SUFFIX_U32 = 0x0000aa55;

const CMD_UDP = 0x00;
const CMD_CONTROL = 0x07;
const CMD_STATUS = 0x08;
const CMD_HEART_BEAT = 0x09;
const CMD_DP_QUERY = 0x0a;
const CMD_CONTROL_NEW = 0x0d;
const CMD_UDP_NEW = 0x13;

const V33_HEADER = Buffer.from("3.3\0\0\0\0\0\0\0\0\0\0\0\0", "latin1");
const UDP_KEY = crypto.createHash("md5").update("yGAdlopoPVldABfn", "utf8").digest();

const DP_SCHEMAS = {
  modern: {
    name: "modern",
    power: "20",
    workMode: "21",
    laserBrightness: "22",
    nebulaColor: "24",
    scene: "25",
    rotationSpeed: "101",
    laserSwitch: "102",
    nebulaSwitch: "103",
  },
  legacy: {
    name: "legacy",
    power: "1",
    workMode: "2",
    laserBrightness: "3",
    nebulaColor: "5",
    scene: "6",
    rotationSpeed: "101",
    laserSwitch: "102",
    nebulaSwitch: "103",
  },
};

const SPLASH_HUES = {
  color_pink: { hue: 325, sat: 0.92, warm: false },
  color_purple: { hue: 275, sat: 0.92, warm: false },
  color_blue: { hue: 210, sat: 0.92, warm: false },
  color_green: { hue: 135, sat: 0.92, warm: false },
  color_gold: { hue: 44, sat: 0.92, warm: false },
  color_red: { hue: 0, sat: 0.95, warm: false },
  color_warm: { hue: 34, sat: 0.55, warm: true },
};

const PRESET_PROFILES = {
  // Btn 1: Rainbow
  rainbow_wave: { hue: 195, sat: 0.95, val: 0.95, mode: "scene", sceneIndex: "00", laser: true, laserPct: 60, nebula: true, speedPct: 50 },
  unicorn_sparkle: { hue: 300, sat: 0.92, val: 0.95, mode: "colour", laser: true, laserPct: 85, nebula: true, speedPct: 35 },
  rainbow_spiral: { hue: 280, sat: 0.98, val: 1.0, mode: "scene", sceneIndex: "01", laser: true, laserPct: 70, nebula: true, speedPct: 80 },
  // Btn 2: Winter
  falling_snow: { hue: 205, sat: 0.78, val: 0.9, mode: "colour", laser: true, laserPct: 75, nebula: true, speedPct: 25 },
  frozen_aurora: { hue: 162, sat: 0.9, val: 0.92, mode: "colour", laser: true, laserPct: 55, nebula: true, speedPct: 45 },
  warm_twinkle: { hue: 36, sat: 0.65, val: 0.55, mode: "colour", laser: true, laserPct: 35, nebula: true, speedPct: 20 },
  // Btn 3: Classics
  candy_cane: { hue: 0, sat: 0.96, val: 0.95, mode: "colour", laser: true, laserPct: 90, nebula: true, speedPct: 45 },
  christmas_twinkle: { hue: 135, sat: 0.94, val: 0.9, mode: "scene", sceneIndex: "02", laser: true, laserPct: 85, nebula: true, speedPct: 50 },
  elf_bounce: { hue: 138, sat: 0.96, val: 0.98, mode: "colour", laser: true, laserPct: 80, nebula: true, speedPct: 78 },
  // Btn 4: Fireworks
  fireworks: { hue: 332, sat: 0.96, val: 1.0, mode: "colour", laser: true, laserPct: 100, nebula: true, speedPct: 85 },
  confetti_party: { hue: 265, sat: 0.95, val: 1.0, mode: "scene", sceneIndex: "03", laser: true, laserPct: 90, nebula: true, speedPct: 82 },
  shooting_star: { hue: 222, sat: 0.9, val: 0.85, mode: "colour", laser: true, laserPct: 100, nebula: true, speedPct: 28 },
  // Special
  app_show: { hue: 34, sat: 0.58, val: 0.7, mode: "colour", laser: true, laserPct: 40, nebula: true, speedPct: 20 },
};

const EFFECT_LIST = [
  "rainbow_wave",
  "unicorn_sparkle",
  "rainbow_spiral",
  "falling_snow",
  "frozen_aurora",
  "warm_twinkle",
  "candy_cane",
  "christmas_twinkle",
  "elf_bounce",
  "fireworks",
  "confetti_party",
  "shooting_star",
  "color_pink",
  "color_purple",
  "color_blue",
  "color_green",
  "color_gold",
  "color_red",
  "color_warm",
  "app_show",
  "solid",
];

// IEEE 802.3 CRC32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function clampInt(val, minVal, maxVal, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(minVal, Math.min(maxVal, Math.round(n)));
}

function clampFloat(val, minVal, maxVal, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(minVal, Math.min(maxVal, n));
}

function getKeyBuffer(localKey) {
  const raw = String(localKey || "");
  const buf = Buffer.from(raw, "latin1");
  if (buf.length !== 16) {
    throw new Error(`Tuya localKey must be 16 bytes (got ${buf.length})`);
  }
  return buf;
}

function aes128EcbEncrypt(plainBuf, keyBuf) {
  const cipher = crypto.createCipheriv("aes-128-ecb", keyBuf, null);
  return Buffer.concat([cipher.update(plainBuf), cipher.final()]);
}

function aes128EcbDecrypt(cipherBuf, keyBuf) {
  const decipher = crypto.createDecipheriv("aes-128-ecb", keyBuf, null);
  return Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
}

function encodeUdpDiscoveryPacket(payloadObj, { seqno = 1, cmd = CMD_UDP_NEW } = {}) {
  const jsonBuf = Buffer.from(JSON.stringify(payloadObj), "utf8");
  const enc = aes128EcbEncrypt(jsonBuf, UDP_KEY);
  const body = Buffer.concat([Buffer.alloc(4, 0), enc]);
  const totalLen = body.length + 8;
  const hdr = Buffer.allocUnsafe(16);
  hdr.writeUInt32BE(PREFIX_U32, 0);
  hdr.writeUInt32BE(seqno >>> 0, 4);
  hdr.writeUInt32BE(cmd >>> 0, 8);
  hdr.writeUInt32BE(totalLen >>> 0, 12);
  const preCrc = Buffer.concat([hdr, body]);
  const tail = Buffer.allocUnsafe(8);
  tail.writeUInt32BE(crc32(preCrc), 0);
  tail.writeUInt32BE(SUFFIX_U32, 4);
  return Buffer.concat([preCrc, tail]);
}

function decodeUdpDiscoveryPacket(msg) {
  if (!Buffer.isBuffer(msg) || msg.length < 28) {
    throw new Error("UDP discovery packet too short");
  }
  if (msg.readUInt32BE(0) !== PREFIX_U32 || msg.readUInt32BE(msg.length - 4) !== SUFFIX_U32) {
    throw new Error("Invalid UDP discovery framing");
  }
  const enc = msg.subarray(20, msg.length - 8);
  const plain = aes128EcbDecrypt(enc, UDP_KEY).toString("utf8");
  return JSON.parse(plain);
}

function encodeV33Packet({ cmd = CMD_CONTROL, seqno = 1, payloadObj = null, localKey }) {
  const keyBuf = getKeyBuffer(localKey);
  let payloadBuf = Buffer.alloc(0);

  if (payloadObj !== null && payloadObj !== undefined) {
    const jsonBuf = Buffer.isBuffer(payloadObj)
      ? payloadObj
      : Buffer.from(typeof payloadObj === "string" ? payloadObj : JSON.stringify(payloadObj), "utf8");
    const enc = aes128EcbEncrypt(jsonBuf, keyBuf);
    if (cmd === CMD_CONTROL || cmd === CMD_CONTROL_NEW) {
      payloadBuf = Buffer.concat([V33_HEADER, enc]);
    } else {
      payloadBuf = enc;
    }
  }

  const lengthField = payloadBuf.length + 8;
  const header = Buffer.allocUnsafe(16);
  header.writeUInt32BE(PREFIX_U32, 0);
  header.writeUInt32BE(seqno >>> 0, 4);
  header.writeUInt32BE(cmd >>> 0, 8);
  header.writeUInt32BE(lengthField >>> 0, 12);

  const preCrc = Buffer.concat([header, payloadBuf]);
  const trailer = Buffer.allocUnsafe(8);
  trailer.writeUInt32BE(crc32(preCrc), 0);
  trailer.writeUInt32BE(SUFFIX_U32, 4);

  return Buffer.concat([preCrc, trailer]);
}

function decodeV33Packets(buffer, localKey) {
  const keyBuf = localKey ? getKeyBuffer(localKey) : null;
  let buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const packets = [];

  while (buf.length >= 24) {
    const prefixIdx = buf.indexOf(Buffer.from([0x00, 0x00, 0x55, 0xaa]));
    if (prefixIdx < 0) {
      return { packets, remainder: Buffer.alloc(0) };
    }
    if (prefixIdx > 0) {
      buf = buf.subarray(prefixIdx);
    }
    if (buf.length < 16) break;

    const seqno = buf.readUInt32BE(4);
    const cmd = buf.readUInt32BE(8);
    const lengthField = buf.readUInt32BE(12);
    const totalLen = 16 + lengthField;

    if (lengthField < 8 || lengthField > 65536) {
      buf = buf.subarray(4);
      continue;
    }
    if (buf.length < totalLen) break;

    const frame = buf.subarray(0, totalLen);
    buf = buf.subarray(totalLen);

    const suffix = frame.readUInt32BE(totalLen - 4);
    if (suffix !== SUFFIX_U32) continue;

    const expectedCrc = frame.readUInt32BE(totalLen - 8);
    const actualCrc = crc32(frame.subarray(0, totalLen - 8));
    if (expectedCrc !== actualCrc) {
      packets.push({ seqno, cmd, crcValid: false, retcode: null, payload: null, error: "CRC mismatch" });
      continue;
    }

    const body = frame.subarray(16, totalLen - 8);
    let retcode = 0;
    let enc = body;
    if (body.length >= 4) {
      retcode = body.readUInt32BE(0);
      enc = body.subarray(4);
    }
    if (enc.length >= 15 && enc.subarray(0, 3).toString("latin1") === "3.3") {
      enc = enc.subarray(15);
    }

    let payload = null;
    let rawText = "";
    let parseErr = null;
    if (enc.length > 0 && keyBuf) {
      try {
        rawText = aes128EcbDecrypt(enc, keyBuf).toString("utf8");
        payload = JSON.parse(rawText);
      } catch (err) {
        parseErr = err.message;
      }
    }

    packets.push({
      seqno,
      cmd,
      crcValid: true,
      retcode,
      payload,
      rawText,
      error: parseErr,
    });
  }

  return { packets, remainder: buf };
}

function rgbToHsv(r, g, b) {
  const rn = clampInt(r, 0, 255, 0) / 255;
  const gn = clampInt(g, 0, 255, 0) / 255;
  const bn = clampInt(b, 0, 255, 0) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  const v = max;
  return { h: Math.round(h) % 360, s, v };
}

function hsvToRgb(h, s, v) {
  const hn = ((Number(h) % 360) + 360) % 360;
  const sn = clampFloat(s, 0, 1, 1);
  const vn = clampFloat(v, 0, 1, 1);
  const c = vn * sn;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = vn - c;
  let rp = 0;
  let gp = 0;
  let bp = 0;
  if (hn < 60) [rp, gp, bp] = [c, x, 0];
  else if (hn < 120) [rp, gp, bp] = [x, c, 0];
  else if (hn < 180) [rp, gp, bp] = [0, c, x];
  else if (hn < 240) [rp, gp, bp] = [0, x, c];
  else if (hn < 300) [rp, gp, bp] = [x, 0, c];
  else [rp, gp, bp] = [c, 0, x];
  return {
    r: clampInt(Math.round((rp + m) * 255), 0, 255, 0),
    g: clampInt(Math.round((gp + m) * 255), 0, 255, 0),
    b: clampInt(Math.round((bp + m) * 255), 0, 255, 0),
  };
}

function encodeTuyaHsv(h, s, v) {
  const hi = clampInt(h, 0, 360, 0);
  const si = s <= 1 ? clampInt(Math.round(s * 1000), 0, 1000, 1000) : clampInt(s, 0, 1000, 1000);
  const vi = v <= 1 ? clampInt(Math.round(v * 1000), 10, 1000, 1000) : clampInt(v, 10, 1000, 1000);
  return (
    hi.toString(16).padStart(4, "0") +
    si.toString(16).padStart(4, "0") +
    vi.toString(16).padStart(4, "0")
  );
}

function decodeTuyaHsv(hex) {
  const clean = String(hex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(clean)) return null;
  const h = clampInt(parseInt(clean.slice(0, 4), 16), 0, 360, 0);
  const s = clampInt(parseInt(clean.slice(4, 8), 16), 0, 1000, 1000);
  const v = clampInt(parseInt(clean.slice(8, 12), 16), 0, 1000, 1000);
  const rgb = hsvToRgb(h, s / 1000, v / 1000);
  return { h, s, v, rgb };
}

function pctToTuya1000(pct) {
  const p = clampInt(pct, 0, 100, 50);
  if (p <= 0) return 10;
  return clampInt(Math.round(p * 10), 10, 1000, 500);
}

function tuya1000ToPct(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return clampInt(Math.round(n / 10), 0, 100, 50);
}

function detectDpSchema(dps, preferred = "modern") {
  if (dps && typeof dps === "object") {
    if ("20" in dps || "21" in dps || "24" in dps) return DP_SCHEMAS.modern;
    if ("1" in dps || "2" in dps || "5" in dps) return DP_SCHEMAS.legacy;
  }
  return preferred === "legacy" ? DP_SCHEMAS.legacy : DP_SCHEMAS.modern;
}

function buildScenePayloadHex(sceneIndex, hue, sat, val, speedPct) {
  const idx = String(sceneIndex || "00").padStart(2, "0").slice(0, 2);
  const spd = clampInt(speedPct, 1, 100, 50).toString(16).padStart(2, "0");
  const hsv = encodeTuyaHsv(hue, sat, val);
  return `${idx}${spd}${spd}02${hsv}00000000`;
}

function buildProjectorDpsForCommand(cmd = {}, currentState = {}, schemaName = "modern") {
  const schema = typeof schemaName === "string" ? (DP_SCHEMAS[schemaName] || DP_SCHEMAS.modern) : schemaName;
  const body = cmd && typeof cmd === "object" ? cmd : {};
  const cur = currentState && typeof currentState === "object" ? currentState : {};

  let reqState = body.state ? String(body.state).trim().toUpperCase() : "";
  if (reqState === "TOGGLE") {
    reqState = cur.power ? "OFF" : "ON";
  }

  const hasColor = Boolean(body.color && typeof body.color === "object");
  const hasBri = body.brightnessPct !== undefined || body.brightness !== undefined;
  const reqEffect = typeof body.effect === "string" && body.effect.trim() ? body.effect.trim().toLowerCase() : "";
  const hasLaser = typeof body.laser === "boolean";
  const hasNebula = typeof body.nebula === "boolean";
  const hasRot = typeof body.rotationSpeed === "number" && Number.isFinite(body.rotationSpeed);
  const hasLaserBri = typeof body.laserBrightness === "number" && Number.isFinite(body.laserBrightness);

  if (!reqState && (hasColor || hasBri || reqEffect || hasLaser || hasNebula || hasRot || hasLaserBri)) {
    reqState = "ON";
  }

  if (reqState === "OFF") {
    return {
      dps: { [schema.power]: false },
      nextState: {
        ...cur,
        power: false,
      },
    };
  }

  const curBriPct = typeof cur.brightnessPct === "number" ? cur.brightnessPct : 85;
  let nextBriPct = curBriPct;
  if (typeof body.brightnessPct === "number" && Number.isFinite(body.brightnessPct)) {
    nextBriPct = clampInt(body.brightnessPct, 1, 100, curBriPct);
  } else if (typeof body.brightness === "number" && Number.isFinite(body.brightness)) {
    nextBriPct = clampInt(Math.round((body.brightness / 255) * 100), 1, 100, curBriPct);
  }

  let nextColor = cur.color && typeof cur.color === "object"
    ? { ...cur.color }
    : { r: 80, g: 140, b: 255 };
  let nextEffect = cur.effect || "christmas_twinkle";
  let nextLaser = typeof cur.laser === "boolean" ? cur.laser : true;
  let nextNebula = typeof cur.nebula === "boolean" ? cur.nebula : true;
  let nextLaserPct = typeof cur.laserBrightness === "number" ? cur.laserBrightness : 65;
  let nextRotPct = typeof cur.rotationSpeed === "number" ? cur.rotationSpeed : 40;
  let nextMode = "colour";
  let hsvOverride = null;
  let sceneHex = null;

  if (reqEffect && SPLASH_HUES[reqEffect]) {
    const sp = SPLASH_HUES[reqEffect];
    const rgb = hsvToRgb(sp.hue, sp.sat, 1.0);
    nextColor = rgb;
    nextEffect = reqEffect;
    nextNebula = true;
    nextLaser = !sp.warm;
    nextLaserPct = sp.warm ? 0 : 40;
    nextRotPct = 25;
    hsvOverride = encodeTuyaHsv(sp.hue, sp.sat, nextBriPct / 100);
  } else if (reqEffect && PRESET_PROFILES[reqEffect]) {
    const p = PRESET_PROFILES[reqEffect];
    const effVal = clampFloat(p.val * (nextBriPct / 100), 0.1, 1.0, p.val);
    nextColor = hsvToRgb(p.hue, p.sat, effVal);
    nextEffect = reqEffect;
    nextMode = p.mode === "scene" ? "scene" : "colour";
    nextLaser = p.laser;
    nextNebula = p.nebula;
    nextLaserPct = p.laserPct;
    nextRotPct = p.speedPct;
    hsvOverride = encodeTuyaHsv(p.hue, p.sat, effVal);
    if (nextMode === "scene") {
      sceneHex = buildScenePayloadHex(p.sceneIndex, p.hue, p.sat, effVal, p.speedPct);
    }
  } else if (reqEffect === "solid") {
    nextEffect = "solid";
    nextMode = "colour";
  }

  if (hasColor) {
    nextColor = {
      r: clampInt(body.color.r, 0, 255, nextColor.r),
      g: clampInt(body.color.g, 0, 255, nextColor.g),
      b: clampInt(body.color.b, 0, 255, nextColor.b),
    };
    const hsv = rgbToHsv(nextColor.r, nextColor.g, nextColor.b);
    const valScale = hasBri ? nextBriPct / 100 : Math.max(0.1, hsv.v);
    hsvOverride = encodeTuyaHsv(hsv.h, hsv.s, valScale);
    if (!reqEffect) nextEffect = "solid";
    nextMode = "colour";
  } else if (!hsvOverride) {
    const hsv = rgbToHsv(nextColor.r, nextColor.g, nextColor.b);
    hsvOverride = encodeTuyaHsv(hsv.h, hsv.s, Math.max(0.1, nextBriPct / 100));
  }

  if (hasLaser) nextLaser = body.laser;
  if (hasNebula) nextNebula = body.nebula;
  if (hasRot) nextRotPct = clampInt(body.rotationSpeed, 0, 100, nextRotPct);
  if (hasLaserBri) nextLaserPct = clampInt(body.laserBrightness, 0, 100, nextLaserPct);

  const dps = {
    [schema.power]: true,
    [schema.workMode]: nextMode,
    [schema.nebulaColor]: hsvOverride,
    [schema.laserSwitch]: Boolean(nextLaser),
    [schema.nebulaSwitch]: Boolean(nextNebula),
    [schema.rotationSpeed]: pctToTuya1000(nextRotPct),
  };

  if (nextLaser || hasLaserBri) {
    dps[schema.laserBrightness] = pctToTuya1000(Math.max(1, nextLaserPct));
  }
  if (sceneHex && schema.scene) {
    dps[schema.scene] = sceneHex;
  }

  return {
    dps,
    nextState: {
      power: true,
      brightnessPct: nextBriPct,
      brightness: clampInt(Math.round((nextBriPct / 100) * 255), 1, 255, 255),
      color: nextColor,
      effect: nextEffect,
      laser: Boolean(nextLaser),
      nebula: Boolean(nextNebula),
      laserBrightness: nextLaserPct,
      rotationSpeed: nextRotPct,
      workMode: nextMode,
    },
  };
}

function parseDpsIntoState(dps, currentState = {}, schemaName = "modern") {
  const schema = detectDpSchema(dps, schemaName);
  const next = { ...currentState };
  if (!dps || typeof dps !== "object") return { state: next, schema };

  if (typeof dps[schema.power] === "boolean") {
    next.power = dps[schema.power];
  }
  if (typeof dps[schema.workMode] === "string") {
    next.workMode = dps[schema.workMode];
  }
  if (typeof dps[schema.laserSwitch] === "boolean") {
    next.laser = dps[schema.laserSwitch];
  }
  if (typeof dps[schema.nebulaSwitch] === "boolean") {
    next.nebula = dps[schema.nebulaSwitch];
  }
  if (dps[schema.laserBrightness] !== undefined) {
    const pct = tuya1000ToPct(dps[schema.laserBrightness]);
    if (pct !== null) next.laserBrightness = pct;
  }
  if (dps[schema.rotationSpeed] !== undefined) {
    const pct = tuya1000ToPct(dps[schema.rotationSpeed]);
    if (pct !== null) next.rotationSpeed = pct;
  }
  if (typeof dps[schema.nebulaColor] === "string") {
    const decoded = decodeTuyaHsv(dps[schema.nebulaColor]);
    if (decoded) {
      next.color = decoded.rgb;
      const bp = tuya1000ToPct(decoded.v);
      if (bp !== null && bp > 0) {
        next.brightnessPct = bp;
        next.brightness = clampInt(Math.round((bp / 100) * 255), 1, 255, 255);
      }
    }
  }
  return { state: next, schema };
}

module.exports = {
  PREFIX_U32,
  SUFFIX_U32,
  CMD_UDP,
  CMD_CONTROL,
  CMD_STATUS,
  CMD_HEART_BEAT,
  CMD_DP_QUERY,
  CMD_CONTROL_NEW,
  CMD_UDP_NEW,
  DP_SCHEMAS,
  EFFECT_LIST,
  PRESET_PROFILES,
  SPLASH_HUES,
  crc32,
  clampInt,
  aes128EcbEncrypt,
  aes128EcbDecrypt,
  encodeUdpDiscoveryPacket,
  decodeUdpDiscoveryPacket,
  encodeV33Packet,
  decodeV33Packets,
  rgbToHsv,
  hsvToRgb,
  encodeTuyaHsv,
  decodeTuyaHsv,
  pctToTuya1000,
  tuya1000ToPct,
  detectDpSchema,
  buildProjectorDpsForCommand,
  parseDpsIntoState,
};
