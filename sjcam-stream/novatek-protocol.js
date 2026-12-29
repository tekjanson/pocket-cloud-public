"use strict";

const net = require("net");

const COMMANDS = Object.freeze({
  PHOTO_CAPTURE: 1001,
  MOVIE_RECORD: 2001,
  MOVIE_LIVEVIEW: 2015,
  QUERY_STATUS: 3001,
  CHANGE_MODE: 3002,
  SET_SSID: 3003,
  SET_PASSWORD: 3004,
  QUERY_SETTINGS: 3014,
  HEARTBEAT: 3016,
  WIFI_RECONNECT: 3018,
  BATTERY_LEVEL: 3019,
  SYSTEM_INFO: 3012,
});

function normalizeCameraBase(cameraHost = "192.168.1.254") {
  const raw = String(cameraHost || "192.168.1.254").trim();
  if (/^https?:\/\//i.test(raw)) return raw.replace(/\/+$/, "");
  return `http://${raw.replace(/\/+$/, "")}`;
}

function buildCmdUrl(baseUrl, cmd, opts = {}) {
  const base = normalizeCameraBase(baseUrl);
  const params = new URLSearchParams();
  params.set("custom", "1");
  params.set("cmd", String(cmd));
  if (opts.par !== undefined && opts.par !== null && opts.par !== "") {
    params.set("par", String(opts.par));
  }
  if (opts.str !== undefined && opts.str !== null && opts.str !== "") {
    params.set("str", String(opts.str));
  }
  return `${base}/?${params.toString()}`;
}

function decodeXmlEntities(text) {
  return String(text || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .trim();
}

function extractTag(block, tag) {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = block.match(re);
  return m ? decodeXmlEntities(m[1]) : null;
}

function parseNovatekXml(xmlText) {
  const raw = String(xmlText || "").trim();
  if (!raw) {
    return { cmd: null, status: null, value: null, string: null, items: [], files: [], raw };
  }

  const funcMatch = raw.match(/<Function\b[^>]*>([\s\S]*?)<\/Function>/i);
  const body = funcMatch ? funcMatch[1] : raw;

  const cmdRaw = extractTag(body, "Cmd");
  const statusRaw = extractTag(body, "Status");
  const valueRaw = extractTag(body, "Value");
  const strRaw = extractTag(body, "String");

  const items = [];
  const pairRe = /<Cmd\b[^>]*>([\s\S]*?)<\/Cmd>\s*<(Status|Value|String)\b[^>]*>([\s\S]*?)<\/\2>/gi;
  let match;
  while ((match = pairRe.exec(body)) !== null) {
    const c = Number(decodeXmlEntities(match[1]));
    const val = decodeXmlEntities(match[3]);
    items.push({
      cmd: Number.isFinite(c) ? c : decodeXmlEntities(match[1]),
      field: match[2].toLowerCase(),
      value: /^\-?\d+$/.test(val) ? Number(val) : val,
    });
  }

  const files = [];
  const fileRe = /<File\b[^>]*>([\s\S]*?)<\/File>/gi;
  while ((match = fileRe.exec(raw)) !== null) {
    const fBlock = match[1];
    files.push({
      name: extractTag(fBlock, "NAME") || extractTag(fBlock, "Name"),
      fpath: extractTag(fBlock, "FPATH") || extractTag(fBlock, "Fpath"),
      size: Number(extractTag(fBlock, "SIZE") || extractTag(fBlock, "Size") || 0),
      time: extractTag(fBlock, "TIME") || extractTag(fBlock, "Time"),
    });
  }

  const cmdNum = cmdRaw !== null && /^\-?\d+$/.test(cmdRaw) ? Number(cmdRaw) : cmdRaw;
  const statusNum = statusRaw !== null && /^\-?\d+$/.test(statusRaw) ? Number(statusRaw) : statusRaw;
  const valueVal = valueRaw !== null && /^\-?\d+$/.test(valueRaw) ? Number(valueRaw) : valueRaw;

  return {
    cmd: cmdNum,
    status: statusNum,
    value: valueVal,
    string: strRaw,
    items,
    files,
    raw,
  };
}

async function sendNovatekCmd(baseUrl, cmd, opts = {}, fetchFn = globalThis.fetch) {
  const url = buildCmdUrl(baseUrl, cmd, opts);
  const timeoutMs = Number(opts.timeoutMs || 4000);
  const res = await fetchFn(url, {
    method: "GET",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const rawXml = await res.text();
  const parsed = parseNovatekXml(rawXml);
  return {
    ok: Boolean(res.ok && (parsed.status === null || parsed.status === 0)),
    httpStatus: res.status,
    url,
    cmd: parsed.cmd !== null ? parsed.cmd : Number(cmd),
    status: parsed.status,
    value: parsed.value,
    string: parsed.string,
    rawXml,
    parsed,
  };
}

function defaultTcpProbe(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const cleanHost = String(host || "192.168.1.254").replace(/^https?:\/\//i, "").replace(/\/.*$/, "").split(":")[0];
    const socket = net.connect({ host: cleanHost, port });
    let done = false;
    const finish = (open, error = null) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ port, open, error });
    };
    socket.setTimeout(timeoutMs, () => finish(false, "timeout"));
    socket.once("connect", () => finish(true, null));
    socket.once("error", (err) => finish(false, err.message || "error"));
  });
}

async function probeNovatekCamera(cameraHost = "192.168.1.254", { fetchFn = globalThis.fetch, tcpProbeFn = defaultTcpProbe } = {}) {
  const cleanHost = String(cameraHost || "192.168.1.254").replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  const baseUrl = normalizeCameraBase(cleanHost);
  const hostOnly = cleanHost.split(":")[0];

  const [p80, p554, p8192] = await Promise.all([
    tcpProbeFn(hostOnly, 80, 1500),
    tcpProbeFn(hostOnly, 554, 1500),
    tcpProbeFn(hostOnly, 8192, 1500),
  ]);

  const cgiResults = {};
  const cmdQueries = [
    ["systemInfo", COMMANDS.SYSTEM_INFO],
    ["battery", COMMANDS.BATTERY_LEVEL],
    ["settings", COMMANDS.QUERY_SETTINGS],
    ["status", COMMANDS.QUERY_STATUS],
  ];

  await Promise.all(
    cmdQueries.map(async ([key, cmd]) => {
      try {
        const r = await sendNovatekCmd(baseUrl, cmd, { timeoutMs: 2500 }, fetchFn);
        cgiResults[key] = {
          ok: r.ok,
          httpStatus: r.httpStatus,
          status: r.status,
          value: r.value,
          string: r.string,
          itemsCount: r.parsed.items.length,
          parsed: r.parsed,
        };
      } catch (err) {
        cgiResults[key] = { ok: false, error: err && err.message ? err.message : String(err) };
      }
    })
  );

  const anyCgiOk = Object.values(cgiResults).some((x) => x && x.ok);
  const reachable = Boolean(p80.open || p554.open || p8192.open || anyCgiOk);

  return {
    ok: reachable,
    cameraHost: cleanHost,
    baseUrl,
    ports: {
      http80: p80.open,
      rtsp554: p554.open,
      mjpeg8192: p8192.open,
    },
    endpoints: {
      cgi: `${baseUrl}/?custom=1&cmd=`,
      mjpeg: `http://${hostOnly}:8192/`,
      rtspCandidates: [
        `rtsp://${hostOnly}/sjcam.mov`,
        `rtsp://${hostOnly}/live`,
        `rtsp://${hostOnly}/cam1.mov`,
      ],
    },
    cgi: cgiResults,
    probedAt: new Date().toISOString(),
  };
}

function findJpegFrame(buf) {
  const soi = buf.indexOf(Buffer.from([0xff, 0xd8]));
  if (soi === -1) return null;
  const eoi = buf.indexOf(Buffer.from([0xff, 0xd9]), soi + 2);
  if (eoi === -1) return null;
  return buf.subarray(soi, eoi + 2);
}

async function extractSingleJpegFromMjpeg(url, { timeoutMs = 4500, fetchFn = globalThis.fetch } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let buf = Buffer.alloc(0);

  try {
    const res = await fetchFn(url, { method: "GET", signal: controller.signal });
    if (!res.ok) {
      throw new Error(`MJPEG stream returned HTTP ${res.status}`);
    }
    if (!res.body) {
      const ab = await res.arrayBuffer();
      const frame = findJpegFrame(Buffer.from(ab));
      if (!frame) throw new Error("No JPEG frame found in stream response");
      return Buffer.from(frame);
    }

    if (typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length) {
          buf = buf.length ? Buffer.concat([buf, Buffer.from(value)]) : Buffer.from(value);
          const frame = findJpegFrame(buf);
          if (frame) {
            const copy = Buffer.from(frame);
            controller.abort();
            return copy;
          }
          if (buf.length > 4 * 1024 * 1024) {
            throw new Error("MJPEG stream exceeded 4MB without complete JPEG frame");
          }
        }
      }
    } else if (typeof res.body[Symbol.asyncIterator] === "function") {
      for await (const chunk of res.body) {
        buf = buf.length ? Buffer.concat([buf, Buffer.from(chunk)]) : Buffer.from(chunk);
        const frame = findJpegFrame(buf);
        if (frame) {
          const copy = Buffer.from(frame);
          controller.abort();
          return copy;
        }
        if (buf.length > 4 * 1024 * 1024) {
          throw new Error("MJPEG stream exceeded 4MB without complete JPEG frame");
        }
      }
    }

    const finalFrame = findJpegFrame(buf);
    if (!finalFrame) throw new Error("Stream ended before complete JPEG frame");
    return Buffer.from(finalFrame);
  } finally {
    clearTimeout(timer);
    try {
      controller.abort();
    } catch {}
  }
}

module.exports = {
  COMMANDS,
  normalizeCameraBase,
  buildCmdUrl,
  parseNovatekXml,
  sendNovatekCmd,
  probeNovatekCamera,
  extractSingleJpegFromMjpeg,
  findJpegFrame,
};
