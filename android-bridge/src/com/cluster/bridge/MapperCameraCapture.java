package com.cluster.bridge;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.ImageFormat;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CameraMetadata;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.CaptureResult;
import android.hardware.camera2.TotalCaptureResult;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Base64;
import android.util.Size;
import android.util.SizeF;
import android.view.Surface;
import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

public class MapperCameraCapture {
    private static class OpenStateCallback extends CameraDevice.StateCallback {
        private final MapperCameraCapture owner;
        private final CountDownLatch latch;
        private final AtomicReference<CameraDevice> devRef;

        OpenStateCallback(MapperCameraCapture owner, CountDownLatch latch, AtomicReference<CameraDevice> devRef) {
            this.owner = owner;
            this.latch = latch;
            this.devRef = devRef;
        }

        @Override
        public void onOpened(CameraDevice camera) {
            devRef.set(camera);
            latch.countDown();
        }

        @Override
        public void onDisconnected(CameraDevice camera) {
            camera.close();
            if (owner.cameraDevice == camera) owner.cameraDevice = null;
            latch.countDown();
        }

        @Override
        public void onError(CameraDevice camera, int error) {
            camera.close();
            if (owner.cameraDevice == camera) owner.cameraDevice = null;
            latch.countDown();
        }
    }

    private static class SessionStateCallback extends CameraCaptureSession.StateCallback {
        private final CountDownLatch latch;
        private final AtomicReference<CameraCaptureSession> sessRef;

        SessionStateCallback(CountDownLatch latch, AtomicReference<CameraCaptureSession> sessRef) {
            this.latch = latch;
            this.sessRef = sessRef;
        }

        @Override
        public void onConfigured(CameraCaptureSession session) {
            sessRef.set(session);
            latch.countDown();
        }

        @Override
        public void onConfigureFailed(CameraCaptureSession session) {
            latch.countDown();
        }
    }

    private static class FocusCaptureCallback extends CameraCaptureSession.CaptureCallback {
        private final MapperCameraCapture owner;
        private final AtomicReference<Double> focusRef;

        FocusCaptureCallback(MapperCameraCapture owner, AtomicReference<Double> focusRef) {
            this.owner = owner;
            this.focusRef = focusRef;
        }

        @Override
        public void onCaptureCompleted(CameraCaptureSession session, CaptureRequest request, TotalCaptureResult result) {
            Float fd = result.get(CaptureResult.LENS_FOCUS_DISTANCE);
            if (fd != null) {
                owner.lastFocusDiopters = (double) fd;
                if (focusRef != null) focusRef.set((double) fd);
            }
        }
    }

    private final Context context;
    private HandlerThread camThread;
    private Handler camHandler;

    private CameraDevice cameraDevice;
    private CameraCaptureSession captureSession;
    private ImageReader imageReader;
    private Surface previewSurface;
    private String rearCameraId;
    private Size captureSize = new Size(1280, 960);

    private double focalLengthMm = 0;
    private double fovHDeg = 66.0;
    private double fovVDeg = 52.0;
    private float[] intrinsicsArr = null;

    private volatile Double lastFocusDiopters = null;
    private final Object captureLock = new Object();

    public MapperCameraCapture(Context context) {
        this.context = context.getApplicationContext();
    }

    private synchronized void ensureThread() {
        if (camThread == null) {
            camThread = new HandlerThread("ClusterMapperCamera2");
            camThread.start();
            camHandler = new Handler(camThread.getLooper());
        }
    }

    public boolean hasCameraPermission() {
        return context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
    }

    public JSONObject getMetadataJson() throws Exception {
        JSONObject o = new JSONObject();
        o.put("hasPermission", hasCameraPermission());
        o.put("cameraId", rearCameraId != null ? rearCameraId : "");
        o.put("width", captureSize.getWidth());
        o.put("height", captureSize.getHeight());
        o.put("focalLengthMm", Math.round(focalLengthMm * 100.0) / 100.0);
        o.put("fovHDeg", Math.round(fovHDeg * 10.0) / 10.0);
        o.put("fovVDeg", Math.round(fovVDeg * 10.0) / 10.0);
        if (lastFocusDiopters != null && lastFocusDiopters > 0.05) {
            double distM = 1.0 / lastFocusDiopters;
            o.put("focusDistanceFt", Math.round(distM * 3.28084 * 100.0) / 100.0);
        }
        if (intrinsicsArr != null && intrinsicsArr.length >= 4) {
            JSONArray ia = new JSONArray();
            for (float v : intrinsicsArr) ia.put(Math.round(v * 100.0) / 100.0);
            o.put("intrinsics", ia);
        }
        return o;
    }

    public synchronized void setPreviewSurface(Surface surface) {
        this.previewSurface = surface;
        if (surface != null) {
            try {
                openRearCamera();
            } catch (Throwable ignored) {}
        } else {
            closeSessionOnly();
        }
    }

    private void closeSessionOnly() {
        try {
            if (captureSession != null) {
                captureSession.close();
                captureSession = null;
            }
        } catch (Throwable ignored) {}
    }

    public synchronized void release() {
        closeSessionOnly();
        try {
            if (cameraDevice != null) {
                cameraDevice.close();
                cameraDevice = null;
            }
        } catch (Throwable ignored) {}
        try {
            if (imageReader != null) {
                imageReader.close();
                imageReader = null;
            }
        } catch (Throwable ignored) {}
        if (camThread != null) {
            camThread.quitSafely();
            camThread = null;
            camHandler = null;
        }
    }

    private void discoverRearCamera(CameraManager cm) throws Exception {
        if (rearCameraId != null) return;
        for (String id : cm.getCameraIdList()) {
            CameraCharacteristics cc = cm.getCameraCharacteristics(id);
            Integer facing = cc.get(CameraCharacteristics.LENS_FACING);
            if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) {
                rearCameraId = id;
                readCharacteristics(cc);
                return;
            }
        }
        String[] all = cm.getCameraIdList();
        if (all.length > 0) {
            rearCameraId = all[0];
            readCharacteristics(cm.getCameraCharacteristics(rearCameraId));
        }
    }

    private void readCharacteristics(CameraCharacteristics cc) {
        try {
            float[] focals = cc.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS);
            SizeF phys = cc.get(CameraCharacteristics.SENSOR_INFO_PHYSICAL_SIZE);
            if (focals != null && focals.length > 0) {
                focalLengthMm = focals[0];
                if (phys != null && focalLengthMm > 0.1) {
                    fovHDeg = Math.toDegrees(2.0 * Math.atan(phys.getWidth() / (2.0 * focalLengthMm)));
                    fovVDeg = Math.toDegrees(2.0 * Math.atan(phys.getHeight() / (2.0 * focalLengthMm)));
                }
            }
            intrinsicsArr = cc.get(CameraCharacteristics.LENS_INTRINSIC_CALIBRATION);
            StreamConfigurationMap map = cc.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
            if (map != null) {
                Size[] sizes = map.getOutputSizes(ImageFormat.JPEG);
                if (sizes != null && sizes.length > 0) {
                    Size best = sizes[0];
                    int bestDiff = Integer.MAX_VALUE;
                    for (Size s : sizes) {
                        int diff = Math.abs(s.getWidth() - 1280) + Math.abs(s.getHeight() - 960);
                        if (s.getWidth() <= 1920 && s.getWidth() >= 640 && diff < bestDiff) {
                            best = s;
                            bestDiff = diff;
                        }
                    }
                    captureSize = best;
                }
            }
        } catch (Throwable ignored) {}
    }

    private boolean openRearCamera() throws Exception {
        if (!hasCameraPermission()) return false;
        ensureThread();
        CameraManager cm = (CameraManager) context.getSystemService(Context.CAMERA_SERVICE);
        if (cm == null) return false;
        discoverRearCamera(cm);
        if (rearCameraId == null) return false;

        if (imageReader == null || imageReader.getWidth() != captureSize.getWidth()) {
            if (imageReader != null) imageReader.close();
            imageReader = ImageReader.newInstance(captureSize.getWidth(), captureSize.getHeight(), ImageFormat.JPEG, 2);
        }

        if (cameraDevice == null) {
            CountDownLatch openLatch = new CountDownLatch(1);
            AtomicReference<CameraDevice> devRef = new AtomicReference<>();
            cm.openCamera(rearCameraId, new OpenStateCallback(this, openLatch, devRef), camHandler);
            openLatch.await(4, TimeUnit.SECONDS);
            cameraDevice = devRef.get();
        }
        if (cameraDevice == null) return false;

        closeSessionOnly();
        List<Surface> surfaces = new ArrayList<>();
        surfaces.add(imageReader.getSurface());
        if (previewSurface != null) surfaces.add(previewSurface);

        CountDownLatch sessLatch = new CountDownLatch(1);
        AtomicReference<CameraCaptureSession> sessRef = new AtomicReference<>();
        cameraDevice.createCaptureSession(surfaces, new SessionStateCallback(sessLatch, sessRef), camHandler);
        sessLatch.await(4, TimeUnit.SECONDS);
        captureSession = sessRef.get();
        if (captureSession == null) return false;

        if (previewSurface != null) {
            CaptureRequest.Builder prev = cameraDevice.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            prev.addTarget(previewSurface);
            prev.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            captureSession.setRepeatingRequest(prev.build(), new FocusCaptureCallback(this, null), camHandler);
        }
        return true;
    }

    public JSONObject captureKeyframeJpeg() throws Exception {
        synchronized (captureLock) {
            if (!hasCameraPermission()) {
                return new JSONObject().put("ok", false).put("error", "CAMERA permission not granted on Android");
            }
            if (cameraDevice == null || captureSession == null || imageReader == null) {
                if (!openRearCamera()) {
                    return new JSONObject().put("ok", false).put("error", "Unable to open rear Camera2 device");
                }
            }

            CountDownLatch imgLatch = new CountDownLatch(1);
            AtomicReference<byte[]> jpegRef = new AtomicReference<>();
            AtomicReference<Double> focusRef = new AtomicReference<>();

            imageReader.setOnImageAvailableListener(reader -> {
                try (Image img = reader.acquireLatestImage()) {
                    if (img != null) {
                        ByteBuffer buf = img.getPlanes()[0].getBuffer();
                        byte[] bytes = new byte[buf.remaining()];
                        buf.get(bytes);
                        jpegRef.compareAndSet(null, bytes);
                    }
                } catch (Throwable ignored) {}
                imgLatch.countDown();
            }, camHandler);

            CaptureRequest.Builder cap = cameraDevice.createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE);
            cap.addTarget(imageReader.getSurface());
            if (previewSurface != null) cap.addTarget(previewSurface);
            cap.set(CaptureRequest.CONTROL_AF_MODE, CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            cap.set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_ON);
            cap.set(CaptureRequest.JPEG_QUALITY, (byte) 84);

            captureSession.capture(cap.build(), new FocusCaptureCallback(this, focusRef), camHandler);

            imgLatch.await(4, TimeUnit.SECONDS);
            byte[] jpeg = jpegRef.get();
            if (previewSurface == null) {
                release();
            }
            if (jpeg == null || jpeg.length == 0) {
                return new JSONObject().put("ok", false).put("error", "Camera2 still capture timed out");
            }

            JSONObject res = getMetadataJson();
            res.put("ok", true);
            res.put("ts", System.currentTimeMillis());
            Double fd = focusRef.get() != null ? focusRef.get() : lastFocusDiopters;
            if (fd != null && fd > 0.05) {
                double distM = 1.0 / fd;
                res.put("focusDistanceFt", Math.round(distM * 3.28084 * 100.0) / 100.0);
            }
            res.put("jpegBytes", jpeg.length);
            res.put("jpegBase64", Base64.encodeToString(jpeg, Base64.NO_WRAP));
            return res;
        }
    }
}
