#!/usr/bin/env node
/**
 * PocketCloud Watch AI Hardware-in-the-Loop (HIL) CLI & Module.
 *
 * Drives the Waveshare ESP32-C6-Touch-AMOLED-2.06 smartwatch over USB Serial,
 * HTTP (/hil), or MQTT, captures frames from wyze_pan_v1 (Frigate/Home Hub,
 * Thingino HTTP, or direct RTSP via ffmpeg), validates live frames, crops the
 * display close-up, and composites labeled contact sheets for agent vision QA.
 *
 * Zero external npm dependencies (uses Node builtins + python3 PIL + optional ffmpeg).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const DEFAULT_CONFIG_PATH = path.join(os.homedir(), ".cluster", "watch-hil-config.json");
const DEFAULT_CAMERA = "wyze_pan_v1";
const DEFAULT_FRIGATE_BASE = "http://pocket-cloud.local:8080/home-hub/api/frigate/camera";
const DEFAULT_THINGINO_URL = process.env.THINGINO_URL || "http://127.0.0.1/x/image.cgi";
const DEFAULT_RTSP_URL = process.env.RTSP_URL || "rtsp://127.0.0.1:554/ch0";
const DEFAULT_MQTT_HOST = process.env.MQTT_HOST || "127.0.0.1";
const DEFAULT_MQTT_PORT = 1883;
const DEFAULT_WATCH_HOST = "pocketcloud-watch.local";
const DEFAULT_WATCH_TOPIC = "pocket-cloud/watch/amoled-206/cmd";

export function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--help" || tok === "-h") {
      flags.help = true;
    } else if (tok === "--skip-camera" || tok === "--json" || tok === "--no-crop") {
      flags[tok.slice(2)] = true;
    } else if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const eq = key.indexOf("=");
      if (eq >= 0) {
        flags[key.slice(0, eq)] = key.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        flags[key] = argv[++i];
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(tok);
    }
  }
  return { command: positionals[0] || "", args: positionals.slice(1), flags };
}

export function parseCropRect(raw) {
  if (!raw || typeof raw !== "string") return null;
  const parts = raw.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid crop rect "${raw}". Expected x,y,w,h`);
  }
  const [x, y, w, h] = parts.map((n) => Math.round(n));
  if (x < 0 || y < 0 || w <= 0 || h <= 0) {
    throw new Error(`Invalid crop rect "${raw}". x,y must be >= 0 and w,h must be > 0`);
  }
  return { x, y, w, h };
}

export function formatSerialCommand(command, args = []) {
  switch (command) {
    case "status":
    case "ui-state":
      return "UI_STATE";
    case "screen":
      if (!args[0]) throw new Error("screen requires a screen name (watch|iphone|pocket|notifs|zigbee)");
      return `SCREEN ${args[0]}`;
    case "tap": {
      const x = Number(args[0]);
      const y = Number(args[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error("tap requires numeric x y coordinates");
      }
      return `TAP ${Math.round(x)} ${Math.round(y)}`;
    }
    case "bright": {
      const val = Number(args[0]);
      if (!Number.isFinite(val)) throw new Error("bright requires 0..255");
      return `BRIGHT ${Math.max(0, Math.min(255, Math.round(val)))}`;
    }
    case "wake":
      return "WAKE";
    case "sleep":
      return "SLEEP";
    case "notify": {
      const src = args[0] || "PC";
      const title = args[1] || "HIL Test";
      const body = args.slice(2).join(" ") || "";
      return `NOTIFY ${src}|${title}|${body}`;
    }
    case "clear-notifs":
      return "CLEAR_NOTIFS";
    case "call":
      return `CALL ${args.join(" ") || "Caller"}`;
    case "call-end":
      return "CALL_END";
    case "steps": {
      const n = Number(args[0]);
      if (!Number.isFinite(n) || n < 0) throw new Error("steps requires a non-negative number");
      return `STEPS ${Math.round(n)}`;
    }
    case "time": {
      const ts = args.join(" ").trim() || formatNowTimestamp();
      return `TIME ${ts}`;
    }
    default:
      throw new Error(`Unsupported watch command: ${command}`);
  }
}

export function buildHilPayload(command, args = []) {
  switch (command) {
    case "status":
    case "ui-state":
      return { cmd: "ui_state" };
    case "screen":
      return { cmd: "screen", value: args[0] || "watch" };
    case "tap":
      return { cmd: "tap", x: Math.round(Number(args[0])), y: Math.round(Number(args[1])) };
    case "bright":
      return { cmd: "bright", value: Math.max(0, Math.min(255, Math.round(Number(args[0])))) };
    case "wake":
      return { cmd: "wake" };
    case "sleep":
      return { cmd: "sleep" };
    case "notify":
      return { cmd: "notify", src: args[0] || "PC", title: args[1] || "HIL Test", body: args.slice(2).join(" ") || "" };
    case "clear-notifs":
      return { cmd: "clear_notifs" };
    case "call":
      return { cmd: "call", caller: args.join(" ") || "Caller" };
    case "call-end":
      return { cmd: "call_end" };
    case "steps":
      return { cmd: "steps", value: Math.max(0, Math.round(Number(args[0]))) };
    case "time":
      return { cmd: "time", value: args.join(" ").trim() || formatNowTimestamp() };
    default:
      throw new Error(`Unsupported watch command: ${command}`);
  }
}

export function parseSerialJsonReply(rawOutput) {
  const lines = String(rawOutput || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith("{") && line.endsWith("}")) {
      try {
        return JSON.parse(line);
      } catch {
        // Keep scanning earlier lines
      }
    }
  }
  return null;
}

export function formatNowTimestamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

export function loadConfig(configPath = DEFAULT_CONFIG_PATH) {
  try {
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, "utf8"));
    }
  } catch {
    // Ignore corrupted config
  }
  return {
    camera: DEFAULT_CAMERA,
    port: "auto",
    host: DEFAULT_WATCH_HOST,
    mqttHost: DEFAULT_MQTT_HOST,
    mqttPort: DEFAULT_MQTT_PORT,
    crop: null,
    rotate: 0,
  };
}

export function saveConfig(cfg, configPath = DEFAULT_CONFIG_PATH) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return cfg;
}

export function detectSerialPort(explicitPort) {
  if (explicitPort && explicitPort !== "auto") return explicitPort;
  const byIdDir = "/dev/serial/by-id";
  if (fs.existsSync(byIdDir)) {
    const entries = fs.readdirSync(byIdDir);
    const esp = entries.find((e) => /espressif|esp32|usb_jtag|303a/i.test(e));
    if (esp) return path.join(byIdDir, esp);
  }
  return null;
}

function sendSerialLine(port, line, timeoutMs = 3500) {
  // Configure raw 115200 8N1 without resetting via HUPCL
  spawnSync("stty", ["-F", port, "115200", "cs8", "-cstopb", "-parenb", "-echo", "-hupcl", "raw", "min", "0", "time", "2"], {
    stdio: "ignore",
  });
  const pyScript = `
import sys, time, select
port, cmd, timeout_s = sys.argv[1], sys.argv[2], float(sys.argv[3])
with open(port, "r+b", buffering=0) as f:
    # Drain stale buffered bytes
    end_drain = time.monotonic() + 0.08
    while time.monotonic() < end_drain:
        r, _, _ = select.select([f], [], [], 0.02)
        if not r:
            break
        try:
            f.read(4096)
        except Exception:
            break
    f.write((cmd + "\\n").encode("utf-8"))
    f.flush()
    deadline = time.monotonic() + timeout_s
    buf = bytearray()
    while time.monotonic() < deadline:
        rem = max(0.05, deadline - time.monotonic())
        r, _, _ = select.select([f], [], [], min(rem, 0.2))
        if r:
            chunk = f.read(4096)
            if chunk:
                buf.extend(chunk)
                text = buf.decode("utf-8", errors="ignore")
                if "}" in text and "\\n" in text[text.find("{"):]:
                    break
    sys.stdout.write(buf.decode("utf-8", errors="ignore"))
`;
  const res = spawnSync("python3", ["-c", pyScript, port, line, String(timeoutMs / 1000)], {
    encoding: "utf8",
    timeout: timeoutMs + 2500,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Serial I/O failed on ${port}: ${(res.stderr || "").trim()}`);
  }
  const parsed = parseSerialJsonReply(res.stdout);
  if (!parsed) {
    throw new Error(`No JSON reply from watch on ${port} for "${line}" (got: ${JSON.stringify((res.stdout || "").trim().slice(0, 200))})`);
  }
  return parsed;
}

async function sendHttpHil(host, payload, timeoutMs = 4500) {
  const url = host.startsWith("http") ? `${host.replace(/\/+$/, "")}/hil` : `http://${host}/hil`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Watch HTTP ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

function encodeMqttRemainingLength(len) {
  const bytes = [];
  let x = len;
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 0x80;
    bytes.push(encoded);
  } while (x > 0);
  return Buffer.from(bytes);
}

function publishMqtt(host, port, topic, message, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const s = net.connect(Number(port), host);
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error(`MQTT publish timeout (${host}:${port})`));
    }, timeoutMs);
    s.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    s.on("connect", () => {
      const cid = Buffer.from(`watchhil-${process.pid % 10000}`);
      const vh = Buffer.concat([Buffer.from([0, 4, 77, 81, 84, 84, 4, 2, 0, 10, 0, cid.length]), cid]);
      const connectPkt = Buffer.concat([Buffer.from([0x10]), encodeMqttRemainingLength(vh.length), vh]);

      const tBuf = Buffer.from(topic);
      const mBuf = Buffer.from(typeof message === "string" ? message : JSON.stringify(message));
      const tl = Buffer.from([(tBuf.length >> 8) & 0xff, tBuf.length & 0xff]);
      const pl = Buffer.concat([tl, tBuf, mBuf]);
      const pubPkt = Buffer.concat([Buffer.from([0x30]), encodeMqttRemainingLength(pl.length), pl]);

      s.write(Buffer.concat([connectPkt, pubPkt]));
      setTimeout(() => {
        clearTimeout(timer);
        s.end();
        resolve({ ok: true, transport: "mqtt", topic, host, port });
      }, 220);
    });
  });
}

function resolveMqttWatchIp(mqttHost = DEFAULT_MQTT_HOST, mqttPort = DEFAULT_MQTT_PORT) {
  try {
    const res = spawnSync(
      "mosquitto_sub",
      ["-h", mqttHost, "-p", String(mqttPort), "-t", "pocket-cloud/watch/amoled-206/telemetry", "-C", "1", "-W", "2"],
      { encoding: "utf8", timeout: 3500 }
    );
    if (res.status === 0 && res.stdout) {
      const data = JSON.parse(res.stdout.trim());
      if (data && data.ip && data.ip !== "0.0.0.0") return data.ip;
    }
  } catch {
    // Fall through
  }
  return null;
}

async function sendWatchCommand(command, args, flags, cfg) {
  const transport = flags.transport || "auto";
  const port = detectSerialPort(flags.port || cfg.port);
  const host = flags.host || cfg.host || DEFAULT_WATCH_HOST;
  const mqttHost = flags.mqtt || cfg.mqttHost || DEFAULT_MQTT_HOST;
  const mqttPort = Number(flags["mqtt-port"] || cfg.mqttPort || DEFAULT_MQTT_PORT);

  if (transport === "serial" || (transport === "auto" && port)) {
    if (!port) throw new Error("No Espressif USB serial device found. Plug in the watch or pass --port /dev/ttyACM*");
    const line = formatSerialCommand(command, args);
    const reply = sendSerialLine(port, line);
    return { transport: "serial", port, cmd: line, state: reply };
  }

  const payload = buildHilPayload(command, args);
  if (transport === "http" || transport === "auto") {
    const candidates = [host];
    const mqttIp = resolveMqttWatchIp(mqttHost, mqttPort);
    if (mqttIp && !candidates.includes(mqttIp)) candidates.push(mqttIp);
    let lastErr = null;
    for (const candidate of candidates) {
      try {
        const state = await sendHttpHil(candidate, payload);
        return { transport: "http", host: candidate, cmd: payload, state };
      } catch (err) {
        lastErr = err;
      }
    }
    if (transport === "http") throw lastErr;
  }

  if (command === "status" || command === "ui-state") {
    throw new Error("Watch unreachable over USB Serial and HTTP (MQTT is publish-only for HIL commands)");
  }
  const mqttPayload = { action: payload.cmd, ...payload };
  await publishMqtt(mqttHost, mqttPort, DEFAULT_WATCH_TOPIC, mqttPayload);
  return { transport: "mqtt", host: mqttHost, cmd: mqttPayload, state: null };
}

export function analyzeImageStats(imagePath) {
  const py = `
import json, sys
from PIL import Image, ImageStat
img = Image.open(sys.argv[1]).convert("RGB")
stat = ImageStat.Stat(img)
mean_luma = sum(stat.mean) / 3.0
std_luma = sum(stat.stddev) / 3.0
# Detect Frigate's dark error placeholder: pure black background + centered white '!' icon
small = img.resize((64, 36)).convert("L")
px = list(small.get_flattened_data() if hasattr(small, "get_flattened_data") else small.getdata())
pure_black_frac = sum(1 for v in px if v <= 6) / len(px)
bright_frac = sum(1 for v in px if v >= 200) / len(px)
print(json.dumps({
    "width": img.width,
    "height": img.height,
    "meanLuma": round(mean_luma, 2),
    "stdLuma": round(std_luma, 2),
    "pureBlackFrac": round(pure_black_frac, 4),
    "brightFrac": round(bright_frac, 4),
}))
`;
  const out = execFileSync("python3", ["-c", py, imagePath], { encoding: "utf8" });
  return JSON.parse(out.trim());
}

export function isLikelyOfflinePlaceholder(stats) {
  if (!stats) return true;
  // Frigate "No frames have been received, check error logs" placeholder is >88% pure black
  // with crisp white text/icon (~1-8% bright pixels) and exact 1280x720/640x360 dark canvas.
  if (stats.pureBlackFrac >= 0.88 && stats.meanLuma < 22 && stats.brightFrac > 0.004 && stats.brightFrac < 0.14) {
    return true;
  }
  if (stats.stdLuma < 2.0 && stats.meanLuma < 5.0) {
    return true;
  }
  return false;
}

export function transformImage(inputPath, outputPath, { crop = null, rotate = 0 } = {}) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const py = `
import json, sys
from PIL import Image
src, dst, crop_json, rot = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
img = Image.open(src).convert("RGB")
if rot in (90, 180, 270):
    img = img.rotate(-rot, expand=True)
if crop_json != "null":
    c = json.loads(crop_json)
    x0 = max(0, min(img.width - 1, int(c["x"])))
    y0 = max(0, min(img.height - 1, int(c["y"])))
    x1 = max(x0 + 1, min(img.width, x0 + int(c["w"])))
    y1 = max(y0 + 1, min(img.height, y0 + int(c["h"])))
    img = img.crop((x0, y0, x1, y1))
img.save(dst, "JPEG", quality=92)
print(json.dumps({"path": dst, "width": img.width, "height": img.height}))
`;
  const out = execFileSync("python3", ["-c", py, inputPath, outputPath, JSON.stringify(crop || null), String(Number(rotate) || 0)], {
    encoding: "utf8",
  });
  return JSON.parse(out.trim());
}

export function buildContactSheet(entries, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const py = `
import json, math, os, sys
from PIL import Image, ImageDraw, ImageFont

entries = json.loads(sys.argv[1])
out_path = sys.argv[2]
cols = min(3, max(1, len(entries)))
rows = math.ceil(len(entries) / cols)
tile_w, tile_h, label_h, pad = 360, 440, 44, 16
sheet_w = pad + cols * (tile_w + pad)
sheet_h = pad + rows * (tile_h + label_h + pad)
sheet = Image.new("RGB", (sheet_w, sheet_h), (10, 14, 24))
draw = ImageDraw.Draw(sheet)

font_path = "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"
font = ImageFont.truetype(font_path, 16) if os.path.exists(font_path) else ImageFont.load_default()
small_font = ImageFont.truetype(font_path, 13) if os.path.exists(font_path) else ImageFont.load_default()

for i, entry in enumerate(entries):
    r, c = divmod(i, cols)
    x = pad + c * (tile_w + pad)
    y = pad + r * (tile_h + label_h + pad)
    draw.rounded_rectangle([x, y, x + tile_w, y + tile_h + label_h], radius=12, fill=(17, 24, 39), outline=(36, 52, 77), width=2)
    draw.text((x + 12, y + 10), entry.get("label", "?"), fill=(56, 189, 248), font=font)
    img_path = entry.get("image")
    if img_path and os.path.exists(img_path):
        im = Image.open(img_path).convert("RGB")
        im.thumbnail((tile_w - 16, tile_h - 16), Image.Resampling.LANCZOS)
        ix = x + (tile_w - im.width) // 2
        iy = y + label_h + (tile_h - im.height) // 2
        sheet.paste(im, (ix, iy))
    else:
        msg = entry.get("note", "No camera frame")
        draw.text((x + 20, y + label_h + tile_h // 2 - 10), msg[:36], fill=(148, 163, 184), font=small_font)

sheet.save(out_path, "JPEG", quality=92)
print(json.dumps({"path": out_path, "width": sheet_w, "height": sheet_h, "count": len(entries)}))
`;
  const out = execFileSync("python3", ["-c", py, JSON.stringify(entries), outPath], { encoding: "utf8" });
  return JSON.parse(out.trim());
}

async function fetchToFile(url, outPath, timeoutMs = 6000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 512) throw new Error(`Tiny response (${buf.length} bytes) from ${url}`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buf);
}

function captureRtspFrame(rtspUrl, outPath, timeoutMs = 10000) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const res = spawnSync(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-rtsp_transport", "tcp", "-i", rtspUrl, "-frames:v", "1", "-q:v", "2", outPath],
    { encoding: "utf8", timeout: timeoutMs }
  );
  if (res.error) throw res.error;
  if (res.status !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size < 512) {
    throw new Error(`RTSP capture failed: ${(res.stderr || "").trim() || "no output"}`);
  }
}

async function captureCameraFrame({ outPath, camera, source = "auto", crop = null, rotate = 0, rawPath = null }) {
  const tmpRaw = rawPath || `${outPath}.raw.jpg`;
  const sources =
    source === "auto"
      ? ["frigate", "thingino", "rtsp"]
      : [source];

  const errors = [];
  let usedSource = null;
  let stats = null;

  for (const src of sources) {
    try {
      if (src === "frigate") {
        await fetchToFile(`${DEFAULT_FRIGATE_BASE}/${encodeURIComponent(camera)}/latest.jpg`, tmpRaw);
      } else if (src === "thingino") {
        await fetchToFile(DEFAULT_THINGINO_URL, tmpRaw);
      } else if (src === "rtsp") {
        captureRtspFrame(DEFAULT_RTSP_URL, tmpRaw);
      } else {
        throw new Error(`Unknown camera source: ${src}`);
      }
      stats = analyzeImageStats(tmpRaw);
      if (isLikelyOfflinePlaceholder(stats)) {
        throw new Error(`${src} returned an offline/blank placeholder frame (pureBlackFrac=${stats.pureBlackFrac}, meanLuma=${stats.meanLuma})`);
      }
      usedSource = src;
      break;
    } catch (err) {
      errors.push(`${src}: ${err.message}`);
    }
  }

  if (!usedSource) {
    throw new Error(`Could not capture a live frame from ${camera}. Power on wyze_pan_v1 and retry.\n  - ${errors.join("\n  - ")}`);
  }

  const transformed = transformImage(tmpRaw, outPath, { crop, rotate });
  if (!rawPath && fs.existsSync(tmpRaw) && tmpRaw !== outPath) {
    fs.unlinkSync(tmpRaw);
  }
  return { ok: true, camera, source: usedSource, rawStats: stats, ...transformed };
}

async function sendPtz(camera, action) {
  const url = `http://pocket-cloud.local:8080/home-hub/api/frigate/camera/${encodeURIComponent(camera)}/ptz`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action }),
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`PTZ HTTP ${res.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    return { ok: true, raw: text };
  }
}

function printHelp() {
  console.log(`PocketCloud Watch AI HIL Tool (AMOLED-2.06 + wyze_pan_v1)

Usage: node scripts/watch-hil.mjs <command> [args] [flags]

Watch control commands (USB Serial auto -> HTTP /hil -> MQTT):
  status                          Read UI_STATE JSON from watch
  screen <watch|iphone|pocket|notifs|zigbee>
  tap <x> <y>                     Simulate touchscreen tap (410x502 coords)
  bright <0..255>                 Set exact AMOLED brightness (use ~110 for camera QA)
  wake | sleep                    Toggle AMOLED display power
  notify <src> <title> [body...]  Inject notification into ring buffer
  clear-notifs                    Clear notifications
  call <caller...> | call-end     Simulate / clear incoming iOS call screen
  steps <count>                   Set deterministic step count
  time [YYYY-MM-DD HH:MM:SS]      Set deterministic clock time

Camera & HIL suite commands (wyze_pan_v1):
  snap --out <file.jpg> [--crop x,y,w,h] [--rotate 0|90|180|270] [--source auto|frigate|thingino|rtsp] [--no-crop]
  ptz <left|right|up|down|preset> Aim wyze_pan_v1 via Home Hub PTZ
  calibrate [--crop x,y,w,h] [--rotate deg] [--camera wyze_pan_v1] [--port auto] [--host ...]
  suite [--out-dir <dir>] [--brightness 110] [--skip-camera]
  flash [--usb PORT | --push IP | --mqtt]   Delegate to ./scripts/ota-watch.sh

Global flags:
  --transport auto|serial|http|mqtt   --port <dev>   --host <host>   --mqtt <ip>   --json
`);
}

async function runSuite(flags, cfg) {
  const outDir = path.resolve(flags["out-dir"] || path.join(os.homedir(), ".cluster", "watch-hil-runs", String(Date.now())));
  fs.mkdirSync(outDir, { recursive: true });
  const skipCamera = Boolean(flags["skip-camera"]);
  const bright = Number(flags.brightness || 110);
  const camera = flags.camera || cfg.camera || DEFAULT_CAMERA;
  const source = flags.source || "auto";
  const crop = flags["no-crop"] ? null : (flags.crop ? parseCropRect(flags.crop) : cfg.crop);
  const rotate = Number(flags.rotate !== undefined ? flags.rotate : (cfg.rotate || 0));

  // Deterministic seed state
  await sendWatchCommand("wake", [], flags, cfg);
  await sendWatchCommand("bright", [String(bright)], flags, cfg);
  await sendWatchCommand("time", ["2026-12-22 10:24:00"], flags, cfg);
  await sendWatchCommand("steps", ["4280"], flags, cfg);
  await sendWatchCommand("clear-notifs", [], flags, cfg);
  await sendWatchCommand("notify", ["iOS", "Alex", "Ready for HIL test?"], flags, cfg);
  await sendWatchCommand("notify", ["PC", "Cluster OK", "9/14 nodes online"], flags, cfg);
  await sendWatchCommand("call-end", [], flags, cfg);

  const steps = [
    { key: "watch", label: "Watch Face", action: () => sendWatchCommand("screen", ["watch"], flags, cfg) },
    { key: "iphone", label: "iPhone Remote", action: () => sendWatchCommand("screen", ["iphone"], flags, cfg) },
    { key: "iphone_call", label: "Incoming Call", action: () => sendWatchCommand("call", ["Mom"], flags, cfg) },
    {
      key: "pocket",
      label: "Pocket Cloud",
      action: async () => {
        await sendWatchCommand("call-end", [], flags, cfg);
        return sendWatchCommand("screen", ["pocket"], flags, cfg);
      },
    },
    { key: "notifs", label: "Notifications", action: () => sendWatchCommand("screen", ["notifs"], flags, cfg) },
  ];

  const entries = [];
  for (const s of steps) {
    const res = await s.action();
    await new Promise((r) => setTimeout(r, 350));
    let image = null;
    let note = skipCamera ? "Camera skipped" : "";
    if (!skipCamera) {
      const imgPath = path.join(outDir, `${s.key}.jpg`);
      try {
        await captureCameraFrame({ outPath: imgPath, camera, source, crop, rotate });
        image = imgPath;
      } catch (err) {
        note = err.message.split("\n")[0];
      }
    }
    entries.push({ key: s.key, label: s.label, transport: res.transport, state: res.state, image, note });
  }

  const sheetPath = path.join(outDir, "contact-sheet.jpg");
  const sheet = buildContactSheet(entries, sheetPath);
  const report = { ok: true, outDir, brightness: bright, camera, skipCamera, contactSheet: sheet.path, steps: entries };
  const reportPath = path.join(outDir, "report.json");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  return { ...report, reportPath };
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || !command) {
    printHelp();
    process.exit(0);
  }

  const cfg = loadConfig();

  if (command === "flash") {
    const otaScript = path.join(REPO_ROOT, "scripts", "ota-watch.sh");
    const passthrough = process.argv.slice(3);
    const res = spawnSync(otaScript, passthrough, { stdio: "inherit" });
    process.exit(res.status ?? 1);
  }

  if (command === "calibrate") {
    const next = { ...cfg };
    if (flags.crop) next.crop = parseCropRect(flags.crop);
    if (flags["no-crop"]) next.crop = null;
    if (flags.rotate !== undefined) next.rotate = Number(flags.rotate) || 0;
    if (flags.camera) next.camera = String(flags.camera);
    if (flags.port) next.port = String(flags.port);
    if (flags.host) next.host = String(flags.host);
    if (flags.mqtt) next.mqttHost = String(flags.mqtt);
    saveConfig(next);
    console.log(JSON.stringify({ ok: true, configPath: DEFAULT_CONFIG_PATH, config: next }, null, 2));
    return;
  }

  if (command === "snap") {
    const outPath = path.resolve(flags.out || path.join(os.tmpdir(), "watch-hil-snap.jpg"));
    const camera = flags.camera || cfg.camera || DEFAULT_CAMERA;
    const source = flags.source || "auto";
    const crop = flags["no-crop"] ? null : (flags.crop ? parseCropRect(flags.crop) : cfg.crop);
    const rotate = Number(flags.rotate !== undefined ? flags.rotate : (cfg.rotate || 0));
    const result = await captureCameraFrame({ outPath, camera, source, crop, rotate });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "ptz") {
    const camera = flags.camera || cfg.camera || DEFAULT_CAMERA;
    const action = args[0];
    if (!action) throw new Error("ptz requires an action (left|right|up|down|preset)");
    const result = await sendPtz(camera, action);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "suite") {
    const result = await runSuite(flags, cfg);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const result = await sendWatchCommand(command, args, flags, cfg);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
