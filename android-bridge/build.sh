#!/usr/bin/env bash
# build.sh
# Compiles and signs ClusterBridge.apk using Android SDK build-tools 34 and JDK 21.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

SDK_DIR="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
BUILD_TOOLS="${ANDROID_BUILD_TOOLS:-$SDK_DIR/build-tools/34.0.0}"
PLATFORM_JAR="${ANDROID_PLATFORM_JAR:-$SDK_DIR/platforms/android-34/android.jar}"

AAPT2="$BUILD_TOOLS/aapt2"
D8="$BUILD_TOOLS/d8"
ZIPALIGN="$BUILD_TOOLS/zipalign"
APKSIGNER="$BUILD_TOOLS/apksigner"

JAVAC_BIN="${JAVAC_BIN:-$(command -v javac || true)}"
if [ -z "$JAVAC_BIN" ] && [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/javac" ]; then
  JAVAC_BIN="$JAVA_HOME/bin/javac"
fi
if [ -z "$JAVAC_BIN" ]; then
  for candidate in "$HOME"/.local/jdk/*/bin/javac /usr/lib/jvm/*/bin/javac; do
    if [ -x "$candidate" ]; then
      JAVAC_BIN="$candidate"
    fi
  done
fi
if [ -z "$JAVAC_BIN" ] || [ ! -x "$JAVAC_BIN" ]; then
  echo "ERROR: javac not found (checked JAVAC_BIN, PATH, JAVA_HOME, ~/.local/jdk/*/bin/javac, /usr/lib/jvm/*/bin/javac)" >&2
  exit 1
fi
KEYTOOL_BIN="${KEYTOOL_BIN:-$(dirname "$JAVAC_BIN")/keytool}"

for bin in "$AAPT2" "$D8" "$ZIPALIGN" "$APKSIGNER" "$JAVAC_BIN" "$KEYTOOL_BIN"; do
  if [ ! -x "$bin" ]; then
    echo "ERROR: Required build tool not found or executable: $bin" >&2
    exit 1
  fi
done
if [ ! -f "$PLATFORM_JAR" ]; then
  echo "ERROR: Android platform jar not found: $PLATFORM_JAR" >&2
  exit 1
fi

VERSION="$(tr -d '[:space:]' < "$SCRIPT_DIR/VERSION")"
MANIFEST_VERSION_CODE="$(grep -oE 'android:versionCode="[0-9]+"' "$SCRIPT_DIR/AndroidManifest.xml" | head -n 1 | grep -oE '[0-9]+' || true)"
VERSION_CODE="${VERSION_CODE:-${MANIFEST_VERSION_CODE:-1}}"

CLUSTER_DIR="$REPO_ROOT/.cluster"
mkdir -p "$CLUSTER_DIR"
chmod 700 "$CLUSTER_DIR"
KEYSTORE="$CLUSTER_DIR/cluster-keystore.jks"
KEYSTORE_PASS_FILE="$CLUSTER_DIR/keystore.pass"
if [ -n "${BRIDGE_KEYSTORE_PASS:-}" ]; then
  KS_PASS="$BRIDGE_KEYSTORE_PASS"
elif [ -f "$KEYSTORE_PASS_FILE" ]; then
  KS_PASS="$(tr -d '[:space:]' < "$KEYSTORE_PASS_FILE")"
elif [ -f "$KEYSTORE" ]; then
  # Backward compatibility for pre-existing local keystores without a pass file
  KS_PASS="clusterbridge"
else
  KS_PASS="$(openssl rand -hex 24 2>/dev/null || head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  printf '%s\n' "$KS_PASS" > "$KEYSTORE_PASS_FILE"
  chmod 600 "$KEYSTORE_PASS_FILE"
fi
KS_ALIAS="clusterbridge"

if [ ! -f "$KEYSTORE" ]; then
  echo "[ClusterBridge] Generating persistent cluster signing keystore at $KEYSTORE..."
  "$KEYTOOL_BIN" -genkeypair -v \
    -keystore "$KEYSTORE" \
    -storepass "$KS_PASS" \
    -keypass "$KS_PASS" \
    -alias "$KS_ALIAS" \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -dname "CN=ClusterBridge, OU=AndroidCluster, O=AndroidCluster, L=Local, ST=NA, C=US" >/dev/null 2>&1
  chmod 600 "$KEYSTORE"
fi

BUILD_DIR="$SCRIPT_DIR/build"
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/gen" "$BUILD_DIR/classes" "$BUILD_DIR/dex"

echo "[ClusterBridge] Compiling resources (aapt2)..."
"$AAPT2" compile --dir "$SCRIPT_DIR/res" -o "$BUILD_DIR/compiled_res.zip"
"$AAPT2" link \
  -I "$PLATFORM_JAR" \
  --manifest "$SCRIPT_DIR/AndroidManifest.xml" \
  --min-sdk-version 26 \
  --target-sdk-version 34 \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION" \
  --java "$BUILD_DIR/gen" \
  -o "$BUILD_DIR/unaligned.unsigned.apk" \
  "$BUILD_DIR/compiled_res.zip"

echo "[ClusterBridge] Compiling Java sources (Java 11 bytecode)..."
mapfile -t JAVA_FILES < <(find "$BUILD_DIR/gen" "$SCRIPT_DIR/src" -name '*.java' | sort)
"$JAVAC_BIN" \
  -source 11 -target 11 \
  -Xlint:-options \
  -classpath "$PLATFORM_JAR" \
  -d "$BUILD_DIR/classes" \
  "${JAVA_FILES[@]}"

echo "[ClusterBridge] Dexing bytecode (d8)..."
mapfile -t CLASS_FILES < <(find "$BUILD_DIR/classes" -name '*.class' | sort)
"$D8" \
  --lib "$PLATFORM_JAR" \
  --min-api 26 \
  --output "$BUILD_DIR/dex" \
  "${CLASS_FILES[@]}"

echo "[ClusterBridge] Packaging, aligning, and signing APK..."
cp "$BUILD_DIR/unaligned.unsigned.apk" "$BUILD_DIR/app-with-dex.apk"
python3 - "$BUILD_DIR/app-with-dex.apk" "$BUILD_DIR/dex" <<'PY'
import glob, os, sys, zipfile
apk_path, dex_dir = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(apk_path, "a", compression=zipfile.ZIP_DEFLATED) as zf:
    for dex in sorted(glob.glob(os.path.join(dex_dir, "classes*.dex"))):
        zf.write(dex, os.path.basename(dex))
PY

"$ZIPALIGN" -f -p 4 "$BUILD_DIR/app-with-dex.apk" "$BUILD_DIR/app-aligned.apk"
"$APKSIGNER" sign \
  --ks "$KEYSTORE" \
  --ks-pass "pass:$KS_PASS" \
  --key-pass "pass:$KS_PASS" \
  --ks-key-alias "$KS_ALIAS" \
  --out "$BUILD_DIR/ClusterBridge.apk" \
  "$BUILD_DIR/app-aligned.apk"

"$APKSIGNER" verify "$BUILD_DIR/ClusterBridge.apk"
echo "[ClusterBridge] Built: $BUILD_DIR/ClusterBridge.apk (v$VERSION, code=$VERSION_CODE)"
