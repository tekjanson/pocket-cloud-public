"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const {
  COMMANDS,
  buildCmdUrl,
  parseNovatekXml,
  sendNovatekCmd,
  probeNovatekCamera,
  extractSingleJpegFromMjpeg,
} = require("../novatek-protocol");
const {
  createBridgeServer,
  parseIwLink,
  parseIpv4Addr,
  parseScanResults,
} = require("../bridge-server");

const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);

describe("SJCAM Novatek protocol & bridge", () => {
  it("builds Novatek CGI command URLs cleanly", () => {
    assert.equal(
      buildCmdUrl("192.168.1.254", COMMANDS.MOVIE_RECORD, { par: 1 }),
      "http://192.168.1.254/?custom=1&cmd=2001&par=1"
    );
    assert.equal(
      buildCmdUrl("http://192.168.1.254/", COMMANDS.SET_SSID, { str: "MyCam" }),
      "http://192.168.1.254/?custom=1&cmd=3003&str=MyCam"
    );
  });

  it("parses single and multi-item Novatek XML responses", () => {
    const single = parseNovatekXml(`<?xml version="1.0" encoding="UTF-8" ?>
      <Function>
        <Cmd>3019</Cmd>
        <Status>0</Status>
        <Value>87</Value>
      </Function>`);
    assert.equal(single.cmd, 3019);
    assert.equal(single.status, 0);
    assert.equal(single.value, 87);

    const multi = parseNovatekXml(`<Function>
      <Cmd>1002</Cmd><Status>0</Status>
      <Cmd>2002</Cmd><Status>1</Status>
    </Function>`);
    assert.equal(multi.items.length, 2);
    assert.deepEqual(multi.items[1], { cmd: 2002, field: "status", value: 1 });
  });

  it("extracts a single JPEG frame from an MJPEG multipart HTTP stream", async () => {
    const boundary = "--myboundary";
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": `multipart/x-mixed-replace; boundary=${boundary}` });
      res.write(`${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${FAKE_JPEG.length}\r\n\r\n`);
      res.write(FAKE_JPEG);
      res.write("\r\n");
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    try {
      const frame = await extractSingleJpegFromMjpeg(`http://127.0.0.1:${port}/`, { timeoutMs: 3000 });
      assert.equal(frame[0], 0xff);
      assert.equal(frame[1], 0xd8);
      assert.equal(frame[frame.length - 2], 0xff);
      assert.equal(frame[frame.length - 1], 0xd9);
      assert.deepEqual(frame, FAKE_JPEG);
    } finally {
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(r));
    }
  });

  it("probes Novatek camera ports and CGI commands", async () => {
    const fetchFn = async (url) => ({
      ok: true,
      status: 200,
      text: async () => `<Function><Cmd>3012</Cmd><Status>0</Status><String>C300_V1.2</String></Function>`,
    });
    const tcpProbeFn = async (_host, port) => ({ port, open: port === 80 || port === 554, error: null });
    const res = await probeNovatekCamera("192.168.1.254", { fetchFn, tcpProbeFn });
    assert.equal(res.ok, true);
    assert.equal(res.ports.http80, true);
    assert.equal(res.ports.rtsp554, true);
    assert.equal(res.ports.mjpeg8192, false);
    assert.equal(res.cgi.systemInfo.string, "C300_V1.2");
  });

  it("parses iw link, ip addr, and scan results helpers", () => {
    const link = parseIwLink("Connected to aa:bb:cc:dd:ee:ff (on wlan0)\n\tSSID: SJCAM_C300_1234\n\tfreq: 2437\n\tsignal: -42 dBm\n");
    assert.equal(link.connected, true);
    assert.equal(link.ssid, "SJCAM_C300_1234");
    assert.equal(link.signalDbm, -42);

    assert.deepEqual(parseIpv4Addr("    inet 192.0.2.100/24 brd 192.0.2.255 scope global wlan0"), {
      ip: "192.0.2.100",
      prefix: 24,
    });

    const scan = parseScanResults("aa:bb:cc:dd:ee:ff\t2437\t-45\t[WPA2-PSK-CCMP][ESS]\tC300_001122\n11:22:33:44:55:66\t2412\t-60\t[WPA2]\tHomeWifi");
    assert.equal(scan[0].ssid, "C300_001122");
    assert.equal(scan[0].isSjcamCandidate, true);
  });

  it("serves /api/health, /api/cmd, /api/probe, and /snap.jpg", async () => {
    const fetchFn = async (url) => {
      if (url.includes(":8192")) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => FAKE_JPEG,
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => `<Function><Cmd>3012</Cmd><Status>0</Status><Value>1</Value></Function>`,
      };
    };
    const execFn = async () => ({ stdout: "", stderr: "" });
    const app = createBridgeServer({
      port: 0,
      enableRelays: false,
      fetchFn,
      execFn,
    });
    const { port } = await app.start();
    try {
      const base = `http://127.0.0.1:${port}`;
      const h = await fetch(`${base}/api/health`).then((r) => r.json());
      assert.equal(h.ok, true);
      assert.equal(h.app, "sjcam-bridge");

      const cmdRes = await fetch(`${base}/api/cmd`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cmd: 3012 }),
      }).then((r) => r.json());
      assert.equal(cmdRes.ok, true);
      assert.equal(cmdRes.value, 1);

      const snap = await fetch(`${base}/snap.jpg`);
      assert.equal(snap.status, 200);
      assert.equal(snap.headers.get("content-type"), "image/jpeg");
      const bytes = Buffer.from(await snap.arrayBuffer());
      assert.deepEqual(bytes, FAKE_JPEG);
    } finally {
      await app.stop();
    }
  });
});
