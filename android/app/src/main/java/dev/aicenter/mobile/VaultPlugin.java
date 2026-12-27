package dev.aicenter.mobile;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 本机凭据保险箱（对齐 SigninHub l5）。
 *
 * - 密钥在 AndroidKeyStore 内生成，不可导出；AES-256-GCM，无需锁屏认证。
 * - 密文令牌：enc:v1: + Base64(12B IV || ciphertext+GCM tag)，NO_WRAP。
 * - 解密失败不删密文：回 ok:false，由 H5 提示用户重新填写；同时丢弃内存密钥引用，
 *   下次调用重新从 KeyStore 读取（KeyStore 密钥本身一般仍在）。
 * - 加密连续失败只计数并拒绝，绝不把明文落盘。
 */
@CapacitorPlugin(name = "VaultPlugin")
public class VaultPlugin extends Plugin {

    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "aicenter_secrets_v1";
    private static final String PREFIX = "enc:v1:";
    private static final int GCM_IV_LEN = 12;
    private static final int GCM_TAG_BITS = 128;

    private SecretKey cachedKey = null;
    private int encryptFailures = 0;

    private SecretKey getOrCreateKey() throws Exception {
        if (cachedKey != null) return cachedKey;

        KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
        ks.load(null);

        if (ks.containsAlias(KEY_ALIAS)) {
            cachedKey = (SecretKey) ks.getKey(KEY_ALIAS, null);
            return cachedKey;
        }

        KeyGenerator kg = KeyGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setUserAuthenticationRequired(false)
                .build();
        kg.init(spec);
        cachedKey = kg.generateKey();
        return cachedKey;
    }

    @PluginMethod
    public void encrypt(PluginCall call) {
        String plain = call.getString("plain", "");
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
            byte[] iv = cipher.getIV();
            byte[] ct = cipher.doFinal(plain.getBytes("UTF-8"));

            byte[] all = new byte[iv.length + ct.length];
            System.arraycopy(iv, 0, all, 0, iv.length);
            System.arraycopy(ct, 0, all, iv.length, ct.length);

            String token = PREFIX + Base64.encodeToString(all, Base64.NO_WRAP);
            encryptFailures = 0;

            JSObject ret = new JSObject();
            ret.put("token", token);
            call.resolve(ret);
        } catch (Exception e) {
            encryptFailures++;
            cachedKey = null;
            call.reject("本机密钥不可用，请重启 App 后重试", "vault-encrypt-failed", e);
        }
    }

    @PluginMethod
    public void decrypt(PluginCall call) {
        String token = call.getString("token", "");
        JSObject ret = new JSObject();

        // 非 enc:v1 前缀按历史明文直通（兼容）。
        if (token == null || !token.startsWith(PREFIX)) {
            ret.put("ok", true);
            ret.put("plain", token == null ? "" : token);
            call.resolve(ret);
            return;
        }

        try {
            byte[] all = Base64.decode(token.substring(PREFIX.length()), Base64.NO_WRAP);
            if (all.length <= GCM_IV_LEN) {
                throw new IllegalArgumentException("ciphertext too short");
            }
            byte[] iv = new byte[GCM_IV_LEN];
            System.arraycopy(all, 0, iv, 0, GCM_IV_LEN);

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(),
                    new GCMParameterSpec(GCM_TAG_BITS, iv));
            byte[] pt = cipher.doFinal(all, GCM_IV_LEN, all.length - GCM_IV_LEN);

            ret.put("ok", true);
            ret.put("plain", new String(pt, "UTF-8"));
            call.resolve(ret);
        } catch (Exception e) {
            // 保留原密文，仅清空内存密钥缓存；上层收到 ok:false 后提示重填。
            cachedKey = null;
            ret.put("ok", false);
            ret.put("plain", "");
            ret.put("error", "decrypt_failed");
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void cryptoReset(PluginCall call) {
        try {
            KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
            ks.load(null);
            if (ks.containsAlias(KEY_ALIAS)) {
                ks.deleteEntry(KEY_ALIAS);
            }
        } catch (Exception ignored) {
            // 删除失败也清内存引用，让下次重新生成。
        }
        cachedKey = null;
        encryptFailures = 0;

        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }
}
