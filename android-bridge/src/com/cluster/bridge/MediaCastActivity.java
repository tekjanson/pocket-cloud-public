package com.cluster.bridge;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.VideoView;

import java.lang.ref.WeakReference;

public class MediaCastActivity extends Activity {
    private VideoView videoView;
    private MediaPlayer audioPlayer;
    private View audioCard;
    private TextView titleView;
    private TextView subView;
    private TextView audioBigTitle;
    private Button pauseBtn;
    private LinearLayout overlayBar;
    private ProgressBar spinner;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private String currentUrl = "";
    private String currentTitle = "Disc Stream";
    private String currentKind = "video";
    private boolean pausedState = false;
    private boolean closed = false;
    private int retryCount = 0;
    private long pendingStartPositionMs = 0L;

    private static final class HideOverlayRunnable implements Runnable {
        private final WeakReference<MediaCastActivity> ref;

        HideOverlayRunnable(MediaCastActivity act) {
            this.ref = new WeakReference<>(act);
        }

        @Override
        public void run() {
            MediaCastActivity a = ref.get();
            if (a != null && !a.closed && a.overlayBar != null && !"audio".equals(a.currentKind)) {
                a.overlayBar.setVisibility(View.GONE);
            }
        }
    }

    private static final class TickRunnable implements Runnable {
        private final WeakReference<MediaCastActivity> ref;

        TickRunnable(MediaCastActivity act) {
            this.ref = new WeakReference<>(act);
        }

        @Override
        public void run() {
            MediaCastActivity a = ref.get();
            if (a == null || a.closed) return;
            a.updateTelemetryTick();
            a.handler.postDelayed(this, 1000L);
        }
    }

    private static final class RetryStreamRunnable implements Runnable {
        private final WeakReference<MediaCastActivity> ref;

        RetryStreamRunnable(MediaCastActivity act) {
            this.ref = new WeakReference<>(act);
        }

        @Override
        public void run() {
            MediaCastActivity a = ref.get();
            if (a != null && !a.closed) {
                a.startStream();
            }
        }
    }

    private final Runnable hideOverlayTask = new HideOverlayRunnable(this);
    private final Runnable tickTask = new TickRunnable(this);
    private final Runnable retryTask = new RetryStreamRunnable(this);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        MediaCastController.attachActivity(this);
        MediaCastController.cancelNotification(this);

        requestWindowFeature(Window.FEATURE_NO_TITLE);
        configureWindowWakeAndFullscreen();
        buildUi();
        handleCastIntent(getIntent());
        handler.postDelayed(tickTask, 1000L);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        MediaCastController.cancelNotification(this);
        configureWindowWakeAndFullscreen();
        handleCastIntent(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyImmersiveUi();
    }

    @Override
    protected void onDestroy() {
        closed = true;
        handler.removeCallbacksAndMessages(null);
        releasePlayers();
        MediaCastController.detachActivity(this);
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    private void configureWindowWakeAndFullscreen() {
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD
                | WindowManager.LayoutParams.FLAG_FULLSCREEN);
        if (Build.VERSION.SDK_INT >= 26) {
            try {
                KeyguardManager km = (KeyguardManager) getSystemService(KEYGUARD_SERVICE);
                if (km != null && km.isKeyguardLocked()) {
                    km.requestDismissKeyguard(this, null);
                }
            } catch (Throwable ignored) {}
        }
        applyImmersiveUi();
    }

    @SuppressWarnings("deprecation")
    private void applyImmersiveUi() {
        try {
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
            );
        } catch (Throwable ignored) {}
    }

    private void buildUi() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        videoView = new VideoView(this);
        FrameLayout.LayoutParams vlp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.CENTER
        );
        videoView.setLayoutParams(vlp);
        root.addView(videoView);

        LinearLayout ac = new LinearLayout(this);
        ac.setOrientation(LinearLayout.VERTICAL);
        ac.setGravity(Gravity.CENTER);
        ac.setPadding(48, 48, 48, 48);
        ac.setVisibility(View.GONE);
        TextView badge = new TextView(this);
        badge.setText("POCKET CLOUD AUDIO CAST");
        badge.setTextColor(Color.parseColor("#38BDF8"));
        badge.setTextSize(13f);
        badge.setTypeface(Typeface.DEFAULT_BOLD);
        badge.setGravity(Gravity.CENTER);
        audioBigTitle = new TextView(this);
        audioBigTitle.setText("Disc Audio");
        audioBigTitle.setTextColor(Color.WHITE);
        audioBigTitle.setTextSize(24f);
        audioBigTitle.setTypeface(Typeface.DEFAULT_BOLD);
        audioBigTitle.setGravity(Gravity.CENTER);
        ac.addView(badge);
        ac.addView(audioBigTitle);
        audioCard = ac;
        root.addView(ac, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.CENTER
        ));

        spinner = new ProgressBar(this);
        root.addView(spinner, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER
        ));

        overlayBar = new LinearLayout(this);
        overlayBar.setOrientation(LinearLayout.HORIZONTAL);
        overlayBar.setGravity(Gravity.CENTER_VERTICAL);
        overlayBar.setBackgroundColor(Color.argb(185, 8, 12, 24));
        int pad = 24;
        overlayBar.setPadding(pad, 16, pad, 16);

        LinearLayout infoCol = new LinearLayout(this);
        infoCol.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams icLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        infoCol.setLayoutParams(icLp);

        titleView = new TextView(this);
        titleView.setTextColor(Color.WHITE);
        titleView.setTextSize(16f);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        subView = new TextView(this);
        subView.setTextColor(Color.parseColor("#94A3B8"));
        subView.setTextSize(12f);
        infoCol.addView(titleView);
        infoCol.addView(subView);
        overlayBar.addView(infoCol);

        pauseBtn = makeOverlayBtn("Pause", v -> setPaused(!pausedState));
        Button reloadBtn = makeOverlayBtn("Reload", v -> startStream());
        Button closeBtn = makeOverlayBtn("Stop", v -> {
            try {
                MediaCastController.stop(this);
            } catch (Exception ignored) {
                stopAndClose();
            }
        });
        closeBtn.setBackgroundColor(Color.parseColor("#B91C1C"));
        overlayBar.addView(pauseBtn);
        overlayBar.addView(reloadBtn);
        overlayBar.addView(closeBtn);

        FrameLayout.LayoutParams ovLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM
        );
        root.addView(overlayBar, ovLp);

        root.setOnTouchListener((v, ev) -> {
            if (ev.getAction() == MotionEvent.ACTION_DOWN) {
                showOverlayTemporarily();
            }
            return false;
        });

        setContentView(root);
    }

    private Button makeOverlayBtn(String label, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(label);
        b.setTextColor(Color.WHITE);
        b.setBackgroundColor(Color.parseColor("#1E293B"));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        lp.leftMargin = 12;
        b.setLayoutParams(lp);
        b.setOnClickListener(l);
        return b;
    }

    private void showOverlayTemporarily() {
        overlayBar.setVisibility(View.VISIBLE);
        handler.removeCallbacks(hideOverlayTask);
        if (!"audio".equals(currentKind)) {
            handler.postDelayed(hideOverlayTask, 4500L);
        }
    }

    private void handleCastIntent(Intent intent) {
        if (intent == null) return;
        String url = intent.getStringExtra(MediaCastController.EXTRA_URL);
        String title = intent.getStringExtra(MediaCastController.EXTRA_TITLE);
        String kind = intent.getStringExtra(MediaCastController.EXTRA_KIND);
        pendingStartPositionMs = Math.max(0L, intent.getLongExtra(MediaCastController.EXTRA_START_POS_MS, 0L));
        if (url != null && !url.trim().isEmpty()) {
            currentUrl = url.trim();
        }
        if (title != null && !title.trim().isEmpty()) {
            currentTitle = title.trim();
        }
        currentKind = "audio".equalsIgnoreCase(kind) ? "audio" : "video";
        retryCount = 0;
        pausedState = false;
        pauseBtn.setText("Pause");
        titleView.setText(currentTitle);
        audioBigTitle.setText(currentTitle);
        subView.setText("Buffering stream...");
        showOverlayTemporarily();
        startStream();
    }

    private void releasePlayers() {
        try {
            if (videoView != null) {
                videoView.stopPlayback();
            }
        } catch (Throwable ignored) {}
        if (audioPlayer != null) {
            try { audioPlayer.stop(); } catch (Throwable ignored) {}
            try { audioPlayer.release(); } catch (Throwable ignored) {}
            audioPlayer = null;
        }
    }

    private void startStream() {
        if (currentUrl == null || currentUrl.isEmpty()) return;
        handler.removeCallbacks(retryTask);
        releasePlayers();
        spinner.setVisibility(View.VISIBLE);
        MediaCastController.updatePlaybackState(true, false, true, 0, 0, 0, 0, null);

        if ("audio".equals(currentKind)) {
            videoView.setVisibility(View.GONE);
            audioCard.setVisibility(View.VISIBLE);
            try {
                audioPlayer = new MediaPlayer();
                if (Build.VERSION.SDK_INT >= 21) {
                    audioPlayer.setAudioAttributes(new AudioAttributes.Builder()
                            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .build());
                }
                audioPlayer.setDataSource(currentUrl);
                audioPlayer.setOnPreparedListener(mp -> {
                    spinner.setVisibility(View.GONE);
                    if (pendingStartPositionMs > 0L) {
                        try { mp.seekTo((int) Math.min(Integer.MAX_VALUE, pendingStartPositionMs)); } catch (Throwable ignored) {}
                        pendingStartPositionMs = 0L;
                    }
                    mp.start();
                    pausedState = false;
                    pauseBtn.setText("Pause");
                    subView.setText("Streaming live audio");
                    MediaCastController.updatePlaybackState(true, false, false, 0, Math.max(0, mp.getDuration()), 0, 0, null);
                });
                audioPlayer.setOnErrorListener((mp, what, extra) -> {
                    handleMediaError("Audio MediaPlayer error " + what + "/" + extra);
                    return true;
                });
                audioPlayer.setOnCompletionListener(mp -> {
                    subView.setText("Stream ended");
                    MediaCastController.updatePlaybackState(false, false, false, 0, 0, 0, 0, null);
                });
                audioPlayer.prepareAsync();
            } catch (Throwable t) {
                handleMediaError(t.getMessage());
            }
            return;
        }

        audioCard.setVisibility(View.GONE);
        videoView.setVisibility(View.VISIBLE);
        videoView.setOnPreparedListener(mp -> {
            spinner.setVisibility(View.GONE);
            if (pendingStartPositionMs > 0L) {
                try { mp.seekTo((int) Math.min(Integer.MAX_VALUE, pendingStartPositionMs)); } catch (Throwable ignored) {}
                pendingStartPositionMs = 0L;
            }
            mp.start();
            pausedState = false;
            pauseBtn.setText("Pause");
            int vw = mp.getVideoWidth();
            int vh = mp.getVideoHeight();
            subView.setText("Streaming live" + (vw > 0 ? " (" + vw + "x" + vh + ")" : ""));
            MediaCastController.updatePlaybackState(true, false, false, 0, Math.max(0, mp.getDuration()), vw, vh, null);
            showOverlayTemporarily();
        });
        videoView.setOnErrorListener((mp, what, extra) -> {
            handleMediaError("Video error " + what + "/" + extra);
            return true;
        });
        videoView.setOnCompletionListener(mp -> {
            subView.setText("Stream finished");
            MediaCastController.updatePlaybackState(false, false, false, 0, 0, 0, 0, null);
        });
        videoView.setVideoURI(Uri.parse(currentUrl));
        videoView.requestFocus();
    }

    private void handleMediaError(String msg) {
        if (closed) return;
        if (retryCount < 3) {
            retryCount += 1;
            subView.setText("Warming stream (retry " + retryCount + "/3)...");
            MediaCastController.updatePlaybackState(true, pausedState, true, 0, 0, 0, 0, msg);
            handler.postDelayed(retryTask, 2500L);
        } else {
            spinner.setVisibility(View.GONE);
            subView.setText("Stream error: " + msg);
            overlayBar.setVisibility(View.VISIBLE);
            MediaCastController.updatePlaybackState(false, false, false, 0, 0, 0, 0, msg);
        }
    }

    public void setPaused(boolean pause) {
        pausedState = pause;
        pauseBtn.setText(pause ? "Resume" : "Pause");
        if ("audio".equals(currentKind) && audioPlayer != null) {
            try {
                if (pause && audioPlayer.isPlaying()) audioPlayer.pause();
                else if (!pause && !audioPlayer.isPlaying()) audioPlayer.start();
            } catch (Throwable ignored) {}
        } else if (videoView != null) {
            try {
                if (pause && videoView.isPlaying()) videoView.pause();
                else if (!pause && !videoView.isPlaying()) videoView.start();
            } catch (Throwable ignored) {}
        }
        updateTelemetryTick();
        showOverlayTemporarily();
    }

    public void seekTo(long posMs) {
        int clamped = (int) Math.max(0L, Math.min(Integer.MAX_VALUE, posMs));
        if ("audio".equals(currentKind) && audioPlayer != null) {
            try { audioPlayer.seekTo(clamped); } catch (Throwable ignored) {}
        } else if (videoView != null) {
            try { videoView.seekTo(clamped); } catch (Throwable ignored) {}
        }
        updateTelemetryTick();
        showOverlayTemporarily();
    }

    private void updateTelemetryTick() {
        long pos = 0;
        long dur = 0;
        boolean bufferingNow = spinner != null && spinner.getVisibility() == View.VISIBLE;
        if ("audio".equals(currentKind) && audioPlayer != null) {
            try {
                pos = Math.max(0, audioPlayer.getCurrentPosition());
                dur = Math.max(0, audioPlayer.getDuration());
            } catch (Throwable ignored) {}
        } else if (videoView != null) {
            try {
                pos = Math.max(0, videoView.getCurrentPosition());
                dur = Math.max(0, videoView.getDuration());
            } catch (Throwable ignored) {}
        }
        MediaCastController.updatePlaybackState(true, pausedState, bufferingNow, pos, dur, 0, 0, null);
    }

    public void stopAndClose() {
        closed = true;
        releasePlayers();
        finish();
    }
}
