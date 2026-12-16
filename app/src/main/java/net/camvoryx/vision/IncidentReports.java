package net.camvoryx.vision;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Arrays;
import java.util.Comparator;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

final class IncidentReports {
    static final int IMMEDIATE = 7101;
    static final int PERIODIC = 7102;
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    private static final ExecutorService WRITER = Executors.newSingleThreadExecutor();
    private static Context app;
    private static long lastCheckpoint;

    static void start(Context context) {
        app = context.getApplicationContext();
        Thread.UncaughtExceptionHandler androidHandler = Thread.getDefaultUncaughtExceptionHandler();
        if (androidHandler != null) {
            Thread.setDefaultUncaughtExceptionHandler((thread, error) -> {
                try {
                    StringBuilder trace = new StringBuilder(error.getClass().getName());
                    StackTraceElement[] frames = error.getStackTrace();
                    for (int i = 0; i < Math.min(12, frames.length); i++) trace.append('\n').append(frames[i]);
                    save("java-" + System.currentTimeMillis(), "java-crash", trace.toString(), VisionStore.logs());
                } finally {
                    androidHandler.uncaughtException(thread, error);
                }
            });
        }
        WRITER.execute(() -> {
            recoverExit();
            signedIn();
        });
    }

    static void signedIn() {
        if (app == null || new VisionStore(app).username().isEmpty()) return;
        JobScheduler scheduler = app.getSystemService(JobScheduler.class);
        try {
            if (scheduler.getPendingJob(PERIODIC) == null) {
                scheduler.schedule(job(PERIODIC).setPeriodic(15 * 60 * 1000L).build());
            }
            if (files().length > 0) scheduleUpload();
        } catch (RuntimeException error) {
            VisionStore.log("Otomatik rapor işi planlanamadı.");
        }
    }

    static void signedOut() {
        if (app == null) return;
        JobScheduler scheduler = app.getSystemService(JobScheduler.class);
        scheduler.cancel(IMMEDIATE);
        scheduler.cancel(PERIODIC);
    }

    static void record(String event, String reason) {
        if (app == null) return;
        String logs = VisionStore.logs();
        WRITER.execute(() -> {
            if (save(UUID.randomUUID().toString(), event, reason, logs)) scheduleUpload();
        });
    }

    static synchronized void checkpoint(java.util.function.Supplier<String> snapshot) {
        if (app == null) return;
        long now = System.currentTimeMillis();
        if (now - lastCheckpoint < 8000) return;
        String owner = new VisionStore(app).username();
        if (owner.isEmpty()) return;
        lastCheckpoint = now;
        String logs = snapshot.get();
        String recent = logs.substring(Math.max(0, logs.length() - 3300));
        WRITER.execute(() -> app.getSharedPreferences("report-state", Context.MODE_PRIVATE).edit()
                .putString("checkpoint-owner", owner).putString("checkpoint-logs", recent)
                .putLong("checkpoint-time", now).apply());
    }

    private static JobInfo.Builder job(int id) {
        return new JobInfo.Builder(id, new ComponentName(app, IncidentReportJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true);
    }

    private static void scheduleUpload() {
        JobScheduler scheduler = app.getSystemService(JobScheduler.class);
        try {
            if (scheduler.getPendingJob(IMMEDIATE) == null) {
                scheduler.schedule(job(IMMEDIATE).setBackoffCriteria(30000, JobInfo.BACKOFF_POLICY_EXPONENTIAL).build());
            }
        } catch (RuntimeException error) {
            VisionStore.log("Otomatik rapor aktarımı planlanamadı.");
        }
    }

    @SuppressWarnings("deprecation")
    private static void recoverExit() {
        try {
            VisionStore store = new VisionStore(app);
            if (store.username().isEmpty()) return;
            ActivityManager manager = app.getSystemService(ActivityManager.class);
            var preferences = app.getSharedPreferences("report-state", Context.MODE_PRIVATE);
            long seen = preferences.getLong("exit", 0);
            for (ApplicationExitInfo exit : manager.getHistoricalProcessExitReasons(app.getPackageName(), 0, 8)) {
                if (!app.getPackageName().equals(exit.getProcessName())) continue;
                long timestamp = exit.getTimestamp();
                if (timestamp <= seen) break;
                String reason = switch (exit.getReason()) {
                    case ApplicationExitInfo.REASON_CRASH -> "Java çökmesi";
                    case ApplicationExitInfo.REASON_CRASH_NATIVE -> "yerel kod çökmesi";
                    case ApplicationExitInfo.REASON_ANR -> "uygulama yanıt vermedi";
                    case ApplicationExitInfo.REASON_LOW_MEMORY -> "sistem belleği yetersiz";
                    case ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "sistem kaynak sınırı";
                    case ApplicationExitInfo.REASON_DEPENDENCY_DIED -> "uygulama bağımlılığı durdu";
                    case ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "başlatma hatası";
                    default -> null;
                };
                boolean hasJavaTrace = false;
                if (exit.getReason() == ApplicationExitInfo.REASON_CRASH) {
                    for (File file : files()) {
                        String name = file.getName();
                        if (name.startsWith("java-")) {
                            long tracedAt = Long.parseLong(name.substring(5, name.length() - 5));
                            if (Math.abs(timestamp - tracedAt) < 30000) hasJavaTrace = true;
                        }
                    }
                }
                long checkpointAt = preferences.getLong("checkpoint-time", 0);
                String recent = store.username().equals(preferences.getString("checkpoint-owner", ""))
                        && timestamp >= checkpointAt && timestamp - checkpointAt < 86400000
                        ? preferences.getString("checkpoint-logs", "") : "";
                String memory = exit.getPss() > 0 || exit.getRss() > 0
                        ? ", son bellek PSS " + exit.getPss() + " KB / RSS " + exit.getRss() + " KB" : "";
                if (reason == null || hasJavaTrace || save("exit-" + timestamp, "process-exit",
                        Instant.ofEpochMilli(timestamp) + " " + reason + ", durum " + exit.getStatus() + memory, recent)) {
                    preferences.edit().putLong("exit", timestamp).apply();
                }
                break;
            }
        } catch (RuntimeException error) {
            VisionStore.log("Önceki kapanma otomatik rapora alınamadı.");
        }
    }

    private static File directory() { return new File(app.getFilesDir(), "incident-reports"); }

    private static File[] files() {
        File[] items = directory().listFiles(file -> file.getName().endsWith(".json"));
        return items == null ? new File[0] : items;
    }

    private static synchronized boolean save(String id, String event, String reason, String logs) {
        VisionStore store = new VisionStore(app);
        String owner = store.username();
        if (owner.isEmpty()) return false;
        AtomicFile file = new AtomicFile(new File(directory(), id + ".json"));
        FileOutputStream output = null;
        try {
            String details = reason.substring(0, Math.min(reason.length(), 1000));
            String recent = logs.substring(Math.max(0, logs.length() - 3300));
            String log = "Camvoryx Vision " + BuildConfig.VERSION_NAME + "\n" + Instant.now() + " " + details + "\n" + recent;
            JSONObject data = VisionStore.json("id", id, "event", event, "log", log, "owner", owner);
            output = file.startWrite();
            output.write(data.toString().getBytes(StandardCharsets.UTF_8));
            file.finishWrite(output);
            File[] queued = files();
            Arrays.sort(queued, Comparator.comparingLong(File::lastModified));
            for (int i = 0; i < queued.length - 40; i++) new AtomicFile(queued[i]).delete();
            return true;
        } catch (Exception error) {
            file.failWrite(output);
            return false;
        }
    }

    static boolean deliver(Context context) {
        VisionStore store = new VisionStore(context);
        String owner = store.username();
        String token = store.token();
        if (token.isEmpty()) return true;
        File[] queued = files();
        Arrays.sort(queued, Comparator.comparingLong(File::lastModified));
        int sent = 0;
        for (File entry : queued) {
            if (Thread.currentThread().isInterrupted() || !owner.equals(store.username())) return false;
            AtomicFile file = new AtomicFile(entry);
            JSONObject data;
            try {
                data = new JSONObject(new String(file.readFully(), StandardCharsets.UTF_8));
            } catch (Exception invalid) {
                file.delete();
                continue;
            }
            if (!owner.equals(data.optString("owner"))) continue;
            data.remove("owner");
            Request request = new Request.Builder().url(BuildConfig.GATEWAY + "/report")
                    .header("Authorization", "Bearer " + token)
                    .post(RequestBody.create(data.toString(), JSON)).build();
            try (Response response = Gateway.HTTP.newCall(request).execute()) {
                int status = response.code();
                if (response.isSuccessful() || status == 400 || status == 403) file.delete();
                else return false;
            } catch (Exception error) {
                return false;
            }
            if (++sent >= 8) return false;
        }
        return true;
    }
}
