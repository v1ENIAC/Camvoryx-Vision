package net.camvoryx.vision;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

final class VisionStore {
    private static final String KEY = "camvoryx.vision.session";
    static final int[] RESOLUTIONS = {144, 240, 360, 480, 720, 1080, 1440, 2160};
    static final int[] DEFAULT_FPS = {5, 7, 10, 15, 10, 7, 5, 2};
    static final int[] FPS_LIMIT = {15, 15, 24, 30, 30, 30, 15, 5};
    private static final ArrayDeque<String> logs = new ArrayDeque<>();
    final SharedPreferences prefs;

    VisionStore(Context context) { prefs = context.getSharedPreferences("vision", Context.MODE_PRIVATE); }

    synchronized String deviceId() {
        String id = prefs.getString("deviceId", "");
        if (id.isEmpty()) {
            id = UUID.randomUUID().toString();
            prefs.edit().putString("deviceId", id).commit();
        }
        return id;
    }

    String name() { return prefs.getString("name", "Vision " + android.os.Build.MODEL); }
    String username() { return prefs.getString("username", ""); }
    void signOut() {
        prefs.edit().remove("session").remove("username").remove("automation").remove("automationEdit")
                .putBoolean("armed", false).commit();
    }

    static JSONObject automation(JSONObject input) {
        return json("reconnect", input.optBoolean("reconnect", true), "screen", input.optBoolean("screen", false),
                "visibleSeconds", Math.max(5, Math.min(3600, input.optInt("visibleSeconds", 120))),
                "dimSeconds", Math.max(5, Math.min(3600, input.optInt("dimSeconds", 60))));
    }

    JSONObject automation() {
        try { return automation(new JSONObject(prefs.getString("automation", "{}"))); }
        catch (JSONException malformed) { return automation(json()); }
    }

    String pendingAutomation() { return prefs.getString("automationEdit", ""); }

    void saveAutomation(JSONObject input, String edit) {
        prefs.edit().putString("automation", automation(input).toString()).putString("automationEdit", edit).apply();
    }

    private SecretKey key() throws Exception {
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        if (keys.containsAlias(KEY)) return (SecretKey) keys.getKey(KEY, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }

    void login(JSONObject data) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        String sealed = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + "." +
                Base64.encodeToString(cipher.doFinal(data.getString("token").getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
        prefs.edit().putString("session", sealed).putString("username", data.getString("username"))
                .putString("name", data.getString("name")).putInt("deviceCount", data.optInt("deviceCount")).commit();
    }

    String token() {
        String sealed = prefs.getString("session", "");
        if (sealed.isEmpty()) return "";
        try {
            String[] fields = sealed.split("\\.");
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(fields[0], Base64.NO_WRAP)));
            return new String(cipher.doFinal(Base64.decode(fields[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
        } catch (Exception error) {
            log("Oturum cihazın güvenli deposundan okunamadı.");
            return "";
        }
    }

    static JSONObject json(Object... entries) {
        JSONObject json = new JSONObject();
        try { for (int i = 0; i < entries.length; i += 2) json.put((String) entries[i], entries[i + 1]); }
        catch (JSONException error) { throw new IllegalArgumentException(error); }
        return json;
    }

    static synchronized void log(String text) {
        if (logs.size() == 250) logs.removeFirst();
        logs.addLast(Instant.now() + " " + text);
        IncidentReports.checkpoint(VisionStore::logs);
    }

    static synchronized String logs() { return String.join("\n", logs); }

    record Level(int height, int fps) {
        int bitrate(boolean slow) {
            int base = switch (height) {
                case 144 -> 130; case 240 -> 230; case 360 -> 400; case 480 -> 660;
                case 720 -> 1050; case 1080 -> 1800; case 1440 -> 2700; default -> 3700;
            };
            return base * (slow ? 650 : 1000);
        }
    }

    static final class Config {
        final String facing;
        final boolean mic;
        final boolean slow;
        final boolean batterySaver;
        final List<Level> levels = new ArrayList<>();
        final JSONArray rows = new JSONArray();

        Config(JSONObject input) {
            this(input, false);
        }

        Config(JSONObject input, boolean defaultBatterySaver) {
            facing = "front".equals(input.optString("camera")) ? "front" : "back";
            mic = input.optBoolean("mic", false);
            slow = "slow".equals(input.optString("profile"));
            batterySaver = input.optBoolean("batterySaver", defaultBatterySaver);
            JSONArray inputRows = input.optJSONArray("levels");
            for (int i = 0; i < RESOLUTIONS.length; i++) {
                JSONObject row = inputRows == null ? null : inputRows.optJSONObject(i);
                boolean enabled = row == null ? (i != 1 && i < 6) : row.optBoolean("enabled");
                int fps = row == null ? DEFAULT_FPS[i] : Math.max(1, Math.min(FPS_LIMIT[i], row.optInt("fps", DEFAULT_FPS[i])));
                rows.put(json("enabled", enabled, "fps", fps));
                if (enabled) levels.add(new Level(RESOLUTIONS[i], fps));
            }
        }

        JSONObject toJson() { return toJson(batterySaver); }

        JSONObject toJson(boolean batterySaver) {
            return json("camera", facing, "mic", mic, "profile", slow ? "slow" : "normal",
                    "batterySaver", batterySaver, "levels", rows);
        }
    }
}
