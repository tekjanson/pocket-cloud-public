package com.cluster.bridge;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothServerSocket;
import android.bluetooth.BluetoothSocket;
import android.bluetooth.le.AdvertiseCallback;
import android.bluetooth.le.AdvertiseData;
import android.bluetooth.le.AdvertiseSettings;
import android.bluetooth.le.BluetoothLeAdvertiser;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanRecord;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.ParcelUuid;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class BluetoothMeshManager {
    public static final UUID MESH_UUID = UUID.fromString("a7c4b001-6e8a-4d2c-9f1b-0000c1057e01");
    public static final ParcelUuid SERVICE_PARCEL_UUID = new ParcelUuid(MESH_UUID);
    public static final int MFG_ID = 0xC105;

    private final Context context;
    private final BridgeConfig config;
    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Map<String, PeerInfo> peers = new ConcurrentHashMap<>();
    private final Deque<JSONObject> inbox = new ArrayDeque<>();

    private volatile boolean running = false;
    private volatile int l2capPsm = 0;
    private volatile String lastError = null;
    private volatile boolean advertising = false;
    private volatile boolean scanning = false;

    private BluetoothAdapter adapter;
    private BluetoothLeAdvertiser advertiser;
    private BluetoothLeScanner scanner;
    private BluetoothServerSocket l2capServer;
    private BluetoothServerSocket rfcommServer;

    public static class PeerInfo {
        public String address;
        public String name;
        public String nodeId;
        public String tailscaleIp;
        public String lanIp;
        public int l2capPsm;
        public int rssi;
        public boolean wifiUp;
        public boolean tailscaleUp;
        public long lastSeenMs;
        public BluetoothDevice device;

        public JSONObject toJson() throws Exception {
            JSONObject o = new JSONObject();
            o.put("address", address);
            o.put("name", name != null ? name : "");
            o.put("nodeId", nodeId != null ? nodeId : "");
            o.put("tailscaleIp", tailscaleIp != null ? tailscaleIp : "");
            o.put("lanIp", lanIp != null ? lanIp : "");
            o.put("l2capPsm", l2capPsm);
            o.put("rssi", rssi);
            o.put("wifiUp", wifiUp);
            o.put("tailscaleUp", tailscaleUp);
            o.put("lastSeenMs", lastSeenMs);
            o.put("ageSec", Math.max(0, (System.currentTimeMillis() - lastSeenMs) / 1000));
            return o;
        }
    }

    public BluetoothMeshManager(Context context, BridgeConfig config) {
        this.context = context.getApplicationContext();
        this.config = config;
        BluetoothManager bm = (BluetoothManager) this.context.getSystemService(Context.BLUETOOTH_SERVICE);
        if (bm != null) {
            this.adapter = bm.getAdapter();
        }
    }

    private boolean hasPerm(String perm) {
        return context.checkSelfPermission(perm) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean canConnect() {
        if (Build.VERSION.SDK_INT >= 31) return hasPerm(Manifest.permission.BLUETOOTH_CONNECT);
        return hasPerm(Manifest.permission.BLUETOOTH);
    }

    private boolean canScan() {
        if (Build.VERSION.SDK_INT >= 31) return hasPerm(Manifest.permission.BLUETOOTH_SCAN);
        return hasPerm(Manifest.permission.BLUETOOTH) && hasPerm(Manifest.permission.ACCESS_FINE_LOCATION);
    }

    private boolean canAdvertise() {
        if (Build.VERSION.SDK_INT >= 31) return hasPerm(Manifest.permission.BLUETOOTH_ADVERTISE);
        return hasPerm(Manifest.permission.BLUETOOTH_ADMIN);
    }

    public synchronized void start() {
        if (running) return;
        if (!config.isBtEnabled()) {
            lastError = "Bluetooth mesh disabled in config";
            return;
        }
        if (adapter == null) {
            lastError = "No Bluetooth adapter on device";
            return;
        }
        if (!adapter.isEnabled()) {
            lastError = "Bluetooth adapter is OFF";
            return;
        }
        running = true;
        lastError = null;
        startServers();
        startAdvertising();
        startScanning();
    }

    public synchronized void stop() {
        running = false;
        stopAdvertising();
        stopScanning();
        closeQuiet(l2capServer);
        closeQuiet(rfcommServer);
        l2capServer = null;
        rfcommServer = null;
        l2capPsm = 0;
    }

    public synchronized void kickScan() {
        if (adapter == null || !adapter.isEnabled()) {
            lastError = "Bluetooth adapter unavailable or OFF";
            return;
        }
        if (!running) {
            start();
            return;
        }
        if (l2capServer == null && canConnect()) {
            lastError = null;
            startServers();
        }
        stopAdvertising();
        stopScanning();
        startAdvertising();
        startScanning();
    }

    private void startServers() {
        if (!canConnect()) {
            lastError = "Missing BLUETOOTH_CONNECT permission";
            return;
        }
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                l2capServer = adapter.listenUsingInsecureL2capChannel();
                l2capPsm = l2capServer.getPsm();
                executor.execute(() -> acceptLoop(l2capServer, "L2CAP"));
            } catch (Throwable t) {
                lastError = "L2CAP listen error: " + t.getMessage();
            }
        }
        try {
            rfcommServer = adapter.listenUsingInsecureRfcommWithServiceRecord("ClusterMesh", MESH_UUID);
            executor.execute(() -> acceptLoop(rfcommServer, "RFCOMM"));
        } catch (Throwable t) {
            if (lastError == null) lastError = "RFCOMM listen error: " + t.getMessage();
        }
    }

    private void acceptLoop(BluetoothServerSocket srv, String kind) {
        while (running && srv != null) {
            try {
                BluetoothSocket sock = srv.accept();
                if (sock != null) {
                    executor.execute(() -> handleIncomingSocket(sock));
                }
            } catch (Throwable t) {
                if (running) {
                    lastError = kind + " accept ended: " + t.getMessage();
                }
                break;
            }
        }
    }

    private void handleIncomingSocket(BluetoothSocket sock) {
        try (BluetoothSocket s = sock) {
            if (!config.hasToken()) return;
            byte[] key = CryptoUtil.deriveBtKey(config.getClusterToken());
            DataInputStream dis = new DataInputStream(s.getInputStream());
            DataOutputStream dos = new DataOutputStream(s.getOutputStream());
            String reqJson = readEncryptedFrame(dis, key);
            JSONObject req = new JSONObject(reqJson);
            String type = req.optString("type", "ping");

            JSONObject resp = new JSONObject();
            String[] ips = JsonUtil.detectIps();

            if ("ping".equals(type)) {
                resp.put("ok", true);
                resp.put("nodeId", config.getNodeId());
                resp.put("lanIp", ips[0] != null ? ips[0] : "");
                resp.put("tailscaleIp", ips[1] != null ? ips[1] : "");
                resp.put("ts", System.currentTimeMillis());
            } else if ("message".equals(type)) {
                JSONObject item = new JSONObject();
                item.put("fromNodeId", req.optString("fromNodeId", "unknown"));
                item.put("fromAddress", s.getRemoteDevice() != null ? s.getRemoteDevice().getAddress() : "");
                item.put("text", req.optString("text", ""));
                if (req.has("data")) item.put("data", req.get("data"));
                item.put("receivedAt", System.currentTimeMillis());
                addInboxItem(item);
                resp.put("ok", true);
                resp.put("nodeId", config.getNodeId());
                resp.put("receivedAt", item.getLong("receivedAt"));
            } else if ("relay".equals(type)) {
                resp = executeLocalRelay(req);
            } else {
                resp = JsonUtil.error("Unknown BT envelope type: " + type);
            }

            writeEncryptedFrame(dos, key, resp.toString());
            // Allow BLE L2CAP TX buffers to flush before tearing down the socket
            try {
                Thread.sleep(350);
            } catch (InterruptedException ignored) {}
        } catch (Throwable ignored) {
        }
    }

    private JSONObject executeLocalRelay(JSONObject req) {
        HttpURLConnection conn = null;
        try {
            String method = req.optString("method", "GET").toUpperCase();
            String path = req.optString("path", "/api/status");
            if (!path.startsWith("/")) path = "/" + path;
            URL url = new URL("http://127.0.0.1:" + config.getAgentPort() + path);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod(method);
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(20000);
            conn.setRequestProperty("X-Cluster-Token", config.getClusterToken());
            String contentType = req.optString("contentType", "application/json");

            if (!"GET".equals(method) && !"HEAD".equals(method) && req.has("body")) {
                Object bodyObj = req.get("body");
                String bodyStr = (bodyObj instanceof JSONObject || bodyObj instanceof JSONArray)
                        ? bodyObj.toString()
                        : String.valueOf(bodyObj);
                byte[] bytes = bodyStr.getBytes(StandardCharsets.UTF_8);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", contentType);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(bytes);
                }
            }

            int code = conn.getResponseCode();
            InputStream is = (code >= 400) ? conn.getErrorStream() : conn.getInputStream();
            String respBody = "";
            if (is != null) {
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = is.read(buf)) != -1) {
                    baos.write(buf, 0, n);
                    if (baos.size() > 2 * 1024 * 1024) break;
                }
                respBody = baos.toString(StandardCharsets.UTF_8.name());
            }

            JSONObject out = new JSONObject();
            out.put("ok", code >= 200 && code < 400);
            out.put("statusCode", code);
            out.put("contentType", conn.getContentType() != null ? conn.getContentType() : "application/json");
            out.put("body", respBody);
            out.put("relayedBy", config.getNodeId());
            return out;
        } catch (Throwable t) {
            return JsonUtil.error("Local relay failed: " + t.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void addInboxItem(JSONObject item) {
        synchronized (inbox) {
            while (inbox.size() >= 50) inbox.removeFirst();
            inbox.addLast(item);
        }
    }

    private byte[] ipTo4Bytes(String ip) {
        byte[] out = new byte[4];
        if (ip == null || ip.isEmpty()) return out;
        try {
            InetAddress addr = InetAddress.getByName(ip);
            byte[] raw = addr.getAddress();
            if (raw.length == 4) return raw;
        } catch (Exception ignored) {}
        return out;
    }

    private String bytesToIp(byte[] buf, int offset) {
        int a = buf[offset] & 0xFF;
        int b = buf[offset + 1] & 0xFF;
        int c = buf[offset + 2] & 0xFF;
        int d = buf[offset + 3] & 0xFF;
        if (a == 0 && b == 0 && c == 0 && d == 0) return "";
        return a + "." + b + "." + c + "." + d;
    }

    private byte[] buildBeaconPayload() {
        String[] ips = JsonUtil.detectIps();
        byte[] tsBytes = ipTo4Bytes(ips[1]);
        byte[] lanBytes = ipTo4Bytes(ips[0]);
        byte[] idBytes = config.getNodeId().getBytes(StandardCharsets.UTF_8);
        int idLen = Math.min(idBytes.length, 15);
        byte[] payload = new byte[12 + idLen];
        payload[0] = 1; // version
        payload[1] = (byte) ((l2capPsm >> 8) & 0xFF);
        payload[2] = (byte) (l2capPsm & 0xFF);
        System.arraycopy(tsBytes, 0, payload, 3, 4);
        System.arraycopy(lanBytes, 0, payload, 7, 4);
        int flags = 0;
        if (ips[0] != null) flags |= 1;
        if (ips[1] != null) flags |= 2;
        payload[11] = (byte) flags;
        System.arraycopy(idBytes, 0, payload, 12, idLen);
        return payload;
    }

    private static class MeshAdvertiseCallback extends AdvertiseCallback {
        private final BluetoothMeshManager mgr;

        MeshAdvertiseCallback(BluetoothMeshManager mgr) {
            this.mgr = mgr;
        }

        @Override
        public void onStartSuccess(AdvertiseSettings settingsInEffect) {
            mgr.advertising = true;
        }

        @Override
        public void onStartFailure(int errorCode) {
            mgr.advertising = false;
            mgr.lastError = "BLE advertise failed code=" + errorCode;
        }
    }

    private final AdvertiseCallback advertiseCallback = new MeshAdvertiseCallback(this);

    private void startAdvertising() {
        if (!canAdvertise()) return;
        try {
            advertiser = adapter.getBluetoothLeAdvertiser();
            if (advertiser == null) return;
            AdvertiseSettings settings = new AdvertiseSettings.Builder()
                    .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_POWER)
                    .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
                    .setConnectable(true)
                    .build();
            AdvertiseData advData = new AdvertiseData.Builder()
                    .setIncludeDeviceName(false)
                    .addServiceUuid(SERVICE_PARCEL_UUID)
                    .build();
            AdvertiseData scanResp = new AdvertiseData.Builder()
                    .setIncludeDeviceName(false)
                    .addManufacturerData(MFG_ID, buildBeaconPayload())
                    .build();
            advertiser.startAdvertising(settings, advData, scanResp, advertiseCallback);
        } catch (Throwable t) {
            advertising = false;
            lastError = "BLE advertise exception: " + t.getMessage();
        }
    }

    private void stopAdvertising() {
        advertising = false;
        if (advertiser != null && canAdvertise()) {
            try {
                advertiser.stopAdvertising(advertiseCallback);
            } catch (Throwable ignored) {}
        }
    }

    private static class MeshScanCallback extends ScanCallback {
        private final BluetoothMeshManager mgr;

        MeshScanCallback(BluetoothMeshManager mgr) {
            this.mgr = mgr;
        }

        @Override
        public void onScanResult(int callbackType, ScanResult result) {
            mgr.handleScanResult(result);
        }

        @Override
        public void onBatchScanResults(List<ScanResult> results) {
            for (ScanResult r : results) mgr.handleScanResult(r);
        }

        @Override
        public void onScanFailed(int errorCode) {
            mgr.scanning = false;
            mgr.lastError = "BLE scan failed code=" + errorCode;
        }
    }

    private final ScanCallback scanCallback = new MeshScanCallback(this);

    private void handleScanResult(ScanResult result) {
        if (result == null || result.getDevice() == null) return;
        BluetoothDevice dev = result.getDevice();
        String addr = dev.getAddress();
        if (addr == null) return;

        PeerInfo info = peers.getOrDefault(addr, new PeerInfo());
        info.address = addr;
        info.device = dev;
        info.rssi = result.getRssi();
        info.lastSeenMs = System.currentTimeMillis();
        if (canConnect()) {
            try {
                String n = dev.getName();
                if (n != null && !n.isEmpty()) info.name = n;
            } catch (Throwable ignored) {}
        }

        ScanRecord rec = result.getScanRecord();
        if (rec != null) {
            byte[] mfg = rec.getManufacturerSpecificData(MFG_ID);
            if (mfg != null && mfg.length >= 12 && mfg[0] == 1) {
                info.l2capPsm = ((mfg[1] & 0xFF) << 8) | (mfg[2] & 0xFF);
                info.tailscaleIp = bytesToIp(mfg, 3);
                info.lanIp = bytesToIp(mfg, 7);
                int flags = mfg[11] & 0xFF;
                info.wifiUp = (flags & 1) != 0;
                info.tailscaleUp = (flags & 2) != 0;
                if (mfg.length > 12) {
                    info.nodeId = new String(mfg, 12, mfg.length - 12, StandardCharsets.UTF_8);
                }
            }
        }
        peers.put(addr, info);
    }

    private void startScanning() {
        if (!canScan()) return;
        try {
            scanner = adapter.getBluetoothLeScanner();
            if (scanner == null) return;
            ScanFilter filter = new ScanFilter.Builder().setServiceUuid(SERVICE_PARCEL_UUID).build();
            ScanSettings settings = new ScanSettings.Builder()
                    .setScanMode(ScanSettings.SCAN_MODE_BALANCED)
                    .build();
            scanner.startScan(Collections.singletonList(filter), settings, scanCallback);
            scanning = true;
        } catch (Throwable t) {
            scanning = false;
            lastError = "BLE scan exception: " + t.getMessage();
        }
    }

    private void stopScanning() {
        scanning = false;
        if (scanner != null && canScan()) {
            try {
                scanner.stopScan(scanCallback);
            } catch (Throwable ignored) {}
        }
    }

    private PeerInfo resolvePeer(String target) {
        if (target == null || target.isEmpty()) return null;
        String targetLc = target.toLowerCase();
        PeerInfo best = null;
        for (PeerInfo p : peers.values()) {
            boolean match = target.equalsIgnoreCase(p.address)
                    || (p.nodeId != null && (target.equalsIgnoreCase(p.nodeId)
                    || (p.nodeId.length() >= 14 && targetLc.startsWith(p.nodeId.toLowerCase()))))
                    || (p.tailscaleIp != null && !p.tailscaleIp.isEmpty() && target.equals(p.tailscaleIp))
                    || (p.lanIp != null && !p.lanIp.isEmpty() && target.equals(p.lanIp));
            if (match && (best == null || p.lastSeenMs > best.lastSeenMs)) {
                best = p;
            }
        }
        return best;
    }

    public JSONObject sendToPeer(String target, JSONObject envelope) {
        if (adapter == null || !adapter.isEnabled()) {
            return JsonUtil.error("Bluetooth adapter disabled");
        }
        if (!canConnect()) {
            return JsonUtil.error("Missing BLUETOOTH_CONNECT permission");
        }
        if (!config.hasToken()) {
            return JsonUtil.error("Cluster token missing");
        }

        PeerInfo peer = resolvePeer(target);
        BluetoothDevice dev = peer != null ? peer.device : null;
        int psm = peer != null ? peer.l2capPsm : 0;
        if (dev == null && target.matches("^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$")) {
            dev = adapter.getRemoteDevice(target.toUpperCase());
        }
        if (dev == null) {
            return JsonUtil.error("Peer not discovered over Bluetooth: " + target);
        }

        try {
            envelope.put("fromNodeId", config.getNodeId());
            byte[] key = CryptoUtil.deriveBtKey(config.getClusterToken());

            BluetoothSocket sock = null;
            Throwable lastEx = null;

            if (psm > 0 && Build.VERSION.SDK_INT >= 29) {
                try {
                    sock = dev.createInsecureL2capChannel(psm);
                    sock.connect();
                } catch (Throwable t) {
                    closeQuiet(sock);
                    sock = null;
                    lastEx = t;
                }
            }
            if (sock == null) {
                try {
                    sock = dev.createInsecureRfcommSocketToServiceRecord(MESH_UUID);
                    sock.connect();
                } catch (Throwable t) {
                    closeQuiet(sock);
                    sock = null;
                    if (lastEx == null) lastEx = t;
                }
            }
            if (sock == null) {
                return JsonUtil.error("BT connect failed: " + (lastEx != null ? lastEx.getMessage() : "unknown"));
            }

            try (BluetoothSocket connected = sock) {
                DataOutputStream dos = new DataOutputStream(connected.getOutputStream());
                DataInputStream dis = new DataInputStream(connected.getInputStream());
                writeEncryptedFrame(dos, key, envelope.toString());
                String respStr = readEncryptedFrame(dis, key);
                return new JSONObject(respStr);
            }
        } catch (Throwable t) {
            String msg = t.getClass().getSimpleName() + (t.getMessage() != null ? ": " + t.getMessage() : "");
            return JsonUtil.error("BT exchange error: " + msg);
        }
    }

    private static void writeEncryptedFrame(DataOutputStream dos, byte[] key, String json) throws Exception {
        byte[] cipher = CryptoUtil.encrypt(key, json.getBytes(StandardCharsets.UTF_8));
        dos.writeInt(cipher.length);
        dos.write(cipher);
        dos.flush();
    }

    private static String readEncryptedFrame(DataInputStream dis, byte[] key) throws Exception {
        int len = dis.readInt();
        if (len <= 0 || len > 4 * 1024 * 1024) {
            throw new IllegalStateException("Invalid BT frame length: " + len);
        }
        byte[] cipher = new byte[len];
        dis.readFully(cipher);
        byte[] plain = CryptoUtil.decrypt(key, cipher);
        return new String(plain, StandardCharsets.UTF_8);
    }

    public JSONObject getStatusJson() throws Exception {
        JSONObject o = new JSONObject();
        o.put("supported", adapter != null);
        o.put("enabled", adapter != null && adapter.isEnabled());
        o.put("running", running);
        o.put("advertising", advertising);
        o.put("scanning", scanning);
        o.put("l2capPsm", l2capPsm);
        o.put("peerCount", peers.size());
        if (lastError != null) o.put("lastError", lastError);
        return o;
    }

    public JSONArray getPeersJson() throws Exception {
        long cutoff = System.currentTimeMillis() - 300_000L;
        peers.entrySet().removeIf(e -> e.getValue().lastSeenMs < cutoff);
        JSONArray arr = new JSONArray();
        List<PeerInfo> list = new ArrayList<>(peers.values());
        for (PeerInfo p : list) {
            arr.put(p.toJson());
        }
        return arr;
    }

    public JSONArray getInboxJson() {
        JSONArray arr = new JSONArray();
        synchronized (inbox) {
            for (JSONObject o : inbox) arr.put(o);
        }
        return arr;
    }

    private static void closeQuiet(java.io.Closeable c) {
        if (c != null) {
            try {
                c.close();
            } catch (Throwable ignored) {}
        }
    }
}
