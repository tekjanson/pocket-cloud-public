#!/usr/bin/env bash
# build-pocket-cloud-ios.sh — Validate & build Pocket Cloud native iOS app (ios/PocketCloud).
# Reuses Blink the End's XcodeGen + deterministic .p12/ASC TestFlight pipeline pattern.
#
# Usage:
#   ./scripts/build-pocket-cloud-ios.sh [--check-only | --unsigned | --testflight]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
IOS_DIR="$REPO_ROOT/ios/PocketCloud"
OUT_DIR="$REPO_ROOT/.cache/ios-builds"
BUNDLE_ID="com.swiftirons.pocketcloud"

MODE="unsigned"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --check-only) MODE="check" ;;
    --unsigned) MODE="unsigned" ;;
    --testflight) MODE="testflight" ;;
    *) echo "Unknown flag: $1" >&2; exit 2 ;;
  esac
  shift
done

PROJECT_YML="$IOS_DIR/project.yml"
INFO_PLIST="$IOS_DIR/Resources/Info.plist"
ENTITLEMENTS_PLIST="$IOS_DIR/Resources/PocketCloud.entitlements"
PRIVACY_PLIST="$IOS_DIR/Resources/PrivacyInfo.xcprivacy"
ICON_PNG="$IOS_DIR/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png"

test -f "$PROJECT_YML" || { echo "ERROR: Missing $PROJECT_YML" >&2; exit 1; }
VER="$(grep -E 'MARKETING_VERSION:\s*"' "$PROJECT_YML" | head -n 1 | sed -E 's/.*"([^"]+)".*/\1/')"
BUILD_NUM="${POCKET_CLOUD_IOS_BUILD:-$(grep -E 'CURRENT_PROJECT_VERSION:\s*"' "$PROJECT_YML" | head -n 1 | sed -E 's/.*"([^"]+)".*/\1/')}"

echo "=== Pocket Cloud iOS (v${VER}, build=${BUILD_NUM}, mode=${MODE}) ==="

run_checks() {
  for req_file in "$PROJECT_YML" "$INFO_PLIST" "$ENTITLEMENTS_PLIST" "$PRIVACY_PLIST" "$ICON_PNG"; do
    test -f "$req_file" || { echo "ERROR: Missing required file: $req_file" >&2; exit 1; }
  done

  SWIFT_FILES=(
    "PocketCloudApp.swift"
    "ClusterProfile.swift"
    "ClusterViews.swift"
    "ClusterApps.swift"
    "AppsHubView.swift"
    "AppConfig.swift"
    "CallAudioManager.swift"
    "CallTranscriptView.swift"
    "NativeCallAudioEngine.swift"
    "WebBridge.swift"
    "PortalWebView.swift"
    "BridgeProtocol.swift"
    "PocketCloudRelayClient.swift"
    "WatchBridgeManager.swift"
    "WatchSettingsView.swift"
    "PushNotificationManager.swift"
  )
  for sf in "${SWIFT_FILES[@]}"; do
    test -f "$IOS_DIR/Sources/$sf" || { echo "ERROR: Missing Swift source: $IOS_DIR/Sources/$sf" >&2; exit 1; }
  done

  # Ensure no hardcoded home.pocket-cloud.dev default remains in AppConfig.swift
  if grep -q "https://home\.pocket-cloud\.dev" "$IOS_DIR/Sources/AppConfig.swift"; then
    echo "ERROR: Hardcoded https://home.pocket-cloud.dev default found in AppConfig.swift" >&2
    exit 1
  fi

  # Ensure no Tailscale, CocoaPods, or SPM dependencies leaked in
  if grep -rE "import Tailscale|NEPacketTunnelProvider|NSAllowsArbitraryLoads" "$IOS_DIR/Sources" "$INFO_PLIST" "$PROJECT_YML" >/dev/null 2>&1; then
    echo "ERROR: Forbidden Tailscale/VPN/NSAllowsArbitraryLoads reference found in ios/PocketCloud" >&2
    exit 1
  fi
  if [ -f "$IOS_DIR/Podfile" ] || [ -f "$IOS_DIR/Package.swift" ]; then
    echo "ERROR: Third-party dependency manifest found in ios/PocketCloud" >&2
    exit 1
  fi

  # Verify Info.plist, Entitlements & PrivacyInfo.xcprivacy XML keys and AppIcon PNG (1024x1024 opaque RGB)
  python3 - "$INFO_PLIST" "$ENTITLEMENTS_PLIST" "$PRIVACY_PLIST" "$ICON_PNG" "$PROJECT_YML" <<'PY'
import plistlib, struct, sys

info_path, ent_path, priv_path, icon_path, yml_path = sys.argv[1:6]
with open(info_path, "rb") as f:
    info = plistlib.load(f)
for key in (
    "CFBundleDisplayName",
    "NSMicrophoneUsageDescription",
    "NSCameraUsageDescription",
    "NSBluetoothAlwaysUsageDescription",
    "NSLocalNetworkUsageDescription",
    "UIBackgroundModes",
    "NSAppTransportSecurity",
):
    assert key in info, f"Missing Info.plist key: {key}"
assert "audio" in info["UIBackgroundModes"], "Missing audio background mode"
assert "voip" in info["UIBackgroundModes"], "Missing voip background mode (required for CallKit CXStartCallAction)"
assert "bluetooth-central" in info["UIBackgroundModes"], "Missing bluetooth-central background mode"
assert "remote-notification" in info["UIBackgroundModes"], "Missing remote-notification background mode"
assert info["NSAppTransportSecurity"].get("NSAllowsLocalNetworking") is True, "NSAllowsLocalNetworking must be true"
assert "NSAllowsArbitraryLoads" not in info["NSAppTransportSecurity"], "NSAllowsArbitraryLoads must not be set"
assert info.get("ITSAppUsesNonExemptEncryption") is False, "ITSAppUsesNonExemptEncryption must be false"
schemes = info.get("LSApplicationQueriesSchemes", [])
assert "googlechrome" in schemes and "googlechromes" in schemes, "LSApplicationQueriesSchemes must include googlechrome and googlechromes"

with open(ent_path, "rb") as f:
    ent = plistlib.load(f)
assert ent.get("aps-environment") in ("production", "development"), "PocketCloud.entitlements must declare aps-environment"

with open(priv_path, "rb") as f:
    priv = plistlib.load(f)
assert priv.get("NSPrivacyTracking") is False, "NSPrivacyTracking must be false"

with open(icon_path, "rb") as f:
    sig = f.read(8)
    assert sig == b"\x89PNG\r\n\x1a\n", "AppIcon-1024.png is not a valid PNG"
    ihdr_len, ihdr_tag = struct.unpack(">I4s", f.read(8))
    assert ihdr_tag == b"IHDR" and ihdr_len == 13, "Invalid PNG IHDR"
    w, h, bit_depth, color_type = struct.unpack(">IIBB", f.read(10))
    assert (w, h) == (1024, 1024), f"Expected 1024x1024 icon, got {w}x{h}"
    assert color_type == 2, f"Expected RGB PNG (color_type=2, no alpha), got {color_type}"

with open(yml_path, "r", encoding="utf-8") as f:
    yml = f.read()
assert "com.swiftirons.pocketcloud" in yml, "Missing bundle ID in project.yml"
assert "CODE_SIGN_ENTITLEMENTS: Resources/PocketCloud.entitlements" in yml, "Missing CODE_SIGN_ENTITLEMENTS in project.yml"
assert "packages:" not in yml, "project.yml must not declare SPM packages"
print("[check] Info.plist, PocketCloud.entitlements, PrivacyInfo.xcprivacy, AppIcon (1024x1024 RGB), and project.yml OK")
PY

  echo "[check] Verified ${#SWIFT_FILES[@]} Swift sources cleanly (zero Tailscale, zero 3rd-party deps)"
}

run_checks

if [ "$MODE" = "check" ]; then
  echo "=== Check-only complete ==="
  exit 0
fi

if [ "$(uname -s)" != "Darwin" ]; then
  echo "ERROR: Xcode build requires macOS (run on GitHub Actions macos-15 / macos-26 or use --check-only)." >&2
  exit 1
fi

command -v xcodegen >/dev/null 2>&1 || { echo "ERROR: xcodegen is required (brew install xcodegen)" >&2; exit 1; }
command -v xcodebuild >/dev/null 2>&1 || { echo "ERROR: xcodebuild is required (install Xcode)" >&2; exit 1; }

# Allow CI to override CURRENT_PROJECT_VERSION without mutating tracked files unexpectedly
if [ -n "${POCKET_CLOUD_IOS_BUILD:-}" ]; then
  node -e '
    const fs = require("fs");
    const fp = process.argv[1];
    const build = process.argv[2];
    let yml = fs.readFileSync(fp, "utf8");
    yml = yml.replace(/CURRENT_PROJECT_VERSION:\s*"[^"]*"/, `CURRENT_PROJECT_VERSION: "${build}"`);
    fs.writeFileSync(fp, yml, "utf8");
  ' "$PROJECT_YML" "$POCKET_CLOUD_IOS_BUILD"
fi

mkdir -p "$OUT_DIR"
BUILD_DIR="$IOS_DIR/build"
rm -rf "$BUILD_DIR" "$IOS_DIR/PocketCloud.xcodeproj"

echo "[xcodegen] Generating PocketCloud.xcodeproj..."
(cd "$IOS_DIR" && xcodegen generate)

if [ "$MODE" = "unsigned" ]; then
  echo "[xcodebuild] Building unsigned Release app..."
  xcodebuild \
    -project "$IOS_DIR/PocketCloud.xcodeproj" \
    -scheme PocketCloud \
    -configuration Release \
    -destination 'generic/platform=iOS' \
    -derivedDataPath "$BUILD_DIR/DerivedData" \
    CODE_SIGNING_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGN_IDENTITY="" \
    AD_HOC_CODE_SIGNING_ALLOWED=NO \
    build

  APP_PATH="$BUILD_DIR/DerivedData/Build/Products/Release-iphoneos/PocketCloud.app"
  test -d "$APP_PATH"
  STAGE_DIR="$BUILD_DIR/ipa-stage"
  IPA_OUT="$OUT_DIR/PocketCloud-v${VER}-unsigned.ipa"
  rm -rf "$STAGE_DIR" "$IPA_OUT"
  mkdir -p "$STAGE_DIR/Payload"
  cp -R "$APP_PATH" "$STAGE_DIR/Payload/"
  (cd "$STAGE_DIR" && zip -qry "$IPA_OUT" Payload)

  echo "[verify] Checking IPA contents..."
  for req in \
    "Payload/PocketCloud.app/PocketCloud" \
    "Payload/PocketCloud.app/Info.plist" \
    "Payload/PocketCloud.app/PrivacyInfo.xcprivacy"; do
    unzip -l "$IPA_OUT" | grep -q "$req" || { echo "ERROR: Missing $req in IPA" >&2; exit 1; }
  done
  ls -lh "$IPA_OUT"
  echo "=== Unsigned IPA Ready: $IPA_OUT ==="
  exit 0
fi

# TestFlight signed archive + export + upload via deterministic .p12 keychain + ASC API (.p8)
for var in APPLE_TEAM_ID ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_PATH APPLE_DIST_CERT_P12_PATH APPLE_DIST_CERT_PASSWORD APPLE_PROVISIONING_PROFILE_PATH; do
  if [ -z "${!var:-}" ]; then
    echo "ERROR: Missing required env var $var for --testflight" >&2
    exit 1
  fi
done
test -f "$ASC_KEY_PATH" || { echo "ERROR: ASC_KEY_PATH does not exist: $ASC_KEY_PATH" >&2; exit 1; }
test -f "$APPLE_DIST_CERT_P12_PATH" || { echo "ERROR: APPLE_DIST_CERT_P12_PATH does not exist" >&2; exit 1; }
test -f "$APPLE_PROVISIONING_PROFILE_PATH" || { echo "ERROR: APPLE_PROVISIONING_PROFILE_PATH does not exist" >&2; exit 1; }

KC_PATH="$BUILD_DIR/signing.keychain-db"
KC_PASS="$(openssl rand -hex 24)"
ORIG_KEYCHAINS="$(security list-keychains -d user | tr -d '"' | tr '\n' ' ')"
ASC_PRIVATE_DIR="$HOME/.appstoreconnect/private_keys"
ASC_INSTALLED_KEY="$ASC_PRIVATE_DIR/AuthKey_${ASC_KEY_ID}.p8"
PROFILE_DST=""

cleanup_signing() {
  rm -f "$ASC_INSTALLED_KEY"
  [ -n "$PROFILE_DST" ] && rm -f "$PROFILE_DST"
  if [ -f "$KC_PATH" ]; then
    security delete-keychain "$KC_PATH" >/dev/null 2>&1 || true
  fi
  if [ -n "${ORIG_KEYCHAINS:-}" ]; then
    # shellcheck disable=SC2086
    security list-keychains -d user -s $ORIG_KEYCHAINS >/dev/null 2>&1 || true
  fi
}
trap cleanup_signing EXIT

echo "[signing] Creating temporary keychain & importing Apple Distribution certificate..."
security create-keychain -p "$KC_PASS" "$KC_PATH"
security set-keychain-settings -lut 21600 "$KC_PATH"
security unlock-keychain -p "$KC_PASS" "$KC_PATH"
security import "$APPLE_DIST_CERT_P12_PATH" -k "$KC_PATH" -P "$APPLE_DIST_CERT_PASSWORD" -f pkcs12 -T /usr/bin/codesign -T /usr/bin/security -A
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KC_PASS" "$KC_PATH" >/dev/null
# shellcheck disable=SC2086
security list-keychains -d user -s "$KC_PATH" $ORIG_KEYCHAINS
security default-keychain -s "$KC_PATH"
security find-identity -v -p codesigning "$KC_PATH"

echo "[signing] Installing App Store provisioning profile..."
PROFILE_PLIST="$BUILD_DIR/profile.plist"
security cms -D -i "$APPLE_PROVISIONING_PROFILE_PATH" > "$PROFILE_PLIST"
PROFILE_UUID="$(/usr/libexec/PlistBuddy -c 'Print :UUID' "$PROFILE_PLIST")"
PROFILE_NAME="$(/usr/libexec/PlistBuddy -c 'Print :Name' "$PROFILE_PLIST")"
mkdir -p "$HOME/Library/MobileDevice/Provisioning Profiles"
PROFILE_DST="$HOME/Library/MobileDevice/Provisioning Profiles/${PROFILE_UUID}.mobileprovision"
cp "$APPLE_PROVISIONING_PROFILE_PATH" "$PROFILE_DST"
echo "[signing] Installed profile: $PROFILE_NAME ($PROFILE_UUID)"

ARCHIVE_PATH="$BUILD_DIR/PocketCloud.xcarchive"
EXPORT_DIR="$BUILD_DIR/export"
EXPORT_PLIST="$BUILD_DIR/ExportOptions.plist"
mkdir -p "$EXPORT_DIR"

cat > "$EXPORT_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>destination</key>
  <string>export</string>
  <key>signingStyle</key>
  <string>manual</string>
  <key>teamID</key>
  <string>${APPLE_TEAM_ID}</string>
  <key>signingCertificate</key>
  <string>Apple Distribution</string>
  <key>provisioningProfiles</key>
  <dict>
    <key>${BUNDLE_ID}</key>
    <string>${PROFILE_NAME}</string>
  </dict>
  <key>stripSwiftSymbols</key>
  <true/>
  <key>uploadSymbols</key>
  <false/>
</dict>
</plist>
PLIST

echo "[xcodebuild] Archiving signed Release app..."
xcodebuild \
  -project "$IOS_DIR/PocketCloud.xcodeproj" \
  -scheme PocketCloud \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath "$ARCHIVE_PATH" \
  DEVELOPMENT_TEAM="$APPLE_TEAM_ID" \
  CODE_SIGN_STYLE=Manual \
  CODE_SIGN_IDENTITY="Apple Distribution" \
  PROVISIONING_PROFILE_SPECIFIER="$PROFILE_NAME" \
  OTHER_CODE_SIGN_FLAGS="--keychain $KC_PATH" \
  archive

echo "[xcodebuild] Exporting signed App Store IPA..."
xcodebuild \
  -exportArchive \
  -archivePath "$ARCHIVE_PATH" \
  -exportPath "$EXPORT_DIR" \
  -exportOptionsPlist "$EXPORT_PLIST"

IPA_SIGNED="$EXPORT_DIR/PocketCloud.ipa"
test -f "$IPA_SIGNED"
ls -lh "$IPA_SIGNED"

echo "[altool] Uploading signed IPA to TestFlight..."
mkdir -p "$ASC_PRIVATE_DIR"
cp "$ASC_KEY_PATH" "$ASC_INSTALLED_KEY"
chmod 600 "$ASC_INSTALLED_KEY"
ALTOOL_LOG="$BUILD_DIR/altool-upload.log"
set +e
xcrun altool --upload-app --type ios -f "$IPA_SIGNED" --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID" 2>&1 | tee "$ALTOOL_LOG"
altool_rc="${PIPESTATUS[0]}"
set -e
if [ "$altool_rc" -ne 0 ]; then
  if grep -q "No suitable application records were found" "$ALTOOL_LOG"; then
    echo "" >&2
    echo "ACTION REQUIRED: Signed IPA exported cleanly ($IPA_SIGNED), but no App Store Connect app record exists yet for ${BUNDLE_ID}." >&2
    echo "Create it once at https://appstoreconnect.apple.com/apps -> (+) -> New App (iOS, Bundle ID: ${BUNDLE_ID}, SKU: pocket-cloud-ios), then re-run this workflow." >&2
  fi
  exit "$altool_rc"
fi

echo "=== TestFlight upload complete for v${VER} (build ${BUILD_NUM}) ==="
