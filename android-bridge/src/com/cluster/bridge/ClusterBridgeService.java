package com.cluster.bridge;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

public class ClusterBridgeService extends Service {
    private static final String CHANNEL_ID = "cluster_bridge_channel";
    private static final int NOTIFICATION_ID = 4101;
    private static volatile boolean running = false;
    private static volatile MapperCameraCapture sharedCameraCapture = null;

    private BridgeConfig config;
    private BluetoothMeshManager btMesh;
    private SensorMonitor sensorMonitor;
    private UsbZigbeeRadio usbRadio;
    private MapperCameraCapture cameraCapture;
    private MapperSessionManager mapperSession;
    private LocalBridgeServer server;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.MulticastLock multicastLock;

    public static boolean isRunning() {
        return running;
    }

    public static MapperCameraCapture getCameraCaptureInstance() {
        return sharedCameraCapture;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        config = new BridgeConfig(this);
        btMesh = new BluetoothMeshManager(this, config);
        sensorMonitor = new SensorMonitor(this);
        usbRadio = new UsbZigbeeRadio(this);
        cameraCapture = new MapperCameraCapture(this);
        sharedCameraCapture = cameraCapture;
        mapperSession = new MapperSessionManager(this, config, usbRadio, sensorMonitor, btMesh, cameraCapture);
        server = new LocalBridgeServer(this, config, btMesh, sensorMonitor, usbRadio, cameraCapture, mapperSession);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startAsForeground();
        if (!running) {
            running = true;
            acquireWakeLock();
            acquireMulticastLock();
            try {
                sensorMonitor.start();
            } catch (Throwable ignored) {}
            try {
                server.start();
            } catch (Throwable ignored) {}
            btMesh.start();
        } else {
            config.reload();
            btMesh.kickScan();
        }
        return START_STICKY;
    }

    private void startAsForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm != null) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "ClusterBridge Daemon",
                    NotificationManager.IMPORTANCE_LOW
            );
            nm.createNotificationChannel(ch);
        }
        String[] ips = JsonUtil.detectIps();
        String text = "Node: " + config.getNodeId()
                + " | TS: " + (ips[1] != null ? ips[1] : "off")
                + " | LAN: " + (ips[0] != null ? ips[0] : "off");
        Notification notif = new Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("ClusterBridge Active")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
                .setOngoing(true)
                .build();

        if (Build.VERSION.SDK_INT >= 34) {
            int fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE;
            if (checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED) {
                fgsType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE;
            }
            if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                fgsType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
            }
            startForeground(NOTIFICATION_ID, notif, fgsType);
        } else if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notif, 0);
        } else {
            startForeground(NOTIFICATION_ID, notif);
        }
    }

    private void acquireWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null && (wakeLock == null || !wakeLock.isHeld())) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ClusterBridge::MeshWakeLock");
                wakeLock.acquire();
            }
        } catch (Throwable ignored) {}
    }

    private void acquireMulticastLock() {
        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
            if (wm != null && (multicastLock == null || !multicastLock.isHeld())) {
                multicastLock = wm.createMulticastLock("ClusterBridge::MdnsMulticastLock");
                multicastLock.setReferenceCounted(false);
                multicastLock.acquire();
            }
        } catch (Throwable ignored) {}
    }

    @Override
    public void onDestroy() {
        running = false;
        sharedCameraCapture = null;
        if (mapperSession != null) mapperSession.shutdown();
        if (cameraCapture != null) cameraCapture.release();
        if (usbRadio != null) usbRadio.disconnect();
        if (sensorMonitor != null) sensorMonitor.stop();
        if (btMesh != null) btMesh.stop();
        if (server != null) server.stop();
        if (multicastLock != null && multicastLock.isHeld()) {
            try { multicastLock.release(); } catch (Throwable ignored) {}
        }
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (Throwable ignored) {}
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
