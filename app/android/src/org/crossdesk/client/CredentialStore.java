package org.crossdesk.client;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.webkit.JavascriptInterface;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

public final class CredentialStore {
    private static final String KEY_ALIAS = "CrossDesk.Android.Credentials";
    private final SharedPreferences storage;

    CredentialStore(Context context) {
        storage = context.getSharedPreferences("crossdesk_encrypted_credentials", Context.MODE_PRIVATE);
    }

    private SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        SecretKey stored = (SecretKey) store.getKey(KEY_ALIAS, null);
        if (stored != null) return stored;

        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build());
        return generator.generateKey();
    }

    private boolean validName(String name) {
        return name != null && name.length() <= 2200 &&
            (name.startsWith("server:wss://") || name.startsWith("server:ws://")
                || name.startsWith("pc:wss://") || name.startsWith("pc:ws://")
                || name.startsWith("lan:wss://") || name.startsWith("lan:ws://")
                || name.startsWith("lan:local|") || name.startsWith("lan:device|"));
    }

    @JavascriptInterface
    public synchronized String read(String name) {
        if (!validName(name)) return null;
        String encoded = storage.getString(name, null);
        if (encoded == null) return null;
        try {
            String[] parts = encoded.split(":", 2);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
            cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
            return new String(cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
        } catch (Exception error) {
            return null;
        }
    }

    @JavascriptInterface
    public synchronized boolean write(String name, String value) {
        if (!validName(name) || value == null || value.isEmpty() || value.length() > 256) return false;
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key());
            cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
            byte[] encrypted = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
            String encoded = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + ":"
                + Base64.encodeToString(encrypted, Base64.NO_WRAP);
            return storage.edit().putString(name, encoded).commit();
        } catch (Exception error) {
            return false;
        }
    }

    @JavascriptInterface
    public synchronized void remove(String name) {
        if (validName(name)) storage.edit().remove(name).commit();
    }
}
