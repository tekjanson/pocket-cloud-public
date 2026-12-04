package com.cluster.bridge;

import android.content.Context;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

public class MapperSessionManager {
    private final BridgeConfig config;
    private final UsbZigbeeRadio radio;
    private final SensorMonitor sensorMonitor;
    private final BluetoothMeshManager btMesh;
    private final MapperCameraCapture cameraCapture;

    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
    private ScheduledFuture<?> tickTask;

    private volatile boolean active = false;
    private volatile String sessionId = "";
    private volatile String homeHubUrl = "http://127.0.0.1:3100/home-hub";
    private volatile int intervalMs = 1000;
    private volatile int packetsSent = 0;
    private volatile int keyframesSent = 0;
    private volatile long lastPushMs = 0L;
    private volatile long lastFrameCursorMs = 0L;
    private volatile int tickCount = 0;
    private volatile String lastError = "";

    public MapperSessionManager(
            Context context,
            BridgeConfig config,
            UsbZigbeeRadio radio,
            SensorMonitor sensorMonitor,
            BluetoothMeshManager btMesh,
            MapperCameraCapture cameraCapture) {
        this.config = config;
        this.radio = radio;
        this.sensorMonitor = sensorMonitor;
        this.btMesh = btMesh;
        this.cameraCapture = cameraCapture;
    }

    public synchronized JSONObject startSession(JSONObject opts) throws Exception {
        stopSession();
        if (opts != null) {
            String url = opts.optString("homeHubUrl", "").trim();
            if (!url.isEmpty()) this.homeHubUrl = url.replaceAll("/+$", "");
            int iv = opts.optInt("intervalMs", 1000);
            this.intervalMs = Math.max(400, Math.min(5000, iv));
            int fl = opts.optInt("floor", 1);
            double x = opts.optDouble("x", 560.0);
            double y = opts.optDouble("y", 260.0);
            Double stride = opts.has("strideFt") ? opts.optDouble("strideFt") : null;
            Double north = opts.has("northOffsetDeg") ? opts.optDouble("northOffsetDeg") : null;
            Double upf = opts.has("unitsPerFoot") ? opts.optDouble("unitsPerFoot") : null;
            sensorMonitor.setAnchor(fl, x, y, stride, north, upf);
        }

        try {
            radio.connect(false);
        } catch (Throwable ignored) {}
        sensorMonitor.setHighRate(true);

        this.sessionId = "walk-" + System.currentTimeMillis();
        this.packetsSent = 0;
        this.keyframesSent = 0;
        this.tickCount = 0;
        this.lastFrameCursorMs = System.currentTimeMillis() - 1000L;
        this.lastError = "";
        this.active = true;

        tickTask = scheduler.scheduleAtFixedRate(this::runTickSafe, 100L, intervalMs, TimeUnit.MILLISECONDS);
        return getStatusJson();
    }

    public synchronized JSONObject stopSession() throws Exception {
        this.active = false;
        if (tickTask != null) {
            tickTask.cancel(false);
            tickTask = null;
        }
        sensorMonitor.setHighRate(false);
        return getStatusJson();
    }

    public JSONObject setAnchor(JSONObject body) throws Exception {
        int fl = body.optInt("floor", 1);
        double x = body.optDouble("x", 560.0);
        double y = body.optDouble("y", 260.0);
        Double stride = body.has("strideFt") ? body.optDouble("strideFt") : null;
        Double north = body.has("northOffsetDeg") ? body.optDouble("northOffsetDeg") : null;
        Double upf = body.has("unitsPerFoot") ? body.optDouble("unitsPerFoot") : null;
        sensorMonitor.setAnchor(fl, x, y, stride, north, upf);
        return sensorMonitor.getPoseSnapshotJson();
    }

    public JSONObject triggerPoke(int channel, boolean doSweep) throws Exception {
        int ch = (channel >= 11 && channel <= 26) ? channel : 11;
        boolean okBeacon = radio.sendCommand("BEACON " + ch + " 2");
        boolean okEd = false;
        if (doSweep) {
            okEd = radio.sendCommand("ED ALL");
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("channel", ch);
        out.put("beaconSent", okBeacon);
        out.put("edAllSent", okEd);
        out.put("radio", radio.getStatusJson());
        return out;
    }

    public JSONObject captureAndUploadKeyframe(String tag, JSONObject extra) throws Exception {
        JSONObject cap = cameraCapture.captureKeyframeJpeg();
        if (!cap.optBoolean("ok", false)) return cap;

        JSONObject poseSnap = sensorMonitor.getPoseSnapshotJson();
        JSONObject radioStat = radio.getStatusJson();

        JSONObject payload = new JSONObject();
        payload.put("sessionId", sessionId);
        payload.put("nodeId", config.getNodeId());
        payload.put("tag", tag != null && !tag.isEmpty() ? tag : "wall");
        payload.put("ts", cap.optLong("ts", System.currentTimeMillis()));
        payload.put("width", cap.optInt("width", 1280));
        payload.put("height", cap.optInt("height", 960));
        payload.put("focalLengthMm", cap.optDouble("focalLengthMm", 0.0));
        payload.put("fovHDeg", cap.optDouble("fovHDeg", 66.0));
        payload.put("fovVDeg", cap.optDouble("fovVDeg", 52.0));
        if (cap.has("focusDistanceFt")) payload.put("focusDistanceFt", cap.optDouble("focusDistanceFt"));
        if (cap.has("intrinsics")) payload.put("intrinsics", cap.getJSONArray("intrinsics"));
        payload.put("pose", poseSnap.getJSONObject("pose"));
        payload.put("pdr", poseSnap.getJSONObject("pdr"));
        payload.put("radioNodes", radioStat.optJSONArray("nodes"));
        payload.put("jpegBase64", cap.getString("jpegBase64"));
        if (extra != null && extra.has("note")) payload.put("note", extra.optString("note", ""));

        String err = postJson(homeHubUrl + "/api/bim/keyframe", payload);
        if (err == null) {
            keyframesSent++;
            cap.put("uploaded", true);
        } else {
            lastError = err;
            cap.put("uploaded", false);
            cap.put("uploadError", err);
        }
        return cap;
    }

    private void runTickSafe() {
        if (!active) return;
        try {
            tickCount++;
            if ((tickCount % 3) == 1) {
                radio.sendCommand("BEACON 11 1");
            }
            if ((tickCount % 12) == 0) {
                radio.sendCommand("ED ALL");
            }

            long now = System.currentTimeMillis();
            JSONObject poseSnap = sensorMonitor.getPoseSnapshotJson();
            JSONObject radioStat = radio.getStatusJson();
            JSONObject recent = radio.getRecentFramesJson(lastFrameCursorMs, 80);
            lastFrameCursorMs = now;

            JSONObject pkt = new JSONObject();
            pkt.put("sessionId", sessionId);
            pkt.put("nodeId", config.getNodeId());
            pkt.put("ts", now);
            pkt.put("pose", poseSnap.getJSONObject("pose"));
            pkt.put("pdr", poseSnap.getJSONObject("pdr"));
            pkt.put("sensors", poseSnap.getJSONObject("sensors"));
            pkt.put("wifi", poseSnap.getJSONObject("wifi"));
            pkt.put("radio", radioStat);
            pkt.put("radioFrames", recent.optJSONArray("frames"));
            if (btMesh != null) {
                JSONArray btPeers = btMesh.getPeersJson();
                if (btPeers != null) pkt.put("blePeers", btPeers);
            }

            String err = postJson(homeHubUrl + "/api/bim/ingest", pkt);
            if (err == null) {
                packetsSent++;
                lastPushMs = now;
                lastError = "";
            } else {
                lastError = err;
            }
        } catch (Throwable t) {
            lastError = t.getMessage() != null ? t.getMessage() : "tick error";
        }
    }

    private String postJson(String targetUrl, JSONObject body) {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(targetUrl);
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(2500);
            conn.setReadTimeout(4000);
            conn.setRequestProperty("Content-Type", "application/json");
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
            int code = conn.getResponseCode();
            if (code >= 200 && code < 300) return null;
            return "HTTP " + code;
        } catch (Throwable t) {
            return t.getMessage() != null ? t.getMessage() : "network error";
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public JSONObject getStatusJson() throws Exception {
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("active", active);
        out.put("sessionId", sessionId);
        out.put("homeHubUrl", homeHubUrl);
        out.put("intervalMs", intervalMs);
        out.put("packetsSent", packetsSent);
        out.put("keyframesSent", keyframesSent);
        out.put("lastPushMs", lastPushMs);
        out.put("lastError", lastError);
        return out;
    }

    public void shutdown() {
        try {
            stopSession();
        } catch (Throwable ignored) {}
        scheduler.shutdownNow();
    }
}
