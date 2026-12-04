package com.cluster.bridge;

import android.Manifest;
import android.app.Activity;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONObject;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;

public class MainActivity extends Activity {
    private TextView statusView;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private BridgeConfig config;

    private static class RefreshRunnable implements Runnable {
        private final MainActivity activity;

        RefreshRunnable(MainActivity activity) {
            this.activity = activity;
        }

        @Override
        public void run() {
            activity.refreshStatus();
            activity.handler.postDelayed(this, 3000);
        }
    }

    private final Runnable refreshTask = new RefreshRunnable(this);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        config = new BridgeConfig(this);
        requestMissingPermissions();

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.parseColor("#090E1A"));

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (18 * getResources().getDisplayMetrics().density);
        root.setPadding(pad, pad * 2, pad, pad);

        TextView title = new TextView(this);
        title.setText("ClusterBridge Node HUD");
        title.setTextColor(Color.parseColor("#E6ECFF"));
        title.setTextSize(22f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(title);

        statusView = new TextView(this);
        statusView.setTextColor(Color.parseColor("#A5B4D4"));
        statusView.setTextSize(13.5f);
        statusView.setTypeface(Typeface.MONOSPACE);
        statusView.setPadding(0, pad, 0, pad);
        root.addView(statusView);

        root.addView(makeBtn("Open RF-BIM Field Mapper", v -> startActivity(new Intent(this, FieldMapperActivity.class))));
        root.addView(makeBtn("Start / Refresh Bridge Service", v -> startBridge()));
        root.addView(makeBtn("Connect Tailscale VPN", v -> {
            Intent i = new Intent("com.tailscale.ipn.CONNECT_VPN");
            i.setComponent(new ComponentName("com.tailscale.ipn", "com.tailscale.ipn.IPNReceiver"));
            sendBroadcast(i);
            refreshStatus();
        }));
        root.addView(makeBtn("Open Android VPN Settings", v -> startActivity(new Intent(Settings.ACTION_VPN_SETTINGS))));
        root.addView(makeBtn("Open Accessibility Settings", v -> startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))));
        root.addView(makeBtn("Allow Unknown Apps (OTA Updates)", v -> startActivity(
                new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName()))
        )));
        root.addView(makeBtn("App Info (Battery / Autostart)", v -> startActivity(
                new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()))
        )));

        scroll.addView(root);
        setContentView(scroll);

        startBridge();
    }

    private Button makeBtn(String label, android.view.View.OnClickListener listener) {
        Button b = new Button(this);
        b.setText(label);
        b.setOnClickListener(listener);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
        );
        lp.bottomMargin = 16;
        b.setLayoutParams(lp);
        return b;
    }

    private void startBridge() {
        Intent svc = new Intent(this, ClusterBridgeService.class);
        if (Build.VERSION.SDK_INT >= 26) {
            startForegroundService(svc);
        } else {
            startService(svc);
        }
    }

    private void requestMissingPermissions() {
        List<String> needed = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= 31) {
            for (String p : new String[]{
                    Manifest.permission.BLUETOOTH_CONNECT,
                    Manifest.permission.BLUETOOTH_SCAN,
                    Manifest.permission.BLUETOOTH_ADVERTISE
            }) {
                if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) needed.add(p);
            }
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (Build.VERSION.SDK_INT < 31 && checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.ACCESS_FINE_LOCATION);
        }
        if (!needed.isEmpty()) {
            requestPermissions(needed.toArray(new String[0]), 100);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        startBridge();
        refreshStatus();
    }

    @Override
    protected void onResume() {
        super.onResume();
        handler.post(refreshTask);
    }

    @Override
    protected void onPause() {
        handler.removeCallbacks(refreshTask);
        super.onPause();
    }

    private void refreshStatus() {
        Executors.newSingleThreadExecutor().execute(() -> {
            config.reload();
            String[] ips = JsonUtil.detectIps();
            DevicePolicyManager dpm = (DevicePolicyManager) getSystemService(DEVICE_POLICY_SERVICE);
            boolean isDo = dpm != null && dpm.isDeviceOwnerApp(getPackageName());
            String agentStatus = "unreachable";
            String bridgePeers = "0";

            try {
                URL u = new URL("http://127.0.0.1:" + config.getAgentPort() + "/health");
                HttpURLConnection c = (HttpURLConnection) u.openConnection();
                c.setConnectTimeout(1000);
                c.setReadTimeout(1000);
                if (c.getResponseCode() == 200) agentStatus = "online (:" + config.getAgentPort() + ")";
                c.disconnect();
            } catch (Throwable ignored) {}

            if (config.hasToken()) {
                try {
                    URL u = new URL("http://127.0.0.1:" + config.getBridgePort() + "/bt/peers");
                    HttpURLConnection c = (HttpURLConnection) u.openConnection();
                    c.setRequestProperty("X-Cluster-Token", config.getClusterToken());
                    c.setConnectTimeout(1000);
                    c.setReadTimeout(1000);
                    if (c.getResponseCode() == 200) {
                        InputStream is = c.getInputStream();
                        JSONObject j = new JSONObject(new String(BridgeConfig.readAllBytesCompat(is), StandardCharsets.UTF_8));
                        bridgePeers = String.valueOf(j.getJSONArray("peers").length());
                    }
                    c.disconnect();
                } catch (Throwable ignored) {}
            }

            String selfPkg = getPackageName();
            boolean canReq = Build.VERSION.SDK_INT < 26 || getPackageManager().canRequestPackageInstalls();
            String installerPkg = null;
            try {
                if (Build.VERSION.SDK_INT >= 30) {
                    installerPkg = getPackageManager().getInstallSourceInfo(selfPkg).getInstallingPackageName();
                } else {
                    installerPkg = getLegacyInstallerPkg(selfPkg);
                }
            } catch (Throwable ignored) {}
            String otaLine;
            if (isDo || (canReq && selfPkg.equals(installerPkg))) {
                otaLine = "SILENT READY (" + (isDo ? "Device Owner" : "self-installer") + ")";
            } else if (canReq) {
                otaLine = "1-tap (installer=" + (installerPkg != null ? installerPkg : "unknown") + ")";
            } else {
                otaLine = "needs Unknown Apps toggle";
            }

            String text = "Node ID:       " + config.getNodeId() + "\n"
                    + "Bridge:        v" + config.getVersionName() + " (" + (ClusterBridgeService.isRunning() ? "RUNNING :" + config.getBridgePort() : "STOPPED") + ")\n"
                    + "Termux Agent:  " + agentStatus + "\n"
                    + "Tailscale IP:  " + (ips[1] != null ? ips[1] : "disconnected") + "\n"
                    + "LAN Wi-Fi IP:  " + (ips[0] != null ? ips[0] : "unavailable") + "\n"
                    + "BT Mesh Peers: " + bridgePeers + "\n"
                    + "OTA Updates:   " + otaLine + "\n"
                    + "Device Owner:  " + (isDo ? "YES" : "no") + "\n"
                    + "Accessibility: " + (ClusterAccessibilityService.isConnected() ? "ENABLED" : "disabled") + "\n"
                    + "Token Loaded:  " + (config.hasToken() ? "yes" : "no (waiting for provision)");

            handler.post(() -> statusView.setText(text));
        });
    }

    @SuppressWarnings("deprecation")
    private String getLegacyInstallerPkg(String pkg) {
        return getPackageManager().getInstallerPackageName(pkg);
    }
}
