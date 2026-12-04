package com.cluster.bridge;

import org.json.JSONObject;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.Collections;

public final class JsonUtil {
    private JsonUtil() {}

    public static JSONObject error(String msg) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("error", msg != null ? msg : "Unknown error");
        } catch (Exception ignored) {}
        return o;
    }

    public static boolean isTailscaleIpv4(String ip) {
        if (ip == null) return false;
        String[] p = ip.split("\\.");
        if (p.length != 4) return false;
        try {
            int a = Integer.parseInt(p[0]);
            int b = Integer.parseInt(p[1]);
            return a == 100 && b >= 64 && b <= 127;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    public static boolean isChromeOsArcIpv4(String ip) {
        return ip != null && ip.startsWith("100.115.92.");
    }

    public static String[] detectIps() {
        String lanIp = null;
        String tailscaleIp = null;
        boolean tsFromTun = false;
        try {
            for (NetworkInterface nif : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                String name = nif.getName() != null ? nif.getName() : "";
                for (InetAddress addr : Collections.list(nif.getInetAddresses())) {
                    if (addr.isLoopbackAddress() || !(addr instanceof Inet4Address)) continue;
                    String ip = addr.getHostAddress();
                    if ((name.startsWith("tun") || name.startsWith("tailscale")) && isTailscaleIpv4(ip)) {
                        tailscaleIp = ip;
                        tsFromTun = true;
                    } else if (isTailscaleIpv4(ip) && !isChromeOsArcIpv4(ip)) {
                        if (tailscaleIp == null && !tsFromTun) {
                            tailscaleIp = ip;
                        }
                    } else if (!name.startsWith("tun") && !isTailscaleIpv4(ip) && !isChromeOsArcIpv4(ip)) {
                        if ("wlan0".equals(name) || lanIp == null) {
                            lanIp = ip;
                        }
                    }
                }
            }
        } catch (Exception ignored) {}
        return new String[]{ lanIp, tailscaleIp };
    }
}
