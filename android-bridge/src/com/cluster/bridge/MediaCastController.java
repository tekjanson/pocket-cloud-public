package com.cluster.bridge;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import org.json.JSONObject;

import java.lang.ref.WeakReference;

public final class MediaCastController {
    private static final String CAST_CHANNEL_ID = "cluster_media_cast";
    public static final int CAST_NOTIFICATION_ID = 4109;

    public static final String EXTRA_URL = "cast_url";
    public static final String EXTRA_TITLE = "cast_title";
    public static final String EXTRA_KIND = "cast_kind";
    public static final String EXTRA_START_POS_MS = "cast_start_pos_ms";

    private static final Object LOCK = new Object();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private static volatile boolean playing = false;
    private static volatile boolean paused = false;
    private static volatile boolean buffering = false;
    private static volatile String url = null;
    private static volatile String title = null;
    private static volatile String kind = "video";
    private static volatile String error = null;
    private static volatile int videoWidth = 0;
    private static volatile int videoHeight = 0;
    private static volatile long positionMs = 0;
    private static volatile long durationMs = 0;
    private static volatile long startedAtMs = 0;
    private static WeakReference<MediaCastActivity> activeActivity = new WeakReference<>(null);

    private MediaCastController() {}

    static void attachActivity(MediaCastActivity activity) {
        synchronized (LOCK) {
            activeActivity = new WeakReference<>(activity);
        }
    }

    static void detachActivity(MediaCastActivity activity) {
        synchronized (LOCK) {
            MediaCastActivity cur = activeActivity.get();
            if (cur == activity) {
                activeActivity = new WeakReference<>(null);
            }
        }
    }

    static void updatePlaybackState(
            boolean isPlaying,
            boolean isPaused,
            boolean isBuffering,
            long posMs,
            long durMs,
            int vw,
            int vh,
            String errMsg
    ) {
        playing = isPlaying;
        paused = isPaused;
        buffering = isBuffering;
        positionMs = posMs;
        durationMs = durMs;
        if (vw > 0) videoWidth = vw;
        if (vh > 0) videoHeight = vh;
        error = errMsg;
    }

    @SuppressWarnings("deprecation")
    private static void wakeScreen(Context ctx) {
        try {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                PowerManager.WakeLock wl = pm.newWakeLock(
                        PowerManager.SCREEN_BRIGHT_WAKE_LOCK
                                | PowerManager.ACQUIRE_CAUSES_WAKEUP
                                | PowerManager.ON_AFTER_RELEASE,
                        "ClusterBridge::CastWake"
                );
                wl.setReferenceCounted(false);
                wl.acquire(6000L);
            }
        } catch (Throwable ignored) {}
    }

    private static void ensureAudibleOrSetVolume(Context ctx, Integer volumePct) {
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            if (max <= 0) return;
            if (volumePct != null) {
                int clamped = Math.max(0, Math.min(100, volumePct));
                int target = Math.round((clamped / 100f) * max);
                am.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0);
            } else if (am.getStreamVolume(AudioManager.STREAM_MUSIC) == 0) {
                int target = Math.max(1, Math.round(0.70f * max));
                am.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0);
            }
        } catch (Throwable ignored) {}
    }

    private static void postFullScreenCastNotification(Context ctx, Intent launchIntent, String castTitle) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel ch = new NotificationChannel(
                        CAST_CHANNEL_ID,
                        "Cluster Media Cast",
                        NotificationManager.IMPORTANCE_HIGH
                );
                ch.setDescription("Incoming forced fullscreen stream cast from Pocket Cloud");
                ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
                ch.setSound(null, null);
                nm.createNotificationChannel(ch);
            }
            int piFlags = Build.VERSION.SDK_INT >= 23
                    ? (PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)
                    : PendingIntent.FLAG_UPDATE_CURRENT;
            PendingIntent pi = PendingIntent.getActivity(ctx, 4109, launchIntent, piFlags);
            Notification.Builder b = Build.VERSION.SDK_INT >= 26
                    ? new Notification.Builder(ctx, CAST_CHANNEL_ID)
                    : new Notification.Builder(ctx);
            b.setSmallIcon(android.R.drawable.ic_media_play)
                    .setContentTitle("Playing Cluster Cast")
                    .setContentText(castTitle != null ? castTitle : "Live Stream")
                    .setCategory(Notification.CATEGORY_CALL)
                    .setOngoing(true)
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .setFullScreenIntent(pi, true);
            nm.notify(CAST_NOTIFICATION_ID, b.build());
        } catch (Throwable ignored) {}
    }

    public static void cancelNotification(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(CAST_NOTIFICATION_ID);
        } catch (Throwable ignored) {}
    }

    public static JSONObject play(Context ctx, String streamUrl, String castTitle, String castKind, Integer volumePct) throws Exception {
        return play(ctx, streamUrl, castTitle, castKind, volumePct, 0L);
    }

    public static JSONObject play(Context ctx, String streamUrl, String castTitle, String castKind, Integer volumePct, long startPositionMs) throws Exception {
        String cleanUrl = streamUrl != null ? streamUrl.trim() : "";
        String cleanTitle = (castTitle != null && !castTitle.trim().isEmpty()) ? castTitle.trim() : "Disc Stream";
        String cleanKind = "audio".equalsIgnoreCase(castKind) ? "audio" : "video";
        long clampedStartMs = Math.max(0L, startPositionMs);

        url = cleanUrl;
        title = cleanTitle;
        kind = cleanKind;
        playing = true;
        paused = false;
        buffering = true;
        error = null;
        videoWidth = 0;
        videoHeight = 0;
        positionMs = clampedStartMs;
        durationMs = 0;
        startedAtMs = System.currentTimeMillis();

        wakeScreen(ctx);
        ensureAudibleOrSetVolume(ctx, volumePct);

        Intent intent = new Intent(ctx, MediaCastActivity.class);
        intent.putExtra(EXTRA_URL, cleanUrl);
        intent.putExtra(EXTRA_TITLE, cleanTitle);
        intent.putExtra(EXTRA_KIND, cleanKind);
        intent.putExtra(EXTRA_START_POS_MS, clampedStartMs);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_ACTIVITY_SINGLE_TOP
                | Intent.FLAG_ACTIVITY_CLEAR_TOP
                | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);

        postFullScreenCastNotification(ctx, intent, cleanTitle);

        boolean launchedViaAcc = false;
        ClusterAccessibilityService acc = ClusterAccessibilityService.getInstance();
        if (acc != null) {
            try {
                acc.startActivity(intent);
                launchedViaAcc = true;
            } catch (Throwable ignored) {}
        }
        try {
            ctx.startActivity(intent);
        } catch (Throwable ignored) {}

        JSONObject res = getStatusJson(ctx);
        res.put("launchedViaAccessibility", launchedViaAcc);
        return res;
    }

    public static JSONObject pause(Context ctx, Boolean forcePaused) throws Exception {
        final MediaCastActivity act;
        synchronized (LOCK) {
            act = activeActivity.get();
        }
        boolean targetPause = forcePaused != null ? forcePaused : !paused;
        paused = targetPause;
        if (act != null) {
            MAIN.post(() -> act.setPaused(targetPause));
        }
        return getStatusJson(ctx);
    }

    public static JSONObject seek(Context ctx, long targetPosMs) throws Exception {
        final MediaCastActivity act;
        synchronized (LOCK) {
            act = activeActivity.get();
        }
        long clamped = Math.max(0L, targetPosMs);
        positionMs = clamped;
        if (act != null) {
            MAIN.post(() -> act.seekTo(clamped));
        }
        return getStatusJson(ctx);
    }

    public static JSONObject stop(Context ctx) throws Exception {
        cancelNotification(ctx);
        final MediaCastActivity act;
        synchronized (LOCK) {
            act = activeActivity.get();
        }
        playing = false;
        paused = false;
        buffering = false;
        url = null;
        title = null;
        error = null;
        videoWidth = 0;
        videoHeight = 0;
        positionMs = 0;
        durationMs = 0;
        if (act != null) {
            MAIN.post(act::stopAndClose);
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("playing", false);
        out.put("stopped", true);
        return out;
    }

    public static JSONObject setVolume(Context ctx, int volumePct) throws Exception {
        int clamped = Math.max(0, Math.min(100, volumePct));
        ensureAudibleOrSetVolume(ctx, clamped);
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("volume", clamped);
        return out;
    }

    public static JSONObject getStatusJson(Context ctx) throws Exception {
        AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        int volPct = 100;
        boolean muted = false;
        if (am != null) {
            int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            int cur = am.getStreamVolume(AudioManager.STREAM_MUSIC);
            volPct = max > 0 ? Math.round((cur * 100f) / max) : 0;
            muted = cur == 0 || (Build.VERSION.SDK_INT >= 23 && am.isStreamMute(AudioManager.STREAM_MUSIC));
        }
        boolean screenOn = pm != null && pm.isInteractive();

        JSONObject obj = new JSONObject();
        obj.put("ok", true);
        obj.put("playing", playing);
        obj.put("paused", paused);
        obj.put("buffering", buffering);
        obj.put("url", url != null ? url : JSONObject.NULL);
        obj.put("title", title != null ? title : JSONObject.NULL);
        obj.put("kind", kind);
        obj.put("positionMs", positionMs);
        obj.put("durationMs", durationMs);
        obj.put("videoWidth", videoWidth);
        obj.put("videoHeight", videoHeight);
        obj.put("volume", volPct);
        obj.put("muted", muted);
        obj.put("screenOn", screenOn);
        obj.put("startedAtMs", startedAtMs);
        obj.put("error", error != null ? error : JSONObject.NULL);
        return obj;
    }
}
