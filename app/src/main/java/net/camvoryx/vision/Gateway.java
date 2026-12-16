package net.camvoryx.vision;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;
import java.io.IOException;
import java.util.concurrent.TimeUnit;

final class Gateway {
    static final OkHttpClient HTTP = new OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS)
            .followRedirects(false).followSslRedirects(false).build();
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");

    static JSONObject post(String path, JSONObject input, String token) throws Exception {
        Request.Builder request = new Request.Builder().url(BuildConfig.GATEWAY + path)
                .post(RequestBody.create(input.toString(), JSON));
        if (!token.isEmpty()) request.header("Authorization", "Bearer " + token);
        try (Response response = HTTP.newCall(request.build()).execute()) {
            String body = response.body() == null ? "" : response.body().string();
            JSONObject result;
            try { result = new JSONObject(body); }
            catch (Exception invalid) { throw new IOException("Camvoryx sunucusuna ulaşılamadı."); }
            if (!response.isSuccessful()) throw new IOException(result.optString("error", "Camvoryx sunucusu geçici olarak kullanılamıyor."));
            return result;
        }
    }
}
