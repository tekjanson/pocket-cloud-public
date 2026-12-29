"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const proto = require("../../tuya-lights/tuya-protocol");

const TEST_KEY = "0123456789abcdef";

test("crc32 computes IEEE 802.3 checksum", () => {
  assert.strictEqual(proto.crc32(Buffer.from("123456789", "utf8")), 0xcbf43926);
});

test("AES-128-ECB encrypt/decrypt round-trip", () => {
  const keyBuf = Buffer.from(TEST_KEY, "latin1");
  const plain = Buffer.from(JSON.stringify({ dps: { "20": true } }), "utf8");
  const enc = proto.aes128EcbEncrypt(plain, keyBuf);
  const dec = proto.aes128EcbDecrypt(enc, keyBuf);
  assert.deepStrictEqual(dec, plain);
});

test("UDP 6667 discovery encode/decode handles live SK20 payload shape", () => {
  const sample = {
    ip: "192.0.2.36",
    gwId: "ebc6abc47d69e8bdebblhk",
    active: 2,
    ablilty: 0,
    encrypt: true,
    productKey: "testproductkey01",
    version: "3.3",
  };
  const pkt = proto.encodeUdpDiscoveryPacket(sample);
  const decoded = proto.decodeUdpDiscoveryPacket(pkt);
  assert.deepStrictEqual(decoded, sample);
});

test("Tuya v3.3 CONTROL and DP_QUERY framing round-trips with fragmented stream", () => {
  const ctrlFrame = proto.encodeV33Packet({
    cmd: proto.CMD_CONTROL,
    seqno: 42,
    payloadObj: { devId: "ebc6abc47d69e8bdebblhk", dps: { "20": true, "102": true } },
    localKey: TEST_KEY,
  });
  const queryFrame = proto.encodeV33Packet({
    cmd: proto.CMD_DP_QUERY,
    seqno: 43,
    payloadObj: { gwId: "ebc6abc47d69e8bdebblhk", devId: "ebc6abc47d69e8bdebblhk" },
    localKey: TEST_KEY,
  });

  // Simulate device response frame (retcode 0 + 15-byte 3.3 header + encrypted JSON)
  const buildDeviceReply = (cmd, seqno, obj, withV33Header = true) => {
    const enc = proto.aes128EcbEncrypt(Buffer.from(JSON.stringify(obj), "utf8"), Buffer.from(TEST_KEY, "latin1"));
    const ret = Buffer.alloc(4, 0);
    const body = withV33Header
      ? Buffer.concat([ret, Buffer.from("3.3\0\0\0\0\0\0\0\0\0\0\0\0", "latin1"), enc])
      : Buffer.concat([ret, enc]);
    const hdr = Buffer.allocUnsafe(16);
    hdr.writeUInt32BE(proto.PREFIX_U32, 0);
    hdr.writeUInt32BE(seqno, 4);
    hdr.writeUInt32BE(cmd, 8);
    hdr.writeUInt32BE(body.length + 8, 12);
    const pre = Buffer.concat([hdr, body]);
    const tail = Buffer.allocUnsafe(8);
    tail.writeUInt32BE(proto.crc32(pre), 0);
    tail.writeUInt32BE(proto.SUFFIX_U32, 4);
    return Buffer.concat([pre, tail]);
  };

  assert.strictEqual(ctrlFrame.readUInt32BE(0), proto.PREFIX_U32);
  assert.strictEqual(ctrlFrame.readUInt32BE(ctrlFrame.length - 4), proto.SUFFIX_U32);
  assert.strictEqual(queryFrame.readUInt32BE(8), proto.CMD_DP_QUERY);

  const reply1 = buildDeviceReply(proto.CMD_DP_QUERY, 43, { dps: { "20": true, "102": false } }, false);
  const reply2 = buildDeviceReply(proto.CMD_STATUS, 44, { dps: { "20": true, "101": 450 } }, true);
  const combined = Buffer.concat([reply1, reply2]);

  const partA = combined.subarray(0, 25);
  const partB = combined.subarray(25);
  const resA = proto.decodeV33Packets(partA, TEST_KEY);
  assert.strictEqual(resA.packets.length, 0);
  const resB = proto.decodeV33Packets(Buffer.concat([resA.remainder, partB]), TEST_KEY);
  assert.strictEqual(resB.packets.length, 2);
  assert.strictEqual(resB.remainder.length, 0);
  assert.strictEqual(resB.packets[0].crcValid, true);
  assert.deepStrictEqual(resB.packets[0].payload, { dps: { "20": true, "102": false } });
  assert.deepStrictEqual(resB.packets[1].payload, { dps: { "20": true, "101": 450 } });
});

test("HSV HHHHSSSSVVVV encode/decode and DP schema detection", () => {
  const hex = proto.encodeTuyaHsv(210, 0.92, 0.85);
  assert.strictEqual(hex, "00d203980352");
  const dec = proto.decodeTuyaHsv(hex);
  assert.strictEqual(dec.h, 210);
  assert.strictEqual(dec.s, 920);
  assert.strictEqual(dec.v, 850);
  assert.ok(dec.rgb.b > dec.rgb.r);

  assert.strictEqual(proto.detectDpSchema({ "20": true, "24": hex }).name, "modern");
  assert.strictEqual(proto.detectDpSchema({ "1": true, "5": hex }).name, "legacy");
});

test("All 21 SK20 effects + OFF + direct laser/nebula/rotationSpeed commands produce valid DPs", () => {
  assert.strictEqual(proto.EFFECT_LIST.length, 21);

  for (const eff of proto.EFFECT_LIST) {
    const out = proto.buildProjectorDpsForCommand({ state: "ON", effect: eff }, {}, "modern");
    assert.strictEqual(out.dps["20"], true, `${eff} powers on DP 20`);
    assert.strictEqual(typeof out.dps["24"], "string", `${eff} encodes nebula HSV DP 24`);
    assert.strictEqual(out.dps["24"].length, 12, `${eff} DP 24 is 12 hex chars`);
    assert.strictEqual(typeof out.dps["101"], "number", `${eff} sets rotation speed DP 101`);
    assert.strictEqual(typeof out.dps["102"], "boolean", `${eff} sets laser switch DP 102`);
    assert.strictEqual(typeof out.dps["103"], "boolean", `${eff} sets nebula switch DP 103`);
  }

  // color_warm disables laser by default
  const warm = proto.buildProjectorDpsForCommand({ state: "ON", effect: "color_warm" }, {}, "modern");
  assert.strictEqual(warm.dps["102"], false);
  assert.strictEqual(warm.dps["103"], true);

  // Direct laser/nebula/rotationSpeed control
  const custom = proto.buildProjectorDpsForCommand(
    { laser: false, nebula: true, rotationSpeed: 75 },
    { power: true, laser: true, nebula: true, rotationSpeed: 20, color: { r: 255, g: 0, b: 0 } },
    "modern"
  );
  assert.strictEqual(custom.dps["20"], true);
  assert.strictEqual(custom.dps["102"], false);
  assert.strictEqual(custom.dps["103"], true);
  assert.strictEqual(custom.dps["101"], 750);

  // OFF sends atomic DP 20 false
  const off = proto.buildProjectorDpsForCommand({ state: "OFF" }, { power: true }, "modern");
  assert.deepStrictEqual(off.dps, { "20": false });

  // Legacy schema mapping
  const leg = proto.buildProjectorDpsForCommand({ state: "ON", effect: "candy_cane" }, {}, "legacy");
  assert.strictEqual(leg.dps["1"], true);
  assert.strictEqual(typeof leg.dps["5"], "string");
  assert.strictEqual(leg.dps["102"], true);
});
