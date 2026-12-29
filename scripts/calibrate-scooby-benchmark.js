#!/usr/bin/env node
"use strict";

/**
 * Calibrate & verify the Scooby-Doo Sniff Test against reference 1969 Hanna-Barbera
 * archival footage (local paths or Internet Archive MP4 streams) and a local build.
 *
 * Usage:
 *   node scripts/calibrate-scooby-benchmark.js [--video <pathOrUrl>] [--ss 180] [--dur 90] [--build <path/to/video.mp4>]
 */

const { analyzeVideoScoobyMetrics, SCOOBY_BENCHMARK_REFERENCE } = require("../apps/video-studio/lib/scooby-sniff-test");

function getArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function main() {
  const sampleUrl = getArg("--video", "https://archive.org/download/toons-12242025-0330-pm/TOONS-12242025-0330PM.mp4");
  const ss = Number(getArg("--ss", "180"));
  const dur = Number(getArg("--dur", "90"));
  const compareBuild = getArg("--build", "");

  console.log("Scooby-Doo 1969 Empirical Reference Baseline:");
  console.log(JSON.stringify(SCOOBY_BENCHMARK_REFERENCE, null, 2));

  console.log(`\nAnalyzing reference video: ${sampleUrl} (ss=${ss}, dur=${dur})...`);
  const refMetrics = analyzeVideoScoobyMetrics(sampleUrl, { ss, dur });
  console.log("Measured Reference:", JSON.stringify(refMetrics, null, 2));

  if (compareBuild) {
    console.log(`\nAnalyzing local build: ${compareBuild}...`);
    const localMetrics = analyzeVideoScoobyMetrics(compareBuild);
    console.log("Measured Local Build:", JSON.stringify(localMetrics, null, 2));
  }
}

main();
