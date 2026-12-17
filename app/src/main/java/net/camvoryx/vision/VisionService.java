package net.camvoryx.vision;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.ActivityManager;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Debug;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONObject;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

public final class VisionService extends Service implements RtcPublisher.Signals {
    static final String STOP = "net.camvoryx.vision.STOP";
    static final String RESUME = "net.camvoryx.vision.RESUME";
    static final String SETTINGS = "net.camvoryx.vision.SETTINGS";
    static final String BATTERY_SAVER = "net.camvoryx.vision.BATTERY_SAVER";
    static final String AUTOMATION = "net.camvoryx.vision.AUTOMATION";
    static final String STATE = "net.camvoryx.vision.STATE";
    static JSONObject current = VisionStore.json("status", "off", "viewers", 0);
    private static final String CHANNEL = "vision.ready";
    private static final int NOTIFICATION = 14;
    private static final String RETRY = "net.camvoryx.vision.RETRY";
    private static final long CONNECT_TIMEOUT_MS = 25000;
    private static final OkHttpClient SIGNAL = Gateway.HTTP.newBuilder()
            .readTimeout(0, TimeUnit.SECONDS).pingInterval(45, TimeUnit.SECONDS).build();
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable reconnect = this::connect;
    private final Runnable connectTimeout = this::expireConnection;
    private final ExecutorService diagnostics = Executors.newSingleThreadExecutor();
    private VisionStore store;
    private VisionStore.Config config;
    private FullFrameCamera.Lens lens;
    private FullFrameCamera.Lens front;
    private FullFrameCamera.Lens back;
    private boolean paused;
    private boolean microphoneArmed;
    private RtcPublisher publisher;
    private WebSocket socket;
    private PowerManager.WakeLock standbyWakeLock;
    private PowerManager.WakeLock attemptWakeLock;
    private PendingIntent retryAlarm;
    private Network defaultNetwork;
    private int tries;
    private int backoff;
    private int thermal;
    private boolean acknowledged;
    private boolean running;
    private boolean stopRequested;
    private boolean measuringMemory;
    private JSONObject battery = VisionStore.json("type", "battery", "percent", JSONObject.NULL, "charging", false);
    private String error = "";
    private final BroadcastReceiver deviceReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            String action = intent.getAction();
            if (RETRY.equals(action)) {
                connect();
                return;
            }
            if (Intent.ACTION_SCREEN_OFF.equals(action) || Intent.ACTION_SCREEN_ON.equals(action)) {
                int viewers = publisher == null ? 0 : publisher.viewers();
                VisionStore.log((Intent.ACTION_SCREEN_OFF.equals(action) ? "Ekran kapandı" : "Ekran açıldı")
                        + ". İzleyici: " + viewers + ", Ubuntu bağlantısı: " + (acknowledged ? "hazır" : "hazır değil") + ".");
                if (Intent.ACTION_SCREEN_ON.equals(action) && !acknowledged) connect();
                return;
            }
            int level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
            Object percent = level < 0 || scale <= 0 ? JSONObject.NULL : Math.min(100, Math.round(100f * level / scale));
            boolean charging = intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0;
            JSONObject next = VisionStore.json("type", "battery", "percent", percent, "charging", charging);
            if (next.toString().equals(battery.toString())) return;
            boolean startedCharging = charging && !battery.optBoolean("charging");
            battery = next;
            if (publisher != null) publisher.battery(next);
            if (acknowledged) send(next);
            statusChanged();
            if (startedCharging && !acknowledged) connect();
        }
    };
    private final ConnectivityManager.NetworkCallback network = new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(Network value) {
            handler.post(() -> {
                if (!running) return;
                Network previous = defaultNetwork;
                defaultNetwork = value;
                if (!store.automation().optBoolean("reconnect")) return;
                boolean moved = previous != null ? !previous.equals(value) : tries > 0 && !acknowledged;
                if (moved && socket != null) {
                    lost(socket, false, "varsayılan ağ değişti");
                }
                connect();
            });
        }

        @Override public void onLost(Network value) {
            handler.post(() -> {
                if (!running || !value.equals(defaultNetwork)) return;
                defaultNetwork = null;
                if (socket != null) lost(socket, false, "varsayılan ağ kesildi");
            });
        }
    };
    private final PowerManager.OnThermalStatusChangedListener thermalListener = status -> {
        if (thermal < PowerManager.THERMAL_STATUS_CRITICAL && status >= PowerManager.THERMAL_STATUS_CRITICAL
                && publisher != null && publisher.viewers() > 0) {
            IncidentReports.record("thermal", "Isı sınırı nedeniyle kamera duraklatıldı.");
        }
        thermal = status;
        if (publisher != null) publisher.setThermal(status);
        statusChanged();
    };

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (STOP.equals(intent == null ? null : intent.getAction())) {
            stopRequested = true;
            if (store == null) store = new VisionStore(this);
            store.prefs.edit().putBoolean("armed", false).apply();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (running) {
            if (intent != null && RESUME.equals(intent.getAction())) {
                setPublishing(true);
                publishControlState("", "");
            } else if (intent != null && SETTINGS.equals(intent.getAction())) {
                try {
                    JSONObject input = new JSONObject(intent.getStringExtra("config"));
                    input.remove("batterySaver");
                    applyControl("", VisionStore.json("config", input));
                } catch (org.json.JSONException malformed) {
                    VisionStore.log("Yayın ayarları okunamadı.");
                }
            } else if (intent != null && BATTERY_SAVER.equals(intent.getAction())) {
                applyControl("", VisionStore.json("batterySaver", intent.getBooleanExtra("enabled", false)));
            } else if (intent != null && AUTOMATION.equals(intent.getAction())) {
                syncAutomation();
            }
            return START_STICKY;
        }
        store = new VisionStore(this);
        if (!store.prefs.getBoolean("armed", false) || store.token().isEmpty() ||
                checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            config = new VisionStore.Config(new JSONObject(store.prefs.getString("config", "{}")));
            front = FullFrameCamera.find(this, "front");
            back = FullFrameCamera.find(this, "back");
            lens = "front".equals(config.facing) ? front : back;
            if (lens == null) throw new IllegalStateException("Seçilen kamera bulunamadı.");
            paused = store.prefs.getBoolean("publishPaused", false);
            microphoneArmed = store.prefs.getBoolean("micArmed", config.mic)
                    && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
            int type = ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
            if (microphoneArmed) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            NotificationManager notifications = getSystemService(NotificationManager.class);
            notifications.createNotificationChannel(new NotificationChannel(CHANNEL, "Camvoryx Vision yayını", NotificationManager.IMPORTANCE_LOW));
            startForeground(NOTIFICATION, notification("Ubuntu’ya bağlanıyor"), type);
        } catch (Exception failure) {
            if (intent != null && !intent.getBooleanExtra("restoring", false)) {
                store.prefs.edit().putBoolean("armed", false).apply();
            }
            error = "Yayın başlatılamadı. Kamera ve mikrofon izinlerini kontrol et.";
            VisionStore.log(error);
            IncidentReports.record("service", "Yayın servisi başlatılamadı: " + failure.getClass().getSimpleName());
            statusChanged();
            stopSelf();
            return START_NOT_STICKY;
        }
        running = true;
        PowerManager power = getSystemService(PowerManager.class);
        standbyWakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Camvoryx:VisionAvailable");
        standbyWakeLock.setReferenceCounted(false);
        attemptWakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Camvoryx:VisionReconnect");
        attemptWakeLock.setReferenceCounted(false);
        retryAlarm = PendingIntent.getBroadcast(this, 3, new Intent(RETRY).setPackage(getPackageName()), PendingIntent.FLAG_IMMUTABLE);
        IntentFilter filter = new IntentFilter(Intent.ACTION_BATTERY_CHANGED);
        filter.addAction(Intent.ACTION_SCREEN_OFF);
        filter.addAction(Intent.ACTION_SCREEN_ON);
        filter.addAction(RETRY);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(deviceReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(deviceReceiver, filter);
        getSystemService(ConnectivityManager.class).registerDefaultNetworkCallback(network);
        thermal = power.getCurrentThermalStatus();
        power.addThermalStatusListener(getMainExecutor(), thermalListener);
        VisionStore.log(intent == null ? "Android Vision servisini yeniden başlattı." : "Vision bekleme servisi çalışıyor.");
        connect();
        return START_STICKY;
    }

    private Notification notification(String text) {
        int immutable = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent content = PendingIntent.getActivity(this, 1, new Intent(this, MainActivity.class), immutable);
        PendingIntent stop = PendingIntent.getService(this, 2, new Intent(this, VisionService.class).setAction(STOP), immutable);
        return new Notification.Builder(this, CHANNEL).setContentTitle("Camvoryx Vision").setContentText(text)
                .setSmallIcon(R.drawable.camvoryx).setOngoing(true).setOnlyAlertOnce(true).setContentIntent(content)
                .addAction(new Notification.Action.Builder(null, "Yayını durdur", stop).build()).build();
    }

    private void connect() {
        if (!running || socket != null) return;
        cancelRetry();
        String token = store.token();
        if (token.isEmpty()) { stopSelf(); return; }
        if (thermal < PowerManager.THERMAL_STATUS_CRITICAL) attemptWakeLock.acquire(CONNECT_TIMEOUT_MS + 3000);
        VisionStore.log(tries == 0 ? "Ubuntu bağlantısı açılıyor." : "Ubuntu yeniden bağlantı denemesi " + tries + ".");
        Request request = new Request.Builder().url(BuildConfig.GATEWAY + "/signal")
                .header("Authorization", "Bearer " + token).build();
        socket = SIGNAL.newWebSocket(request, new WebSocketListener() {
            @Override public void onOpen(WebSocket connection, Response response) {
                handler.post(() -> {
                    if (socket != connection || !running) return;
                    send(VisionStore.json("type", "ready", "name", store.name(), "diagnostics", true, "control", true, "publishing", !paused));
                });
            }
            @Override public void onMessage(WebSocket connection, String text) {
                handler.post(() -> { if (socket == connection && running) message(text); });
            }
            @Override public void onClosed(WebSocket connection, int code, String reason) {
                handler.post(() -> lost(connection, false, "WebSocket " + code));
            }
            @Override public void onClosing(WebSocket connection, int code, String reason) {
                handler.post(() -> lost(connection, false, "WebSocket " + code));
            }
            @Override public void onFailure(WebSocket connection, Throwable failure, Response response) {
                boolean unauthorized = response != null && response.code() == 401;
                String cause = response == null ? failure.getClass().getSimpleName() : "HTTP " + response.code();
                handler.post(() -> lost(connection, unauthorized, cause));
            }
        });
        handler.postDelayed(connectTimeout, CONNECT_TIMEOUT_MS);
        statusChanged();
    }

    private void lost(WebSocket previous, boolean unauthorized, String cause) {
        if (previous != socket || !running) return;
        socket = null;
        previous.cancel();
        acknowledged = false;
        finishAttempt();
        backoff = Math.min(120, 2 << Math.min(6, tries++));
        long delay = backoff * 1000L;
        handler.postDelayed(reconnect, delay);
        getSystemService(AlarmManager.class).setAndAllowWhileIdle(
                AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + Math.max(delay, 60_000), retryAlarm);
        boolean wasWatching = publisher != null && publisher.viewers() > 0;
        closePublisher();
        VisionStore.log("Ubuntu kontrol bağlantısı koptu (" + cause + "). Yeniden deneme: " + backoff + " sn.");
        if (wasWatching || tries == 1) IncidentReports.record("connection", "Ubuntu kontrol bağlantısı koptu (" + cause + ").");
        if (unauthorized) error = "Cihaz oturumu doğrulanamadı. Hesap ayarlarını kontrol et.";
        statusChanged();
    }

    private void expireConnection() {
        if (socket != null && !acknowledged) lost(socket, false, "bağlantı zaman aşımı");
    }

    private void cancelRetry() {
        handler.removeCallbacks(reconnect);
        if (retryAlarm != null) getSystemService(AlarmManager.class).cancel(retryAlarm);
    }

    private void finishAttempt() {
        handler.removeCallbacks(connectTimeout);
        if (attemptWakeLock != null && attemptWakeLock.isHeld()) attemptWakeLock.release();
    }

    private void message(String text) {
        try {
            JSONObject event = new JSONObject(text);
            String id = event.optString("id");
            switch (event.optString("type")) {
                case "ready" -> {
                    acknowledged = true;
                    finishAttempt();
                    error = "";
                    tries = 0;
                    backoff = 0;
                    send(battery);
                    publishControlState("", "");
                    syncAutomation();
                    VisionStore.log("Ubuntu hazır bağlantısı doğrulandı.");
                    statusChanged();
                }
                case "diagnostics-memory" -> { if (acknowledged) measureMemory(); }
                case "vision-settings" -> { if (acknowledged) receiveAutomation(event); }
                case "diagnostics-control" -> { if (acknowledged && !id.isEmpty()) applyControl(id, event); }
                case "diagnostics-log" -> {
                    if (!acknowledged || id.isEmpty()) return;
                    String log = VisionStore.logs();
                    String recent = log.substring(Math.max(0, log.length() - 6400));
                    send(VisionStore.json("type", "diagnostics-log", "id", id, "log",
                            "Camvoryx Vision " + BuildConfig.VERSION_NAME + "\n" + recent));
                }
                case "deviceCount" -> {
                    store.prefs.edit().putInt("deviceCount", event.optInt("count")).apply();
                    statusChanged();
                }
                case "session" -> {
                    if (!acknowledged || paused) return;
                    if (publisher == null) {
                        publisher = new RtcPublisher(this, handler, config, lens, this);
                        publisher.battery(battery);
                        publisher.setThermal(thermal);
                    }
                    publisher.open(id, event.optString("quality"));
                }
                case "offer" -> { if (publisher != null) publisher.offer(id, event.optString("sdp")); }
                case "ice" -> { if (publisher != null) publisher.ice(id, event.optJSONObject("candidate")); }
                case "end" -> {
                    if (publisher != null) {
                        String reason = event.optString("reason");
                        if ("peer-lost".equals(reason) || "timeout".equals(reason)) {
                            IncidentReports.record("stream", "Sunucu yayın oturumunun beklenmedik şekilde kapandığını bildirdi.");
                        }
                        publisher.end(id, false);
                    }
                }
            }
        } catch (Exception malformed) { VisionStore.log("Sunucu mesajı işlenemedi."); }
    }

    private void setPublishing(boolean enabled) {
        paused = !enabled;
        store.prefs.edit().putBoolean("publishPaused", paused).apply();
        if (paused && publisher != null) publisher.stopSessions();
        statusChanged();
    }

    private void syncAutomation() {
        if (!acknowledged) return;
        String edit = store.pendingAutomation();
        send(edit.isEmpty() ? VisionStore.json("type", "vision-settings")
                : VisionStore.json("type", "vision-settings", "edit", edit, "settings", store.automation()));
    }

    private void receiveAutomation(JSONObject event) {
        JSONObject input = event.optJSONObject("settings");
        long version = event.optLong("version", -1);
        String pending = store.pendingAutomation();
        if (input == null || version < 0 || !pending.isEmpty() && !pending.equals(event.optString("edit"))) return;
        JSONObject previous = store.automation();
        store.saveAutomation(input, "");
        if (!store.automation().toString().equals(previous.toString())) {
            sendBroadcast(new Intent(STATE).setPackage(getPackageName()).putExtra("automationChanged", true));
        }
        send(VisionStore.json("type", "vision-settings-applied", "version", version));
    }

    private void publishControlState(String id, String error) {
        if (!acknowledged) return;
        send(VisionStore.json("type", "diagnostics-control", "id", id, "error", error,
                "publishing", !paused, "config", config.toJson(), "micAvailable", microphoneArmed,
                "front", front == null ? 0 : front.maxHeight(), "back", back == null ? 0 : back.maxHeight()));
    }

    private void applyControl(String id, JSONObject event) {
        String error = "";
        JSONObject input = event.optJSONObject("config");
        if (event.opt("publishing") instanceof Boolean enabled) {
            setPublishing(enabled);
        } else if (event.opt("batterySaver") instanceof Boolean enabled) {
            if (config.batterySaver != enabled) saveConfig(new VisionStore.Config(config.toJson(enabled)));
        } else if (input != null) {
            VisionStore.Config next = new VisionStore.Config(input, config.batterySaver);
            FullFrameCamera.Lens selected = "front".equals(next.facing) ? front : back;
            boolean mediaChanged = !config.facing.equals(next.facing) || config.mic != next.mic;
            if (selected == null || next.levels.stream().noneMatch(level -> level.height() <= selected.maxHeight())) {
                error = "Seçilen kameraya uygun en az bir çözünürlük seç.";
            } else if (next.mic && (!microphoneArmed || checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)) {
                error = "Mikrofonu kullanmak için Vision’da izin verip yayını mikrofon açıkken başlat.";
            } else if (mediaChanged && publisher != null && !publisher.idle()) {
                error = "Kamera veya mikrofonu değiştirmek için yayını duraklat ve birkaç saniye sonra tekrar dene.";
            } else {
                if (mediaChanged) closePublisher();
                lens = selected;
                saveConfig(next);
            }
        }
        publishControlState(id, error);
        if (id.isEmpty() && !error.isEmpty()) {
            sendBroadcast(new Intent(STATE).setPackage(getPackageName())
                    .putExtra("remoteConfig", config.toJson().toString()).putExtra("configError", error));
        }
    }

    private void saveConfig(VisionStore.Config next) {
        config = next;
        if (publisher != null) publisher.updateQuality(next);
        String saved = next.toJson().toString();
        store.prefs.edit().putString("config", saved).apply();
        sendBroadcast(new Intent(STATE).setPackage(getPackageName()).putExtra("remoteConfig", saved));
    }

    private void closePublisher() {
        if (publisher == null) return;
        RtcPublisher closing = publisher;
        publisher = null;
        closing.shutdown();
    }

    private void measureMemory() {
        if (measuringMemory) return;
        measuringMemory = true;
        WebSocket requestedSocket = socket;
        diagnostics.execute(() -> {
            JSONObject sample;
            try {
                ActivityManager.MemoryInfo system = new ActivityManager.MemoryInfo();
                getSystemService(ActivityManager.class).getMemoryInfo(system);
                Debug.MemoryInfo process = new Debug.MemoryInfo();
                Debug.getMemoryInfo(process);
                sample = VisionStore.json("type", "diagnostics-memory", "totalKiB", system.totalMem / 1024,
                        "availableKiB", system.availMem / 1024, "lowMemory", system.lowMemory,
                        "visionKiB", process.getTotalPss(), "nativeKiB", Debug.getNativeHeapAllocatedSize() / 1024);
            } catch (RuntimeException ignored) {
                sample = null;
            }
            JSONObject result = sample;
            handler.post(() -> {
                measuringMemory = false;
                if (result == null || !running || requestedSocket != socket || !acknowledged) return;
                send(VisionStore.json("type", "diagnostics-memory", "totalKiB", result.optLong("totalKiB"),
                        "availableKiB", result.optLong("availableKiB"), "lowMemory", result.optBoolean("lowMemory"),
                        "visionKiB", result.optInt("visionKiB"), "nativeKiB", result.optLong("nativeKiB"),
                        "viewers", publisher == null ? 0 : publisher.viewers()));
            });
        });
    }

    @Override public void send(JSONObject message) { if (socket != null) socket.send(message.toString()); }
    @Override public void showError(String message) { error = message; VisionStore.log(message); statusChanged(); }

    @Override public void statusChanged() {
        int viewers = publisher == null ? 0 : publisher.viewers();
        keepAwake(running && (viewers > 0 || battery.optBoolean("charging")) && thermal < PowerManager.THERMAL_STATUS_CRITICAL);
        String state = !running ? "off" : viewers != 0 ? "watching" : acknowledged ? "ready" : tries == 0 ? "connecting" : "reconnecting";
        current = VisionStore.json("status", state, "paused", paused, "viewers", viewers, "battery", battery,
                "thermal", thermal, "backoff", backoff, "metrics", publisher == null ? "" : publisher.mediaSummary(), "error", error);
        sendBroadcast(new Intent(STATE).setPackage(getPackageName()));
        if (!running) return;
        String label = switch (state) {
            case "watching" -> viewers + " izleyici";
            case "ready" -> paused ? "Yayın duraklatıldı · Ubuntu’ya bağlı" : "Hazır · Kamera kapalı";
            case "reconnecting" -> "Ubuntu’ya yeniden bağlanıyor";
            default -> "Ubuntu’ya bağlanıyor";
        };
        getSystemService(NotificationManager.class).notify(NOTIFICATION, notification(label));
    }

    // On battery, only active viewers hold this lock. Reconnect attempts use a separate timed lock.
    @SuppressLint("WakelockTimeout")
    private void keepAwake(boolean needed) {
        if (standbyWakeLock == null || needed == standbyWakeLock.isHeld()) return;
        if (needed) standbyWakeLock.acquire();
        else standbyWakeLock.release();
    }

    @Override @SuppressWarnings("deprecation") public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (publisher != null && level >= TRIM_MEMORY_RUNNING_LOW && level <= TRIM_MEMORY_RUNNING_CRITICAL) {
            publisher.reduceForMemoryPressure();
        }
    }

    @Override public void onDestroy() {
        boolean wasRunning = running;
        running = false;
        diagnostics.shutdown();
        if (wasRunning && !stopRequested) IncidentReports.record("service", "Android, Vision yayın servisini durdurdu.");
        keepAwake(false);
        finishAttempt();
        cancelRetry();
        if (socket != null) {
            socket.close(stopRequested ? 1000 : 1011, stopRequested ? "stopped" : "service ended");
            socket = null;
        }
        closePublisher();
        if (wasRunning) {
            unregisterReceiver(deviceReceiver);
            getSystemService(ConnectivityManager.class).unregisterNetworkCallback(network);
            getSystemService(PowerManager.class).removeThermalStatusListener(thermalListener);
        }
        stopForeground(STOP_FOREGROUND_REMOVE);
        statusChanged();
        super.onDestroy();
    }
}
