package com.cluster.bridge;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.net.wifi.ScanResult;
import android.net.wifi.WifiManager;
import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

public class SensorMonitor implements SensorEventListener {
    private static final long VIBRATION_WINDOW_MS = 3000L;

    private static final class PeakSample {
        final long ts;
        final double mag;

        PeakSample(long ts, double mag) {
            this.ts = ts;
            this.mag = mag;
        }
    }

    private final Context context;
    private SensorManager sensorManager;
    private final List<Sensor> registeredSensors = new ArrayList<>();
    private final Set<String> availableNames = new LinkedHashSet<>();
    private final Deque<PeakSample> vibrationSamples = new ArrayDeque<>();

    private boolean started = false;
    private boolean highRateMode = false;
    private long lastUpdateTs = 0L;
    private float proximityMaxRange = 5.0f;

    private Double lux = null;
    private Double pressureHpa = null;
    private Double pressureBaselineHpa = null;
    private Double altitudeDeltaFt = null;
    private Double proximityCm = null;
    private Boolean proximityNear = null;
    private Double accelX = null;
    private Double accelY = null;
    private Double accelZ = null;
    private Double accelMag = null;
    private Double vibrationMag = null;
    private Double gyroMag = null;
    private Double magneticUt = null;
    private Double ambientTempC = null;
    private Double humidityPct = null;
    private Long steps = null;

    // 6DoF pose + Pedestrian Dead Reckoning (PDR)
    private final float[] quat = new float[]{0f, 0f, 0f, 1f};
    private boolean hasOrientation = false;
    private double azimuthDeg = 0.0;
    private double pitchDeg = 0.0;
    private double rollDeg = 0.0;

    private int pdrFloor = 1;
    private double pdrX = 560.0;
    private double pdrY = 260.0;
    private double strideFt = 2.3;
    private double unitsPerFoot = 10.0;
    private double northOffsetDeg = 0.0;
    private int walkStepCount = 0;

    // Accel fallback step detector if hardware STEP_DETECTOR isn't present
    private boolean hasHardwareStepDetector = false;
    private double emaAccel = 9.81;
    private long lastAccelStepMs = 0L;

    public SensorMonitor(Context context) {
        this.context = context.getApplicationContext();
    }

    public synchronized void start() {
        startWithRate(highRateMode);
    }

    public synchronized void setHighRate(boolean highRate) {
        if (this.highRateMode == highRate && started) return;
        this.highRateMode = highRate;
        if (started) {
            stop();
            startWithRate(highRate);
        }
    }

    private synchronized void startWithRate(boolean highRate) {
        if (started) return;
        sensorManager = (SensorManager) context.getSystemService(Context.SENSOR_SERVICE);
        if (sensorManager == null) return;

        registeredSensors.clear();
        availableNames.clear();
        hasHardwareStepDetector = false;

        int fastRate = highRate ? SensorManager.SENSOR_DELAY_GAME : SensorManager.SENSOR_DELAY_NORMAL;

        registerSensor(Sensor.TYPE_LIGHT, "light", SensorManager.SENSOR_DELAY_NORMAL);
        registerSensor(Sensor.TYPE_PRESSURE, "pressure", fastRate);
        Sensor prox = registerSensor(Sensor.TYPE_PROXIMITY, "proximity", SensorManager.SENSOR_DELAY_NORMAL);
        if (prox != null) {
            proximityMaxRange = prox.getMaximumRange();
        }
        registerSensor(Sensor.TYPE_ACCELEROMETER, "accelerometer", fastRate);
        registerSensor(Sensor.TYPE_LINEAR_ACCELERATION, "linear_acceleration", fastRate);
        registerSensor(Sensor.TYPE_GYROSCOPE, "gyroscope", fastRate);
        registerSensor(Sensor.TYPE_MAGNETIC_FIELD, "magnetic_field", fastRate);
        registerSensor(Sensor.TYPE_ROTATION_VECTOR, "rotation_vector", fastRate);
        registerSensor(Sensor.TYPE_AMBIENT_TEMPERATURE, "ambient_temperature", SensorManager.SENSOR_DELAY_NORMAL);
        registerSensor(Sensor.TYPE_RELATIVE_HUMIDITY, "relative_humidity", SensorManager.SENSOR_DELAY_NORMAL);
        registerSensor(Sensor.TYPE_STEP_COUNTER, "step_counter", SensorManager.SENSOR_DELAY_NORMAL);
        if (registerSensor(Sensor.TYPE_STEP_DETECTOR, "step_detector", SensorManager.SENSOR_DELAY_FASTEST) != null) {
            hasHardwareStepDetector = true;
        }

        started = true;
    }

    private Sensor registerSensor(int type, String label, int rateUs) {
        if (sensorManager == null) return null;
        Sensor sensor = sensorManager.getDefaultSensor(type);
        if (sensor == null) return null;
        try {
            if (sensorManager.registerListener(this, sensor, rateUs)) {
                registeredSensors.add(sensor);
                availableNames.add(label);
                return sensor;
            }
        } catch (Throwable ignored) {}
        return null;
    }

    public synchronized void stop() {
        started = false;
        if (sensorManager != null) {
            try {
                sensorManager.unregisterListener(this);
            } catch (Throwable ignored) {}
        }
        registeredSensors.clear();
    }

    public synchronized void setAnchor(int floor, double x, double y, Double strideFtOpt, Double northOffsetOpt, Double unitsPerFootOpt) {
        if (floor >= 1) this.pdrFloor = floor;
        if (Double.isFinite(x)) this.pdrX = x;
        if (Double.isFinite(y)) this.pdrY = y;
        if (strideFtOpt != null && strideFtOpt > 0.5 && strideFtOpt < 6.0) this.strideFt = strideFtOpt;
        if (northOffsetOpt != null && Double.isFinite(northOffsetOpt)) this.northOffsetDeg = northOffsetOpt;
        if (unitsPerFootOpt != null && unitsPerFootOpt > 1.0 && unitsPerFootOpt < 60.0) this.unitsPerFoot = unitsPerFootOpt;
        if (pressureHpa != null && pressureHpa > 800.0) {
            pressureBaselineHpa = pressureHpa;
            altitudeDeltaFt = 0.0;
        }
    }

    public synchronized void resetPressureBaseline() {
        if (pressureHpa != null && pressureHpa > 800.0) {
            pressureBaselineHpa = pressureHpa;
            altitudeDeltaFt = 0.0;
        }
    }

    @Override
    public synchronized void onSensorChanged(SensorEvent event) {
        if (event == null || event.sensor == null || event.values == null || event.values.length == 0) {
            return;
        }
        long now = System.currentTimeMillis();
        lastUpdateTs = now;
        int type = event.sensor.getType();
        float[] v = event.values;

        switch (type) {
            case Sensor.TYPE_LIGHT:
                lux = round2(v[0]);
                break;
            case Sensor.TYPE_PRESSURE:
                pressureHpa = round2(v[0]);
                if (pressureBaselineHpa == null && v[0] > 800.0f) {
                    pressureBaselineHpa = (double) v[0];
                }
                if (pressureBaselineHpa != null && pressureBaselineHpa > 800.0) {
                    double altM = 44330.0 * (1.0 - Math.pow((double) v[0] / pressureBaselineHpa, 1.0 / 5.255));
                    altitudeDeltaFt = round2(altM * 3.28084);
                }
                break;
            case Sensor.TYPE_PROXIMITY: {
                double dist = round2(v[0]);
                proximityCm = dist;
                proximityNear = v[0] < Math.min(5.0f, proximityMaxRange);
                break;
            }
            case Sensor.TYPE_ACCELEROMETER:
                if (v.length >= 3) {
                    accelX = round2(v[0]);
                    accelY = round2(v[1]);
                    accelZ = round2(v[2]);
                    double mag = Math.sqrt((double) v[0] * v[0] + (double) v[1] * v[1] + (double) v[2] * v[2]);
                    accelMag = round2(mag);
                    if (!hasHardwareStepDetector) {
                        emaAccel = emaAccel * 0.85 + mag * 0.15;
                        if (mag - emaAccel > 1.45 && (now - lastAccelStepMs) > 360L) {
                            lastAccelStepMs = now;
                            applyPdrStep();
                        }
                    }
                }
                break;
            case Sensor.TYPE_LINEAR_ACCELERATION:
                if (v.length >= 3) {
                    double mag = round3(Math.sqrt((double) v[0] * v[0] + (double) v[1] * v[1] + (double) v[2] * v[2]));
                    vibrationMag = mag;
                    vibrationSamples.addLast(new PeakSample(now, mag));
                    pruneVibration(now);
                }
                break;
            case Sensor.TYPE_GYROSCOPE:
                if (v.length >= 3) {
                    gyroMag = round3(Math.sqrt((double) v[0] * v[0] + (double) v[1] * v[1] + (double) v[2] * v[2]));
                }
                break;
            case Sensor.TYPE_MAGNETIC_FIELD:
                if (v.length >= 3) {
                    magneticUt = round2(Math.sqrt((double) v[0] * v[0] + (double) v[1] * v[1] + (double) v[2] * v[2]));
                }
                break;
            case Sensor.TYPE_ROTATION_VECTOR: {
                float[] rm = new float[9];
                float[] ori = new float[3];
                SensorManager.getRotationMatrixFromVector(rm, v);
                SensorManager.getOrientation(rm, ori);
                SensorManager.getQuaternionFromVector(quat, v);
                double az = Math.toDegrees(ori[0]);
                if (az < 0) az += 360.0;
                azimuthDeg = round2(az);
                pitchDeg = round2(Math.toDegrees(ori[1]));
                rollDeg = round2(Math.toDegrees(ori[2]));
                hasOrientation = true;
                break;
            }
            case Sensor.TYPE_AMBIENT_TEMPERATURE:
                ambientTempC = round2(v[0]);
                break;
            case Sensor.TYPE_RELATIVE_HUMIDITY:
                humidityPct = round2(v[0]);
                break;
            case Sensor.TYPE_STEP_COUNTER:
                steps = Math.round((double) v[0]);
                break;
            case Sensor.TYPE_STEP_DETECTOR:
                applyPdrStep();
                break;
            default:
                break;
        }
    }

    private void applyPdrStep() {
        walkStepCount++;
        double headingRad = Math.toRadians((azimuthDeg + northOffsetDeg) % 360.0);
        double distSvg = strideFt * unitsPerFoot;
        // SVG map coordinates: 0 deg = North (-Y), 90 deg = East (+X)
        pdrX = Math.max(0.0, Math.min(2000.0, pdrX + Math.sin(headingRad) * distSvg));
        pdrY = Math.max(0.0, Math.min(2000.0, pdrY - Math.cos(headingRad) * distSvg));
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
    }

    private void pruneVibration(long now) {
        long cutoff = now - VIBRATION_WINDOW_MS;
        while (!vibrationSamples.isEmpty() && vibrationSamples.peekFirst().ts < cutoff) {
            vibrationSamples.removeFirst();
        }
    }

    public JSONObject getWifiScanJson() throws Exception {
        JSONObject out = new JSONObject();
        JSONArray aps = new JSONArray();
        boolean permitted = context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        out.put("ok", true);
        out.put("hasLocationPermission", permitted);
        try {
            WifiManager wm = (WifiManager) context.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null && permitted) {
                List<ScanResult> list = wm.getScanResults();
                if (list != null) {
                    int count = 0;
                    for (ScanResult sr : list) {
                        if (sr == null || sr.BSSID == null) continue;
                        JSONObject o = new JSONObject();
                        o.put("bssid", sr.BSSID.toLowerCase());
                        o.put("ssid", sr.SSID != null ? sr.SSID : "");
                        o.put("rssi", sr.level);
                        o.put("freqMhz", sr.frequency);
                        aps.put(o);
                        if (++count >= 32) break;
                    }
                }
            }
        } catch (Throwable ignored) {}
        out.put("count", aps.length());
        out.put("aps", aps);
        return out;
    }

    public synchronized JSONObject getPoseSnapshotJson() throws Exception {
        JSONObject pdr = new JSONObject();
        pdr.put("floor", pdrFloor);
        pdr.put("x", round2(pdrX));
        pdr.put("y", round2(pdrY));
        pdr.put("walkSteps", walkStepCount);
        pdr.put("strideFt", strideFt);
        pdr.put("unitsPerFoot", unitsPerFoot);
        pdr.put("northOffsetDeg", northOffsetDeg);

        JSONObject pose = new JSONObject();
        pose.put("hasOrientation", hasOrientation);
        pose.put("azimuthDeg", azimuthDeg);
        pose.put("headingDeg", (azimuthDeg + northOffsetDeg) % 360.0);
        pose.put("pitchDeg", pitchDeg);
        pose.put("rollDeg", rollDeg);
        JSONArray qArr = new JSONArray();
        qArr.put(round3(quat[1]));
        qArr.put(round3(quat[2]));
        qArr.put(round3(quat[3]));
        qArr.put(round3(quat[0]));
        pose.put("quaternion", qArr);
        if (pressureHpa != null) pose.put("pressureHpa", pressureHpa);
        if (pressureBaselineHpa != null) pose.put("pressureBaselineHpa", round2(pressureBaselineHpa));
        if (altitudeDeltaFt != null) pose.put("altitudeDeltaFt", altitudeDeltaFt);

        JSONObject res = new JSONObject();
        res.put("ok", true);
        res.put("ts", System.currentTimeMillis());
        res.put("highRate", highRateMode);
        res.put("pose", pose);
        res.put("pdr", pdr);
        res.put("sensors", getSnapshotJson().getJSONObject("values"));
        res.put("wifi", getWifiScanJson());
        return res;
    }

    public synchronized JSONObject getSnapshotJson() throws Exception {
        long now = System.currentTimeMillis();
        pruneVibration(now);

        Double vibrationPeak = vibrationMag;
        for (PeakSample ps : vibrationSamples) {
            if (vibrationPeak == null || ps.mag > vibrationPeak) {
                vibrationPeak = ps.mag;
            }
        }

        JSONArray avail = new JSONArray();
        for (String s : availableNames) {
            avail.put(s);
        }

        JSONObject values = new JSONObject();
        putIfPresent(values, "lux", lux);
        putIfPresent(values, "pressureHpa", pressureHpa);
        putIfPresent(values, "altitudeDeltaFt", altitudeDeltaFt);
        putIfPresent(values, "proximityCm", proximityCm);
        if (proximityNear != null) values.put("proximityNear", proximityNear.booleanValue());
        putIfPresent(values, "accelX", accelX);
        putIfPresent(values, "accelY", accelY);
        putIfPresent(values, "accelZ", accelZ);
        putIfPresent(values, "accelMag", accelMag);
        putIfPresent(values, "vibrationMag", vibrationMag);
        putIfPresent(values, "vibrationPeak", vibrationPeak);
        putIfPresent(values, "gyroMag", gyroMag);
        putIfPresent(values, "magneticUt", magneticUt);
        putIfPresent(values, "ambientTempC", ambientTempC);
        putIfPresent(values, "humidityPct", humidityPct);
        if (hasOrientation) {
            values.put("azimuthDeg", azimuthDeg);
            values.put("pitchDeg", pitchDeg);
            values.put("rollDeg", rollDeg);
        }
        if (steps != null) values.put("steps", steps.longValue());

        JSONObject res = new JSONObject();
        res.put("ok", true);
        res.put("started", started);
        res.put("highRate", highRateMode);
        res.put("ts", lastUpdateTs > 0 ? lastUpdateTs : now);
        res.put("available", avail);
        res.put("values", values);
        return res;
    }

    private static void putIfPresent(JSONObject obj, String key, Double val) throws Exception {
        if (val != null && !Double.isNaN(val) && !Double.isInfinite(val)) {
            obj.put(key, val.doubleValue());
        }
    }

    private static double round2(double v) {
        return Math.round(v * 100.0) / 100.0;
    }

    private static double round3(double v) {
        return Math.round(v * 1000.0) / 1000.0;
    }
}
