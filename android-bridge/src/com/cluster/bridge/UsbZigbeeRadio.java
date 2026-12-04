package com.cluster.bridge;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.os.Build;
import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class UsbZigbeeRadio {
    private static final String ACTION_USB_PERMISSION = "com.cluster.bridge.USB_RADIO_PERMISSION";
    private static final int MAX_RECENT_FRAMES = 250;
    private static final int BAUD_RATE = 115200;

    private static final Pattern LEGACY_RX_PATTERN = Pattern.compile("RSSI[:=]\\s*(-?\\d+).*?LQI[:=]\\s*(\\d+)", Pattern.CASE_INSENSITIVE);

    public static final class NodeStats {
        public String key;
        public String pan;
        public String src;
        public String srcIeee;
        public int channel;
        public int lastRssi;
        public double ewmaRssi;
        public int minRssi;
        public int maxRssi;
        public int lastLqi;
        public int count;
        public int beaconCount;
        public long lastSeenMs;
    }

    private final Context context;
    private final UsbManager usbManager;
    private final Object lock = new Object();

    private UsbDevice activeDevice;
    private UsbDeviceConnection connection;
    private UsbInterface controlIface;
    private UsbInterface dataIface;
    private UsbEndpoint epIn;
    private UsbEndpoint epOut;
    private Thread readerThread;
    private volatile boolean connected = false;
    private volatile boolean running = false;

    private String firmwareName = "";
    private String firmwareVersion = "";
    private String board = "";
    private String eui64 = "";
    private int activeChannel = 11;
    private int txPowerDbm = 14;
    private String lastError = "";
    private long connectedSinceMs = 0L;
    private long totalLines = 0L;
    private long totalRxFrames = 0L;
    private final Deque<Long> rateWindowMs = new ArrayDeque<>();
    private final Deque<JSONObject> recentFrames = new ArrayDeque<>();
    private final Map<String, NodeStats> nodeStatsMap = new LinkedHashMap<>();
    private final Map<Integer, Integer> edSpectrumDbm = new LinkedHashMap<>();
    private long edUpdatedMs = 0L;
    private String pendingPostConnectCmd = null;
    private boolean receiverRegistered = false;

    private static class RadioUsbReceiver extends BroadcastReceiver {
        private final UsbZigbeeRadio radio;

        RadioUsbReceiver(UsbZigbeeRadio radio) {
            this.radio = radio;
        }

        @Override
        public void onReceive(Context ctx, Intent intent) {
            String action = intent != null ? intent.getAction() : "";
            if (ACTION_USB_PERMISSION.equals(action)) {
                UsbDevice dev = getDeviceExtra(intent);
                boolean granted = intent != null && intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false);
                if (granted && dev != null) {
                    radio.openDevice(dev);
                } else {
                    synchronized (radio.lock) {
                        radio.lastError = "USB permission denied by user";
                    }
                }
            } else if (UsbManager.ACTION_USB_DEVICE_DETACHED.equals(action)) {
                UsbDevice dev = getDeviceExtra(intent);
                if (dev != null && radio.activeDevice != null && dev.getDeviceId() == radio.activeDevice.getDeviceId()) {
                    radio.disconnect();
                }
            }
        }
    }

    private final BroadcastReceiver usbReceiver = new RadioUsbReceiver(this);

    public UsbZigbeeRadio(Context context) {
        this.context = context.getApplicationContext();
        this.usbManager = (UsbManager) this.context.getSystemService(Context.USB_SERVICE);
        registerReceivers();
    }

    @SuppressWarnings("deprecation")
    private static UsbDevice getDeviceExtra(Intent intent) {
        if (intent == null) return null;
        if (Build.VERSION.SDK_INT >= 33) {
            return intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice.class);
        }
        return intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
    }

    private void registerReceivers() {
        if (receiverRegistered) return;
        try {
            IntentFilter filter = new IntentFilter();
            filter.addAction(ACTION_USB_PERMISSION);
            filter.addAction(UsbManager.ACTION_USB_DEVICE_DETACHED);
            if (Build.VERSION.SDK_INT >= 33) {
                context.registerReceiver(usbReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                context.registerReceiver(usbReceiver, filter);
            }
            receiverRegistered = true;
        } catch (Throwable ignored) {}
    }

    public static boolean isSupportedRadio(UsbDevice d) {
        if (d == null) return false;
        int vid = d.getVendorId();
        int pid = d.getProductId();
        if (vid == 0x1A86 && (pid == 0x55D4 || pid == 0x55D3 || pid == 0x7523)) return true;
        if (vid == 0x10C4 && pid == 0xEA60) return true;
        for (int i = 0; i < d.getInterfaceCount(); i++) {
            UsbInterface iface = d.getInterface(i);
            if (iface.getInterfaceClass() == UsbConstants.USB_CLASS_CDC_DATA) return true;
        }
        return false;
    }

    public JSONArray listUsbDevicesJson() throws Exception {
        JSONArray arr = new JSONArray();
        if (usbManager == null) return arr;
        HashMap<String, UsbDevice> devs = usbManager.getDeviceList();
        for (UsbDevice d : devs.values()) {
            JSONObject o = new JSONObject();
            o.put("deviceName", d.getDeviceName());
            o.put("vendorId", String.format("0x%04x", d.getVendorId()));
            o.put("productId", String.format("0x%04x", d.getProductId()));
            o.put("productName", d.getProductName() != null ? d.getProductName() : "");
            o.put("manufacturer", d.getManufacturerName() != null ? d.getManufacturerName() : "");
            o.put("supportedRadio", isSupportedRadio(d));
            o.put("hasPermission", usbManager.hasPermission(d));
            arr.put(o);
        }
        return arr;
    }

    public synchronized JSONObject connect(boolean requestPermissionIfMissing) throws Exception {
        if (connected && connection != null) {
            return getStatusJson();
        }
        if (usbManager == null) {
            lastError = "UsbManager unavailable";
            return getStatusJson();
        }
        UsbDevice target = null;
        for (UsbDevice d : usbManager.getDeviceList().values()) {
            if (isSupportedRadio(d)) {
                target = d;
                break;
            }
        }
        if (target == null) {
            lastError = "No ZBDongle-E / supported 802.15.4 USB dongle detected";
            return getStatusJson();
        }
        if (!usbManager.hasPermission(target)) {
            if (requestPermissionIfMissing) {
                Intent piIntent = new Intent(ACTION_USB_PERMISSION);
                piIntent.setPackage(context.getPackageName());
                int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
                PendingIntent pi = PendingIntent.getBroadcast(context, 4108, piIntent, flags);
                usbManager.requestPermission(target, pi);
                lastError = "Requested USB permission from Android";
            } else {
                lastError = "USB permission not granted yet (tap Connect USB on phone)";
            }
            return getStatusJson();
        }
        openDevice(target);
        return getStatusJson();
    }

    private synchronized void openDevice(UsbDevice device) {
        disconnectInternal(false);
        if (usbManager == null || device == null) return;
        UsbDeviceConnection conn = usbManager.openDevice(device);
        if (conn == null) {
            lastError = "Failed to open USB device connection";
            return;
        }

        UsbInterface ctrl = null;
        UsbInterface data = null;
        UsbEndpoint inEp = null;
        UsbEndpoint outEp = null;

        for (int i = 0; i < device.getInterfaceCount(); i++) {
            UsbInterface iface = device.getInterface(i);
            int cls = iface.getInterfaceClass();
            if (cls == UsbConstants.USB_CLASS_COMM && ctrl == null) {
                ctrl = iface;
            }
            for (int e = 0; e < iface.getEndpointCount(); e++) {
                UsbEndpoint ep = iface.getEndpoint(e);
                if (ep.getType() == UsbConstants.USB_ENDPOINT_XFER_BULK) {
                    if (ep.getDirection() == UsbConstants.USB_DIR_IN && inEp == null) {
                        inEp = ep;
                        data = iface;
                    } else if (ep.getDirection() == UsbConstants.USB_DIR_OUT && outEp == null) {
                        outEp = ep;
                    }
                }
            }
        }

        if (data == null && device.getInterfaceCount() > 0) {
            data = device.getInterface(0);
        }
        if (ctrl != null) conn.claimInterface(ctrl, true);
        if (data != null && data != ctrl) conn.claimInterface(data, true);

        if (inEp == null || outEp == null) {
            conn.close();
            lastError = "USB serial bulk endpoints not found";
            return;
        }

        configureSerialUart(device, conn, ctrl != null ? ctrl.getId() : (data != null ? data.getId() : 0));

        this.activeDevice = device;
        this.connection = conn;
        this.controlIface = ctrl;
        this.dataIface = data;
        this.epIn = inEp;
        this.epOut = outEp;
        this.connected = true;
        this.running = true;
        this.connectedSinceMs = System.currentTimeMillis();
        this.lastError = "";

        readerThread = new Thread(this::readLoop, "ClusterUsbRadioReader");
        readerThread.setDaemon(true);
        readerThread.start();

        sendCommand("INFO");
        if (pendingPostConnectCmd != null) {
            String cmd = pendingPostConnectCmd;
            pendingPostConnectCmd = null;
            sendCommand(cmd);
        }
    }

    private void configureSerialUart(UsbDevice device, UsbDeviceConnection conn, int ifaceIdx) {
        int vid = device.getVendorId();
        if (vid == 0x10C4) {
            // Silicon Labs CP210x
            conn.controlTransfer(0x41, 0x00, 0x0001, ifaceIdx, null, 0, 1000);
            byte[] baudBytes = new byte[]{
                    (byte) (BAUD_RATE & 0xFF),
                    (byte) ((BAUD_RATE >> 8) & 0xFF),
                    (byte) ((BAUD_RATE >> 16) & 0xFF),
                    (byte) ((BAUD_RATE >> 24) & 0xFF)
            };
            conn.controlTransfer(0x41, 0x1E, 0, ifaceIdx, baudBytes, 4, 1000);
            conn.controlTransfer(0x41, 0x03, 0x0800, ifaceIdx, null, 0, 1000); // 8N1
            conn.controlTransfer(0x41, 0x07, 0x0300, ifaceIdx, null, 0, 1000); // DTR=0, RTS=0
        } else {
            // Standard CDC-ACM (QinHeng CH9102F / CH343 / 0x1a86:0x55d4)
            byte[] coding = new byte[]{
                    (byte) (BAUD_RATE & 0xFF),
                    (byte) ((BAUD_RATE >> 8) & 0xFF),
                    (byte) ((BAUD_RATE >> 16) & 0xFF),
                    (byte) ((BAUD_RATE >> 24) & 0xFF),
                    0x00, // 1 stop bit
                    0x00, // No parity
                    0x08  // 8 data bits
            };
            conn.controlTransfer(0x21, 0x20, 0, ifaceIdx, coding, coding.length, 1000);
            // Drive DTR=0, RTS=0 so ZBDongle-E stays out of reset/bootloader
            conn.controlTransfer(0x21, 0x22, 0x0000, ifaceIdx, null, 0, 1000);
        }
    }

    public synchronized void disconnect() {
        disconnectInternal(true);
    }

    private void disconnectInternal(boolean unregister) {
        running = false;
        connected = false;
        if (connection != null) {
            try {
                if (dataIface != null) connection.releaseInterface(dataIface);
                if (controlIface != null && controlIface != dataIface) connection.releaseInterface(controlIface);
                connection.close();
            } catch (Throwable ignored) {}
        }
        connection = null;
        controlIface = null;
        dataIface = null;
        epIn = null;
        epOut = null;
        activeDevice = null;
        if (unregister && receiverRegistered) {
            try {
                context.unregisterReceiver(usbReceiver);
            } catch (Throwable ignored) {}
            receiverRegistered = false;
        }
    }

    public boolean sendCommand(String cmd) {
        if (cmd == null) return false;
        UsbDeviceConnection conn;
        UsbEndpoint out;
        synchronized (this) {
            if (!connected || connection == null || epOut == null) return false;
            conn = connection;
            out = epOut;
        }
        String clean = cmd.trim();
        if (clean.isEmpty()) return false;
        byte[] bytes = (clean + "\r\n").getBytes(StandardCharsets.US_ASCII);
        int sent = conn.bulkTransfer(out, bytes, bytes.length, 1000);
        return sent == bytes.length;
    }

    private void readLoop() {
        byte[] buf = new byte[Math.max(512, epIn != null ? epIn.getMaxPacketSize() : 64)];
        StringBuilder sb = new StringBuilder(512);
        while (running) {
            UsbDeviceConnection conn = this.connection;
            UsbEndpoint in = this.epIn;
            if (conn == null || in == null) break;
            int n = conn.bulkTransfer(in, buf, buf.length, 250);
            if (n > 0) {
                for (int i = 0; i < n; i++) {
                    char c = (char) (buf[i] & 0xFF);
                    if (c == '\n') {
                        String line = sb.toString().trim();
                        sb.setLength(0);
                        if (!line.isEmpty()) handleLine(line);
                    } else if (c != '\r') {
                        if (sb.length() < 4096) sb.append(c);
                        else sb.setLength(0);
                    }
                }
            }
        }
    }

    private void handleLine(String line) {
        long now = System.currentTimeMillis();
        synchronized (lock) {
            totalLines++;
        }
        if (line.startsWith("{")) {
            try {
                JSONObject obj = new JSONObject(line);
                String t = obj.optString("t", "");
                if ("boot".equals(t) || "info".equals(t)) {
                    synchronized (lock) {
                        firmwareName = obj.optString("fw", firmwareName);
                        firmwareVersion = obj.optString("ver", firmwareVersion);
                        board = obj.optString("board", board);
                        eui64 = obj.optString("eui64", eui64);
                        if (obj.has("ch")) activeChannel = obj.optInt("ch", activeChannel);
                        if (obj.has("txpwr")) txPowerDbm = obj.optInt("txpwr", txPowerDbm);
                    }
                } else if ("ch".equals(t) && obj.optBoolean("ok", false)) {
                    synchronized (lock) {
                        activeChannel = obj.optInt("ch", activeChannel);
                    }
                } else if ("ed".equals(t)) {
                    int ch = obj.optInt("ch", 0);
                    int dbm = obj.optInt("dbm", -128);
                    if (ch >= 11 && ch <= 26 && dbm > -128) {
                        synchronized (lock) {
                            edSpectrumDbm.put(ch, dbm);
                            edUpdatedMs = now;
                        }
                    }
                } else if ("ed_all".equals(t)) {
                    JSONObject dbmObj = obj.optJSONObject("dbm");
                    if (dbmObj != null) {
                        synchronized (lock) {
                            for (int ch = 11; ch <= 26; ch++) {
                                if (dbmObj.has(String.valueOf(ch))) {
                                    int v = dbmObj.optInt(String.valueOf(ch), -128);
                                    if (v > -128) edSpectrumDbm.put(ch, v);
                                }
                            }
                            edUpdatedMs = now;
                        }
                    }
                } else if ("rx".equals(t)) {
                    ingestRxJson(obj, now);
                }
                return;
            } catch (Throwable ignored) {}
        }

        Matcher m = LEGACY_RX_PATTERN.matcher(line);
        if (m.find()) {
            try {
                JSONObject fallback = new JSONObject();
                fallback.put("t", "rx");
                fallback.put("ch", activeChannel);
                fallback.put("rssi", Integer.parseInt(m.group(1)));
                fallback.put("lqi", Integer.parseInt(m.group(2)));
                fallback.put("ft", "legacy");
                ingestRxJson(fallback, now);
            } catch (Throwable ignored) {}
        }
    }

    private void ingestRxJson(JSONObject rx, long nowMs) {
        synchronized (lock) {
            totalRxFrames++;
            try {
                rx.put("hostTs", nowMs);
            } catch (Throwable ignored) {}
            recentFrames.addLast(rx);
            while (recentFrames.size() > MAX_RECENT_FRAMES) {
                recentFrames.removeFirst();
            }

            rateWindowMs.addLast(nowMs);
            long cutoff = nowMs - 5000L;
            while (!rateWindowMs.isEmpty() && rateWindowMs.peekFirst() < cutoff) {
                rateWindowMs.removeFirst();
            }

            String pan = rx.optString("pan", "").toLowerCase();
            String src = rx.optString("src", "").toLowerCase();
            String srcIeee = rx.optString("src_ieee", "").toLowerCase();
            int rssi = rx.optInt("rssi", -128);
            int lqi = rx.optInt("lqi", 0);
            int ch = rx.optInt("ch", activeChannel);
            String ft = rx.optString("ft", "");

            if (!src.isEmpty() || !srcIeee.isEmpty()) {
                String key = (!pan.isEmpty() ? pan + ":" : "") + (!src.isEmpty() ? src : srcIeee);
                NodeStats ns = nodeStatsMap.get(key);
                if (ns == null) {
                    ns = new NodeStats();
                    ns.key = key;
                    ns.pan = pan;
                    ns.src = src;
                    ns.srcIeee = srcIeee;
                    ns.ewmaRssi = rssi;
                    ns.minRssi = rssi;
                    ns.maxRssi = rssi;
                    nodeStatsMap.put(key, ns);
                } else {
                    ns.ewmaRssi = ns.ewmaRssi * 0.72 + rssi * 0.28;
                    if (rssi < ns.minRssi) ns.minRssi = rssi;
                    if (rssi > ns.maxRssi) ns.maxRssi = rssi;
                    if (ns.srcIeee.isEmpty() && !srcIeee.isEmpty()) ns.srcIeee = srcIeee;
                }
                ns.channel = ch;
                ns.lastRssi = rssi;
                ns.lastLqi = lqi;
                ns.count++;
                if ("beacon".equals(ft)) ns.beaconCount++;
                ns.lastSeenMs = nowMs;
            }
        }
    }

    public JSONObject getStatusJson() throws Exception {
        JSONObject out = new JSONObject();
        long now = System.currentTimeMillis();
        synchronized (lock) {
            long cutoff = now - 5000L;
            while (!rateWindowMs.isEmpty() && rateWindowMs.peekFirst() < cutoff) {
                rateWindowMs.removeFirst();
            }
            out.put("ok", true);
            out.put("connected", connected);
            out.put("firmware", firmwareName);
            out.put("firmwareVersion", firmwareVersion);
            out.put("board", board);
            out.put("eui64", eui64);
            out.put("channel", activeChannel);
            out.put("txPowerDbm", txPowerDbm);
            out.put("connectedSinceMs", connectedSinceMs);
            out.put("totalLines", totalLines);
            out.put("totalRxFrames", totalRxFrames);
            out.put("pktPerSec", Math.round((rateWindowMs.size() / 5.0) * 10.0) / 10.0);
            out.put("lastError", lastError);
            if (activeDevice != null) {
                out.put("usbDevice", activeDevice.getProductName() != null ? activeDevice.getProductName() : activeDevice.getDeviceName());
                out.put("vid", String.format("0x%04x", activeDevice.getVendorId()));
                out.put("pid", String.format("0x%04x", activeDevice.getProductId()));
            }
            JSONObject ed = new JSONObject();
            for (Map.Entry<Integer, Integer> e : edSpectrumDbm.entrySet()) {
                ed.put(String.valueOf(e.getKey()), e.getValue());
            }
            out.put("edSpectrum", ed);
            out.put("edUpdatedMs", edUpdatedMs);

            JSONArray nodesArr = new JSONArray();
            for (NodeStats ns : nodeStatsMap.values()) {
                JSONObject no = new JSONObject();
                no.put("key", ns.key);
                no.put("pan", ns.pan);
                no.put("src", ns.src);
                no.put("srcIeee", ns.srcIeee);
                no.put("channel", ns.channel);
                no.put("lastRssi", ns.lastRssi);
                no.put("ewmaRssi", Math.round(ns.ewmaRssi * 10.0) / 10.0);
                no.put("minRssi", ns.minRssi);
                no.put("maxRssi", ns.maxRssi);
                no.put("lastLqi", ns.lastLqi);
                no.put("count", ns.count);
                no.put("beaconCount", ns.beaconCount);
                no.put("ageMs", Math.max(0L, now - ns.lastSeenMs));
                nodesArr.put(no);
            }
            out.put("nodes", nodesArr);
        }
        out.put("usbDevices", listUsbDevicesJson());
        return out;
    }

    public JSONObject getRecentFramesJson(long sinceMs, int limit) throws Exception {
        JSONArray arr = new JSONArray();
        List<JSONObject> copy = new ArrayList<>();
        synchronized (lock) {
            for (JSONObject o : recentFrames) {
                if (o.optLong("hostTs", 0L) >= sinceMs) {
                    copy.add(o);
                }
            }
        }
        int start = Math.max(0, copy.size() - Math.max(1, limit));
        for (int i = start; i < copy.size(); i++) {
            arr.put(copy.get(i));
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("count", arr.length());
        out.put("frames", arr);
        return out;
    }
}
