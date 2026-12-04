package com.cluster.bridge;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

public class InstallResultReceiver extends BroadcastReceiver {
    private static final String STATUS_FILE = "last-update.json";

    public static synchronized void saveResult(Context context, JSONObject obj) {
        try {
            File f = new File(context.getFilesDir(), STATUS_FILE);
            File parent = f.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();
            try (FileOutputStream fos = new FileOutputStream(f)) {
                fos.write((obj.toString(2) + "\n").getBytes(StandardCharsets.UTF_8));
            }
        } catch (Throwable ignored) {}
    }

    public static synchronized JSONObject getLastResult(Context context) {
        try {
            File f = new File(context.getFilesDir(), STATUS_FILE);
            if (!f.exists()) return null;
            try (FileInputStream fis = new FileInputStream(f)) {
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = fis.read(buf)) != -1) {
                    baos.write(buf, 0, n);
                }
                return new JSONObject(baos.toString(StandardCharsets.UTF_8.name()));
            }
        } catch (Throwable ignored) {
            return null;
        }
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, -1);
        int sessionId = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
        String pkg = intent.getStringExtra(PackageInstaller.EXTRA_PACKAGE_NAME);
        String msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);

        JSONObject obj = new JSONObject();
        try {
            obj.put("sessionId", sessionId);
            if (pkg != null) obj.put("packageName", pkg);
            obj.put("ts", System.currentTimeMillis());

            if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                obj.put("status", "pending_user_action");
                @SuppressWarnings("deprecation")
                Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
                if (confirm != null) {
                    confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    try {
                        context.startActivity(confirm);
                        obj.put("promptLaunched", true);
                    } catch (Throwable t) {
                        obj.put("promptLaunched", false);
                        obj.put("promptError", t.getMessage());
                    }
                }
            } else if (status == PackageInstaller.STATUS_SUCCESS) {
                obj.put("status", "success");
            } else {
                obj.put("status", "failure");
                obj.put("statusCode", status);
                if (msg != null && !msg.isEmpty()) obj.put("message", msg);
            }
        } catch (Throwable ignored) {}

        saveResult(context, obj);
    }
}
