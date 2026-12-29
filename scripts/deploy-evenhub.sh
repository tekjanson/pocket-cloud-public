#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EVENHUB_DIR="${ROOT_DIR}/apps/even-caster/evenhub"
CHANGELOG="${1:-Update Pocket Cloud EvenHub release}"
BUMP_FLAG=""
if [[ "${1:-}" == "--bump" ]]; then
  BUMP_FLAG="--bump"
  CHANGELOG="${2:-Update Pocket Cloud EvenHub release}"
fi

cd "${EVENHUB_DIR}"

if [[ -n "${BUMP_FLAG}" ]]; then
  node -e '
    const fs = require("fs");
    const m = JSON.parse(fs.readFileSync("app.json", "utf8"));
    const parts = String(m.version || "1.0.0").split(".").map((n) => parseInt(n, 10) || 0);
    parts[2] = (parts[2] || 0) + 1;
    m.version = parts.join(".");
    fs.writeFileSync("app.json", JSON.stringify(m, null, 2) + "\n");
  '
fi

PKG_ID="$(node -e 'console.log(JSON.parse(require("fs").readFileSync("app.json","utf8")).package_id)')"
VERSION="$(node -e 'console.log(JSON.parse(require("fs").readFileSync("app.json","utf8")).version)')"
OUT_EHPK="/tmp/${PKG_ID}-${VERSION}.ehpk"

trap 'rm -f "${OUT_EHPK}"' EXIT

echo "[deploy-evenhub] Packing ${PKG_ID} v${VERSION}..."
npx --yes @evenrealities/evenhub-cli pack app.json dist -o "${OUT_EHPK}"

echo "[deploy-evenhub] Uploading ${PKG_ID} v${VERSION} to EvenHub..."
npx --yes @evenrealities/evenhub-cli upload "${OUT_EHPK}" --package-id "${PKG_ID}" -m "${CHANGELOG}"

echo "[deploy-evenhub] Promoting ${PKG_ID} v${VERSION} -> beta..."
npx --yes @evenrealities/evenhub-cli promote "${VERSION}" --package-id "${PKG_ID}" --to beta

echo "[deploy-evenhub] Published builds:"
npx --yes @evenrealities/evenhub-cli ls "${PKG_ID}"
