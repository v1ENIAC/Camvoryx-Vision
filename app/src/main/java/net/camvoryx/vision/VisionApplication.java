package net.camvoryx.vision;

import android.app.ActivityManager;
import android.app.Application;
import android.app.ApplicationExitInfo;
import java.time.Instant;

public final class VisionApplication extends Application {
    @Override public void onCreate() {
        super.onCreate();
        IncidentReports.start(this);
        new Thread(this::recordLastExit, "camvoryx-exit-info").start();
    }

    private void recordLastExit() {
        try {
            ActivityManager manager = getSystemService(ActivityManager.class);
            if (manager == null) return;
            for (ApplicationExitInfo exit : manager.getHistoricalProcessExitReasons(getPackageName(), 0, 8)) {
                if (!getPackageName().equals(exit.getProcessName())) continue;
                String reason = switch (exit.getReason()) {
                    case ApplicationExitInfo.REASON_CRASH -> "Java çökmesi";
                    case ApplicationExitInfo.REASON_CRASH_NATIVE -> "yerel kod çökmesi";
                    case ApplicationExitInfo.REASON_ANR -> "uygulama yanıt vermedi";
                    case ApplicationExitInfo.REASON_LOW_MEMORY -> "sistem belleği yetersiz";
                    case ApplicationExitInfo.REASON_USER_REQUESTED -> "kullanıcı veya sistem tarafından durduruldu";
                    default -> "Android neden kodu " + exit.getReason();
                };
                VisionStore.log("Önceki süreç kapanışı (" + Instant.ofEpochMilli(exit.getTimestamp())
                        + "): " + reason + ", durum " + exit.getStatus() + ".");
                break;
            }
        } catch (RuntimeException error) {
            VisionStore.log("Android kapanış bilgisi okunamadı: " + error.getClass().getSimpleName() + ".");
        }
    }
}
