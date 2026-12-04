package com.cluster.bridge;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;

public final class CryptoUtil {
    private static final SecureRandom RNG = new SecureRandom();

    private CryptoUtil() {}

    public static byte[] deriveBtKey(String clusterToken) throws Exception {
        if (clusterToken == null || clusterToken.isEmpty()) {
            throw new IllegalStateException("Cluster token missing for BT encryption");
        }
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        return md.digest((clusterToken + ":bt-mesh").getBytes(StandardCharsets.UTF_8));
    }

    public static byte[] encrypt(byte[] keyBytes, byte[] plaintext) throws Exception {
        byte[] iv = new byte[12];
        RNG.nextBytes(iv);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(keyBytes, "AES"), new GCMParameterSpec(128, iv));
        byte[] ct = cipher.doFinal(plaintext);
        byte[] out = new byte[iv.length + ct.length];
        System.arraycopy(iv, 0, out, 0, iv.length);
        System.arraycopy(ct, 0, out, iv.length, ct.length);
        return out;
    }

    public static byte[] decrypt(byte[] keyBytes, byte[] packet) throws Exception {
        if (packet == null || packet.length < 13) {
            throw new IllegalArgumentException("Invalid encrypted packet");
        }
        byte[] iv = new byte[12];
        System.arraycopy(packet, 0, iv, 0, 12);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(keyBytes, "AES"), new GCMParameterSpec(128, iv));
        return cipher.doFinal(packet, 12, packet.length - 12);
    }
}
