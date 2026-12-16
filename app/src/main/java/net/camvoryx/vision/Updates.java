package net.camvoryx.vision;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;
import java.util.function.IntConsumer;

final class Updates {
    static final String REPO = "https://github.com/v1ENIAC/Camvoryx-Vision/releases/";
    static final String API = "https://api.github.com/repos/v1ENIAC/Camvoryx-Vision/releases/latest";
    private static final OkHttpClient HTTP = new OkHttpClient.Builder().build();
    private static final long LIMIT = 160L * 1024 * 1024;
    record Release(int code, String name, String url, String sha256) {}

    static Release check() throws Exception {
        Request request = new Request.Builder().url(API).header("Accept", "application/vnd.github+json").build();
        try (Response response = HTTP.newCall(request).execute()) {
            if (response.code() == 404) return null;
            if (!response.isSuccessful() || response.body() == null) throw new IOException("GitHub sürümleri alınamadı.");
            JSONObject release = new JSONObject(response.body().string());
            JSONArray assets = release.getJSONArray("assets");
            String manifestUrl = null;
            for (int i = 0; i < assets.length(); i++) {
                JSONObject asset = assets.getJSONObject(i);
                if ("vision-update.json".equals(asset.optString("name"))) manifestUrl = asset.optString("browser_download_url");
            }
            if (manifestUrl == null || !manifestUrl.startsWith(REPO + "download/")) return null;
            try (Response manifest = HTTP.newCall(new Request.Builder().url(manifestUrl).build()).execute()) {
                if (!manifest.isSuccessful() || manifest.body() == null) throw new IOException("Güncelleme bilgisi alınamadı.");
                JSONObject data = new JSONObject(manifest.body().string());
                int version = data.getInt("versionCode");
                if (version <= BuildConfig.VERSION_CODE) return null;
                String apk = data.getString("apkUrl");
                String hash = data.getString("sha256").toLowerCase(Locale.ROOT);
                if (!apk.startsWith(REPO + "download/") || !hash.matches("[a-f0-9]{64}") ||
                        !BuildConfig.APPLICATION_ID.equals(data.optString("packageName"))) {
                    throw new IOException("Vision güncelleme paketi doğrulanamadı.");
                }
                return new Release(version, data.getString("versionName"), apk, hash);
            }
        }
    }

    static void download(Context context, Release release, IntConsumer progress) throws Exception {
        File temporary = new File(context.getCacheDir(), "update.part.apk");
        File output = new File(context.getCacheDir(), "update.apk");
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (Response response = HTTP.newCall(new Request.Builder().url(release.url()).build()).execute()) {
            if (!response.isSuccessful() || response.body() == null) throw new IOException("APK indirilemedi.");
            long expected = response.body().contentLength();
            if (expected > LIMIT) throw new IOException("APK boyutu desteklenmiyor.");
            try (InputStream input = response.body().byteStream(); FileOutputStream file = new FileOutputStream(temporary)) {
                byte[] buffer = new byte[32768];
                long bytes = 0;
                int last = -1;
                for (int read; (read = input.read(buffer)) != -1; ) {
                    bytes += read;
                    if (bytes > LIMIT) throw new IOException("APK boyutu desteklenmiyor.");
                    file.write(buffer, 0, read);
                    digest.update(buffer, 0, read);
                    int percent = expected > 0 ? (int) Math.min(99, bytes * 100 / expected) : 0;
                    if (percent != last) { progress.accept(percent); last = percent; }
                }
            }
            if (!hex(digest.digest()).equals(release.sha256()) || !verify(context, temporary, release.code())) {
                throw new IOException("APK bütünlüğü, paket adı veya imzası uyuşmuyor.");
            }
            if (!temporary.renameTo(output)) throw new IOException("APK kaydedilemedi.");
            progress.accept(100);
        } finally {
            if (temporary.exists()) temporary.delete();
        }
    }

    @SuppressWarnings("deprecation")
    private static boolean verify(Context context, File file, int version) throws Exception {
        PackageManager packages = context.getPackageManager();
        int flag = PackageManager.GET_SIGNING_CERTIFICATES;
        PackageInfo apk = packages.getPackageArchiveInfo(file.getAbsolutePath(), flag);
        PackageInfo installed = packages.getPackageInfo(context.getPackageName(), flag);
        if (apk == null || !installed.packageName.equals(apk.packageName) || apk.getLongVersionCode() != version ||
                apk.signingInfo == null || installed.signingInfo == null) return false;
        Signature[] current = installed.signingInfo.getApkContentsSigners();
        Signature[] next = apk.signingInfo.getApkContentsSigners();
        return Arrays.equals(current, next);
    }

    private static String hex(byte[] bytes) {
        StringBuilder text = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) text.append(String.format(Locale.ROOT, "%02x", value & 255));
        return text.toString();
    }
}
