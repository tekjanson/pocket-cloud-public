#!/usr/bin/env node
"use strict";

const protocol = require("../apps/remote-caster/lib/linknlink-protocol");

function printUsage() {
  console.log(`Usage:
  node scripts/provision-linknlink.js --discover [--ip <TARGET_IP>] [--timeout <MS>]
  node scripts/provision-linknlink.js --setup --ssid "<SSID>" --password "<PASS>" [--security 3] [--broadcast 255.255.255.255] [--dry-run]

Security modes: 0=None, 1=WEP, 2=WPA1, 3=WPA2 (default), 4=WPA1/2`);
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    printUsage();
    return;
  }

  const getArg = (flag, fallback = null) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
  };

  if (args.includes("--discover")) {
    const targetIp = getArg("--ip", null);
    const timeoutMs = parseInt(getArg("--timeout", "2500"), 10) || 2500;
    const found = await protocol.discoverDevices({ targetIp, timeoutMs });
    if (!found.length) {
      console.log("No LinknLink / BroadLink devices responded on LAN.");
      process.exitCode = 1;
      return;
    }
    for (const item of found) {
      let fw = null;
      let sensors = {};
      try {
        const dev = new protocol.LinknLinkDevice(item);
        await dev.auth();
        fw = await dev.getFwVersion().catch(() => null);
        sensors = await dev.checkSensors().catch(() => ({}));
      } catch (_e) {}
      console.log(
        JSON.stringify(
          {
            ip: item.ip,
            mac: item.mac,
            model: item.model,
            type: item.type,
            devtype: item.devtypeHex,
            name: item.name,
            fwVersion: fw,
            sensors,
          },
          null,
          2
        )
      );
    }
    return;
  }

  if (args.includes("--setup")) {
    const ssid = getArg("--ssid", "");
    const password = getArg("--password", "");
    const securityMode = parseInt(getArg("--security", "3"), 10);
    const broadcastAddress = getArg("--broadcast", "255.255.255.255");
    if (!ssid) {
      throw new Error("--ssid is required for --setup");
    }
    const packet = protocol.buildApSetupPacket(ssid, password, Number.isNaN(securityMode) ? 3 : securityMode);
    if (args.includes("--dry-run")) {
      console.log(JSON.stringify({ dryRun: true, bytes: packet.length, packetHex: packet.toString("hex") }, null, 2));
      return;
    }
    const res = await protocol.sendApSetup({
      ssid,
      password,
      securityMode: Number.isNaN(securityMode) ? 3 : securityMode,
      broadcastAddress,
    });
    console.log("Sent AP Wi-Fi provisioning packet:", JSON.stringify(res));
    console.log("Switch back to your home Wi-Fi and run: node scripts/provision-linknlink.js --discover");
    return;
  }

  printUsage();
  process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error("ERROR:", err.message);
    process.exit(1);
  });
}
