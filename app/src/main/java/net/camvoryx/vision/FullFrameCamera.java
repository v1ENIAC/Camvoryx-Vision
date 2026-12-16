package net.camvoryx.vision;

import android.annotation.SuppressLint;
import android.content.Context;
import android.graphics.Rect;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.hardware.display.DisplayManager;
import android.util.Range;
import android.util.Size;
import android.util.SizeF;
import android.view.Display;
import android.view.Surface;
import org.webrtc.CapturerObserver;
import org.webrtc.SurfaceTextureHelper;
import org.webrtc.VideoFrame;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.function.Consumer;
import java.util.stream.Collectors;

final class FullFrameCamera {
    record Lens(String id, CameraCharacteristics info, List<Size> sizes) {
        Size at(int height) {
            return sizes.stream().filter(s -> shortEdge(s) >= height).findFirst().orElse(sizes.get(sizes.size() - 1));
        }
        int maxHeight() { return shortEdge(sizes.get(sizes.size() - 1)); }
    }

    private final Context context;
    private final Lens lens;
    private final SurfaceTextureHelper texture;
    private final CapturerObserver observer;
    private final Consumer<String> failure;
    private CameraDevice device;
    private CameraCaptureSession session;
    private Surface surface;
    private Size size;
    private int fps;
    private int generation;
    private boolean openPending;
    private boolean ended;
    private Runnable finishStop;
    private boolean torch;
    private long nextFrame;

    FullFrameCamera(Context context, Lens lens, SurfaceTextureHelper texture, CapturerObserver observer, Consumer<String> failure) {
        this.context = context;
        this.lens = lens;
        this.texture = texture;
        this.observer = observer;
        this.failure = failure;
    }

    static int shortEdge(Size size) { return Math.min(size.getWidth(), size.getHeight()); }

    static Lens find(Context context, String facing) {
        CameraManager manager = context.getSystemService(CameraManager.class);
        int desired = "front".equals(facing) ? CameraCharacteristics.LENS_FACING_FRONT : CameraCharacteristics.LENS_FACING_BACK;
        try {
            Lens preferred = null;
            double score = Double.POSITIVE_INFINITY;
            for (String id : manager.getCameraIdList()) {
                CameraCharacteristics characteristics = manager.getCameraCharacteristics(id);
                if (!Integer.valueOf(desired).equals(characteristics.get(CameraCharacteristics.LENS_FACING))) continue;
                StreamConfigurationMap streams = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
                Size[] sizes = streams == null ? null : streams.getOutputSizes(SurfaceTexture.class);
                if (sizes == null || sizes.length == 0) continue;
                Rect active = cropRect(characteristics);
                double wanted = active == null ? 4.0 / 3 : Math.max(active.width(), active.height()) / (double) Math.min(active.width(), active.height());
                double best = Arrays.stream(sizes).mapToDouble(s -> Math.abs(aspect(s) - wanted)).min().orElse(0);
                List<Size> full = Arrays.stream(sizes).filter(s -> Math.abs(aspect(s) - wanted) <= best + .025)
                        .sorted(Comparator.comparingInt(FullFrameCamera::shortEdge)).collect(Collectors.toList());
                double currentScore = normalLensScore(characteristics);
                if (!full.isEmpty() && (preferred == null || currentScore < score)) {
                    preferred = new Lens(id, characteristics, full);
                    score = currentScore;
                }
            }
            return preferred;
        } catch (Exception ignored) { }
        return null;
    }

    private static double normalLensScore(CameraCharacteristics camera) {
        SizeF physical = camera.get(CameraCharacteristics.SENSOR_INFO_PHYSICAL_SIZE);
        float[] focalLengths = camera.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS);
        if (physical == null || focalLengths == null || focalLengths.length == 0) return 100;
        double sensor = Math.hypot(physical.getWidth(), physical.getHeight());
        double score = 100;
        for (float focal : focalLengths) {
            double equivalent = 43.27 * focal / sensor;
            score = Math.min(score, Math.abs(equivalent - 26) + (equivalent < 20 ? 15 : 0));
        }
        int[] capabilities = camera.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES);
        return capabilities != null && Arrays.stream(capabilities)
                .anyMatch(capability -> capability == CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_LOGICAL_MULTI_CAMERA)
                ? score - .5 : score;
    }

    private static double aspect(Size size) {
        return Math.max(size.getWidth(), size.getHeight()) / (double) shortEdge(size);
    }

    private static Rect cropRect(CameraCharacteristics camera) {
        if (!canCorrect(camera)) {
            Rect raw = camera.get(CameraCharacteristics.SENSOR_INFO_PRE_CORRECTION_ACTIVE_ARRAY_SIZE);
            if (raw != null) return raw;
        }
        return camera.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE);
    }

    private static boolean canCorrect(CameraCharacteristics camera) {
        int[] modes = camera.get(CameraCharacteristics.DISTORTION_CORRECTION_AVAILABLE_MODES);
        return modes != null && Arrays.stream(modes).anyMatch(mode -> mode == CaptureRequest.DISTORTION_CORRECTION_MODE_FAST);
    }

    void setProfile(Size output, int frameRate) {
        texture.getHandler().post(() -> {
            if (ended) return;
            if (output.equals(size) && frameRate == fps) return;
            boolean sizeChanged = !output.equals(size);
            size = output;
            if (fps != frameRate) {
                fps = frameRate;
                nextFrame = 0;
            }
            if (device == null) {
                if (!openPending) open();
            } else if (sizeChanged) configure();
            else if (session != null) request(session);
        });
    }

    void setTorch(boolean enabled) {
        texture.getHandler().post(() -> {
            if (ended || torch == enabled) return;
            torch = enabled;
            if (session != null) request(session);
        });
    }

    @SuppressLint("MissingPermission")
    private void open() {
        openPending = true;
        try {
            context.getSystemService(CameraManager.class).openCamera(lens.id(), new CameraDevice.StateCallback() {
                @Override public void onOpened(CameraDevice openedDevice) {
                    openPending = false;
                    if (ended) {
                        openedDevice.close();
                        finishStopIfReady();
                        return;
                    }
                    device = openedDevice;
                    configure();
                }
                @Override public void onDisconnected(CameraDevice disconnected) {
                    onDeviceFailure(disconnected, "Kamera bağlantısı kesildi.");
                }
                @Override public void onError(CameraDevice failed, int code) {
                    onDeviceFailure(failed, "Kamera açılamadı (" + code + ").");
                }
            }, texture.getHandler());
        } catch (Exception error) {
            openPending = false;
            failure.accept("Kamera açılamadı. Kamera iznini kontrol et.");
        }
    }

    private void onDeviceFailure(CameraDevice failed, String message) {
        openPending = false;
        failed.close();
        if (device == failed) device = null;
        if (ended) finishStopIfReady();
        else failure.accept(message);
    }

    @SuppressWarnings("deprecation")
    private void configure() {
        int ticket = ++generation;
        texture.stopListening();
        if (session != null) { session.close(); session = null; }
        if (surface != null) surface.release();
        texture.setTextureSize(size.getWidth(), size.getHeight());
        surface = new Surface(texture.getSurfaceTexture());
        try {
            device.createCaptureSession(List.of(surface), new CameraCaptureSession.StateCallback() {
                @Override public void onConfigured(CameraCaptureSession configured) {
                    if (ticket != generation || ended) { configured.close(); return; }
                    session = configured;
                    if (!request(configured)) return;
                    nextFrame = 0;
                    observer.onCapturerStarted(true);
                    texture.startListening(frame -> {
                        long timestamp = frame.getTimestampNs();
                        if (ended || ticket != generation || timestamp + 1_000_000L < nextFrame) return;
                        long interval = 1_000_000_000L / fps;
                        // Follow the target cadence without making up missed frames in a burst.
                        nextFrame = Math.max(nextFrame + interval, timestamp + interval / 2);
                        VideoFrame upright = new VideoFrame(frame.getBuffer(), rotation(), timestamp);
                        observer.onFrameCaptured(upright);
                    });
                }
                @Override public void onConfigureFailed(CameraCaptureSession failed) {
                    failed.close();
                    if (ticket == generation && !ended) failure.accept("Tam kadraj kamera çıkışı açılamadı.");
                }
            }, texture.getHandler());
        } catch (Exception error) { failure.accept("Kamera çıkışı hazırlanamadı."); }
    }

    private int rotation() {
        Display display = context.getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
        int angle = display == null ? 0 : switch (display.getRotation()) {
            case Surface.ROTATION_90 -> 90; case Surface.ROTATION_180 -> 180; case Surface.ROTATION_270 -> 270; default -> 0;
        };
        Integer sensor = lens.info().get(CameraCharacteristics.SENSOR_ORIENTATION);
        boolean front = Integer.valueOf(CameraCharacteristics.LENS_FACING_FRONT).equals(lens.info().get(CameraCharacteristics.LENS_FACING));
        return ((sensor == null ? 0 : sensor) + (front ? angle : 360 - angle)) % 360;
    }

    private boolean request(CameraCaptureSession activeSession) {
        try {
            CaptureRequest.Builder request = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            request.addTarget(surface);
            request.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO);
            Range<Float> zoom = lens.info().get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE);
            if (zoom != null && zoom.contains(1.0f)) request.set(CaptureRequest.CONTROL_ZOOM_RATIO, 1.0f);
            Rect full = cropRect(lens.info());
            if (full != null) request.set(CaptureRequest.SCALER_CROP_REGION, full);
            if (canCorrect(lens.info())) request.set(CaptureRequest.DISTORTION_CORRECTION_MODE, CaptureRequest.DISTORTION_CORRECTION_MODE_FAST);
            request.set(CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE, CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF);
            if (Boolean.TRUE.equals(lens.info().get(CameraCharacteristics.FLASH_INFO_AVAILABLE))) {
                request.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON);
                request.set(CaptureRequest.FLASH_MODE, torch ? CaptureRequest.FLASH_MODE_TORCH : CaptureRequest.FLASH_MODE_OFF);
            }
            int[] focus = lens.info().get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES);
            if (focus != null && Arrays.stream(focus).anyMatch(mode -> mode == CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)) {
                request.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO);
            }
            Range<Integer>[] rates = lens.info().get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES);
            if (rates != null && rates.length > 0) {
                Range<Integer> rate = Arrays.stream(rates).min(Comparator.comparingInt(r ->
                        (r.getUpper() < fps ? (fps - r.getUpper()) * 100 : r.getUpper() - fps) * 100 + r.getLower())).orElse(rates[0]);
                request.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, rate);
            }
            activeSession.setRepeatingRequest(request.build(), null, texture.getHandler());
            return true;
        } catch (Exception error) { failure.accept("Kamera ayarları uygulanamadı."); return false; }
    }

    void stop(Runnable done) {
        texture.getHandler().post(() -> {
            ended = true;
            generation++;
            texture.stopListening();
            if (session != null) session.close();
            if (device != null) device.close();
            if (surface != null) surface.release();
            observer.onCapturerStopped();
            finishStop = done;
            finishStopIfReady();
        });
    }

    private void finishStopIfReady() {
        if (openPending || finishStop == null) return;
        Runnable done = finishStop;
        finishStop = null;
        done.run();
    }
}
