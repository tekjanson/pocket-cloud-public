package com.cluster.bridge;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.SurfaceTexture;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.Surface;
import android.view.TextureView;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class FieldMapperActivity extends Activity implements TextureView.SurfaceTextureListener {
    private BridgeConfig config;
    private TextureView previewView;
    private TextView hudView;
    private TextView nodesView;
    private Button toggleWalkBtn;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService exec = Executors.newSingleThreadExecutor();

    private int currentFloor = 1;
    private boolean walking = false;

    private static class PollRunnable implements Runnable {
        private final FieldMapperActivity activity;

        PollRunnable(FieldMapperActivity activity) {
            this.activity = activity;
        }

        @Override
        public void run() {
            activity.refreshHud();
            activity.handler.postDelayed(this, 600);
        }
    }

    private final Runnable pollTask = new PollRunnable(this);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        config = new BridgeConfig(this);
        ensurePermissions();

        startForegroundService(new Intent(this, ClusterBridgeService.class));

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#070B14"));
        int pad = dp(10);
        root.setPadding(pad, pad, pad, pad);

        TextView header = new TextView(this);
        header.setText("Pocket Cloud RF-BIM Field Mapper");
        header.setTextColor(Color.parseColor("#E6ECFF"));
        header.setTextSize(17f);
        header.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(header);

        previewView = new TextureView(this);
        LinearLayout.LayoutParams camLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(220));
        camLp.topMargin = dp(6);
        camLp.bottomMargin = dp(6);
        previewView.setLayoutParams(camLp);
        previewView.setSurfaceTextureListener(this);
        root.addView(previewView);

        hudView = new TextView(this);
        hudView.setTextColor(Color.parseColor("#7DD3FC"));
        hudView.setTextSize(12.5f);
        hudView.setTypeface(Typeface.MONOSPACE);
        hudView.setBackgroundColor(Color.parseColor("#0F172A"));
        hudView.setPadding(dp(8), dp(8), dp(8), dp(8));
        hudView.setText("Connecting to ClusterBridge...");
        root.addView(hudView);

        nodesView = new TextView(this);
        nodesView.setTextColor(Color.parseColor("#A7F3D0"));
        nodesView.setTextSize(11.5f);
        nodesView.setTypeface(Typeface.MONOSPACE);
        nodesView.setPadding(dp(4), dp(6), dp(4), dp(6));
        nodesView.setText("802.15.4 Nodes: waiting for ZBDongle-E...");
        root.addView(nodesView);

        LinearLayout row1 = makeRow();
        row1.addView(makeBtn("Connect USB", "#1D4ED8", v -> execPost("/radio/connect", new JSONObject())));
        toggleWalkBtn = makeBtn("Start Walk", "#059669", v -> toggleWalk());
        row1.addView(toggleWalkBtn);
        row1.addView(makeBtn("Poke Mesh", "#D97706", v -> {
            JSONObject b = new JSONObject();
            try { b.put("channel", 11); b.put("sweep", false); } catch (Throwable ignored) {}
            execPost("/mapper/poke", b);
        }));
        root.addView(row1);

        LinearLayout row2 = makeRow();
        row2.addView(makeBtn("ED Sweep", "#7C3AED", v -> {
            JSONObject b = new JSONObject();
            try { b.put("channel", 11); b.put("sweep", true); } catch (Throwable ignored) {}
            execPost("/mapper/poke", b);
        }));
        row2.addView(makeBtn("Floor " + currentFloor + " (+)", "#334155", v -> {
            Button btn = (Button) v;
            currentFloor = currentFloor >= 3 ? 1 : currentFloor + 1;
            btn.setText("Floor " + currentFloor + " (+)");
            JSONObject b = new JSONObject();
            try { b.put("floor", currentFloor); } catch (Throwable ignored) {}
            execPost("/mapper/anchor", b);
        }));
        row2.addView(makeBtn("Back", "#475569", v -> finish()));
        root.addView(row2);

        LinearLayout row3 = makeRow();
        row3.addView(makeBtn("Snap Wall", "#0284C7", v -> snapTag("wall")));
        row3.addView(makeBtn("Snap Corner", "#0284C7", v -> snapTag("corner")));
        row3.addView(makeBtn("Snap Door", "#0284C7", v -> snapTag("door")));
        row3.addView(makeBtn("Snap Device", "#0284C7", v -> snapTag("device")));
        root.addView(row3);

        setContentView(root);
    }

    private LinearLayout makeRow() {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(6);
        row.setLayoutParams(lp);
        return row;
    }

    private Button makeBtn(String label, String hexBg, android.view.View.OnClickListener listener) {
        Button b = new Button(this);
        b.setText(label);
        b.setTextColor(Color.WHITE);
        b.setBackgroundColor(Color.parseColor(hexBg));
        b.setTextSize(12f);
        b.setOnClickListener(listener);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        lp.leftMargin = dp(3);
        lp.rightMargin = dp(3);
        b.setLayoutParams(lp);
        return b;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private void ensurePermissions() {
        List<String> needed = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.CAMERA);
        }
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.ACCESS_FINE_LOCATION);
        }
        if (!needed.isEmpty()) {
            requestPermissions(needed.toArray(new String[0]), 201);
        }
    }

    private void toggleWalk() {
        if (!walking) {
            JSONObject b = new JSONObject();
            try {
                b.put("floor", currentFloor);
                b.put("homeHubUrl", "http://127.0.0.1:3100/home-hub");
                b.put("intervalMs", 1000);
            } catch (Throwable ignored) {}
            execPost("/mapper/start", b);
            walking = true;
            toggleWalkBtn.setText("Stop Walk");
            toggleWalkBtn.setBackgroundColor(Color.parseColor("#DC2626"));
        } else {
            execPost("/mapper/stop", new JSONObject());
            walking = false;
            toggleWalkBtn.setText("Start Walk");
            toggleWalkBtn.setBackgroundColor(Color.parseColor("#059669"));
        }
    }

    private void snapTag(String tag) {
        JSONObject b = new JSONObject();
        try { b.put("tag", tag); } catch (Throwable ignored) {}
        execPost("/camera/capture", b);
    }

    private void execPost(String path, JSONObject body) {
        exec.execute(() -> {
            callBridge("POST", path, body);
            refreshHud();
        });
    }

    private JSONObject callBridge(String method, String path, JSONObject body) {
        HttpURLConnection conn = null;
        try {
            URL u = new URL("http://127.0.0.1:" + config.getBridgePort() + path);
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod(method);
            conn.setRequestProperty("X-Cluster-Token", config.getClusterToken());
            conn.setConnectTimeout(1500);
            conn.setReadTimeout(3000);
            if ("POST".equals(method) && body != null) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body.toString().getBytes(StandardCharsets.UTF_8));
                }
            }
            InputStream is = conn.getResponseCode() < 400 ? conn.getInputStream() : conn.getErrorStream();
            if (is == null) return null;
            return new JSONObject(new String(BridgeConfig.readAllBytesCompat(is), StandardCharsets.UTF_8));
        } catch (Throwable ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void refreshHud() {
        exec.execute(() -> {
            JSONObject radio = callBridge("GET", "/radio/status", null);
            JSONObject pose = callBridge("GET", "/sensors/pose", null);
            JSONObject mapStat = callBridge("GET", "/mapper/status", null);

            StringBuilder sb = new StringBuilder();
            if (radio != null) {
                boolean conn = radio.optBoolean("connected", false);
                sb.append("USB Radio: ").append(conn ? radio.optString("firmware", "connected") : "DISCONNECTED")
                  .append(" | Ch ").append(radio.optInt("channel", 11))
                  .append(" | ").append(radio.optDouble("pktPerSec", 0)).append(" pkt/s")
                  .append(" (RX ").append(radio.optLong("totalRxFrames", 0)).append(")\n");
                String err = radio.optString("lastError", "");
                if (!conn && !err.isEmpty()) sb.append("USB Note: ").append(err).append("\n");
            }
            if (pose != null) {
                JSONObject po = pose.optJSONObject("pose");
                JSONObject pdr = pose.optJSONObject("pdr");
                if (po != null && pdr != null) {
                    sb.append("Pose: Hdg ").append(po.optDouble("headingDeg", 0))
                      .append(" deg | Pitch ").append(po.optDouble("pitchDeg", 0))
                      .append(" | Baro ").append(po.optDouble("pressureHpa", 0)).append(" hPa")
                      .append(" (dZ ").append(po.optDouble("altitudeDeltaFt", 0)).append(" ft)\n");
                    sb.append("PDR:  F").append(pdr.optInt("floor", 1))
                      .append(" (").append(pdr.optDouble("x", 0)).append(", ").append(pdr.optDouble("y", 0))
                      .append(") steps=").append(pdr.optInt("walkSteps", 0)).append("\n");
                }
            }
            if (mapStat != null) {
                walking = mapStat.optBoolean("active", false);
                sb.append("Walk: ").append(walking ? "RECORDING" : "idle")
                  .append(" | pkts=").append(mapStat.optInt("packetsSent", 0))
                  .append(" | frames=").append(mapStat.optInt("keyframesSent", 0));
            }

            StringBuilder nb = new StringBuilder("Nearby 802.15.4 Nodes:\n");
            if (radio != null && radio.has("nodes")) {
                JSONArray arr = radio.optJSONArray("nodes");
                int limit = arr != null ? Math.min(arr.length(), 6) : 0;
                for (int i = 0; i < limit; i++) {
                    JSONObject n = arr.optJSONObject(i);
                    if (n == null) continue;
                    nb.append(String.format(" %-14s RSSI %4d dBm  LQI %3d  cnt %d\n",
                            n.optString("key", "?"),
                            n.optInt("lastRssi", -99),
                            n.optInt("lastLqi", 0),
                            n.optInt("count", 0)));
                }
                if (limit == 0) nb.append(" (none heard yet — tap Connect USB & Poke Mesh)");
            }

            handler.post(() -> {
                hudView.setText(sb.toString());
                nodesView.setText(nb.toString());
                toggleWalkBtn.setText(walking ? "Stop Walk" : "Start Walk");
                toggleWalkBtn.setBackgroundColor(Color.parseColor(walking ? "#DC2626" : "#059669"));
            });
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        handler.post(pollTask);
    }

    @Override
    protected void onPause() {
        handler.removeCallbacks(pollTask);
        super.onPause();
    }

    @Override
    public void onSurfaceTextureAvailable(SurfaceTexture surface, int width, int height) {
        MapperCameraCapture cam = ClusterBridgeService.getCameraCaptureInstance();
        if (cam != null) {
            cam.setPreviewSurface(new Surface(surface));
        }
    }

    @Override
    public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int width, int height) {}

    @Override
    public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) {
        MapperCameraCapture cam = ClusterBridgeService.getCameraCaptureInstance();
        if (cam != null) {
            cam.setPreviewSurface(null);
        }
        return true;
    }

    @Override
    public void onSurfaceTextureUpdated(SurfaceTexture surface) {}
}
