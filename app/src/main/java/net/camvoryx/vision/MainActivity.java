package net.camvoryx.vision;

import android.Manifest;
import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.ImageDecoder;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final String ORIGIN = "https://vision.camvoryx.invalid";
    private static final int WALLPAPER = 7;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private VisionStore store;
    private FrameLayout content;
    private WebView web;
    private boolean panelVisible;
    private boolean pageReady;
    private boolean checkedResume;
    private boolean authBusy;
    private boolean updateBusy;
    private Updates.Release update;
    private boolean downloaded;
    private long wallpaperStamp;
    private ValueCallback<Uri[]> pickerResult;
    private final android.os.Handler panelHandler = new android.os.Handler(android.os.Looper.getMainLooper());
    private View dimLayer;
    private boolean displayCycle;
    private final Runnable changeDisplay = () -> setDimmed(dimLayer.getVisibility() != View.VISIBLE);
    private final Runnable releaseHiddenPanel = () -> {
        if (!panelVisible && pickerResult == null && store.prefs.getBoolean("armed", false)) {
            releasePanel();
        }
    };
    private final BroadcastReceiver stateReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            renderState();
            String config = intent.getStringExtra("remoteConfig");
            if (config != null) {
                try { event("publishConfig", new JSONObject(config)); } catch (org.json.JSONException ignored) { }
            }
            String error = intent.getStringExtra("configError");
            if (error != null) event("message", VisionStore.json("text", error));
            if (intent.getBooleanExtra("automationChanged", false)) showAutomation();
        }
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        store = new VisionStore(this);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(stateReceiver, new IntentFilter(VisionService.STATE), Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(stateReceiver, new IntentFilter(VisionService.STATE));
        getWindow().setDecorFitsSystemWindows(false);
        content = new FrameLayout(this);
        content.setBackgroundColor(0xff0d111a);
        dimLayer = new View(this);
        dimLayer.setBackgroundColor(Color.BLACK);
        dimLayer.setVisibility(View.GONE);
        dimLayer.setContentDescription("Vision ekranını aydınlat");
        dimLayer.setOnClickListener(view -> setDimmed(false));
        content.addView(dimLayer, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        content.setOnApplyWindowInsetsListener((view, insets) -> {
            var bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            var keyboard = insets.getInsets(WindowInsets.Type.ime());
            view.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, keyboard.bottom));
            return insets;
        });
        setContentView(content);
    }

    private void openPanel() {
        web = new WebView(this);
        web.setBackgroundColor(0xff0d111a);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setBlockNetworkLoads(false);
        web.getSettings().setSupportMultipleWindows(false);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_BOUND, true);
        web.addJavascriptInterface(new Bridge(web), "Android");
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                if (view != web) return true;
                IncidentReports.record("renderer", detail.didCrash() ? "Arayüz işlemi çöktü." : "Android, arayüz işlemini kapattı.");
                releasePanel();
                finish();
                return true;
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !(ORIGIN + "/").equals(request.getUrl().toString());
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return webAsset(request.getUrl());
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (!pageReady) return false;
                if (pickerResult != null) pickerResult.onReceiveValue(null);
                pickerResult = callback;
                try {
                    startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*"), WALLPAPER);
                } catch (Exception unavailable) { pickerResult.onReceiveValue(null); pickerResult = null; }
                return true;
            }
        });
        content.addView(web, 0, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        web.loadUrl(ORIGIN + "/");
    }

    private void releasePanel() {
        WebView previous = web;
        if (previous == null) return;
        pageReady = false;
        web = null;
        updateDisplayCycle();
        content.removeView(previous);
        previous.removeJavascriptInterface("Android");
        previous.destroy();
    }

    private WebResourceResponse webAsset(Uri uri) {
        try {
            String path = uri.getPath();
            if (!"https".equals(uri.getScheme()) || !"vision.camvoryx.invalid".equals(uri.getHost()) ||
                    uri.getPort() != -1 || path == null || (!"/".equals(path) && !path.matches("/[a-zA-Z0-9_.-]+"))) return notFound();
            String name = "/".equals(path) ? "index.html" : path.substring(1);
            InputStream stream = "user-wallpaper.jpg".equals(name)
                    ? new FileInputStream(new File(getFilesDir(), name)) : getAssets().open("vision/" + name);
            String type = name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css" :
                    name.endsWith(".jpg") ? "image/jpeg" : name.endsWith(".ttf") ? "font/ttf" : "text/html";
            return new WebResourceResponse(type, "UTF-8", 200, "OK", Map.of(
                    "Content-Security-Policy", "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'",
                    "Cache-Control", "no-store"), stream);
        } catch (Exception error) { return notFound(); }
    }

    private WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Map.of(), new ByteArrayInputStream(new byte[0]));
    }

    private final class Bridge {
        private final WebView owner;

        Bridge(WebView owner) { this.owner = owner; }

        @JavascriptInterface public void command(String action, String input) {
            if (action == null || input == null || input.length() > 16000) return;
            runOnUiThread(() -> {
                if (isDestroyed() || web != owner) return;
                try { handle(action, new JSONObject(input)); }
                catch (Exception problem) { event("message", VisionStore.json("text", "İşlem tamamlanamadı.")); }
            });
        }
    }

    private void handle(String action, JSONObject input) {
        if ("init".equals(action)) {
            pageReady = true;
            initializeUi();
            return;
        }
        if (!pageReady) return;
        if ("auth".equals(action)) { authenticate(input); return; }
        if (store.username().isEmpty() || store.token().isEmpty()) return;
        switch (action) {
            case "logout" -> {
                String token = store.token();
                store.signOut();
                IncidentReports.signedOut();
                startService(new Intent(this, VisionService.class).setAction(VisionService.STOP));
                worker.execute(() -> {
                    try { Gateway.post("/logout", VisionStore.json(), token); } catch (Exception ignored) { }
                });
                event("account", VisionStore.json("username", ""));
                showAutomation();
            }
            case "save" -> {
                String name = input.optString("name").trim();
                if (!name.isEmpty() && name.length() <= 60) store.prefs.edit().putString("name", name).apply();
                if ("off".equals(VisionService.current.optString("status"))) {
                    store.prefs.edit().putString("config", input.toString()).apply();
                } else {
                    startService(new Intent(this, VisionService.class).setAction(VisionService.SETTINGS).putExtra("config", input.toString()));
                }
            }
            case "start" -> startPublisher(input, false);
            case "resume" -> startService(new Intent(this, VisionService.class).setAction(VisionService.RESUME));
            case "automation" -> {
                store.saveAutomation(input, UUID.randomUUID().toString());
                showAutomation();
                if (!"off".equals(VisionService.current.optString("status"))) {
                    startService(new Intent(this, VisionService.class).setAction(VisionService.AUTOMATION));
                }
            }
            case "wifiSettings" -> {
                try { startActivity(new Intent(Settings.Panel.ACTION_WIFI)); }
                catch (android.content.ActivityNotFoundException unavailable) { startActivity(new Intent(Settings.ACTION_WIFI_SETTINGS)); }
            }
            case "batterySaver" -> {
                boolean enabled = input.optBoolean("enabled");
                if ("off".equals(VisionService.current.optString("status"))) {
                    try {
                        JSONObject saved = new JSONObject(store.prefs.getString("config", "{}"));
                        saved.put("batterySaver", enabled);
                        store.prefs.edit().putString("config", saved.toString()).apply();
                        event("publishConfig", saved);
                    } catch (org.json.JSONException ignored) { }
                } else {
                    startService(new Intent(this, VisionService.class).setAction(VisionService.BATTERY_SAVER).putExtra("enabled", enabled));
                }
            }
            case "stop" -> {
                store.prefs.edit().putBoolean("armed", false).apply();
                startService(new Intent(this, VisionService.class).setAction(VisionService.STOP));
                event("state", VisionStore.json("status", "off", "viewers", 0));
            }
            case "permission" -> ask(input.optString("id"));
            case "verifyUpdate" -> checkUpdate(false);
            case "downloadUpdate" -> downloadUpdate();
            case "installUpdate" -> installUpdate();
            case "shareLogs" -> shareLogs();
        }
    }

    private void event(String type, JSONObject data) {
        if (pageReady && !isDestroyed()) web.evaluateJavascript("window.camvoryxEvent(" + JSONObject.quote(type) + "," + data + ")", null);
    }

    private void showAutomation() {
        event("automation", store.automation());
        updateDisplayCycle();
    }

    private void updateDisplayCycle() {
        displayCycle = panelVisible && pageReady && hasWindowFocus()
                && !store.username().isEmpty() && store.automation().optBoolean("screen");
        if (displayCycle) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setDimmed(false);
    }

    private void setDimmed(boolean requested) {
        panelHandler.removeCallbacks(changeDisplay);
        boolean dimmed = displayCycle && requested;
        if (dimmed != (dimLayer.getVisibility() == View.VISIBLE)) {
            dimLayer.setVisibility(dimmed ? View.VISIBLE : View.GONE);
            if (web != null) web.setImportantForAccessibility(dimmed
                    ? View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS : View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
            var attributes = getWindow().getAttributes();
            attributes.screenBrightness = dimmed ? 0.01f : WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
            getWindow().setAttributes(attributes);
        }
        if (displayCycle) panelHandler.postDelayed(changeDisplay,
                store.automation().optInt(dimmed ? "dimSeconds" : "visibleSeconds") * 1000L);
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (dimLayer != null) updateDisplayCycle();
    }

    @Override public boolean dispatchTouchEvent(MotionEvent event) {
        if (displayCycle && dimLayer.getVisibility() != View.VISIBLE && event.getActionMasked() == MotionEvent.ACTION_DOWN) setDimmed(false);
        return super.dispatchTouchEvent(event);
    }

    private void initializeUi() {
        JSONObject config;
        try { config = new JSONObject(store.prefs.getString("config", "{}")); }
        catch (Exception invalid) { config = VisionStore.json(); }
        FullFrameCamera.Lens front = FullFrameCamera.find(this, "front");
        FullFrameCamera.Lens back = FullFrameCamera.find(this, "back");
        event("init", VisionStore.json("version", BuildConfig.VERSION_NAME, "config", config,
                "front", front == null ? 0 : front.maxHeight(), "back", back == null ? 0 : back.maxHeight(),
                "wallpaper", new File(getFilesDir(), "user-wallpaper.jpg").isFile()));
        event("account", VisionStore.json("username", store.token().isEmpty() ? "" : store.username(), "name", store.name(),
                "deviceCount", store.prefs.getInt("deviceCount", 0)));
        permissionStatus();
        showAutomation();
        renderState();
        if (update != null) {
            event("update", downloaded ? VisionStore.json("state", "verified")
                    : VisionStore.json("state", "found", "version", update.name()));
        }
        if (!store.token().isEmpty()) {
            restorePublisher(config);
            scheduleVersionCheck();
        }
    }

    private void restorePublisher(JSONObject config) {
        if (!checkedResume && store.prefs.getBoolean("armed", false)
                && "off".equals(VisionService.current.optString("status")) && !store.token().isEmpty()) {
            checkedResume = true;
            startPublisher(config, true);
        }
    }

    private void authenticate(JSONObject data) {
        if (authBusy || !store.token().isEmpty()) return;
        authBusy = true;
        event("authBusy", VisionStore.json("busy", true));
        worker.execute(() -> {
            try {
                String name = data.optString("name").trim();
                JSONObject result = Gateway.post(data.optBoolean("register") ? "/register" : "/login",
                        VisionStore.json("username", data.optString("username"), "password", data.optString("password"),
                                "role", "vision", "deviceId", store.deviceId(), "name", name.isEmpty() ? store.name() : name), "");
                store.login(result);
                IncidentReports.signedIn();
                runOnUiThread(this::initializeUi);
            } catch (Exception failure) {
                runOnUiThread(() -> event("message", VisionStore.json("text", publicError(failure, "Sunucuya bağlanılamadı."))));
            } finally {
                runOnUiThread(() -> { authBusy = false; event("authBusy", VisionStore.json("busy", false)); });
            }
        });
    }

    private static String publicError(Exception failure, String fallback) {
        String message = failure.getMessage();
        return message != null && message.matches("[A-ZÇĞİÖŞÜ].{4,100}[.!]") ? message : fallback;
    }

    private void startPublisher(JSONObject data, boolean restoring) {
        VisionStore.Config config = new VisionStore.Config(data);
        if (!allowed(Manifest.permission.CAMERA) || (config.mic && !allowed(Manifest.permission.RECORD_AUDIO))) {
            event("message", VisionStore.json("text", "Kamera ve seçiliyse mikrofon iznini tamamla."));
            event("settings", VisionStore.json());
            return;
        }
        if (FullFrameCamera.find(this, config.facing) == null) {
            event("message", VisionStore.json("text", "Seçilen kamera bu cihazda kullanılamıyor."));
            return;
        }
        String name = data.optString("name", store.name()).trim();
        var prefs = store.prefs.edit().putString("config", data.toString())
                .putString("name", name.isEmpty() ? store.name() : name.substring(0, Math.min(60, name.length())))
                .putBoolean("armed", true);
        if (!restoring) prefs.putBoolean("publishPaused", false).putBoolean("micArmed", config.mic);
        prefs.commit();
        try {
            event("state", VisionStore.json("status", "connecting", "viewers", 0));
            startForegroundService(new Intent(this, VisionService.class).putExtra("restoring", restoring));
        } catch (Exception failure) {
            if (!restoring) store.prefs.edit().putBoolean("armed", false).apply();
            event("state", VisionStore.json("status", "off", "viewers", 0, "error", "Yayın servisi başlatılamadı."));
        }
    }

    private boolean allowed(String permission) { return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED; }

    private void permissionStatus() {
        event("permissions", VisionStore.json("camera", allowed(Manifest.permission.CAMERA),
                "mic", allowed(Manifest.permission.RECORD_AUDIO),
                "fgs", Build.VERSION.SDK_INT < 33 || allowed(Manifest.permission.POST_NOTIFICATIONS),
                "battery", getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getPackageName()),
                "install", getPackageManager().canRequestPackageInstalls()));
    }

    private void ask(String id) {
        if ("battery".equals(id)) {
            startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            return;
        }
        if ("install".equals(id)) {
            startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
            return;
        }
        String permission = switch (id) {
            case "camera" -> Manifest.permission.CAMERA;
            case "mic" -> Manifest.permission.RECORD_AUDIO;
            case "fgs" -> Build.VERSION.SDK_INT >= 33 ? Manifest.permission.POST_NOTIFICATIONS : "";
            default -> "";
        };
        if (!permission.isEmpty() && !allowed(permission) &&
                (!store.prefs.getBoolean("permission." + id, false) || shouldShowRequestPermissionRationale(permission))) {
            store.prefs.edit().putBoolean("permission." + id, true).apply();
            requestPermissions(new String[]{ permission }, 5);
        } else {
            startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())));
        }
    }

    private void renderState() {
        if (!pageReady) return;
        event("state", VisionService.current);
        int count = store.prefs.getInt("deviceCount", 0);
        if (count > 0) event("deviceCount", VisionStore.json("count", count));
        if ("off".equals(VisionService.current.optString("status"))) {
            Intent battery = registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (battery != null) {
                int level = battery.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                int scale = battery.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
                if (level >= 0 && scale > 0) event("battery", VisionStore.json("percent", Math.round(100f * level / scale),
                        "charging", battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0));
            }
        }
    }

    @Override protected void onStart() {
        super.onStart();
        panelVisible = true;
        panelHandler.removeCallbacks(releaseHiddenPanel);
        if (web == null) openPanel();
    }

    @Override protected void onStop() {
        panelVisible = false;
        updateDisplayCycle();
        if (store.prefs.getBoolean("armed", false)) panelHandler.postDelayed(releaseHiddenPanel, 2000);
        super.onStop();
    }

    @Override public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (level >= TRIM_MEMORY_UI_HIDDEN) releaseHiddenPanel.run();
    }

    @Override protected void onResume() {
        super.onResume();
        checkedResume = false;
        if (web != null) { web.onResume(); web.resumeTimers(); }
        if (pageReady) {
            try {
                JSONObject config = new JSONObject(store.prefs.getString("config", "{}"));
                event("publishConfig", config);
                restorePublisher(config);
            }
            catch (org.json.JSONException ignored) { }
            permissionStatus();
            showAutomation();
            renderState();
        }
    }

    @Override protected void onPause() {
        if (web != null) { web.onPause(); web.pauseTimers(); }
        super.onPause();
    }
    @Override public void onRequestPermissionsResult(int req, String[] perms, int[] grants) {
        super.onRequestPermissionsResult(req, perms, grants);
        permissionStatus();
    }
    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != WALLPAPER) return;
        if (pickerResult != null) { pickerResult.onReceiveValue(null); pickerResult = null; }
        if (result != RESULT_OK || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        worker.execute(() -> {
            File temporary = new File(getFilesDir(), "wallpaper.part");
            try {
                Bitmap image = ImageDecoder.decodeBitmap(ImageDecoder.createSource(getContentResolver(), uri), (decoder, info, source) -> {
                    int w = info.getSize().getWidth(), h = info.getSize().getHeight();
                    float scale = Math.min(1, 1200f / Math.max(w, h));
                    decoder.setTargetSize(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
                    decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                });
                try (FileOutputStream output = new FileOutputStream(temporary)) {
                    if (!image.compress(Bitmap.CompressFormat.JPEG, 85, output)) throw new IllegalStateException();
                } finally { image.recycle(); }
                if (!temporary.renameTo(new File(getFilesDir(), "user-wallpaper.jpg"))) throw new IllegalStateException();
                runOnUiThread(() -> event("wallpaper", VisionStore.json("stamp", ++wallpaperStamp)));
            } catch (Exception error) {
                temporary.delete();
                runOnUiThread(() -> event("message", VisionStore.json("text", "Arka plan görseli açılamadı.")));
            }
        });
    }

    private Uri shareUri(String file) { return Uri.parse("content://" + getPackageName() + ".files/" + file); }

    private void shareLogs() {
        try {
            File log = new File(getCacheDir(), "Camvoryx-Vision.log.txt");
            try (FileOutputStream stream = new FileOutputStream(log)) {
                stream.write(("Camvoryx Vision " + BuildConfig.VERSION_NAME + "\n" + VisionStore.logs()).getBytes(StandardCharsets.UTF_8));
            }
            Intent intent = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_STREAM, shareUri(log.getName()))
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(Intent.createChooser(intent, "Vision loglarını paylaş"));
        } catch (Exception problem) { event("message", VisionStore.json("text", "Log dosyası paylaşıma hazırlanamadı.")); }
    }

    private void scheduleVersionCheck() {
        if (System.currentTimeMillis() - store.prefs.getLong("lastCheck", 0) > 24L * 60 * 60 * 1000) checkUpdate(true);
    }

    private void checkUpdate(boolean automatic) {
        if (updateBusy) return;
        updateBusy = true;
        if (!automatic) event("update", VisionStore.json("state", "checking"));
        worker.execute(() -> {
            try {
                Updates.Release found = Updates.check();
                store.prefs.edit().putLong("lastCheck", System.currentTimeMillis()).apply();
                runOnUiThread(() -> {
                    update = found;
                    downloaded = false;
                    event("update", found == null ? VisionStore.json("state", "current") : VisionStore.json("state", "found", "version", found.name()));
                });
            } catch (Exception error) {
                if (!automatic) runOnUiThread(() -> event("update", VisionStore.json("state", "error", "text", publicError(error, "Güncelleme denetlenemedi."))));
            } finally { runOnUiThread(() -> updateBusy = false); }
        });
    }

    private void downloadUpdate() {
        if (updateBusy || update == null) return;
        updateBusy = true;
        downloaded = false;
        Updates.Release release = update;
        event("update", VisionStore.json("state", "download", "percent", 0));
        worker.execute(() -> {
            try {
                Updates.download(this, release, percent -> runOnUiThread(() -> event("update", VisionStore.json("state", "download", "percent", percent))));
                runOnUiThread(() -> { downloaded = true; event("update", VisionStore.json("state", "verified")); });
            } catch (Exception error) {
                runOnUiThread(() -> event("update", VisionStore.json("state", "found", "version", release.name(), "text", publicError(error, "APK indirilemedi."))));
            } finally { runOnUiThread(() -> updateBusy = false); }
        });
    }

    private void installUpdate() {
        if (!downloaded) return;
        if (!getPackageManager().canRequestPackageInstalls()) {
            ask("install");
            event("message", VisionStore.json("text", "Kurulum iznini verdikten sonra Kur’a tekrar dokun."));
            return;
        }
        startActivity(new Intent(Intent.ACTION_VIEW).setDataAndType(shareUri("update.apk"), "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
    }

    @Override protected void onDestroy() {
        unregisterReceiver(stateReceiver);
        worker.shutdown();
        panelHandler.removeCallbacks(releaseHiddenPanel);
        releasePanel();
        super.onDestroy();
    }
}
