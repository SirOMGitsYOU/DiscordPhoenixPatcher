package com.discord.phoenixpatcher;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Map;

import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Seeds the legacy RPC cache the Phoenix alpha no longer fills in on fresh installs.
 *
 * Discord's RPC service still reads SharedPreferences "FastCacheStore" (token) and
 * "CacheStore" (socialRpcNetworkRequest), while the Phoenix client keeps its session in
 * "wasm_secure_storage" (AES-GCM, wrapped data key in "wasm_secure_key" plus the
 * AndroidKeyStore alias "wasm_storage")
 */
public final class RpcCacheProvider extends ContentProvider {
    private static final String KEY_PREFS = "wasm_secure_key";
    private static final String SECURE_PREFS = "wasm_secure_storage";
    private static final String FAST_PREFS = "FastCacheStore";
    private static final String CACHE_PREFS = "CacheStore";
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String KEYSTORE_ALIAS = "wasm_storage";
    private static final String RPC_CONFIG =
            "{\"apiBaseUrl\":\"https://discord.com/api/\",\"headers\":{}}";

    private static SharedPreferences.OnSharedPreferenceChangeListener listener;

    @Override
    public boolean onCreate() {
        final Context context = getContext();
        if (context == null) {
            return true;
        }
        seed(context);
        SharedPreferences secure = context.getSharedPreferences(SECURE_PREFS, Context.MODE_PRIVATE);
        if (listener == null) {
            listener = (preferences, key) -> {
                if (key != null && key.endsWith(":token")) {
                    seed(context);
                }
            };
        }
        secure.registerOnSharedPreferenceChangeListener(listener);
        return true;
    }

    private static void seed(Context context) {
        try {
            String token = readToken(context);
            if (token == null || token.isEmpty()) {
                return;
            }
            SharedPreferences fast = context.getSharedPreferences(FAST_PREFS, Context.MODE_PRIVATE);
            fast.edit()
                    .putInt("cache_version", 2)
                    .putString("token", "\"" + token + "\"")
                    .commit();
            context.getSharedPreferences(CACHE_PREFS, Context.MODE_PRIVATE)
                    .edit()
                    .putString("socialRpcNetworkRequest", RPC_CONFIG)
                    .commit();
        } catch (Exception ignored) {

        }
    }

    private static String readToken(Context context) throws Exception {
        SharedPreferences secure = context.getSharedPreferences(SECURE_PREFS, Context.MODE_PRIVATE);
        String keyId = activeUserId(context);
        if (!keyId.isEmpty()) {
            String token = decrypt(context, secure.getString(keyId + ":token", null));
            if (token == null) {
                token = decrypt(context, secure.getString("multi:" + keyId + ":token", null));
            }
            return token;
        }
        String token;
        for (Map.Entry<String, ?> entry : secure.getAll().entrySet()) {
            String key = entry.getKey();
            if (!key.endsWith(":token") || key.startsWith("multi:")) {
                continue;
            }
            token = decrypt(context, entry.getValue() instanceof String ? (String) entry.getValue() : null);
            if (token != null) {
                return token;
            }
        }
        for (Map.Entry<String, ?> entry : secure.getAll().entrySet()) {
            if (entry.getKey().endsWith(":token")) {
                token = decrypt(context, entry.getValue() instanceof String ? (String) entry.getValue() : null);
                if (token != null) {
                    return token;
                }
            }
        }
        return null;
    }

    private static String activeUserId(Context context) {
        try {
            String devicePrefs = context.getSharedPreferences("wasm_storage", Context.MODE_PRIVATE)
                    .getString("libdiscord.device_prefs", null);
            if (devicePrefs == null) {
                return "";
            }
            org.json.JSONObject root = new org.json.JSONObject(devicePrefs);
            String latch = root.optString("libdiscord.apex_launch_latch", null);
            if (latch == null) {
                return "";
            }
            return new org.json.JSONObject(latch).optString("active_user_id", "");
        } catch (Exception ignored) {
            return "";
        }
    }

    private static String decrypt(Context context, String sealed) throws Exception {
        if (sealed == null || !sealed.startsWith("2:")) {
            return null;
        }
        byte[] wrapped = Base64.decode(
                context.getSharedPreferences(KEY_PREFS, Context.MODE_PRIVATE).getString("data_key", ""),
                Base64.NO_WRAP);
        SecretKey dataKey = new SecretKeySpec(decryptGcm(keystoreKey(), wrapped), "AES");
        byte[] plain = decryptGcm(dataKey, Base64.decode(sealed.substring(2), Base64.NO_WRAP));
        return new String(plain, StandardCharsets.UTF_8);
    }

    private static SecretKey keystoreKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
        keyStore.load(null);
        KeyStore.Entry entry = keyStore.getEntry(KEYSTORE_ALIAS, null);
        if (!(entry instanceof KeyStore.SecretKeyEntry)) {
            return null;
        }
        return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
    }

    private static byte[] decryptGcm(SecretKey key, byte[] sealed) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, sealed, 0, 12));
        return cipher.doFinal(sealed, 12, sealed.length - 12);
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        return null;
    }

    @Override
    public String getType(Uri uri) {
        return null;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
