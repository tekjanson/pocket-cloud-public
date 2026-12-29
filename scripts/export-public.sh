#!/usr/bin/env bash
# scripts/export-public.sh
# Stage an allowlisted, sanitized public tree from git-tracked files and run
# fail-closed privacy, architecture, and clean-room test verification.
# Never creates or pushes to any remote repository.
set -euo pipefail
shopt -s nocasematch

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PROFILE="full"
OUT_DIR="/tmp/pocket-cloud-public-staging"
VERIFY_ONLY=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --verify|--verify-only)
      VERIFY_ONLY=1
      shift
      ;;
    --profile)
      PROFILE="${2:-}"
      shift 2
      ;;
    --out)
      OUT_DIR="${2:-}"
      shift 2
      ;;
    --push)
      echo "[export-public] ERROR: Pushing is disabled; stage and verify first, then inspect manually." >&2
      exit 2
      ;;
    --help|-h)
      cat <<'EOF'
Usage: ./scripts/export-public.sh [--verify|--verify-only] [--profile full|platform|app:<name>] [--out <dir>]

Options:
  --verify, --verify-only         Stage files and run full verification gates (never pushes)
  --profile full|platform|app:<name>
                                  Export profile (default: full)
  --out <dir>                     Staging directory (default: /tmp/pocket-cloud-public-staging)
EOF
      exit 0
      ;;
    *)
      echo "[export-public] Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

case "$PROFILE" in
  full|platform|app:*)
    ;;
  *)
    echo "[export-public] Invalid --profile '$PROFILE' (expected full, platform, or app:<name>)" >&2
    exit 2
    ;;
esac

if [ -z "$OUT_DIR" ] || [ "$OUT_DIR" = "/" ] || [ "$OUT_DIR" = "$REPO_ROOT" ]; then
  echo "[export-public] Refusing unsafe output directory: '$OUT_DIR'" >&2
  exit 2
fi

cd "$REPO_ROOT"

if [ ! -d ".git" ]; then
  echo "[export-public] Must run inside a git repository: $REPO_ROOT" >&2
  exit 1
fi

APP_NAME=""
APP_SHARED_LIBS=""
if [[ "$PROFILE" == app:* ]]; then
  APP_NAME="${PROFILE#app:}"
  if [ -z "$APP_NAME" ] || [ ! -d "apps/$APP_NAME" ]; then
    echo "[export-public] App directory not found: apps/$APP_NAME" >&2
    exit 2
  fi
  APP_SHARED_LIBS="$(node -e '
    const fs = require("fs");
    const appName = process.argv[1];
    let libs = [];
    try {
      const m = JSON.parse(fs.readFileSync(`apps/${appName}/pocket-cloud-app.json`, "utf8"));
      if (Array.isArray(m.sharedLibs)) libs = m.sharedLibs;
    } catch {}
    if (!libs.length) {
      try {
        const c = JSON.parse(fs.readFileSync("apps/catalog.json", "utf8"));
        const entry = c.apps && c.apps[appName];
        if (entry && Array.isArray(entry.sharedLibs)) libs = entry.sharedLibs;
      } catch {}
    }
    process.stdout.write(libs.map(s => String(s).trim()).filter(Boolean).join(" "));
  ' "$APP_NAME")"
fi

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

TMP_HOME="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_HOME"
}
trap cleanup EXIT

is_forbidden_rel() {
  local f="$1"
  case "$f" in
    .cluster/*|.cache/*|*/__pycache__/*|__pycache__/*|inventory/nodes.json|inventory/nodes.md|inventory/apps.local.json|result.json|*/result.json|*.apk|*.jks|*.keystore|*.pem|*.key|*.crt|*.p12|*.pfx|*.pyc|*.db|*.sqlite|*.sqlite3|vault.key|vault.json|*privacy-denylist.txt|*service-account*.json)
      return 0
      ;;
    docs/plans/*|android/blink-the-end/*|ios/blink-the-end/*|apps/blink-breaker/*|controller/blink-drive-watch.test.js)
      return 0
      ;;
    scripts/setup-blink-ios-signing.mjs|scripts/setup-pocket-cloud-ios-signing.mjs|scripts/build-blink-play-aab.sh|scripts/publish-blink-play.mjs|scripts/update-blink-play-listing.mjs|scripts/deploy-blink-everywhere.sh|scripts/deploy-g2-breaker.sh|scripts/sync-blink-drive.mjs|scripts/watch-blink-drive.mjs|scripts/watch-blink-drive.sh|scripts/lib/blink-drive-lib.mjs|scripts/capture-blink-store-screenshots.mjs|scripts/bake-card-art-3d.mjs|scripts/bake-hero-rig-3d.mjs|scripts/sync-youtube-auth.sh|scripts/value-audit.js|scripts/harden-*-thermals.sh|scripts/cluster-backup.sh|scripts/setup-*-ai.sh|scripts/setup-*-video-gen.sh)
      return 0
      ;;
    .env|.env.*)
      case "$f" in
        *.example) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    */.env|*/.env.*)
      case "$f" in
        *.example) return 1 ;;
        *) return 0 ;;
      esac
      ;;
  esac
  return 1
}

is_allowlisted_rel() {
  local f="$1"
  if is_forbidden_rel "$f"; then
    return 1
  fi
  if [ "$PROFILE" = "full" ]; then
    case "$f" in
      LICENSE|SECURITY.md|Makefile|README.md|AGENTS.md|dbg-manifest.json|drift-manifest.json|sbg-manifest.json|.sbgignore|.gitignore) return 0 ;;
      .github/*|.githooks/*|.agents/*|agent/*|apps/*|android-bridge/*|android-riddles-diary/*|ble-lights/*|cloudflare/*|controller/*|docker/*|docs/*|firmware/*|gamepad/*|ios/PocketCloud/*|ios/PocketCloudWatch/*|kodi/*|scripts/*|shared/*|sjcam-stream/*|templates/*|tuya-lights/*) return 0 ;;
      inventory/nodes.example.json|inventory/nodes.example.md) return 0 ;;
      *) return 1 ;;
    esac
  elif [ "$PROFILE" = "platform" ]; then
    case "$f" in
      LICENSE|SECURITY.md|Makefile|README.md|AGENTS.md|dbg-manifest.json|drift-manifest.json|sbg-manifest.json|.sbgignore|.gitignore) return 0 ;;
      .github/*|.githooks/*|.agents/*|agent/*|android-bridge/*|ble-lights/*|cloudflare/*|controller/*|docker/*|docs/*|firmware/*|gamepad/*|ios/PocketCloud/*|ios/PocketCloudWatch/*|kodi/*|scripts/*|shared/*|sjcam-stream/*|templates/*|tuya-lights/*) return 0 ;;
      inventory/nodes.example.json|inventory/nodes.example.md) return 0 ;;
      *) return 1 ;;
    esac
  else
    case "$f" in
      shared/*.synthetic|shared/*/*.synthetic|shared/*/*/*.synthetic|shared/test/*|shared/*/test/*|shared/*/*/test/*)
        return 1
        ;;
      LICENSE|SECURITY.md|.gitignore) return 0 ;;
      shared/package.json|shared/index.js)
        if [ -z "$APP_SHARED_LIBS" ]; then
          return 1
        fi
        return 0
        ;;
      shared/*)
        if [ -z "$APP_SHARED_LIBS" ]; then
          return 1
        fi
        local lib_part="${f#shared/}"
        lib_part="${lib_part%%/*}"
        case " $APP_SHARED_LIBS " in
          *" $lib_part "*) return 0 ;;
          *) return 1 ;;
        esac
        ;;
      "apps/$APP_NAME/"*) return 0 ;;
      "android-$APP_NAME/"*) return 0 ;;
      *) return 1 ;;
    esac
  fi
}

STAGED_COUNT=0
while IFS= read -r -d '' rel; do
  [ -n "$rel" ] || continue
  [ -f "$rel" ] || continue
  if ! is_allowlisted_rel "$rel"; then
    continue
  fi

  if [ "$PROFILE" = "full" ] || [ "$PROFILE" = "platform" ]; then
    dest_rel="$rel"
    case "$dest_rel" in
      docker/*-ai/*) dest_rel="docker/gpu-ai/${dest_rel#docker/*-ai/}" ;;
      docker/*-video-gen/*) dest_rel="docker/gpu-video-gen/${dest_rel#docker/*-video-gen/}" ;;
    esac
  else
    if [[ "$rel" == "apps/$APP_NAME/"* ]]; then
      dest_rel="${rel#apps/$APP_NAME/}"
    elif [[ "$rel" == "android-$APP_NAME/"* ]]; then
      dest_rel="$rel"
    elif [[ "$rel" == shared/* ]]; then
      dest_rel="vendor/pocket-cloud-sdk/${rel#shared/}"
    else
      dest_rel="$rel"
    fi
  fi

  dest_path="$OUT_DIR/$dest_rel"
  mkdir -p "$(dirname "$dest_path")"
  cp -p "$rel" "$dest_path"
  STAGED_COUNT=$((STAGED_COUNT + 1))
done < <(git ls-files -z)

# Standalone app repos are distributable independently: ensure root package.json is not marked private:true
if [[ "$PROFILE" == app:* ]] && [ -f "$OUT_DIR/package.json" ]; then
  node -e '
    const fs = require("fs");
    const [p, appName] = process.argv.slice(1);
    const pkg = JSON.parse(fs.readFileSync(p, "utf8"));
    pkg.private = false;
    pkg.license = pkg.license || "MIT";
    pkg.repository = {
      type: "git",
      url: `https://github.com/tekjanson/pocket-cloud-${appName}.git`,
    };
    fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
  ' "$OUT_DIR/package.json" "$APP_NAME"
fi

echo "[export-public] Staged $STAGED_COUNT file(s) into $OUT_DIR (profile=$PROFILE, verifyOnly=$VERIFY_ONLY)"

REAL_USER_HOME="${HOME}"
export PYTHONDONTWRITEBYTECODE=1

TOOLCHAIN_CAD_PYTHON="${CAD_PYTHON_BIN:-$REAL_USER_HOME/.cluster/cad-venv/bin/python}"
if [ -x "$TOOLCHAIN_CAD_PYTHON" ]; then
  export CAD_PYTHON_BIN="$TOOLCHAIN_CAD_PYTHON"
fi

echo "[export-public] 1/3 Running initial fail-closed privacy audit on staged tree..."
POCKET_CLOUD_REAL_HOME="${REAL_USER_HOME}" node "$REPO_ROOT/scripts/privacy-audit.js" --root "$OUT_DIR" --strict --require-denylist

if [ "$PROFILE" = "full" ] || [ "$PROFILE" = "platform" ]; then
  echo "[export-public] 2/3 Running clean-room repository audit..."
  HOME="$TMP_HOME" POCKET_CLOUD_SITE_CONFIG=none node "$OUT_DIR/scripts/audit-repo.js"

  echo "[export-public] 3/3 Running clean-room test suite..."
  HOME="$TMP_HOME" POCKET_CLOUD_SITE_CONFIG=none node "$OUT_DIR/scripts/run-tests.js"
else
  echo "[export-public] 2/3 Running clean-room standalone app tests (npm test)..."
  (
    cd "$OUT_DIR"
    HOME="$TMP_HOME" POCKET_CLOUD_SITE_CONFIG=none npm test
  )
fi

# Scrub any bytecode or temp artifacts generated during clean-room test execution
find "$OUT_DIR" -name '__pycache__' -type d -exec rm -rf {} + 2>/dev/null || true
find "$OUT_DIR" -name '*.pyc' -type f -delete 2>/dev/null || true

echo "[export-public] Post-test fail-closed privacy audit on staged tree..."
POCKET_CLOUD_REAL_HOME="${REAL_USER_HOME}" node "$REPO_ROOT/scripts/privacy-audit.js" --root "$OUT_DIR" --strict --require-denylist

echo "[export-public] VERIFICATION COMPLETE (profile=$PROFILE, staged=$STAGED_COUNT files, 0 violations, 0 test failures)."
