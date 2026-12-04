package com.cluster.bridge;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.graphics.Path;
import android.graphics.Rect;
import android.os.Bundle;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import org.json.JSONArray;
import org.json.JSONObject;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public class ClusterAccessibilityService extends AccessibilityService {
    private static volatile ClusterAccessibilityService instance;

    public static ClusterAccessibilityService getInstance() {
        return instance;
    }

    public static boolean isConnected() {
        return instance != null;
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
    }

    @Override
    public boolean onUnbind(android.content.Intent intent) {
        instance = null;
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        instance = null;
        super.onDestroy();
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
    }

    @Override
    public void onInterrupt() {
    }

    public JSONObject dumpTree(int maxDepth) throws Exception {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) {
            return JsonUtil.error("No active window root available");
        }
        try {
            JSONObject res = new JSONObject();
            res.put("ok", true);
            res.put("packageName", root.getPackageName() != null ? root.getPackageName().toString() : "");
            res.put("tree", serializeNode(root, 0, maxDepth));
            return res;
        } finally {
            root.recycle();
        }
    }

    private JSONObject serializeNode(AccessibilityNodeInfo node, int depth, int maxDepth) throws Exception {
        JSONObject obj = new JSONObject();
        obj.put("class", node.getClassName() != null ? node.getClassName().toString() : "");
        if (node.getText() != null) obj.put("text", node.getText().toString());
        if (node.getContentDescription() != null) obj.put("desc", node.getContentDescription().toString());
        if (node.getViewIdResourceName() != null) obj.put("viewId", node.getViewIdResourceName());
        obj.put("clickable", node.isClickable());
        obj.put("editable", node.isEditable());
        obj.put("enabled", node.isEnabled());
        obj.put("focused", node.isFocused());

        Rect r = new Rect();
        node.getBoundsInScreen(r);
        JSONObject b = new JSONObject();
        b.put("left", r.left);
        b.put("top", r.top);
        b.put("right", r.right);
        b.put("bottom", r.bottom);
        obj.put("bounds", b);

        if (depth < maxDepth) {
            JSONArray children = new JSONArray();
            int count = node.getChildCount();
            for (int i = 0; i < count; i++) {
                AccessibilityNodeInfo c = node.getChild(i);
                if (c != null) {
                    try {
                        children.put(serializeNode(c, depth + 1, maxDepth));
                    } finally {
                        c.recycle();
                    }
                }
            }
            if (children.length() > 0) obj.put("children", children);
        }
        return obj;
    }

    public boolean clickByMatch(String text, String viewId) {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return false;
        try {
            AccessibilityNodeInfo found = findNode(root, text, viewId);
            if (found == null) return false;
            try {
                AccessibilityNodeInfo target = found;
                while (target != null && !target.isClickable()) {
                    AccessibilityNodeInfo p = target.getParent();
                    if (target != found) target.recycle();
                    target = p;
                }
                if (target != null && target.isClickable()) {
                    boolean ok = target.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                    if (target != found) target.recycle();
                    return ok;
                }
                // Fallback: tap center of node bounds via gesture
                Rect r = new Rect();
                found.getBoundsInScreen(r);
                if (!r.isEmpty()) {
                    return tap(r.centerX(), r.centerY());
                }
                return false;
            } finally {
                found.recycle();
            }
        } finally {
            root.recycle();
        }
    }

    private AccessibilityNodeInfo findNode(AccessibilityNodeInfo node, String text, String viewId) {
        if (viewId != null && !viewId.isEmpty()) {
            String rid = node.getViewIdResourceName();
            if (rid != null && (rid.equals(viewId) || rid.endsWith(":id/" + viewId))) {
                return AccessibilityNodeInfo.obtain(node);
            }
        }
        if (text != null && !text.isEmpty()) {
            String t = node.getText() != null ? node.getText().toString() : "";
            String d = node.getContentDescription() != null ? node.getContentDescription().toString() : "";
            if (t.toLowerCase().contains(text.toLowerCase()) || d.toLowerCase().contains(text.toLowerCase())) {
                return AccessibilityNodeInfo.obtain(node);
            }
        }
        int count = node.getChildCount();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo c = node.getChild(i);
            if (c != null) {
                AccessibilityNodeInfo match = findNode(c, text, viewId);
                c.recycle();
                if (match != null) return match;
            }
        }
        return null;
    }

    public boolean setTextOnFocused(String text) {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return false;
        try {
            AccessibilityNodeInfo focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
            AccessibilityNodeInfo target = focused != null ? focused : findEditable(root);
            if (target == null) return false;
            try {
                Bundle args = new Bundle();
                args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
                return target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
            } finally {
                target.recycle();
            }
        } finally {
            root.recycle();
        }
    }

    private AccessibilityNodeInfo findEditable(AccessibilityNodeInfo node) {
        if (node.isEditable()) return AccessibilityNodeInfo.obtain(node);
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo c = node.getChild(i);
            if (c != null) {
                AccessibilityNodeInfo m = findEditable(c);
                c.recycle();
                if (m != null) return m;
            }
        }
        return null;
    }

    public boolean tap(float x, float y) {
        Path path = new Path();
        path.moveTo(x, y);
        return runStroke(path, 60);
    }

    public boolean swipe(float x1, float y1, float x2, float y2, long durationMs) {
        Path path = new Path();
        path.moveTo(x1, y1);
        path.lineTo(x2, y2);
        return runStroke(path, Math.max(80, Math.min(durationMs, 3000)));
    }

    private static class StrokeCallback extends GestureResultCallback {
        private final AtomicBoolean ok;
        private final CountDownLatch latch;

        StrokeCallback(AtomicBoolean ok, CountDownLatch latch) {
            this.ok = ok;
            this.latch = latch;
        }

        @Override
        public void onCompleted(GestureDescription gestureDescription) {
            ok.set(true);
            latch.countDown();
        }

        @Override
        public void onCancelled(GestureDescription gestureDescription) {
            ok.set(false);
            latch.countDown();
        }
    }

    private boolean runStroke(Path path, long durationMs) {
        GestureDescription.Builder gb = new GestureDescription.Builder();
        gb.addStroke(new GestureDescription.StrokeDescription(path, 0, durationMs));
        CountDownLatch latch = new CountDownLatch(1);
        AtomicBoolean ok = new AtomicBoolean(false);
        boolean dispatched = dispatchGesture(gb.build(), new StrokeCallback(ok, latch), null);
        if (!dispatched) return false;
        try {
            latch.await(5, TimeUnit.SECONDS);
        } catch (InterruptedException ignored) {}
        return ok.get();
    }

    public boolean runGlobal(String action) {
        if ("HOME".equalsIgnoreCase(action)) return performGlobalAction(GLOBAL_ACTION_HOME);
        if ("BACK".equalsIgnoreCase(action)) return performGlobalAction(GLOBAL_ACTION_BACK);
        if ("RECENTS".equalsIgnoreCase(action)) return performGlobalAction(GLOBAL_ACTION_RECENTS);
        if ("NOTIFICATIONS".equalsIgnoreCase(action)) return performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS);
        return false;
    }
}
