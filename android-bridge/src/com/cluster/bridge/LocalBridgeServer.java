package com.cluster.bridge;

import android.app.PendingIntent;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class LocalBridgeServer {
    private final Context context;
    private final BridgeConfig config;
    private final BluetoothMeshManager btMesh;
    private final SensorMonitor sensorMonitor;
    private final UsbZigbeeRadio usbRadio;
    private final MapperCameraCapture cameraCapture;
    private final MapperSessionManager mapperSession;
    private final ExecutorService pool = Executors.newCachedThreadPool();

    private volatile boolean running = false;
    private ServerSocket serverSocket;

    public LocalBridgeServer(
            Context context,
            BridgeConfig config,
            BluetoothMeshManager btMesh,
            SensorMonitor sensorMonitor,
            UsbZigbeeRadio usbRadio,
            MapperCameraCapture cameraCapture,
            MapperSessionManager mapperSession) {
        this.context = context.getApplicationContext();
        this.config = config;
        this.btMesh = btMesh;
        this.sensorMonitor = sensorMonitor;
        this.usbRadio = usbRadio;
        this.cameraCapture = cameraCapture;
        this.mapperSession = mapperSession;
    }

    public void start() throws Exception {
        if (running) return;
        serverSocket = new ServerSocket(config.getBridgePort(), 32, InetAddress.getByName("127.0.0.1"));
        running = true;
        pool.execute(() -> {
            while (running) {
                try {
                    Socket client = serverSocket.accept();
                    pool.execute(() -> handleClient(client));
                } catch (Throwable t) {
                    if (!running) break;
                }
            }
        });
    }

    public void stop() {
        running = false;
        if (serverSocket != null) {
            try {
                serverSocket.close();
            } catch (Throwable ignored) {}
        }
    }

    private void handleClient(Socket sock) {
        try (Socket s = sock) {
            s.setSoTimeout(15000);
            BufferedInputStream in = new BufferedInputStream(s.getInputStream());
            OutputStream out = s.getOutputStream();

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) return;
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                writeJson(out, 400, JsonUtil.error("Malformed HTTP request"));
                return;
            }
            String method = parts[0].toUpperCase();
            String rawPath = parts[1];
            int qIdx = rawPath.indexOf('?');
            String path = qIdx >= 0 ? rawPath.substring(0, qIdx) : rawPath;
            String query = qIdx >= 0 ? rawPath.substring(qIdx + 1) : "";

            Map<String, String> headers = new HashMap<>();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(), line.substring(colon + 1).trim());
                }
            }

            int contentLength = 0;
            if (headers.containsKey("content-length")) {
                try {
                    contentLength = Math.max(0, Math.min(Integer.parseInt(headers.get("content-length")), 32 * 1024 * 1024));
                } catch (NumberFormatException ignored) {}
            }
            byte[] bodyBytes = new byte[contentLength];
            int read = 0;
            while (read < contentLength) {
                int n = in.read(bodyBytes, read, contentLength - read);
                if (n < 0) break;
                read += n;
            }
            String bodyStr = new String(bodyBytes, 0, read, StandardCharsets.UTF_8);

            if ("/health".equals(path) && "GET".equals(method)) {
                JSONObject ok = new JSONObject();
                ok.put("status", "ok");
                ok.put("version", config.getVersionName());
                ok.put("versionCode", config.getVersionCode());
                ok.put("nodeId", config.getNodeId());
                writeJson(out, 200, ok);
                return;
            }

            config.reload();
            String tok = headers.getOrDefault("x-cluster-token", "");
            if (tok.isEmpty() && headers.containsKey("authorization")) {
                String auth = headers.get("authorization");
                if (auth != null && auth.toLowerCase().startsWith("bearer ")) {
                    tok = auth.substring(7).trim();
                }
            }
            if (!config.isAuthorized(tok)) {
                writeJson(out, 401, JsonUtil.error("Unauthorized: valid X-Cluster-Token required"));
                return;
            }

            JSONObject body = bodyStr.trim().isEmpty() ? new JSONObject() : new JSONObject(bodyStr);
            route(method, path, query, body, out);
        } catch (Throwable t) {
            try {
                writeJson(sock.getOutputStream(), 500, JsonUtil.error(t.getMessage()));
            } catch (Throwable ignored) {}
        }
    }

    private void route(String method, String path, String query, JSONObject body, OutputStream out) throws Exception {
        if ("/info".equals(path) && "GET".equals(method)) {
            writeJson(out, 200, buildInfoJson());
            return;
        }
        if ("/sensors".equals(path) && "GET".equals(method)) {
            writeJson(out, 200, sensorMonitor != null ? sensorMonitor.getSnapshotJson() : new JSONObject().put("ok", false));
            return;
        }
        if ("/sensors/pose".equals(path) && "GET".equals(method)) {
            writeJson(out, 200, sensorMonitor != null ? sensorMonitor.getPoseSnapshotJson() : new JSONObject().put("ok", false));
            return;
        }
        if ("/wifi/scan".equals(path) && "GET".equals(method)) {
            writeJson(out, 200, sensorMonitor != null ? sensorMonitor.getWifiScanJson() : new JSONObject().put("ok", false));
            return;
        }
        if ("/radio/status".equals(path) && "GET".equals(method)) {
            writeJson(out, 200, usbRadio != null ? usbRadio.getStatusJson() : new JSONObject().put("ok", false));
            return;
        }
        if ("/radio/connect".equals(path) && "POST".equals(method)) {
            boolean reqPerm = body.optBoolean("requestPermission", true);
            writeJson(out, 200, usbRadio != null ? usbRadio.connect(reqPerm) : new JSONObject().put("ok", false));
            return;
        }
        if ("/radio/cmd".equals(path) && "POST".equals(method)) {
            String cmd = body.optString("cmd", "");
            boolean sent = usbRadio != null && usbRadio.sendCommand(cmd);
            JSONObject r = new JSONObject();
            r.put("ok", sent);
            r.put("cmd", cmd);
            if (usbRadio != null) r.put("radio", usbRadio.getStatusJson());
            writeJson(out, sent ? 200 : 400, r);
            return;
        }
        if ("/radio/frames".equals(path) && "GET".equals(method)) {
            long sinceMs = 0L;
            int limit = 100;
            for (String kv : query.split("&")) {
                if (kv.startsWith("sinceMs=")) {
                    try { sinceMs = Long.parseLong(kv.substring(8)); } catch (Exception ignored) {}
                } else if (kv.startsWith("limit=")) {
                    try { limit = Integer.parseInt(kv.substring(6)); } catch (Exception ignored) {}
                }
            }
            writeJson(out, 200, usbRadio != null ? usbRadio.getRecentFramesJson(sinceMs, limit) : new JSONObject().put("ok", false));
            return;
        }
        if ("/camera/capture".equals(path) && "POST".equals(method)) {
            String tag = body.optString("tag", "wall");
            if (mapperSession != null && (body.optBoolean("upload", true))) {
                writeJson(out, 200, mapperSession.captureAndUploadKeyframe(tag, body));
            } else if (cameraCapture != null) {
                writeJson(out, 200, cameraCapture.captureKeyframeJpeg());
            } else {
                writeJson(out, 500, JsonUtil.error("Camera capture unavailable"));
            }
            return;
        }
        if ("/mapper/status".equals(path) && "GET".equals(method)) {
            JSONObject r = mapperSession != null ? mapperSession.getStatusJson() : new JSONObject().put("ok", false);
            if (usbRadio != null) r.put("radio", usbRadio.getStatusJson());
            if (sensorMonitor != null) r.put("pose", sensorMonitor.getPoseSnapshotJson());
            writeJson(out, 200, r);
            return;
        }
        if ("/mapper/start".equals(path) && "POST".equals(method)) {
            writeJson(out, 200, mapperSession != null ? mapperSession.startSession(body) : new JSONObject().put("ok", false));
            return;
        }
        if ("/mapper/stop".equals(path) && "POST".equals(method)) {
            writeJson(out, 200, mapperSession != null ? mapperSession.stopSession() : new JSONObject().put("ok", false));
            return;
        }
        if ("/mapper/anchor".equals(path) && "POST".equals(method)) {
            writeJson(out, 200, mapperSession != null ? mapperSession.setAnchor(body) : new JSONObject().put("ok", false));
            return;
        }
        if ("/mapper/poke".equals(path) && "POST".equals(method)) {
            int ch = body.optInt("channel", 11);
            boolean sweep = body.optBoolean("sweep", false);
            writeJson(out, 200, mapperSession != null ? mapperSession.triggerPoke(ch, sweep) : new JSONObject().put("ok", false));
            return;
        }
        if ("/config".equals(path) && "POST".equals(method)) {
            config.updateFromJson(body);
            btMesh.kickScan();
            writeJson(out, 200, new JSONObject().put("ok", true).put("nodeId", config.getNodeId()));
            return;
        }
        if ("/bt/peers".equals(path) && "GET".equals(method)) {
            JSONObject r = new JSONObject();
            r.put("ok", true);
            r.put("status", btMesh.getStatusJson());
            r.put("peers", btMesh.getPeersJson());
            writeJson(out, 200, r);
            return;
        }
        if ("/bt/inbox".equals(path) && "GET".equals(method)) {
            writeJson(out, 200, new JSONObject().put("ok", true).put("messages", btMesh.getInboxJson()));
            return;
        }
        if ("/bt/scan".equals(path) && "POST".equals(method)) {
            btMesh.kickScan();
            writeJson(out, 200, new JSONObject().put("ok", true).put("status", btMesh.getStatusJson()));
            return;
        }
        if ("/bt/ping".equals(path) && "POST".equals(method)) {
            String target = body.optString("target", "");
            JSONObject env = new JSONObject().put("type", "ping");
            JSONObject res = btMesh.sendToPeer(target, env);
            writeJson(out, res.optBoolean("ok", false) ? 200 : 502, res);
            return;
        }
        if ("/bt/send".equals(path) && "POST".equals(method)) {
            String target = body.optString("target", "");
            JSONObject env = new JSONObject()
                    .put("type", "message")
                    .put("text", body.optString("text", ""));
            if (body.has("data")) env.put("data", body.get("data"));
            JSONObject res = btMesh.sendToPeer(target, env);
            writeJson(out, res.optBoolean("ok", false) ? 200 : 502, res);
            return;
        }
        if ("/bt/relay".equals(path) && "POST".equals(method)) {
            String target = body.optString("target", "");
            JSONObject env = new JSONObject()
                    .put("type", "relay")
                    .put("method", body.optString("method", "GET"))
                    .put("path", body.optString("path", "/api/status"));
            if (body.has("body")) env.put("body", body.get("body"));
            if (body.has("contentType")) env.put("contentType", body.get("contentType"));
            JSONObject res = btMesh.sendToPeer(target, env);
            writeJson(out, res.optBoolean("ok", false) ? 200 : 502, res);
            return;
        }
        if ("/apps".equals(path) && "GET".equals(method)) {
            writeJson(out, 200, listApps());
            return;
        }
        if ("/media/status".equals(path) && "GET".equals(method)) {
            writeJson(out, 200, MediaCastController.getStatusJson(context));
            return;
        }
        if ("/media/play".equals(path) && "POST".equals(method)) {
            String streamUrl = body.optString("url", "");
            if (streamUrl.isEmpty()) {
                writeJson(out, 400, JsonUtil.error("Missing stream url"));
                return;
            }
            String title = body.optString("title", "Disc Stream");
            String kind = body.optString("kind", "video");
            Integer vol = body.has("volume") ? body.optInt("volume", 75) : null;
            long startPosMs = body.optLong("startPositionMs", 0L);
            writeJson(out, 200, MediaCastController.play(context, streamUrl, title, kind, vol, startPosMs));
            return;
        }
        if ("/media/pause".equals(path) && "POST".equals(method)) {
            Boolean forcePaused = body.has("paused") ? body.optBoolean("paused") : null;
            writeJson(out, 200, MediaCastController.pause(context, forcePaused));
            return;
        }
        if ("/media/seek".equals(path) && "POST".equals(method)) {
            long posMs = body.optLong("positionMs", 0L);
            writeJson(out, 200, MediaCastController.seek(context, posMs));
            return;
        }
        if ("/media/stop".equals(path) && "POST".equals(method)) {
            writeJson(out, 200, MediaCastController.stop(context));
            return;
        }
        if ("/media/volume".equals(path) && "POST".equals(method)) {
            int vol = body.optInt("volume", 75);
            writeJson(out, 200, MediaCastController.setVolume(context, vol));
            return;
        }
        if ("/apps/launch".equals(path) && "POST".equals(method)) {
            String pkg = body.optString("packageName", "");
            if (pkg.isEmpty()) {
                writeJson(out, 400, JsonUtil.error("Missing packageName"));
                return;
            }
            Intent launch = context.getPackageManager().getLaunchIntentForPackage(pkg);
            if (launch == null) {
                writeJson(out, 404, JsonUtil.error("No launchable activity for " + pkg));
                return;
            }
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(launch);
            writeJson(out, 200, new JSONObject().put("ok", true).put("launched", pkg));
            return;
        }
        if ("/tailscale/connect".equals(path) && "POST".equals(method)) {
            sendTailscaleBroadcast("com.tailscale.ipn.CONNECT_VPN");
            writeJson(out, 200, new JSONObject().put("ok", true).put("action", "CONNECT_VPN"));
            return;
        }
        if ("/tailscale/disconnect".equals(path) && "POST".equals(method)) {
            sendTailscaleBroadcast("com.tailscale.ipn.DISCONNECT_VPN");
            writeJson(out, 200, new JSONObject().put("ok", true).put("action", "DISCONNECT_VPN"));
            return;
        }

        // Accessibility UI Automation
        if (path.startsWith("/ui/")) {
            ClusterAccessibilityService acc = ClusterAccessibilityService.getInstance();
            if (acc == null) {
                writeJson(out, 503, new JSONObject()
                        .put("ok", false)
                        .put("accessibilityEnabled", false)
                        .put("error", "ClusterAccessibilityService is not enabled on this device"));
                return;
            }
            if ("/ui/tree".equals(path) && "GET".equals(method)) {
                int depth = 12;
                for (String kv : query.split("&")) {
                    if (kv.startsWith("depth=")) {
                        try { depth = Math.min(Math.max(Integer.parseInt(kv.substring(6)), 1), 24); } catch (Exception ignored) {}
                    }
                }
                writeJson(out, 200, acc.dumpTree(depth));
                return;
            }
            if ("/ui/click".equals(path) && "POST".equals(method)) {
                boolean ok = acc.clickByMatch(body.optString("text", ""), body.optString("viewId", ""));
                writeJson(out, ok ? 200 : 404, new JSONObject().put("ok", ok));
                return;
            }
            if ("/ui/tap".equals(path) && "POST".equals(method)) {
                boolean ok = acc.tap((float) body.optDouble("x", 0), (float) body.optDouble("y", 0));
                writeJson(out, ok ? 200 : 500, new JSONObject().put("ok", ok));
                return;
            }
            if ("/ui/swipe".equals(path) && "POST".equals(method)) {
                boolean ok = acc.swipe(
                        (float) body.optDouble("x1", 0),
                        (float) body.optDouble("y1", 0),
                        (float) body.optDouble("x2", 0),
                        (float) body.optDouble("y2", 0),
                        body.optLong("durationMs", 300)
                );
                writeJson(out, ok ? 200 : 500, new JSONObject().put("ok", ok));
                return;
            }
            if ("/ui/text".equals(path) && "POST".equals(method)) {
                boolean ok = acc.setTextOnFocused(body.optString("text", ""));
                writeJson(out, ok ? 200 : 500, new JSONObject().put("ok", ok));
                return;
            }
            if ("/ui/action".equals(path) && "POST".equals(method)) {
                boolean ok = acc.runGlobal(body.optString("action", ""));
                writeJson(out, ok ? 200 : 400, new JSONObject().put("ok", ok));
                return;
            }
        }

        if ("/update/status".equals(path) && "GET".equals(method)) {
            writeJson(out, 200, buildUpdateStatusJson());
            return;
        }
        if ("/update/open-install-settings".equals(path) && "POST".equals(method)) {
            Intent i = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + context.getPackageName())
            );
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(i);
            writeJson(out, 200, new JSONObject().put("ok", true).put("opened", true));
            return;
        }
        if ("/update/apk".equals(path) && "POST".equals(method)) {
            handleUpdateApk(body, out);
            return;
        }

        // Device Owner Admin Actions
        if (path.startsWith("/admin/")) {
            DevicePolicyManager dpm = (DevicePolicyManager) context.getSystemService(Context.DEVICE_POLICY_SERVICE);
            ComponentName admin = new ComponentName(context, ClusterDeviceAdminReceiver.class);
            if (dpm == null || !dpm.isDeviceOwnerApp(context.getPackageName())) {
                writeJson(out, 403, new JSONObject()
                        .put("ok", false)
                        .put("supported", false)
                        .put("reason", "not_device_owner"));
                return;
            }
            if ("/admin/reboot".equals(path) && "POST".equals(method)) {
                writeJson(out, 200, new JSONObject().put("ok", true).put("rebooting", true));
                out.flush();
                dpm.reboot(admin);
                return;
            }
            if ("/admin/always-on-vpn".equals(path) && "POST".equals(method)) {
                String vpnPkg = body.optString("packageName", "com.tailscale.ipn");
                boolean lockdown = body.optBoolean("lockdown", false);
                dpm.setAlwaysOnVpnPackage(admin, vpnPkg, lockdown);
                writeJson(out, 200, new JSONObject().put("ok", true).put("alwaysOnVpn", vpnPkg).put("lockdown", lockdown));
                return;
            }
            if ("/admin/install-apk".equals(path) && "POST".equals(method)) {
                String b64 = body.optString("apkBase64", "");
                String apkPath = body.optString("apkPath", "");
                String apkUrl = body.optString("apkUrl", "").trim();
                String targetPkg = body.optString("packageName", context.getPackageName());
                if (!apkUrl.isEmpty()) {
                    File tmp = null;
                    try {
                        tmp = downloadUrlToTempFile(apkUrl);
                        if (!isValidApkFile(tmp)) {
                            writeJson(out, 400, JsonUtil.error("Downloaded APK invalid (missing ZIP/PK header)"));
                            return;
                        }
                        int sid = commitApkFile(tmp, targetPkg);
                        writeJson(out, 200, new JSONObject()
                                .put("ok", true)
                                .put("sessionId", sid)
                                .put("packageName", targetPkg)
                                .put("committed", apkUrl));
                    } finally {
                        if (tmp != null) tmp.delete();
                    }
                    return;
                }
                if (!apkPath.isEmpty()) {
                    File f = new File(apkPath);
                    if (!f.isFile()) {
                        writeJson(out, 400, JsonUtil.error("Valid apkBase64, apkUrl, or readable apkPath required"));
                        return;
                    }
                    if (!isValidApkFile(f)) {
                        writeJson(out, 400, JsonUtil.error("Invalid APK payload (missing ZIP/PK header)"));
                        return;
                    }
                    int sid = commitApkFile(f, targetPkg);
                    writeJson(out, 200, new JSONObject()
                            .put("ok", true)
                            .put("sessionId", sid)
                            .put("packageName", targetPkg)
                            .put("committed", apkPath));
                    return;
                }
                if (b64.isEmpty()) {
                    writeJson(out, 400, JsonUtil.error("Valid apkBase64, apkUrl, or readable apkPath required"));
                    return;
                }
                byte[] apkBytes = Base64.decode(b64, Base64.DEFAULT);
                if (!isValidApkBytes(apkBytes)) {
                    writeJson(out, 400, JsonUtil.error("Invalid APK payload (missing ZIP/PK header)"));
                    return;
                }
                int sid = commitApkBytes(apkBytes, targetPkg);
                writeJson(out, 200, new JSONObject()
                        .put("ok", true)
                        .put("sessionId", sid)
                        .put("packageName", targetPkg)
                        .put("committed", "apkBase64"));
                return;
            }
        }

        writeJson(out, 404, JsonUtil.error("Not found: " + method + " " + path));
    }

    private static boolean isValidApkBytes(byte[] apkBytes) {
        return apkBytes != null && apkBytes.length > 4 && apkBytes[0] == 'P' && apkBytes[1] == 'K';
    }

    private static boolean isValidApkFile(File file) throws Exception {
        if (file == null || !file.isFile() || file.length() <= 4) return false;
        byte[] hdr = new byte[4];
        try (InputStream is = new FileInputStream(file)) {
            int n = is.read(hdr);
            return n == 4 && hdr[0] == 'P' && hdr[1] == 'K';
        }
    }

    private File downloadUrlToTempFile(String urlStr) throws Exception {
        String cur = urlStr;
        HttpURLConnection conn = null;
        for (int hop = 0; hop < 5; hop++) {
            URL u = new URL(cur);
            conn = (HttpURLConnection) u.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(30000);
            conn.setReadTimeout(120000);
            int code = conn.getResponseCode();
            if (code >= 300 && code < 400) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) throw new Exception("Empty redirect from " + cur);
                cur = new URL(u, loc).toString();
                continue;
            }
            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new Exception("HTTP " + code + " downloading " + cur);
            }
            break;
        }
        File outFile = new File(context.getCacheDir(), "admin-install-" + System.currentTimeMillis() + ".apk");
        try (InputStream is = new BufferedInputStream(conn.getInputStream());
             FileOutputStream fos = new FileOutputStream(outFile)) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = is.read(buf)) != -1) {
                fos.write(buf, 0, n);
            }
            fos.flush();
        } finally {
            conn.disconnect();
        }
        return outFile;
    }

    private static byte[] readFileBytes(File file) throws Exception {
        try (InputStream is = new FileInputStream(file);
             ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = is.read(buf)) != -1) {
                baos.write(buf, 0, n);
            }
            return baos.toByteArray();
        }
    }

    private static String sha256Hex(byte[] bytes) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(bytes);
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            sb.append(String.format("%02x", b & 0xFF));
        }
        return sb.toString();
    }

    private String getInstallerPackage(String pkg) {
        try {
            PackageManager pm = context.getPackageManager();
            if (Build.VERSION.SDK_INT >= 30) {
                return pm.getInstallSourceInfo(pkg).getInstallingPackageName();
            }
            return getLegacyInstallerPackage(pm, pkg);
        } catch (Throwable ignored) {
            return null;
        }
    }

    @SuppressWarnings("deprecation")
    private static String getLegacyInstallerPackage(PackageManager pm, String pkg) {
        return pm.getInstallerPackageName(pkg);
    }

    private JSONObject buildUpdateStatusJson() throws Exception {
        PackageManager pm = context.getPackageManager();
        DevicePolicyManager dpm = (DevicePolicyManager) context.getSystemService(Context.DEVICE_POLICY_SERVICE);
        String selfPkg = context.getPackageName();
        boolean isDo = dpm != null && dpm.isDeviceOwnerApp(selfPkg);
        boolean canReq = Build.VERSION.SDK_INT < 26 || pm.canRequestPackageInstalls();
        String installerPkg = getInstallerPackage(selfPkg);
        boolean silentReady = isDo || (canReq && selfPkg.equals(installerPkg));

        JSONObject obj = new JSONObject();
        obj.put("ok", true);
        obj.put("version", config.getVersionName());
        obj.put("versionCode", config.getVersionCode());
        obj.put("isDeviceOwner", isDo);
        obj.put("canRequestPackageInstalls", canReq);
        obj.put("installerPackageName", installerPkg != null ? installerPkg : JSONObject.NULL);
        obj.put("silentSelfUpdateReady", silentReady);
        JSONObject lastUpdate = InstallResultReceiver.getLastResult(context);
        obj.put("lastUpdate", lastUpdate != null ? lastUpdate : JSONObject.NULL);
        return obj;
    }

    private void handleUpdateApk(JSONObject body, OutputStream out) throws Exception {
        String apkB64 = body.optString("apkBase64", "");
        if (apkB64.isEmpty()) {
            writeJson(out, 400, JsonUtil.error("apkBase64 required"));
            return;
        }
        byte[] apkBytes = Base64.decode(apkB64, Base64.DEFAULT);
        if (!isValidApkBytes(apkBytes)) {
            writeJson(out, 400, JsonUtil.error("Invalid APK payload (missing ZIP/PK header)"));
            return;
        }

        String actualSha = sha256Hex(apkBytes);
        String expectedSha = body.optString("sha256", "").trim().toLowerCase();
        if (!expectedSha.isEmpty() && !expectedSha.equals(actualSha)) {
            writeJson(out, 400, JsonUtil.error("SHA-256 mismatch: expected=" + expectedSha + " actual=" + actualSha));
            return;
        }

        PackageManager pm = context.getPackageManager();
        DevicePolicyManager dpm = (DevicePolicyManager) context.getSystemService(Context.DEVICE_POLICY_SERVICE);
        String selfPkg = context.getPackageName();
        String targetPkg = body.optString("packageName", selfPkg).trim();
        if (targetPkg.isEmpty()) targetPkg = selfPkg;

        boolean isDo = dpm != null && dpm.isDeviceOwnerApp(selfPkg);
        boolean canReq = Build.VERSION.SDK_INT < 26 || pm.canRequestPackageInstalls();
        if (!isDo && !canReq) {
            if (body.optBoolean("openSettingsIfDenied", false)) {
                try {
                    Intent i = new Intent(
                            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                            Uri.parse("package:" + selfPkg)
                    );
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    context.startActivity(i);
                } catch (Throwable ignored) {}
            }
            writeJson(out, 403, new JSONObject()
                    .put("ok", false)
                    .put("reason", "missing_install_permission")
                    .put("canRequestPackageInstalls", false));
            return;
        }

        String installerPkg = getInstallerPackage(selfPkg);
        boolean expectedSilent = isDo || (selfPkg.equals(installerPkg) && selfPkg.equals(targetPkg));
        String mode = isDo ? "device_owner" : (expectedSilent ? "silent_self_update" : "installer_session");

        int sessionId = commitApkBytes(apkBytes, targetPkg);
        writeJson(out, 200, new JSONObject()
                .put("ok", true)
                .put("sessionId", sessionId)
                .put("sha256", actualSha)
                .put("packageName", targetPkg)
                .put("mode", mode)
                .put("expectedSilent", expectedSilent));
    }

    private int commitApkBytes(byte[] apkBytes, String targetPkg) throws Exception {
        try (InputStream is = new ByteArrayInputStream(apkBytes)) {
            return commitApkStream(is, apkBytes.length, targetPkg);
        }
    }

    private int commitApkFile(File apkFile, String targetPkg) throws Exception {
        try (InputStream is = new BufferedInputStream(new FileInputStream(apkFile))) {
            return commitApkStream(is, apkFile.length(), targetPkg);
        }
    }

    private int commitApkStream(InputStream apkStream, long totalBytes, String targetPkg) throws Exception {
        PackageInstaller pi = context.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params =
                new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        if (targetPkg != null && !targetPkg.isEmpty()) {
            params.setAppPackageName(targetPkg);
        }
        if (Build.VERSION.SDK_INT >= 31) {
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        }
        if (Build.VERSION.SDK_INT >= 33) {
            params.setPackageSource(PackageInstaller.PACKAGE_SOURCE_STORE);
        }
        int sessionId = pi.createSession(params);
        try (PackageInstaller.Session session = pi.openSession(sessionId)) {
            try (OutputStream os = session.openWrite("package.apk", 0, totalBytes)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = apkStream.read(buf)) != -1) {
                    os.write(buf, 0, n);
                }
                session.fsync(os);
            }
            JSONObject initial = new JSONObject()
                    .put("status", "committing")
                    .put("sessionId", sessionId)
                    .put("packageName", targetPkg != null ? targetPkg : context.getPackageName())
                    .put("ts", System.currentTimeMillis());
            InstallResultReceiver.saveResult(context, initial);

            Intent cb = new Intent(context, InstallResultReceiver.class);
            int flags = Build.VERSION.SDK_INT >= 31
                    ? (PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE)
                    : PendingIntent.FLAG_UPDATE_CURRENT;
            PendingIntent piIntent = PendingIntent.getBroadcast(context, sessionId, cb, flags);
            session.commit(piIntent.getIntentSender());
        }
        return sessionId;
    }

    private void sendTailscaleBroadcast(String action) {
        Intent intent = new Intent(action);
        intent.setComponent(new ComponentName("com.tailscale.ipn", "com.tailscale.ipn.IPNReceiver"));
        context.sendBroadcast(intent);
    }

    private JSONObject listApps() throws Exception {
        PackageManager pm = context.getPackageManager();
        List<ApplicationInfo> apps = pm.getInstalledApplications(0);
        JSONArray arr = new JSONArray();
        for (ApplicationInfo ai : apps) {
            if ((ai.flags & ApplicationInfo.FLAG_SYSTEM) != 0) continue;
            JSONObject item = new JSONObject();
            item.put("packageName", ai.packageName);
            item.put("label", pm.getApplicationLabel(ai).toString());
            item.put("launchable", pm.getLaunchIntentForPackage(ai.packageName) != null);
            arr.put(item);
        }
        return new JSONObject().put("ok", true).put("apps", arr);
    }

    private JSONObject buildInfoJson() throws Exception {
        String[] ips = JsonUtil.detectIps();
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        DevicePolicyManager dpm = (DevicePolicyManager) context.getSystemService(Context.DEVICE_POLICY_SERVICE);

        Intent battIntent = context.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        BatteryManager battMgr = (BatteryManager) context.getSystemService(Context.BATTERY_SERVICE);
        JSONObject batt = new JSONObject();
        if (battIntent != null) {
            int level = battIntent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = battIntent.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
            int temp = battIntent.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0);
            int plugged = battIntent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0);
            int voltage = battIntent.getIntExtra(BatteryManager.EXTRA_VOLTAGE, -1);
            int health = battIntent.getIntExtra(BatteryManager.EXTRA_HEALTH, -1);
            batt.put("level", scale > 0 ? Math.round((level * 100f) / scale) : level);
            batt.put("temperatureC", temp / 10.0);
            batt.put("plugged", plugged != 0);
            if (voltage > 0) batt.put("voltageMv", voltage);
            if (health > 0) batt.put("health", health);
        }
        if (battMgr != null) {
            try {
                int currentNow = battMgr.getIntProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW);
                if (currentNow != Integer.MIN_VALUE && Math.abs(currentNow) < 100_000_000) {
                    batt.put("currentMa", Math.round((currentNow / 1000.0) * 10.0) / 10.0);
                }
            } catch (Throwable ignored) {}
        }

        JSONObject wifi = new JSONObject();
        try {
            WifiManager wm = (WifiManager) context.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                @SuppressWarnings("deprecation")
                WifiInfo wi = wm.getConnectionInfo();
                if (wi != null) {
                    int rssi = wi.getRssi();
                    if (rssi > -127 && rssi < 0) wifi.put("rssiDbm", rssi);
                    int speed = wi.getLinkSpeed();
                    if (speed > 0) wifi.put("linkSpeedMbps", speed);
                    if (Build.VERSION.SDK_INT >= 21) {
                        int freq = wi.getFrequency();
                        if (freq > 0) wifi.put("frequencyMhz", freq);
                    }
                }
            }
        } catch (Throwable ignored) {}

        JSONObject info = new JSONObject();
        info.put("ok", true);
        info.put("nodeId", config.getNodeId());
        info.put("version", config.getVersionName());
        info.put("versionCode", config.getVersionCode());
        info.put("model", Build.MODEL);
        info.put("manufacturer", Build.MANUFACTURER);
        info.put("androidRelease", Build.VERSION.RELEASE);
        info.put("sdk", Build.VERSION.SDK_INT);
        info.put("abi", Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "unknown");
        info.put("lanIp", ips[0] != null ? ips[0] : "");
        info.put("tailscaleIp", ips[1] != null ? ips[1] : "");
        info.put("screenOn", pm != null && pm.isInteractive());
        if (Build.VERSION.SDK_INT >= 29 && pm != null) {
            info.put("thermalStatus", pm.getCurrentThermalStatus());
        }
        info.put("battery", batt);
        if (wifi.length() > 0) info.put("wifi", wifi);
        if (sensorMonitor != null) info.put("sensors", sensorMonitor.getSnapshotJson());
        String selfPkg = context.getPackageName();
        PackageManager pkgMgr = context.getPackageManager();
        boolean isDo = dpm != null && dpm.isDeviceOwnerApp(selfPkg);
        boolean canReq = Build.VERSION.SDK_INT < 26 || pkgMgr.canRequestPackageInstalls();
        String installerPkg = getInstallerPackage(selfPkg);
        boolean silentReady = isDo || (canReq && selfPkg.equals(installerPkg));
        JSONObject lastUpdate = InstallResultReceiver.getLastResult(context);

        info.put("bluetooth", btMesh.getStatusJson());
        info.put("isDeviceOwner", isDo);
        info.put("canRequestPackageInstalls", canReq);
        info.put("installerPackageName", installerPkg != null ? installerPkg : JSONObject.NULL);
        info.put("silentSelfUpdateReady", silentReady);
        info.put("lastUpdate", lastUpdate != null ? lastUpdate : JSONObject.NULL);
        info.put("accessibilityEnabled", ClusterAccessibilityService.isConnected());
        return info;
    }

    private static String readLine(InputStream in) throws Exception {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        int b;
        boolean any = false;
        while ((b = in.read()) != -1) {
            any = true;
            if (b == '\n') break;
            if (b != '\r') baos.write(b);
            if (baos.size() > 16384) break;
        }
        if (!any && baos.size() == 0) return null;
        return baos.toString(StandardCharsets.UTF_8.name());
    }

    private static void writeJson(OutputStream out, int code, JSONObject json) throws Exception {
        byte[] payload = json.toString(2).getBytes(StandardCharsets.UTF_8);
        String reason = code == 200 ? "OK" : code == 401 ? "Unauthorized" : code == 403 ? "Forbidden" : code == 404 ? "Not Found" : "Error";
        String hdr = "HTTP/1.1 " + code + " " + reason + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + payload.length + "\r\n"
                + "Connection: close\r\n\r\n";
        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
        out.write(payload);
        out.flush();
    }
}
