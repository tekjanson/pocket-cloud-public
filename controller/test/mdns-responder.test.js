"use strict";

const assert = require("assert");
const EventEmitter = require("events");
const {
  isQuQuestion,
  normalizeQuestionForEcho,
  adjustRecordForLegacyUnicast,
  buildNsecAOnly,
  normalizeIpv6Target,
  attachMdnsQueryHandler,
  electSubnetLeader,
  upsertPeer,
  getPeer,
  clearPeers,
} = require("../../templates/mdns-responder/index");

function createMockMdns() {
  const emitter = new EventEmitter();
  emitter.sent = [];
  emitter.respond = (packet, rinfo) => {
    emitter.sent.push({ packet, rinfo: rinfo || null });
  };
  return emitter;
}

function main() {
  // 1. Pure mDNS helper checks
  assert.strictEqual(isQuQuestion({ name: "pocket-cloud.local", type: "A", class: 0x8001 }), true);
  assert.strictEqual(isQuQuestion({ name: "pocket-cloud.local", type: "A", class: "UNKNOWN_32769" }), true);
  assert.strictEqual(isQuQuestion({ name: "pocket-cloud.local", type: "A", class: "IN" }), false);

  assert.deepStrictEqual(
    normalizeQuestionForEcho({ name: "pocket-cloud.local", type: "A", class: "UNKNOWN_32769" }),
    { name: "pocket-cloud.local", type: "A", class: "IN" }
  );

  assert.deepStrictEqual(
    adjustRecordForLegacyUnicast({ name: "pocket-cloud.local", type: "A", ttl: 120, flush: true, data: "192.0.2.35" }),
    { name: "pocket-cloud.local", type: "A", ttl: 10, flush: false, data: "192.0.2.35" }
  );

  assert.deepStrictEqual(buildNsecAOnly("pocket-cloud.local", 15), {
    name: "pocket-cloud.local",
    type: "NSEC",
    ttl: 15,
    flush: true,
    data: { nextDomain: "pocket-cloud.local", rrtypes: ["A"] },
  });

  assert.strictEqual(normalizeIpv6Target("fe80::1234", "eth0"), "fe80::1234%eth0");
  assert.strictEqual(normalizeIpv6Target("fe80::1234%eth0", "eth0"), "fe80::1234%eth0");
  assert.strictEqual(normalizeIpv6Target("fd00::1", "eth0"), "fd00::1");

  // 2. IPv4 + IPv6 query handler tests
  const mdns4 = createMockMdns();
  attachMdnsQueryHandler(mdns4, "192.0.2.35", true, "255.255.255.0");

  // QM A -> multicast A
  mdns4.emit(
    "query",
    { id: 0, flags: 0, questions: [{ name: "pocket-cloud.local", type: "A", class: "IN" }] },
    { address: "192.0.2.48", port: 5353 }
  );
  assert.strictEqual(mdns4.sent.length, 1);
  assert.strictEqual(mdns4.sent[0].rinfo, null);
  assert.strictEqual(mdns4.sent[0].packet.answers[0].type, "A");
  assert.strictEqual(mdns4.sent[0].packet.answers[0].data, "192.0.2.35");

  // QU A -> unicast A to rinfo
  mdns4.emit(
    "query",
    { id: 0, flags: 0, questions: [{ name: "pocket-cloud.local", type: "A", class: "UNKNOWN_32769" }] },
    { address: "192.0.2.48", port: 5353 }
  );
  assert.strictEqual(mdns4.sent.length, 2);
  assert.deepStrictEqual(mdns4.sent[1].rinfo, { address: "192.0.2.48", port: 5353 });
  assert.strictEqual(mdns4.sent[1].packet.answers[0].data, "192.0.2.35");

  // Legacy unicast A -> echoes id, question, flush=false, ttl<=10
  mdns4.emit(
    "query",
    { id: 0x1234, flags: 0x0100, questions: [{ name: "pocket-cloud.local", type: "A", class: "IN" }] },
    { address: "192.0.2.48", port: 41234 }
  );
  assert.strictEqual(mdns4.sent.length, 3);
  assert.deepStrictEqual(mdns4.sent[2].rinfo, { address: "192.0.2.48", port: 41234 });
  assert.strictEqual(mdns4.sent[2].packet.id, 0x1234);
  assert.strictEqual(mdns4.sent[2].packet.flags, 0x0100);
  assert.deepStrictEqual(mdns4.sent[2].packet.questions, [{ name: "pocket-cloud.local", type: "A", class: "IN" }]);
  assert.strictEqual(mdns4.sent[2].packet.answers[0].flush, false);
  assert.ok(mdns4.sent[2].packet.answers[0].ttl <= 10);

  // Legacy unicast AAAA -> echoes id, question, empty answers (authoritative NOERROR)
  mdns4.emit(
    "query",
    { id: 0x5678, flags: 0x0100, questions: [{ name: "pocket-cloud.local", type: "AAAA", class: "IN" }] },
    { address: "192.0.2.48", port: 41235 }
  );
  assert.strictEqual(mdns4.sent.length, 4);
  assert.strictEqual(mdns4.sent[3].packet.id, 0x5678);
  assert.deepStrictEqual(mdns4.sent[3].packet.answers, []);
  assert.deepStrictEqual(mdns4.sent[3].packet.questions, [{ name: "pocket-cloud.local", type: "AAAA", class: "IN" }]);

  // Standard mDNS AAAA -> NSEC rrtypes: ["A"]
  mdns4.emit(
    "query",
    { id: 0, flags: 0, questions: [{ name: "pocket-cloud.local", type: "AAAA", class: "IN" }] },
    { address: "192.0.2.48", port: 5353 }
  );
  assert.strictEqual(mdns4.sent.length, 5);
  assert.strictEqual(mdns4.sent[4].packet.answers[0].type, "NSEC");
  assert.deepStrictEqual(mdns4.sent[4].packet.answers[0].data.rrtypes, ["A"]);

  // IPv6 link-local unicast target gets %eth0 scope suffix
  const mdns6 = createMockMdns();
  attachMdnsQueryHandler(mdns6, "192.0.2.35", true, "255.255.255.0", { isIpv6: true, ifaceName: "eth0" });
  mdns6.emit(
    "query",
    { id: 0x9999, flags: 0, questions: [{ name: "pocket-cloud.local", type: "A", class: "IN" }] },
    { address: "fe80::200:ff:fe00:1", port: 55123 }
  );
  assert.strictEqual(mdns6.sent.length, 1);
  assert.deepStrictEqual(mdns6.sent[0].rinfo, { address: "fe80::200:ff:fe00:1%eth0", port: 55123 });
  assert.strictEqual(mdns6.sent[0].packet.answers[0].data, "192.0.2.35");

  // 3. upsertPeer preserves authoritative live beacon metadata over stale peers.json/gossip
  clearPeers();
  const now = Date.now();
  upsertPeer({
    nodeId: "media-box-1",
    platform: "linux",
    haEligible: false,
    lanIp: "192.0.2.35",
    prio: 100,
    alive: true,
    lastSeenMs: now,
    source: "beacon",
  });
  upsertPeer({
    nodeId: "media-box-1",
    platform: "linux",
    haEligible: true,
    lanIp: "192.0.2.35",
    prio: 160,
    source: "peers.json",
  });
  const peer = getPeer("media-box-1");
  assert.strictEqual(peer.haEligible, false);
  assert.strictEqual(peer.prio, 100);
  assert.strictEqual(peer.source, "beacon");
  clearPeers();

  // 4. electSubnetLeader prefers higher priority wired HA node when eligible
  const res = electSubnetLeader({
    selfNodeId: "node-android-1",
    selfLanIp: "192.0.2.38",
    selfPrio: 100,
    selfHealthy: true,
    nowMs: now,
    peersList: [
      {
        nodeId: "media-box-1",
        lanIp: "192.0.2.35",
        prio: 160,
        haEligible: true,
        alive: true,
        lastSeenMs: now,
      },
    ],
  });
  assert.strictEqual(res.isLeader, false);
  assert.strictEqual(res.leaderNodeId, "media-box-1");
  assert.strictEqual(res.leaderIp, "192.0.2.35");

  console.log("PASS controller/test/mdns-responder.test.js");
}

main();
