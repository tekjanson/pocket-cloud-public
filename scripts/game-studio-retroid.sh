#!/usr/bin/env bash
# game-studio-retroid.sh
# Builds & deploys standalone offline fullscreen Android APKs for Pocket Cloud Game Studio
# titles (Blink Breaker & Chrono-Spark 3D) with a native Retroid Pocket 2+ gamepad bridge.
#
# Usage:
#   ./scripts/game-studio-retroid.sh build [all|blink-breaker|chrono-spark]
#   ./scripts/game-studio-retroid.sh deploy [all|blink-breaker|chrono-spark]
#   ./scripts/game-studio-retroid.sh status

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ACTION="${1:-status}"
TARGET="${2:-all}"

OUT_DIR="$REPO_ROOT/.cache/retroid-games"
WORK_DIR="$OUT_DIR/work"
RETROID_SERIAL="${RETROID_SERIAL:-41604861694911}"
RETROID_USER="${RETROID_USER:-user}"
RETROID_ADDR="${RETROID_ADDR:-192.0.2.43}"
RETROID_SSH="${RETROID_SSH:-${RETROID_USER}@${RETROID_ADDR}}"
RETROID_SSH_PORT="${RETROID_SSH_PORT:-8022}"

SDK_DIR="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
BUILD_TOOLS="${ANDROID_BUILD_TOOLS:-$SDK_DIR/build-tools/34.0.0}"
PLATFORM_JAR="${ANDROID_PLATFORM_JAR:-$SDK_DIR/platforms/android-34/android.jar}"

AAPT2="$BUILD_TOOLS/aapt2"
D8="$BUILD_TOOLS/d8"
ZIPALIGN="$BUILD_TOOLS/zipalign"
APKSIGNER="$BUILD_TOOLS/apksigner"

find_javac() {
  if [ -n "${JAVAC_BIN:-}" ] && [ -x "$JAVAC_BIN" ]; then
    echo "$JAVAC_BIN"
    return 0
  fi
  local c
  if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/javac" ]; then
    echo "$JAVA_HOME/bin/javac"
    return 0
  fi
  for c in "$HOME"/.local/jdk/*/bin/javac; do
    if [ -x "$c" ]; then
      echo "$c"
      return 0
    fi
  done
  c="$(command -v javac || true)"
  if [ -n "$c" ]; then
    echo "$c"
    return 0
  fi
  for c in /usr/lib/jvm/*/bin/javac; do
    if [ -x "$c" ]; then
      echo "$c"
      return 0
    fi
  done
  return 1
}

ensure_toolchain() {
  JAVAC_BIN="$(find_javac)" || {
    echo "ERROR: javac not found (set JAVA_HOME or JAVAC_BIN)." >&2
    exit 1
  }
  export JAVA_HOME="$(cd "$(dirname "$JAVAC_BIN")/.." && pwd)"
  export PATH="$JAVA_HOME/bin:$PATH"
  KEYTOOL_BIN="$(dirname "$JAVAC_BIN")/keytool"
  for bin in "$AAPT2" "$D8" "$ZIPALIGN" "$APKSIGNER" "$JAVAC_BIN" "$KEYTOOL_BIN"; do
    if [ ! -x "$bin" ]; then
      echo "ERROR: Required Android build tool missing or not executable: $bin" >&2
      exit 1
    fi
  done
  if [ ! -f "$PLATFORM_JAR" ]; then
    echo "ERROR: Android platform jar missing: $PLATFORM_JAR" >&2
    exit 1
  fi

  CLUSTER_DIR="$REPO_ROOT/.cluster"
  KEYSTORE="$CLUSTER_DIR/cluster-keystore.jks"
  KEYSTORE_PASS_FILE="$CLUSTER_DIR/keystore.pass"
  if [ -n "${BRIDGE_KEYSTORE_PASS:-}" ]; then
    KS_PASS="$BRIDGE_KEYSTORE_PASS"
  elif [ -f "$KEYSTORE_PASS_FILE" ]; then
    KS_PASS="$(tr -d '[:space:]' < "$KEYSTORE_PASS_FILE")"
  elif [ -f "$KEYSTORE" ]; then
    KS_PASS="clusterbridge"
  else
    mkdir -p "$CLUSTER_DIR"
    chmod 700 "$CLUSTER_DIR"
    KS_PASS="$(openssl rand -hex 24 2>/dev/null || head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    printf '%s\n' "$KS_PASS" > "$KEYSTORE_PASS_FILE"
    chmod 600 "$KEYSTORE_PASS_FILE"
    "$KEYTOOL_BIN" -genkeypair -v \
      -keystore "$KEYSTORE" \
      -storepass "$KS_PASS" \
      -keypass "$KS_PASS" \
      -alias "clusterbridge" \
      -keyalg RSA -keysize 2048 -validity 10000 \
      -dname "CN=ClusterBridge, OU=AndroidCluster, O=AndroidCluster, L=Local, ST=NA, C=US" >/dev/null 2>&1
    chmod 600 "$KEYSTORE"
  fi
  KS_ALIAS="clusterbridge"
}

write_icons() {
  local src_img="$1"
  local res_dir="$2"
  python3 - "$src_img" "$res_dir" <<'PY'
import sys
from pathlib import Path
from PIL import Image, ImageOps, ImageDraw, ImageEnhance

src = Path(sys.argv[1])
res = Path(sys.argv[2])
im = Image.open(src).convert("RGBA")
im = ImageEnhance.Color(im).enhance(1.16)
im = ImageEnhance.Contrast(im).enhance(1.10)

for density, size in [("mipmap-xhdpi", 96), ("mipmap-xxhdpi", 144), ("mipmap-xxxhdpi", 192)]:
    d = res / density
    d.mkdir(parents=True, exist_ok=True)
    icon = ImageOps.fit(im, (size, size), method=Image.Resampling.LANCZOS, centering=(0.56, 0.32))
    rad = max(12, size // 5)
    w = max(2, int(size * 0.03))
    draw_sq = ImageDraw.Draw(icon, "RGBA")
    draw_sq.rounded_rectangle([w // 2, w // 2, size - w // 2 - 1, size - w // 2 - 1], radius=rad, outline=(56, 189, 248, 220), width=w)
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([(0, 0), (size - 1, size - 1)], radius=rad, fill=255)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(icon, (0, 0), mask)
    out.save(d / "ic_launcher.png", "PNG")

    ricon = ImageOps.fit(im, (size, size), method=Image.Resampling.LANCZOS, centering=(0.56, 0.32))
    ImageDraw.Draw(ricon, "RGBA").ellipse([w // 2, w // 2, size - w // 2 - 1, size - w // 2 - 1], outline=(56, 189, 248, 220), width=w)
    rmask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(rmask).ellipse([(0, 0), (size - 1, size - 1)], fill=255)
    rout = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    rout.paste(ricon, (0, 0), rmask)
    rout.save(d / "ic_launcher_round.png", "PNG")
PY
}

inject_gamepad_shim() {
  local index_html="$1"
  python3 - "$index_html" <<'PY'
import sys
from pathlib import Path

p = Path(sys.argv[1])
html = p.read_text(encoding="utf-8")
shim = """<script>
if (typeof globalThis === "undefined") { window.globalThis = window; }
(function () {
  if (!window.PocketPad || typeof window.PocketPad.getStateJson !== "function") return;
  var origGetGamepads = navigator.getGamepads ? navigator.getGamepads.bind(navigator) : function () { return []; };
  var padId = "Retroid Pocket Controller (PocketPad Native)";
  function makeButton(v) { return { pressed: !!v, touched: !!v, value: v ? 1 : 0 }; }
  var getPadsFn = function () {
    var nativePads = [];
    try { nativePads = Array.prototype.slice.call(origGetGamepads() || []); } catch (e) {}
    var raw = null;
    try { raw = JSON.parse(window.PocketPad.getStateJson() || "null"); } catch (e) {}
    if (!raw || !raw.connected) return nativePads;
    var btns = (raw.buttons || []).map(makeButton);
    while (btns.length < 16) btns.push(makeButton(0));
    var axes = Array.isArray(raw.axes) ? raw.axes.slice(0, 4) : [0, 0, 0, 0];
    while (axes.length < 4) axes.push(0);
    var vpad = {
      id: padId,
      index: 0,
      connected: true,
      timestamp: raw.timestamp || performance.now(),
      mapping: "standard",
      buttons: btns,
      axes: axes
    };
    return [vpad];
  };
  try {
    Object.defineProperty(navigator, "getGamepads", { configurable: true, writable: true, value: getPadsFn });
  } catch (e) {
    navigator.getGamepads = getPadsFn;
  }
  try {
    window.dispatchEvent(new Event("gamepadconnected"));
  } catch (e) {}
})();
</script>"""
if "window.PocketPad" not in html:
    if "</head>" in html:
        html = html.replace("</head>", shim + "\n</head>", 1)
    else:
        html = shim + "\n" + html
    p.write_text(html, encoding="utf-8")
PY
}

patch_webview74_compat() {
  local www_dir="$1"
  python3 - "$www_dir" <<'PY'
import re, sys
from pathlib import Path

root = Path(sys.argv[1])
css_count = 0
js_count = 0

for css in root.rglob("*.css"):
    txt = css.read_text(encoding="utf-8")
    orig = txt
    txt = re.sub(r"\binset\s*:\s*0\s*;", "top: 0; right: 0; bottom: 0; left: 0;", txt)
    txt = re.sub(r"[^,{}\n]*:focus-visible\s*,\s*", "", txt)
    txt = re.sub(r"\s*,\s*[^,{}\n]*:focus-visible", "", txt)
    txt = re.sub(r":focus-visible\b", ":focus", txt)
    txt = re.sub(r"clamp\(\s*([^,]+?)\s*,\s*([^,]+?)\s*,\s*([^)]+?)\s*\)", r"\2", txt)
    txt = re.sub(r"max-width\s*:\s*min\(\s*[^,]+?\s*,\s*([^)]+?)\s*\)", r"max-width: \1", txt)
    txt = re.sub(r"\bwidth\s*:\s*min\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)", r"width: \2; max-width: \1", txt)
    if txt != orig:
        css.write_text(txt, encoding="utf-8")
        css_count += 1

for js in root.rglob("*.js"):
    txt = js.read_text(encoding="utf-8")
    orig = txt
    txt = re.sub(
        r'((?:document\.getElementById\("[^"]+"\)|[A-Za-z_$][A-Za-z0-9_$]*))\?\.addEventListener\(',
        r'(\1 || {addEventListener:function(){}}).addEventListener(',
        txt,
    )
    if txt != orig:
        js.write_text(txt, encoding="utf-8")
        js_count += 1

print(f"[retroid-games] WebView 74 compat patched {css_count} CSS file(s), {js_count} JS file(s) in {root}")
PY
  local f
  while IFS= read -r f; do
    node --check "$f"
  done < <(find "$www_dir" -name '*.js' | sort)
}

write_game_activity() {
  local java_dir="$1"
  local pkg="$2"
  mkdir -p "$java_dir"
  cat > "$java_dir/GameActivity.java" <<EOF
package ${pkg};

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.util.Log;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

public class GameActivity extends Activity {
    private static final String ASSET_HOST = "appassets.local";
    private static final String START_URL = "https://" + ASSET_HOST + "/index.html";

    private WebView webView;
    private final Object padLock = new Object();
    private final int[] buttons = new int[16];
    private final int[] keyDpad = new int[4];
    private final int[] hatDpad = new int[4];
    private final int[] keyTrig = new int[2];
    private final int[] axisTrig = new int[2];
    private final int[] latchedDown = new int[16];
    private final float[] axes = new float[4];
    private volatile boolean padConnected = true;
    private volatile long lastPadEventMs = 0L;
    private int padEventCount = 0;
    private int loggedPadEvents = 0;

    private static final class GameWebView extends WebView {
        private final GameActivity activity;

        GameWebView(GameActivity activity) {
            super(activity);
            this.activity = activity;
        }

        @Override
        public boolean onKeyDown(int keyCode, KeyEvent event) {
            if (event != null && activity.handleGamepadKey(event)) return true;
            return super.onKeyDown(keyCode, event);
        }

        @Override
        public boolean onKeyUp(int keyCode, KeyEvent event) {
            if (event != null && activity.handleGamepadKey(event)) return true;
            return super.onKeyUp(keyCode, event);
        }

        @Override
        public boolean onGenericMotionEvent(MotionEvent event) {
            if (event != null && activity.handleGamepadMotion(event)) return true;
            return super.onGenericMotionEvent(event);
        }
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setFlags(
                WindowManager.LayoutParams.FLAG_FULLSCREEN,
                WindowManager.LayoutParams.FLAG_FULLSCREEN
        );
        applyImmersiveMode();

        webView = new GameWebView(this);
        webView.setBackgroundColor(Color.parseColor("#080c16"));
        webView.setFocusable(true);
        webView.setFocusableInTouchMode(true);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);

        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);
        ws.setCacheMode(WebSettings.LOAD_NO_CACHE);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ws.setSafeBrowsingEnabled(false);
        }

        webView.addJavascriptInterface(new PocketPadBridge(this), "PocketPad");
        webView.setWebChromeClient(new GameChromeClient());
        webView.setWebViewClient(new OfflineWebViewClient(this));

        setContentView(webView);
        webView.loadUrl(START_URL);
        webView.requestFocus();
    }

    private static final class GameChromeClient extends WebChromeClient {
        @Override
        public boolean onConsoleMessage(ConsoleMessage cm) {
            if (cm != null) {
                Log.i("PocketGame", cm.messageLevel() + " " + cm.sourceId() + ":" + cm.lineNumber() + " " + cm.message());
            }
            return true;
        }
    }

    private static final class OfflineWebViewClient extends WebViewClient {
        private final GameActivity activity;

        OfflineWebViewClient(GameActivity activity) {
            this.activity = activity;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            if (request == null || request.getUrl() == null) {
                return null;
            }
            String host = request.getUrl().getHost();
            if (!ASSET_HOST.equalsIgnoreCase(host)) {
                return super.shouldInterceptRequest(view, request);
            }
            String path = request.getUrl().getPath();
            if (path == null || path.isEmpty() || "/".equals(path)) {
                path = "/index.html";
            }
            if (path.startsWith("/api/") || "/api".equals(path)) {
                return jsonResponse("{\"ok\":true,\"offline\":true}");
            }
            if (path.endsWith("/")) {
                path = path + "index.html";
            }
            String cleanPath = path.startsWith("/") ? path.substring(1) : path;
            if (cleanPath.contains("..")) {
                return textResponse(403, "Forbidden");
            }
            String assetPath = "www/" + cleanPath;
            try {
                InputStream stream = activity.getAssets().open(assetPath);
                String mime = guessMime(cleanPath);
                if (mime.startsWith("video/") || mime.startsWith("audio/")) {
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    byte[] tmp = new byte[16384];
                    int n;
                    while ((n = stream.read(tmp)) != -1) {
                        bos.write(tmp, 0, n);
                    }
                    stream.close();
                    byte[] data = bos.toByteArray();
                    int total = data.length;
                    String rangeVal = null;
                    Map<String, String> reqHdrs = request.getRequestHeaders();
                    if (reqHdrs != null) {
                        for (Map.Entry<String, String> entry : reqHdrs.entrySet()) {
                            if (entry.getKey() != null && entry.getKey().equalsIgnoreCase("range")) {
                                rangeVal = entry.getValue();
                                break;
                            }
                        }
                    }
                    Map<String, String> respHdrs = new HashMap<>(corsHeaders());
                    respHdrs.put("Accept-Ranges", "bytes");
                    if (rangeVal != null && rangeVal.trim().toLowerCase(Locale.US).startsWith("bytes=")) {
                        String spec = rangeVal.trim().substring(6).trim();
                        int dash = spec.indexOf('-');
                        if (dash >= 0) {
                            String sPart = spec.substring(0, dash).trim();
                            String ePart = spec.substring(dash + 1).trim();
                            int start = 0;
                            int end = total - 1;
                            boolean valid = true;
                            try {
                                if (sPart.isEmpty() && !ePart.isEmpty()) {
                                    int suffix = Integer.parseInt(ePart);
                                    start = Math.max(0, total - suffix);
                                    end = total - 1;
                                } else {
                                    start = sPart.isEmpty() ? 0 : Integer.parseInt(sPart);
                                    end = ePart.isEmpty() ? total - 1 : Math.min(total - 1, Integer.parseInt(ePart));
                                }
                            } catch (NumberFormatException nfe) {
                                valid = false;
                            }
                            if (!valid || start < 0 || start >= total || start > end) {
                                respHdrs.put("Content-Range", "bytes */" + total);
                                return new WebResourceResponse(mime, null, 416, "Range Not Satisfiable", respHdrs, new ByteArrayInputStream(new byte[0]));
                            }
                            int chunkLen = end - start + 1;
                            respHdrs.put("Content-Range", "bytes " + start + "-" + end + "/" + total);
                            respHdrs.put("Content-Length", String.valueOf(chunkLen));
                            return new WebResourceResponse(mime, null, 206, "Partial Content", respHdrs, new ByteArrayInputStream(data, start, chunkLen));
                        }
                    }
                    respHdrs.put("Content-Length", String.valueOf(total));
                    return new WebResourceResponse(mime, null, 200, "OK", respHdrs, new ByteArrayInputStream(data));
                }
                WebResourceResponse resp = new WebResourceResponse(
                        mime,
                        isTextMime(mime) ? "UTF-8" : null,
                        stream
                );
                resp.setResponseHeaders(corsHeaders());
                return resp;
            } catch (IOException e) {
                if (cleanPath.startsWith("shared-ui/")) {
                    return textResponse(404, "");
                }
                return textResponse(404, "Not found: " + cleanPath);
            }
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            super.onReceivedError(view, request, error);
            if (request != null && error != null) {
                Log.e("PocketGame", "WebResourceError " + error.getErrorCode() + " " + error.getDescription() + " url=" + request.getUrl());
            }
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            activity.applyImmersiveMode();
            view.requestFocus();
            view.evaluateJavascript(
                    "(function(){if(!window.PocketPad)return;try{window.dispatchEvent(new Event('gamepadconnected'));}catch(e){}})();",
                    null
            );
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyImmersiveMode();
        if (webView != null) {
            webView.onResume();
            webView.requestFocus();
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.onPause();
        }
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applyImmersiveMode();
            if (webView != null) {
                webView.requestFocus();
            }
        }
    }

    private void applyImmersiveMode() {
        View decor = getWindow().getDecorView();
        decor.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_FULLSCREEN
        );
    }

    private static int mapGamepadKey(int keyCode) {
        switch (keyCode) {
            case KeyEvent.KEYCODE_BUTTON_A:
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_BUTTON_1:
                return 0;
            case KeyEvent.KEYCODE_BUTTON_B:
            case KeyEvent.KEYCODE_BUTTON_2:
                return 1;
            case KeyEvent.KEYCODE_BUTTON_X:
            case KeyEvent.KEYCODE_BUTTON_3:
                return 2;
            case KeyEvent.KEYCODE_BUTTON_Y:
            case KeyEvent.KEYCODE_BUTTON_4:
                return 3;
            case KeyEvent.KEYCODE_BUTTON_L1:
            case KeyEvent.KEYCODE_BUTTON_5:
                return 4;
            case KeyEvent.KEYCODE_BUTTON_R1:
            case KeyEvent.KEYCODE_BUTTON_6:
                return 5;
            case KeyEvent.KEYCODE_BUTTON_L2:
            case KeyEvent.KEYCODE_BUTTON_7:
                return 6;
            case KeyEvent.KEYCODE_BUTTON_R2:
            case KeyEvent.KEYCODE_BUTTON_8:
                return 7;
            case KeyEvent.KEYCODE_BUTTON_SELECT:
            case KeyEvent.KEYCODE_BUTTON_9:
                return 8;
            case KeyEvent.KEYCODE_BUTTON_START:
            case KeyEvent.KEYCODE_BUTTON_10:
                return 9;
            case KeyEvent.KEYCODE_BUTTON_THUMBL: return 10;
            case KeyEvent.KEYCODE_BUTTON_THUMBR: return 11;
            case KeyEvent.KEYCODE_DPAD_UP: return 12;
            case KeyEvent.KEYCODE_DPAD_DOWN: return 13;
            case KeyEvent.KEYCODE_DPAD_LEFT: return 14;
            case KeyEvent.KEYCODE_DPAD_RIGHT: return 15;
            default: return -1;
        }
    }

    boolean handleGamepadKey(KeyEvent event) {
        if (event == null) return false;
        int code = event.getKeyCode();
        int idx = mapGamepadKey(code);
        if (idx >= 0) {
            int action = event.getAction();
            if (action == KeyEvent.ACTION_DOWN || action == KeyEvent.ACTION_UP) {
                int val = (action == KeyEvent.ACTION_DOWN) ? 1 : 0;
                synchronized (padLock) {
                    if (idx >= 12 && idx <= 15) {
                        int d = idx - 12;
                        keyDpad[d] = val;
                        buttons[idx] = (keyDpad[d] | hatDpad[d]);
                    } else if (idx == 6 || idx == 7) {
                        int t = idx - 6;
                        keyTrig[t] = val;
                        buttons[idx] = (keyTrig[t] | axisTrig[t]);
                    } else {
                        buttons[idx] = val;
                    }
                    if (action == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
                        latchedDown[idx] = 1;
                        padEventCount += 1;
                        if (loggedPadEvents < 20) {
                            loggedPadEvents += 1;
                            Log.i("PocketGame", "PAD_KEY code=" + code + " action=DOWN src=" + event.getSource() + " idx=" + idx);
                        }
                    }
                    padConnected = true;
                    lastPadEventMs = SystemClock.uptimeMillis();
                }
            }
            // Consume gamepad keys so BUTTON_B never triggers Android Back/exit or WebView focus navigation.
            return true;
        }
        return false;
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (handleGamepadKey(event)) return true;
        return super.dispatchKeyEvent(event);
    }

    boolean handleGamepadMotion(MotionEvent event) {
        if (event == null) return false;
        int src = event.getSource();
        boolean isJoystick = (src & InputDevice.SOURCE_CLASS_JOYSTICK) != 0
                || (src & InputDevice.SOURCE_GAMEPAD) != 0
                || (src & InputDevice.SOURCE_DPAD) != 0;
        if (isJoystick && event.getActionMasked() == MotionEvent.ACTION_MOVE) {
            float lx = deadzone(event.getAxisValue(MotionEvent.AXIS_X));
            float ly = deadzone(event.getAxisValue(MotionEvent.AXIS_Y));
            float rxZ = deadzone(event.getAxisValue(MotionEvent.AXIS_Z));
            float rxR = deadzone(event.getAxisValue(MotionEvent.AXIS_RX));
            float rx = Math.abs(rxZ) >= Math.abs(rxR) ? rxZ : rxR;
            float ryRZ = deadzone(event.getAxisValue(MotionEvent.AXIS_RZ));
            float ryR = deadzone(event.getAxisValue(MotionEvent.AXIS_RY));
            float ry = Math.abs(ryRZ) >= Math.abs(ryR) ? ryRZ : ryR;
            float hatX = event.getAxisValue(MotionEvent.AXIS_HAT_X);
            float hatY = event.getAxisValue(MotionEvent.AXIS_HAT_Y);
            float lt = Math.max(event.getAxisValue(MotionEvent.AXIS_LTRIGGER), event.getAxisValue(MotionEvent.AXIS_BRAKE));
            float rt = Math.max(event.getAxisValue(MotionEvent.AXIS_RTRIGGER), event.getAxisValue(MotionEvent.AXIS_GAS));
            synchronized (padLock) {
                axes[0] = lx;
                axes[1] = ly;
                axes[2] = rx;
                axes[3] = ry;
                int[] nextHat = new int[]{
                        (hatY <= -0.45f) ? 1 : 0,
                        (hatY >= 0.45f) ? 1 : 0,
                        (hatX <= -0.45f) ? 1 : 0,
                        (hatX >= 0.45f) ? 1 : 0
                };
                boolean anyEdge = false;
                for (int i = 0; i < 4; i++) {
                    if (nextHat[i] == 1 && hatDpad[i] == 0) {
                        latchedDown[12 + i] = 1;
                        anyEdge = true;
                    }
                    hatDpad[i] = nextHat[i];
                    buttons[12 + i] = (keyDpad[i] | hatDpad[i]);
                }
                int[] nextTrig = new int[]{
                        (lt > 0.35f) ? 1 : 0,
                        (rt > 0.35f) ? 1 : 0
                };
                for (int i = 0; i < 2; i++) {
                    if (nextTrig[i] == 1 && axisTrig[i] == 0) {
                        latchedDown[6 + i] = 1;
                        anyEdge = true;
                    }
                    axisTrig[i] = nextTrig[i];
                    buttons[6 + i] = (keyTrig[i] | axisTrig[i]);
                }
                if (anyEdge || (Math.abs(lx) > 0.45f || Math.abs(ly) > 0.45f)) {
                    if (anyEdge) padEventCount += 1;
                    if (anyEdge && loggedPadEvents < 20) {
                        loggedPadEvents += 1;
                        Log.i("PocketGame", "PAD_MOTION src=" + src + " hat=" + hatX + "," + hatY + " ls=" + lx + "," + ly);
                    }
                }
                padConnected = true;
                lastPadEventMs = SystemClock.uptimeMillis();
            }
            return true;
        }
        return false;
    }

    @Override
    public boolean dispatchGenericMotionEvent(MotionEvent event) {
        if (handleGamepadMotion(event)) return true;
        return super.dispatchGenericMotionEvent(event);
    }

    private static float deadzone(float v) {
        return Math.abs(v) < 0.08f ? 0f : Math.max(-1f, Math.min(1f, v));
    }

    String getPadStateJson() {
        StringBuilder sb = new StringBuilder(192);
        synchronized (padLock) {
            sb.append("{\"connected\":").append(padConnected)
                    .append(",\"timestamp\":").append(lastPadEventMs)
                    .append(",\"events\":").append(padEventCount)
                    .append(",\"buttons\":[");
            for (int i = 0; i < buttons.length; i++) {
                if (i > 0) sb.append(',');
                int v = (buttons[i] != 0 || latchedDown[i] != 0) ? 1 : 0;
                latchedDown[i] = 0;
                sb.append(v);
            }
            sb.append("],\"axes\":[");
            for (int i = 0; i < axes.length; i++) {
                if (i > 0) sb.append(',');
                sb.append(String.format(Locale.US, "%.4f", axes[i]));
            }
            sb.append("]}");
        }
        return sb.toString();
    }

    private static final class PocketPadBridge {
        private final GameActivity activity;

        PocketPadBridge(GameActivity activity) {
            this.activity = activity;
        }

        @JavascriptInterface
        public String getStateJson() {
            return activity.getPadStateJson();
        }
    }

    private static Map<String, String> corsHeaders() {
        Map<String, String> h = new HashMap<>();
        h.put("Access-Control-Allow-Origin", "*");
        h.put("Cache-Control", "no-store");
        return h;
    }

    private static WebResourceResponse jsonResponse(String body) {
        WebResourceResponse r = new WebResourceResponse(
                "application/json",
                "UTF-8",
                new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8))
        );
        r.setResponseHeaders(corsHeaders());
        return r;
    }

    private static WebResourceResponse textResponse(int statusCode, String body) {
        WebResourceResponse r = new WebResourceResponse(
                "text/plain",
                "UTF-8",
                new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8))
        );
        r.setStatusCodeAndReasonPhrase(statusCode, statusCode == 404 ? "Not Found" : "Error");
        r.setResponseHeaders(corsHeaders());
        return r;
    }

    private static boolean isTextMime(String mime) {
        return mime.startsWith("text/")
                || "application/javascript".equals(mime)
                || "application/json".equals(mime)
                || "image/svg+xml".equals(mime);
    }

    private static String guessMime(String path) {
        String low = path.toLowerCase(Locale.US);
        if (low.endsWith(".html") || low.endsWith(".htm")) return "text/html";
        if (low.endsWith(".js") || low.endsWith(".mjs")) return "application/javascript";
        if (low.endsWith(".css")) return "text/css";
        if (low.endsWith(".json")) return "application/json";
        if (low.endsWith(".png")) return "image/png";
        if (low.endsWith(".jpg") || low.endsWith(".jpeg")) return "image/jpeg";
        if (low.endsWith(".webp")) return "image/webp";
        if (low.endsWith(".svg")) return "image/svg+xml";
        if (low.endsWith(".glb")) return "model/gltf-binary";
        if (low.endsWith(".gltf")) return "model/gltf+json";
        if (low.endsWith(".wasm")) return "application/wasm";
        if (low.endsWith(".ogg")) return "audio/ogg";
        if (low.endsWith(".mp3")) return "audio/mpeg";
        if (low.endsWith(".wav")) return "audio/wav";
        if (low.endsWith(".mp4")) return "video/mp4";
        if (low.endsWith(".webm")) return "video/webm";
        return "application/octet-stream";
    }
}
EOF
}

build_one() {
  local id="$1"
  local pkg="$2"
  local label="$3"
  local apk_name="$4"
  local public_dir="$5"
  local cover_img="$6"
  local pkg_json="$REPO_ROOT/apps/$id/package.json"
  local ver_info
  ver_info="$(python3 - "$pkg_json" <<'PY'
import json, re, sys
from pathlib import Path
ver = "1.1.0"
p = Path(sys.argv[1])
if p.exists():
    try:
        ver = str(json.loads(p.read_text(encoding="utf-8")).get("version") or ver)
    except Exception:
        pass
m = re.match(r"^(\d+)\.(\d+)\.(\d+)", ver.strip())
if m:
    major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3))
else:
    major, minor, patch = 1, 1, 0
code = max(1, major * 10000 + minor * 100 + patch)
print(f"{ver}|{code}")
PY
)"
  local ver_name="${ver_info%%|*}"
  local ver_code="${ver_info##*|}"

  echo "[retroid-games] Building $apk_name ($pkg v${ver_name} code=${ver_code}, \"$label\")..."
  local bdir="$WORK_DIR/$id"
  rm -rf "$bdir"
  local pkg_path="${pkg//./\/}"
  mkdir -p "$bdir/res" "$bdir/src/$pkg_path" "$bdir/gen" "$bdir/classes" "$bdir/dex" "$bdir/assets/www/shared-ui" "$OUT_DIR"

  cat > "$bdir/AndroidManifest.xml" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${pkg}"
    android:versionCode="${ver_code}"
    android:versionName="${ver_name}">

    <uses-sdk android:minSdkVersion="26" android:targetSdkVersion="34" />
    <uses-feature android:glEsVersion="0x00030000" android:required="false" />
    <uses-permission android:name="android.permission.INTERNET" />

    <application
        android:label="${label}"
        android:icon="@mipmap/ic_launcher"
        android:hardwareAccelerated="true"
        android:allowBackup="true"
        android:usesCleartextTraffic="true"
        android:theme="@android:style/Theme.NoTitleBar.Fullscreen">

        <activity
            android:name=".GameActivity"
            android:label="${label}"
            android:exported="true"
            android:launchMode="singleTask"
            android:screenOrientation="sensorLandscape"
            android:configChanges="orientation|screenSize|screenLayout|keyboardHidden|keyboard|navigation|smallestScreenSize">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
EOF

  write_icons "$cover_img" "$bdir/res"
  write_game_activity "$bdir/src/$pkg_path" "$pkg"

  cp -r "$public_dir/." "$bdir/assets/www/"
  if [ -f "$REPO_ROOT/shared/ui-kit/tokens.css" ]; then
    cp "$REPO_ROOT/shared/ui-kit/tokens.css" "$bdir/assets/www/shared-ui/tokens.css"
  fi
  if [ -f "$REPO_ROOT/shared/ui-kit/dom.js" ]; then
    cp "$REPO_ROOT/shared/ui-kit/dom.js" "$bdir/assets/www/shared-ui/dom.js"
  fi
  inject_gamepad_shim "$bdir/assets/www/index.html"
  patch_webview74_compat "$bdir/assets/www"

  "$AAPT2" compile --dir "$bdir/res" -o "$bdir/compiled_res.zip"
  "$AAPT2" link \
    -I "$PLATFORM_JAR" \
    --manifest "$bdir/AndroidManifest.xml" \
    --min-sdk-version 26 \
    --target-sdk-version 34 \
    --version-code "$ver_code" \
    --version-name "$ver_name" \
    --java "$bdir/gen" \
    -A "$bdir/assets" \
    -o "$bdir/unaligned.unsigned.apk" \
    "$bdir/compiled_res.zip"

  mapfile -t JAVA_FILES < <(find "$bdir/gen" "$bdir/src" -name '*.java' | sort)
  "$JAVAC_BIN" \
    -source 11 -target 11 \
    -Xlint:-options \
    -classpath "$PLATFORM_JAR" \
    -d "$bdir/classes" \
    "${JAVA_FILES[@]}"

  mapfile -t CLASS_FILES < <(find "$bdir/classes" -name '*.class' | sort)
  "$D8" \
    --lib "$PLATFORM_JAR" \
    --min-api 26 \
    --output "$bdir/dex" \
    "${CLASS_FILES[@]}"

  cp "$bdir/unaligned.unsigned.apk" "$bdir/with-dex.apk"
  python3 - "$bdir/with-dex.apk" "$bdir/dex" <<'PY'
import glob, os, sys, zipfile
apk_path, dex_dir = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(apk_path, "a", compression=zipfile.ZIP_DEFLATED) as zf:
    for dex in sorted(glob.glob(os.path.join(dex_dir, "*.dex"))):
        zf.write(dex, os.path.basename(dex))
PY

  "$ZIPALIGN" -f -p 4 "$bdir/with-dex.apk" "$bdir/aligned.apk"
  "$APKSIGNER" sign \
    --ks "$KEYSTORE" \
    --ks-key-alias "$KS_ALIAS" \
    --ks-pass "pass:$KS_PASS" \
    --key-pass "pass:$KS_PASS" \
    --out "$OUT_DIR/$apk_name" \
    "$bdir/aligned.apk"

  "$APKSIGNER" verify "$OUT_DIR/$apk_name"
  local sz
  sz="$(ls -lh "$OUT_DIR/$apk_name" | awk '{print $5}')"
  echo "[retroid-games] Signed & verified: $OUT_DIR/$apk_name ($sz)"
}

run_build() {
  ensure_toolchain
  local what="$1"
  if [ "$what" = "all" ] || [ "$what" = "blink-breaker" ]; then
    build_one "blink-breaker" \
      "dev.pocketcloud.blinkbreaker" \
      "Blink the End" \
      "BlinkBreaker.apk" \
      "$REPO_ROOT/apps/blink-breaker/public" \
      "$REPO_ROOT/apps/game-studio/public/assets/cover-blink-breaker.jpg"
  fi
  if [ "$what" = "all" ] || [ "$what" = "chrono-spark" ]; then
    build_one "chrono-spark" \
      "dev.pocketcloud.chronospark" \
      "Chrono-Spark 3D" \
      "ChronoSpark3D.apk" \
      "$REPO_ROOT/apps/chrono-spark/public" \
      "$REPO_ROOT/apps/game-studio/public/assets/cover-chrono-spark.jpg"
  fi
}

install_one() {
  local apk_name="$1"
  local pkg_name="${2:-}"
  local apk_path="$OUT_DIR/$apk_name"
  if [ ! -f "$apk_path" ]; then
    echo "ERROR: Missing $apk_path (run build first)." >&2
    exit 1
  fi
  if command -v adb >/dev/null 2>&1 && adb devices | awk 'NR>1 && $2=="device"{print $1}' | grep -qx "$RETROID_SERIAL"; then
    echo "[retroid-games] Installing $apk_name via USB ADB ($RETROID_SERIAL)..."
    adb -s "$RETROID_SERIAL" install -r "$apk_path"
    return 0
  fi
  if ssh -p "$RETROID_SSH_PORT" -o BatchMode=yes -o ConnectTimeout=5 "$RETROID_SSH" true >/dev/null 2>&1; then
    echo "[retroid-games] Staging $apk_name wirelessly to /sdcard/Download/..."
    ssh -p "$RETROID_SSH_PORT" -o BatchMode=yes "$RETROID_SSH" "cat > /storage/emulated/0/Download/$apk_name" < "$apk_path"
    echo "[retroid-games] Installing $apk_name ($pkg_name) via ClusterBridge /update/apk..."
    ssh -p "$RETROID_SSH_PORT" -o BatchMode=yes "$RETROID_SSH" "APK_PATH='/storage/emulated/0/Download/$apk_name' PKG_NAME='$pkg_name' python3 - <<'PY'
import base64, hashlib, json, os, subprocess, sys, time, urllib.request, urllib.error

apk_path = os.environ['APK_PATH']
pkg_name = os.environ.get('PKG_NAME', '').strip()

tok = ''
env_path = os.path.expanduser('~/.cluster/node.env')
if os.path.exists(env_path):
    for line in open(env_path, encoding='utf-8'):
        if line.startswith('CLUSTER_TOKEN='):
            tok = line.split('=', 1)[1].strip().strip('\"').strip(\"'\")
            break

def req(method, path, payload=None, timeout=60):
    url = 'http://127.0.0.1:8765' + path
    headers = {'X-Cluster-Token': tok}
    data = None
    if payload is not None:
        data = json.dumps(payload).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    r = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(r, timeout=timeout) as resp:
        return resp.status, json.loads(resp.read().decode('utf-8', errors='replace'))

def find_btn_info(node, targets, allow_substr=False):
    if not isinstance(node, dict):
        return None
    txt = str(node.get('text') or '').strip()
    desc = str(node.get('contentDescription') or '').strip()
    cls = str(node.get('class') or '')
    b = node.get('bounds')
    if node.get('clickable') or 'Button' in cls or allow_substr:
        for cand in (txt, desc):
            low = cand.lower()
            if low in targets:
                return (cand, b, False)
            if allow_substr and 'install without scanning' in low:
                return (cand, b, True)
    for ch in (node.get('children') or []):
        hit = find_btn_info(ch, targets, allow_substr)
        if hit:
            return hit
    return None

def tap_btn_info(info):
    label, b, is_link = info
    if isinstance(b, dict) and b.get('right', 0) > b.get('left', 0):
        cx = (int(b.get('left', 0)) + int(b.get('right', 0))) // 2
        cy = (int(b.get('bottom', 0)) - 14) if is_link else ((int(b.get('top', 0)) + int(b.get('bottom', 0))) // 2)
        _, res = req('POST', '/ui/tap', {'x': cx, 'y': cy}, timeout=15)
        return f'tap({cx},{cy})={json.dumps(res)}'
    _, res = req('POST', '/ui/click', {'text': label}, timeout=15)
    return f'click={json.dumps(res)}'

def fallback_open():
    print('[retroid-games] Falling back to termux-open for manual install...')
    subprocess.run(['termux-open', apk_path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

try:
    raw = open(apk_path, 'rb').read()
    sha = hashlib.sha256(raw).hexdigest()
    b64 = base64.b64encode(raw).decode('ascii')
    status, res = req('POST', '/update/apk', {
        'packageName': pkg_name,
        'apkBase64': b64,
        'sha256': sha,
    }, timeout=90)
    print(f'[retroid-games] /update/apk HTTP {status}: {json.dumps(res)}')
    if not res.get('ok'):
        fallback_open()
        sys.exit(0)
    session_id = res.get('sessionId')
except urllib.error.HTTPError as e:
    body = e.read().decode('utf-8', errors='replace')
    print(f'[retroid-games] /update/apk HTTPError {e.code}: {body}')
    fallback_open()
    sys.exit(0)
except Exception as e:
    print(f'[retroid-games] /update/apk error: {e}')
    fallback_open()
    sys.exit(0)

# Poll PackageInstaller UI dialog and auto-tap Install/Update & Play Protect (hands-free via ClusterBridge Accessibility)
targets = {'install', 'update'}
play_protect_targets = {'install anyway', 'install anyway (unsafe)', 'install without scanning', 'more details'}
clicked = False
for attempt in range(8):
    time.sleep(1.2)
    try:
        _, tree_res = req('GET', '/ui/tree', timeout=15)
        ui_pkg = str(tree_res.get('packageName') or '').lower()
        if 'packageinstaller' in ui_pkg or 'installer' in ui_pkg:
            info = find_btn_info(tree_res.get('tree'), targets, False)
            if info:
                print(f'[retroid-games] Tapped PackageInstaller \"{info[0]}\" (attempt {attempt+1}): {tap_btn_info(info)}')
                clicked = True
                break
        elif 'vending' in ui_pkg:
            info = find_btn_info(tree_res.get('tree'), play_protect_targets, True)
            if info:
                print(f'[retroid-games] Tapped Play Protect \"{info[0][:32]}\" (attempt {attempt+1}): {tap_btn_info(info)}')
    except Exception as e:
        print(f'[retroid-games] /ui/tree poll {attempt+1} err: {e}')

# Wait up to 20s for install commit (handling Play Protect prompt if it pops after Install)
def read_ver_lines():
    if not pkg_name:
        return []
    out = subprocess.run(['pm', 'dump', pkg_name], capture_output=True, text=True).stdout
    return [ln.strip() for ln in out.splitlines() if 'versionCode=' in ln or 'versionName=' in ln]

initial_lines = read_ver_lines()
for poll in range(14):
    time.sleep(1.2)
    try:
        _, tree_res = req('GET', '/ui/tree', timeout=15)
        ui_pkg = str(tree_res.get('packageName') or '').lower()
        if 'vending' in ui_pkg:
            info = find_btn_info(tree_res.get('tree'), play_protect_targets, True)
            if info:
                print(f'[retroid-games] Tapped Play Protect \"{info[0][:32]}\" (post-poll {poll+1}): {tap_btn_info(info)}')
                continue
        elif 'packageinstaller' in ui_pkg or 'installer' in ui_pkg:
            info = find_btn_info(tree_res.get('tree'), targets, False)
            if info and (not clicked or poll in (2, 5)):
                print(f'[retroid-games] Tapped PackageInstaller \"{info[0]}\" (post-poll {poll+1}): {tap_btn_info(info)}')
                clicked = True
                continue
    except Exception:
        pass
    try:
        _, ust = req('GET', '/update/status', timeout=15)
        lu = ust.get('lastUpdate') or {}
        if lu.get('sessionId') == session_id and lu.get('status') in ('ok', 'success', 'installed', 'failure', 'failed', 'error'):
            cur_lines = read_ver_lines()
            if cur_lines != initial_lines or poll >= 2:
                break
    except Exception:
        pass
    if clicked and poll >= 2:
        cur_lines = read_ver_lines()
        if cur_lines and cur_lines != initial_lines:
            break

try:
    _, ust = req('GET', '/update/status', timeout=15)
    print(f'[retroid-games] Bridge update status: {json.dumps(ust.get(\"lastUpdate\"))}')
except Exception:
    pass

if pkg_name:
    lines = read_ver_lines()
    print('[retroid-games] Installed package info:')
    for ln in lines[:4]:
        print('  ' + ln)
PY"
    return 0
  fi
  echo "ERROR: Retroid is unreachable (neither USB ADB $RETROID_SERIAL nor SSH $RETROID_SSH:$RETROID_SSH_PORT)." >&2
  return 1
}

case "$ACTION" in
  build)
    run_build "$TARGET"
    ;;
  deploy)
    run_build "$TARGET"
    if [ "$TARGET" = "all" ] || [ "$TARGET" = "blink-breaker" ]; then
      install_one "BlinkBreaker.apk" "dev.pocketcloud.blinkbreaker"
    fi
    if [ "$TARGET" = "all" ] || [ "$TARGET" = "chrono-spark" ]; then
      install_one "ChronoSpark3D.apk" "dev.pocketcloud.chronospark"
    fi
    ;;
  status)
    echo "Output dir: $OUT_DIR"
    ls -lh "$OUT_DIR"/*.apk 2>/dev/null || echo "  (no APKs built yet)"
    ;;
  *)
    echo "Usage: $0 {build|deploy|status} [all|blink-breaker|chrono-spark]" >&2
    exit 1
    ;;
esac
