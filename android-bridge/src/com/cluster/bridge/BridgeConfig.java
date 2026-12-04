package com.cluster.bridge;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

public class BridgeConfig {
    public static final String VERSION = "1.1.5";
    public static final int VERSION_CODE = 8;

    private final File configFile;
    private final String versionName;
    private final int versionCode;
    private String nodeId;
    private String clusterToken;
    private int bridgePort = 8765;
    private int agentPort = 8080;
    private boolean btEnabled = true;

    public BridgeConfig(Context context) {
        this.configFile = new File(context.getFilesDir(), "config.json");
        this.nodeId = defaultNodeId();
        this.clusterToken = "";
        String resolvedVersion = VERSION;
        int resolvedCode = VERSION_CODE;
        try {
            PackageManager pm = context.getPackageManager();
            if (pm != null) {
                PackageInfo pi = pm.getPackageInfo(context.getPackageName(), 0);
                if (pi != null) {
                    if (pi.versionName != null && !pi.versionName.isEmpty()) {
                        resolvedVersion = pi.versionName;
                    }
                    if (Build.VERSION.SDK_INT >= 28) {
                        resolvedCode = (int) pi.getLongVersionCode();
                    } else {
                        resolvedCode = pi.versionCode;
                    }
                }
            }
        } catch (Exception ignored) {
        }
        this.versionName = resolvedVersion;
        this.versionCode = resolvedCode;
        reload();
    }

    private static String defaultNodeId() {
        String model = Build.MODEL != null ? Build.MODEL : "android-node";
        return model.replaceAll("[^a-zA-Z0-9._-]+", "-").replaceAll("^-+|-+$", "");
    }

    public static byte[] readAllBytesCompat(InputStream is) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = is.read(buf)) != -1) {
            baos.write(buf, 0, n);
        }
        return baos.toByteArray();
    }

    public synchronized void reload() {
        if (!configFile.exists()) return;
        try (FileInputStream fis = new FileInputStream(configFile)) {
            byte[] data = readAllBytesCompat(fis);
            JSONObject obj = new JSONObject(new String(data, StandardCharsets.UTF_8));
            if (obj.has("nodeId") && !obj.optString("nodeId", "").isEmpty()) {
                this.nodeId = obj.getString("nodeId").trim();
            }
            if (obj.has("clusterToken")) {
                this.clusterToken = obj.optString("clusterToken", "").trim();
            }
            if (obj.has("bridgePort")) {
                int p = obj.optInt("bridgePort", 8765);
                if (p > 0 && p < 65536) this.bridgePort = p;
            }
            if (obj.has("agentPort")) {
                int p = obj.optInt("agentPort", 8080);
                if (p > 0 && p < 65536) this.agentPort = p;
            }
            if (obj.has("btEnabled")) {
                this.btEnabled = obj.optBoolean("btEnabled", true);
            }
        } catch (Exception ignored) {
        }
    }

    public synchronized void save() throws Exception {
        JSONObject obj = new JSONObject();
        obj.put("nodeId", nodeId);
        obj.put("clusterToken", clusterToken);
        obj.put("bridgePort", bridgePort);
        obj.put("agentPort", agentPort);
        obj.put("btEnabled", btEnabled);
        File parent = configFile.getParentFile();
        if (parent != null && !parent.exists()) parent.mkdirs();
        try (FileOutputStream fos = new FileOutputStream(configFile)) {
            fos.write((obj.toString(2) + "\n").getBytes(StandardCharsets.UTF_8));
        }
    }

    public synchronized void updateFromJson(JSONObject obj) throws Exception {
        if (obj.has("nodeId") && !obj.optString("nodeId", "").isEmpty()) {
            this.nodeId = obj.getString("nodeId").trim();
        }
        if (obj.has("agentPort")) {
            int p = obj.optInt("agentPort", agentPort);
            if (p > 0 && p < 65536) this.agentPort = p;
        }
        if (obj.has("btEnabled")) {
            this.btEnabled = obj.optBoolean("btEnabled", btEnabled);
        }
        save();
    }

    public String getVersionName() { return versionName; }
    public int getVersionCode() { return versionCode; }
    public synchronized String getNodeId() { return nodeId; }
    public synchronized String getClusterToken() { return clusterToken; }
    public synchronized int getBridgePort() { return bridgePort; }
    public synchronized int getAgentPort() { return agentPort; }
    public synchronized boolean isBtEnabled() { return btEnabled; }
    public synchronized boolean hasToken() { return clusterToken != null && !clusterToken.isEmpty(); }

    public synchronized boolean isAuthorized(String candidate) {
        if (clusterToken == null || clusterToken.isEmpty() || candidate == null || candidate.isEmpty()) {
            return false;
        }
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] a = md.digest(clusterToken.getBytes(StandardCharsets.UTF_8));
            md.reset();
            byte[] b = md.digest(candidate.trim().getBytes(StandardCharsets.UTF_8));
            return MessageDigest.isEqual(a, b);
        } catch (Exception e) {
            return false;
        }
    }
}
