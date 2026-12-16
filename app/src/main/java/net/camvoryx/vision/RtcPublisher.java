package net.camvoryx.vision;

import android.app.ActivityManager;
import android.content.Context;
import android.hardware.camera2.CameraCharacteristics;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Size;
import org.json.JSONObject;
import org.webrtc.AudioSource;
import org.webrtc.AudioTrack;
import org.webrtc.DataChannel;
import org.webrtc.DefaultVideoDecoderFactory;
import org.webrtc.DefaultVideoEncoderFactory;
import org.webrtc.EglBase;
import org.webrtc.IceCandidate;
import org.webrtc.MediaConstraints;
import org.webrtc.MediaStream;
import org.webrtc.MediaStreamTrack;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RtpParameters;
import org.webrtc.RtpReceiver;
import org.webrtc.RtpSender;
import org.webrtc.RtpTransceiver;
import org.webrtc.RTCStats;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.SurfaceTextureHelper;
import org.webrtc.VideoSource;
import org.webrtc.VideoTrack;
import org.webrtc.audio.JavaAudioDeviceModule;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

final class RtcPublisher {
    private static final long CAPTURE_DOWNSHIFT_DELAY_MS = 12000;
    interface Signals {
        void send(JSONObject json);
        void statusChanged();
        void showError(String message);
    }
    private static boolean initialized;
    private final Context context;
    private final Handler handler;
    private final Signals signals;
    private VisionStore.Config config;
    private final FullFrameCamera.Lens lens;
    private final ActivityManager memoryManager;
    private final ActivityManager.MemoryInfo memoryInfo = new ActivityManager.MemoryInfo();
    private final boolean lowRamDevice;
    private final Map<String, Peer> peers = new HashMap<>();
    private EglBase egl;
    private PeerConnectionFactory factory;
    private JavaAudioDeviceModule audioDevice;
    private VideoSource videoSource;
    private VideoTrack videoTrack;
    private AudioSource audioSource;
    private SurfaceTextureHelper texture;
    private FullFrameCamera camera;
    private Size captureSize;
    private Size pendingCaptureSize;
    private final Runnable reduceCapture = () -> updateCapture(true);
    private boolean cameraClosing;
    private boolean retired;
    private boolean memoryPressure;
    private long nextMemoryCheck;
    private int thermal;
    private boolean speakerActive;
    private int previousAudioMode;
    private boolean previousSpeaker;
    private AudioDeviceInfo previousDevice;
    private JSONObject battery = VisionStore.json();

    RtcPublisher(Context context, Handler handler, VisionStore.Config config, FullFrameCamera.Lens lens, Signals signals) {
        this.context = context;
        this.handler = handler;
        this.config = config;
        this.lens = lens;
        this.signals = signals;
        memoryManager = context.getSystemService(ActivityManager.class);
        lowRamDevice = memoryManager != null && memoryManager.isLowRamDevice();
    }

    private void initialize() {
        if (factory != null) return;
        if (!initialized) {
            PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions());
            initialized = true;
        }
        egl = EglBase.create();
        audioDevice = JavaAudioDeviceModule.builder(context)
                .setAudioBufferCallback((buffer, audioFormat, channels, sampleRate, bytesRead, captureTimeNs) -> {
                    // Synthetic silence has no blocking AudioRecord.read to pace its 10 ms frames.
                    // Pace it before WebRTC sends it to native code, without opening the microphone.
                    if (bytesRead == 0) SystemClock.sleep(10);
                    return captureTimeNs;
                })
                .createAudioDeviceModule();
        audioDevice.setAudioRecordEnabled(false);
        audioDevice.setSpeakerMute(true);
        factory = PeerConnectionFactory.builder().setAudioDeviceModule(audioDevice)
                .setVideoEncoderFactory(new DefaultVideoEncoderFactory(egl.getEglBaseContext(), true, true))
                .setVideoDecoderFactory(new DefaultVideoDecoderFactory(egl.getEglBaseContext())).createPeerConnectionFactory();
        videoSource = factory.createVideoSource(false);
        videoTrack = factory.createVideoTrack("camvoryx-vision-video", videoSource);
        if (config.mic) {
            audioSource = factory.createAudioSource(new MediaConstraints());
        }
    }

    void open(String id, String quality) {
        if (retired || peers.containsKey(id) || peers.size() >= 4) return;
        checkMemory();
        String group = "hd".equals(quality) ? "hd" : "sd";
        List<VisionStore.Level> levels = ladder(group);
        if (levels.isEmpty()) {
            group = "sd".equals(group) ? "hd" : "sd";
            levels = ladder(group);
        }
        if (levels.isEmpty()) {
            IncidentReports.record("stream", "İstenen yayın için etkin kamera profili bulunamadı.");
            signals.send(VisionStore.json("type", "end", "id", id, "reason", "publisher-error"));
            return;
        }
        peers.put(id, new Peer(id, group, levels, startingLevel(levels, group)));
        handler.postDelayed(() -> {
            Peer peer = peers.get(id);
            if (peer != null && !peer.connected) end(id, true);
        }, 42000);
    }

    private List<VisionStore.Level> ladder(String quality) {
        boolean hd = "hd".equals(quality);
        List<VisionStore.Level> levels = new ArrayList<>();
        for (VisionStore.Level level : config.levels) {
            if ((level.height() >= 720) == hd && level.height() <= lens.maxHeight()) {
                int fps = config.batterySaver ? Math.min(level.fps(), hd ? 6 : 8) : level.fps();
                levels.add(new VisionStore.Level(level.height(), fps));
            }
        }
        if (!levels.isEmpty() && (memoryPressure || lowRamDevice || config.batterySaver)) {
            int ceiling = memoryPressure ? levels.get(0).height() : Math.max(levels.get(0).height(), hd ? 720 : 480);
            levels.removeIf(level -> level.height() > ceiling);
        }
        return levels;
    }

    boolean idle() { return peers.isEmpty() && !cameraClosing; }

    void stopSessions() {
        for (String id : new ArrayList<>(peers.keySet())) end(id, false);
    }

    void updateQuality(VisionStore.Config next) {
        config = next;
        for (Peer peer : peers.values()) {
            int previousHeight = peer.level().height();
            List<VisionStore.Level> choices = ladder(peer.quality);
            if (choices.isEmpty()) {
                peer.quality = "sd".equals(peer.quality) ? "hd" : "sd";
                choices = ladder(peer.quality);
            }
            peer.levels = choices;
            peer.index = 0;
            while (peer.index + 1 < choices.size() && choices.get(peer.index + 1).height() <= previousHeight) peer.index++;
            if (config.slow) peer.index = 0;
            peer.congested = peer.stable = 0;
            peer.encodedLevel = null;
        }
        updateCapture();
    }

    private void checkMemory() {
        long now = android.os.SystemClock.elapsedRealtime();
        if (memoryManager == null || memoryPressure || now < nextMemoryCheck) return;
        nextMemoryCheck = now + 8000;
        memoryManager.getMemoryInfo(memoryInfo);
        if (memoryInfo.lowMemory) reduceForMemoryPressure();
    }

    void reduceForMemoryPressure() {
        if (retired || memoryPressure) return;
        memoryPressure = true;
        for (Peer peer : peers.values()) {
            peer.levels = ladder(peer.quality);
            peer.index = 0;
            peer.stable = 0;
            peer.congested = 0;
        }
        VisionStore.log("Sistem belleği azalıyor. Yayın seçili en düşük profillere indirildi.");
        updateCapture();
    }

    private int startingLevel(List<VisionStore.Level> levels, String group) {
        if (config.slow || thermal >= PowerManager.THERMAL_STATUS_SEVERE || "hd".equals(group)) return 0;
        return levels.size() - 1;
    }

    void offer(String id, String offer) {
        Peer peer = peers.get(id);
        if (peer == null || peer.connection != null) return;
        try {
            initialize();
            PeerConnection.RTCConfiguration rtc = new PeerConnection.RTCConfiguration(
                    List.of(PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer()));
            rtc.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
            rtc.bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE;
            rtc.iceTransportsType = PeerConnection.IceTransportsType.ALL;
            peer.connection = factory.createPeerConnection(rtc, new Observer(peer));
            if (peer.connection == null) { end(id, true); return; }
            peer.connection.setRemoteDescription(description(peer, () -> {
                for (RtpTransceiver transceiver : peer.connection.getTransceivers()) {
                    if (transceiver.getMediaType() == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO && peer.video == null) {
                        transceiver.getSender().setTrack(videoTrack, false);
                        transceiver.setDirection(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY);
                        peer.video = transceiver.getSender();
                    } else if (transceiver.getMediaType() == MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO && peer.incoming == null) {
                        peer.incoming = (AudioTrack) transceiver.getReceiver().track();
                        if (peer.incoming != null) peer.incoming.setEnabled(false);
                        if (audioSource != null) {
                            peer.ambient = factory.createAudioTrack("camvoryx-vision-audio-" + id, audioSource);
                            peer.ambient.setEnabled(false);
                            transceiver.getSender().setTrack(peer.ambient, false);
                            transceiver.setDirection(RtpTransceiver.RtpTransceiverDirection.SEND_RECV);
                        } else {
                            transceiver.setDirection(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY);
                        }
                    } else {
                        transceiver.setDirection(RtpTransceiver.RtpTransceiverDirection.INACTIVE);
                    }
                }
                if (peer.video == null) { end(id, true); return; }
                peer.remoteReady = true;
                for (IceCandidate candidate : peer.pending) peer.connection.addIceCandidate(candidate);
                peer.pending.clear();
                peer.connection.createAnswer(new Sdp() {
                    @Override public void onCreateSuccess(SessionDescription answer) {
                        withPeer(peer, () -> peer.connection.setLocalDescription(description(peer, () ->
                                signals.send(VisionStore.json("type", "answer", "id", id, "sdp", answer.description))), answer));
                    }
                    @Override public void onCreateFailure(String error) { withPeer(peer, () -> end(id, true)); }
                }, new MediaConstraints());
            }), new SessionDescription(SessionDescription.Type.OFFER, offer));
        } catch (RuntimeException error) {
            signals.showError("WebRTC oturumu açılamadı.");
            end(id, true);
        }
    }

    private Sdp description(Peer peer, Runnable done) {
        return new Sdp() {
            @Override public void onSetSuccess() { withPeer(peer, done); }
            @Override public void onSetFailure(String error) { withPeer(peer, () -> end(peer.id, true)); }
        };
    }

    void ice(String id, JSONObject data) {
        Peer peer = peers.get(id);
        if (peer == null || data == null) return;
        IceCandidate candidate = new IceCandidate(data.optString("sdpMid", null),
                data.optInt("sdpMLineIndex"), data.optString("candidate"));
        if (peer.remoteReady) peer.connection.addIceCandidate(candidate);
        else if (peer.pending.size() < 100) peer.pending.add(candidate);
    }

    void battery(JSONObject data) {
        battery = data;
        for (Peer peer : peers.values()) sendBattery(peer);
    }

    private void sendBattery(Peer peer) {
        sendControl(peer, battery);
    }

    private void sendControl(Peer peer, JSONObject message) {
        if (peer.battery == null || peer.battery.state() != DataChannel.State.OPEN) return;
        peer.battery.send(new DataChannel.Buffer(ByteBuffer.wrap(message.toString().getBytes(StandardCharsets.UTF_8)), false));
    }

    private boolean hasTorch() {
        return Boolean.TRUE.equals(lens.info().get(CameraCharacteristics.FLASH_INFO_AVAILABLE));
    }

    private void capabilities(Peer peer, String reason) {
        sendControl(peer, VisionStore.json("type", "controls", "quality", peer.quality,
                "torchAvailable", hasTorch(), "listenAvailable", peer.ambient != null,
                "talkAvailable", peer.incoming != null, "flash", peer.flash,
                "listen", peer.listen, "talk", peer.talk, "reason", reason));
    }

    private void control(Peer peer, JSONObject request) {
        if ("inspect".equals(request.optString("type"))) {
            sendBattery(peer);
            capabilities(peer, "");
            return;
        }
        if (!peer.connected) return;
        boolean enabled = request.optBoolean("enabled");
        String reason = "";
        switch (request.optString("type")) {
            case "flash" -> {
                if (hasTorch() && thermal < PowerManager.THERMAL_STATUS_SEVERE) {
                    peer.flash = enabled;
                    updateTorch();
                }
                else reason = "Flaş bu kamerada kullanılamıyor.";
            }
            case "listen" -> {
                if (peer.ambient != null) {
                    peer.listen = enabled;
                    audio();
                }
                else reason = "Vision’da ortam mikrofonu kapalı.";
            }
            case "talk" -> {
                if (peer.incoming != null) {
                    peer.talk = enabled;
                    audio();
                }
                else reason = "Vision bu oturumda ses alamıyor.";
            }
            case "quality" -> {
                String requested = request.optString("quality");
                if (!requested.equals("sd") && !requested.equals("hd")) return;
                List<VisionStore.Level> choices = ladder(requested);
                if (choices.isEmpty()) reason = "Vision bu kalite grubunu açmadı.";
                else if (!requested.equals(peer.quality)) {
                    peer.quality = requested;
                    peer.levels = choices;
                    peer.index = startingLevel(choices, requested);
                    peer.stable = 0;
                    peer.congested = 0;
                    updateCapture();
                }
            }
            default -> { return; }
        }
        capabilities(peer, reason);
    }

    private void audio() {
        boolean speaking = false;
        boolean recording = false;
        for (Peer peer : peers.values()) {
            boolean ambient = peer.connected && peer.listen && thermal < PowerManager.THERMAL_STATUS_CRITICAL;
            if (peer.ambient != null) peer.ambient.setEnabled(ambient);
            recording |= ambient;
            boolean hear = peer.connected && peer.talk;
            if (peer.incoming != null) peer.incoming.setEnabled(hear);
            speaking |= hear;
        }
        if (audioDevice != null) {
            audioDevice.setAudioRecordEnabled(recording);
            audioDevice.setSpeakerMute(!speaking);
        }
        routeSpeaker(speaking);
    }

    @SuppressWarnings("deprecation")
    private void routeSpeaker(boolean enabled) {
        if (speakerActive == enabled) return;
        speakerActive = enabled;
        AudioManager manager = context.getSystemService(AudioManager.class);
        if (enabled) {
            previousAudioMode = manager.getMode();
            previousSpeaker = manager.isSpeakerphoneOn();
            if (Build.VERSION.SDK_INT >= 31) previousDevice = manager.getCommunicationDevice();
            manager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (Build.VERSION.SDK_INT >= 31) {
                for (AudioDeviceInfo device : manager.getAvailableCommunicationDevices()) {
                    if (device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER && manager.setCommunicationDevice(device)) return;
                }
            }
            manager.setSpeakerphoneOn(true);
        } else {
            if (Build.VERSION.SDK_INT >= 31) {
                manager.clearCommunicationDevice();
                if (previousDevice != null && previousAudioMode == AudioManager.MODE_IN_COMMUNICATION) {
                    manager.setCommunicationDevice(previousDevice);
                }
            } else manager.setSpeakerphoneOn(previousSpeaker);
            manager.setMode(previousAudioMode);
        }
    }

    private void withPeer(Peer peer, Runnable operation) {
        handler.post(() -> { if (!retired && peers.get(peer.id) == peer) operation.run(); });
    }

    int viewers() {
        int count = 0;
        for (Peer peer : peers.values()) if (peer.connected) count++;
        return count;
    }

    String mediaSummary() {
        VisionStore.Level max = null;
        for (Peer peer : peers.values()) {
            if (peer.connected && (max == null || peer.level().height() > max.height())) max = peer.level();
        }
        return max == null ? "" : max.height() + "p • " + max.fps() + " FPS hedefi";
    }

    void setThermal(int value) {
        if (thermal == value) return;
        thermal = value;
        if (thermal >= PowerManager.THERMAL_STATUS_SEVERE) {
            for (Peer peer : peers.values()) { peer.index = 0; peer.flash = false; capabilities(peer, ""); }
        }
        audio();
        updateCapture();
    }

    private void updateCapture() {
        updateCapture(false);
    }

    private void updateCapture(boolean downshiftReady) {
        if (retired || thermal >= PowerManager.THERMAL_STATUS_CRITICAL || viewers() == 0) {
            stopCamera();
            signals.statusChanged();
            return;
        }
        if (cameraClosing) return;
        int maxHeight = 0;
        int maxFps = 1;
        for (Peer peer : peers.values()) if (peer.connected) {
            maxHeight = Math.max(maxHeight, peer.level().height());
            maxFps = Math.max(maxFps, peer.level().fps());
        }
        Size requestedSize = lens.at(maxHeight);
        if (camera == null) {
            texture = SurfaceTextureHelper.create("camvoryx-camera", egl.getEglBaseContext());
            if (texture == null) { failCamera("Kamera görüntü kanalı açılamadı."); return; }
            camera = new FullFrameCamera(context, lens, texture, videoSource.getCapturerObserver(), this::failCamera);
            VisionStore.log("İlk izleyici bağlandı. Kamera açılıyor.");
        }
        if (captureSize != null && FullFrameCamera.shortEdge(requestedSize) < FullFrameCamera.shortEdge(captureSize)
                && !memoryPressure && !lowRamDevice && thermal < PowerManager.THERMAL_STATUS_SEVERE && !downshiftReady) {
            if (!requestedSize.equals(pendingCaptureSize)) {
                cancelCaptureReduction();
                pendingCaptureSize = requestedSize;
                handler.postDelayed(reduceCapture, CAPTURE_DOWNSHIFT_DELAY_MS);
            }
        } else {
            cancelCaptureReduction();
            if (!requestedSize.equals(captureSize)) VisionStore.log("Kamera çıkışı: " + requestedSize + ".");
            captureSize = requestedSize;
        }
        camera.setProfile(captureSize, maxFps);
        updateTorch();
        for (Peer peer : peers.values()) if (peer.connected) applyEncoding(peer, captureSize, maxFps);
        signals.statusChanged();
    }

    private void cancelCaptureReduction() {
        if (pendingCaptureSize == null) return;
        handler.removeCallbacks(reduceCapture);
        pendingCaptureSize = null;
    }

    private void updateTorch() {
        if (camera != null && !cameraClosing) {
            camera.setTorch(peers.values().stream().anyMatch(peer -> peer.connected && peer.flash));
        }
    }

    private void applyEncoding(Peer peer, Size input, int captureFps) {
        VisionStore.Level level = peer.level();
        // The camera already caps the input cadence. Only slower peers need a second cap.
        int senderFps = level.fps() < captureFps ? level.fps() : 0;
        if (level.equals(peer.encodedLevel) && input.equals(peer.encodedInput) && senderFps == peer.senderFps) return;
        RtpParameters parameters = peer.video.getParameters();
        if (parameters.encodings.isEmpty()) return;
        double scale = Math.max(1, FullFrameCamera.shortEdge(input) / (double) level.height());
        for (RtpParameters.Encoding encoding : parameters.encodings) {
            encoding.maxBitrateBps = level.bitrate(config.slow);
            encoding.maxFramerate = senderFps == 0 ? null : senderFps;
            encoding.scaleResolutionDownBy = scale;
        }
        parameters.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION;
        if (peer.video.setParameters(parameters)) {
            peer.encodedLevel = level;
            peer.encodedInput = input;
            peer.senderFps = senderFps;
        }
    }

    private void failCamera(String message) {
        handler.post(() -> {
            signals.showError(message);
            for (String id : new ArrayList<>(peers.keySet())) end(id, true);
        });
    }

    private void stopCamera() {
        cancelCaptureReduction();
        if (camera == null || cameraClosing) return;
        cameraClosing = true;
        captureSize = null;
        SurfaceTextureHelper pipe = texture;
        camera.stop(() -> {
            pipe.dispose();
            handler.post(() -> {
                camera = null;
                texture = null;
                cameraClosing = false;
                VisionStore.log("Kamera kaynağı kapatıldı.");
                if (retired || peers.isEmpty()) releaseFactory();
                else if (viewers() != 0) updateCapture();
            });
        });
    }

    private void qualityCheck(Peer peer, int ticket) {
        if (!peer.connected || retired || peers.get(peer.id) != peer || peer.statsTicket != ticket) return;
        checkMemory();
        peer.connection.getStats(report -> {
            Map<String, RTCStats> stats = report.getStatsMap();
            RTCStats pair = null;
            RTCStats video = null;
            boolean bandwidthLimited = false;
            for (RTCStats stat : stats.values()) {
                Map<String, Object> fields = stat.getMembers();
                if ("transport".equals(stat.getType()) && fields.get("selectedCandidatePairId") instanceof String id) {
                    pair = stats.get(id);
                } else if ("outbound-rtp".equals(stat.getType()) && "video".equals(fields.get("kind"))) {
                    bandwidthLimited |= "bandwidth".equals(fields.get("qualityLimitationReason"));
                    video = stat;
                }
            }
            if (pair == null) {
                pair = stats.values().stream().filter(stat -> "candidate-pair".equals(stat.getType())
                        && "succeeded".equals(stat.getMembers().get("state"))
                        && Boolean.TRUE.equals(stat.getMembers().get("nominated"))).findFirst().orElse(null);
            }
            Object available = pair == null ? null : pair.getMembers().get("availableOutgoingBitrate");
            double estimate = available instanceof Number number ? number.doubleValue() : -1;
            boolean limited = bandwidthLimited;
            VideoTiming timing = VideoTiming.read(video);
            double rtt = pair == null ? Double.NaN : VideoTiming.number(pair.getMembers(), "currentRoundTripTime");
            withPeer(peer, () -> {
                if (peer.statsTicket != ticket) return;
                logVideoTiming(peer, timing, rtt);
                adapt(peer, estimate, limited);
            });
        });
        handler.postDelayed(() -> qualityCheck(peer, ticket), 4000);
    }

    private void logVideoTiming(Peer peer, VideoTiming current, double rtt) {
        if (current == null) return;
        VideoTiming previous = peer.videoTiming;
        long now = android.os.SystemClock.elapsedRealtime();
        if (previous != null && now < peer.nextTimingLog) return;
        peer.videoTiming = current;
        if (previous == null) return;
        peer.nextTimingLog = now + 16000;
        StringBuilder line = new StringBuilder("Video süresi");
        if (current.frames > previous.frames) {
            appendTiming(line, "kodlama", (current.encodeTime - previous.encodeTime) / (current.frames - previous.frames));
        }
        if (current.packets > previous.packets) {
            appendTiming(line, "gönderim kuyruğu", (current.packetDelay - previous.packetDelay) / (current.packets - previous.packets));
        }
        appendTiming(line, "ağ gidiş-dönüş", rtt);
        if (line.length() > "Video süresi".length()) VisionStore.log(line.toString());
    }

    private static void appendTiming(StringBuilder line, String label, double seconds) {
        if (Double.isFinite(seconds) && seconds >= 0 && seconds <= 60) {
            line.append(" · ").append(label).append(' ').append(Math.round(seconds * 1000)).append(" ms");
        }
    }

    private record VideoTiming(double frames, double encodeTime, double packets, double packetDelay) {
        static VideoTiming read(RTCStats video) {
            if (video == null) return null;
            Map<String, Object> fields = video.getMembers();
            return new VideoTiming(number(fields, "framesEncoded"), number(fields, "totalEncodeTime"),
                    number(fields, "packetsSent"), number(fields, "totalPacketSendDelay"));
        }

        static double number(Map<String, Object> fields, String name) {
            return fields.get(name) instanceof Number value ? value.doubleValue() : Double.NaN;
        }
    }

    private void adapt(Peer peer, double estimate, boolean bandwidthLimited) {
        if (!peer.connected || estimate <= 0 || thermal >= PowerManager.THERMAL_STATUS_SEVERE) return;
        int previous = peer.index;
        int cap = peer.level().bitrate(config.slow);
        boolean underPressure = estimate < cap * .75
                || (bandwidthLimited && estimate < cap * (config.slow ? 1.15 : .90));
        if (underPressure && peer.index > 0) {
            if (++peer.congested >= 2) { peer.index--; peer.congested = 0; }
            peer.stable = 0;
        } else {
            peer.congested = 0;
            if (!underPressure && peer.index + 1 < peer.levels.size()
                    && estimate > peer.levels.get(peer.index + 1).bitrate(config.slow) * (config.slow ? 1.45 : 1.18)) {
                if (++peer.stable >= (config.slow ? 5 : 2)) { peer.index++; peer.stable = 0; }
            } else peer.stable = 0;
        }
        if (previous != peer.index) {
            VisionStore.log("Ağ profili " + peer.level().height() + "p seçti.");
            updateCapture();
        }
    }

    void end(String id, boolean notify) {
        Peer peer = peers.remove(id);
        if (peer == null) return;
        if (notify) {
            IncidentReports.record("stream", "Vision WebRTC oturumu beklenmedik şekilde sona erdi.");
            signals.send(VisionStore.json("type", "end", "id", id, "reason", "publisher-error"));
        }
        if (peer.battery != null) peer.battery.dispose();
        if (peer.connection != null) peer.connection.dispose();
        if (peer.ambient != null) peer.ambient.dispose();
        audio();
        updateCapture();
        if (peers.isEmpty()) {
            memoryPressure = false;
            nextMemoryCheck = 0;
            if (!cameraClosing) releaseFactory();
        }
    }

    void shutdown() {
        retired = true;
        stopSessions();
        if (!cameraClosing) releaseFactory();
        routeSpeaker(false);
    }

    private void releaseFactory() {
        if (factory == null) return;
        if (audioSource != null) { audioSource.dispose(); audioSource = null; }
        videoTrack.dispose();
        videoSource.dispose();
        factory.dispose();
        factory = null;
        audioDevice.release();
        audioDevice = null;
        egl.release();
    }

    private static class Sdp implements SdpObserver {
        @Override public void onCreateSuccess(SessionDescription value) {}
        @Override public void onSetSuccess() {}
        @Override public void onCreateFailure(String error) {}
        @Override public void onSetFailure(String error) {}
    }

    private static final class Peer {
        final String id;
        List<VisionStore.Level> levels;
        String quality;
        final List<IceCandidate> pending = new ArrayList<>();
        PeerConnection connection;
        RtpSender video;
        AudioTrack ambient;
        AudioTrack incoming;
        DataChannel battery;
        int index;
        int stable;
        int congested;
        VisionStore.Level encodedLevel;
        Size encodedInput;
        int senderFps;
        VideoTiming videoTiming;
        long nextTimingLog;
        boolean remoteReady;
        boolean connected;
        boolean flash;
        boolean listen;
        boolean talk;
        int statsTicket;
        Peer(String id, String quality, List<VisionStore.Level> levels, int index) {
            this.id = id; this.quality = quality; this.levels = levels; this.index = index;
        }
        VisionStore.Level level() { return levels.get(index); }
    }

    private final class Observer implements PeerConnection.Observer {
        private final Peer peer;
        Observer(Peer peer) { this.peer = peer; }
        @Override public void onConnectionChange(PeerConnection.PeerConnectionState state) {
            withPeer(peer, () -> {
                if (state == PeerConnection.PeerConnectionState.FAILED || state == PeerConnection.PeerConnectionState.CLOSED) {
                    end(peer.id, true);
                    return;
                }
                boolean connected = state == PeerConnection.PeerConnectionState.CONNECTED;
                if (peer.connected != connected) {
                    peer.connected = connected;
                    peer.videoTiming = null;
                    peer.nextTimingLog = 0;
                    peer.stable = 0;
                    peer.congested = 0;
                    int ticket = ++peer.statsTicket;
                    if (connected) {
                        signals.send(VisionStore.json("type", "connected", "id", peer.id));
                        qualityCheck(peer, ticket);
                        capabilities(peer, "");
                    } else {
                        handler.postDelayed(() -> {
                            if (peers.get(peer.id) == peer && !peer.connected && peer.statsTicket == ticket) end(peer.id, true);
                        }, 8000);
                    }
                    audio();
                    updateCapture();
                }
            });
        }
        @Override public void onIceCandidate(IceCandidate value) {
            withPeer(peer, () -> signals.send(VisionStore.json("type", "ice", "id", peer.id, "candidate",
                    VisionStore.json("candidate", value.sdp, "sdpMid", value.sdpMid, "sdpMLineIndex", value.sdpMLineIndex))));
        }
        @Override public void onDataChannel(DataChannel channel) {
            withPeer(peer, () -> {
                if (!"camvoryx".equals(channel.label()) || peer.battery != null) { channel.dispose(); return; }
                peer.battery = channel;
                channel.registerObserver(new DataChannel.Observer() {
                    @Override public void onBufferedAmountChange(long previous) {}
                    @Override public void onStateChange() { withPeer(peer, () -> { sendBattery(peer); capabilities(peer, ""); }); }
                    @Override public void onMessage(DataChannel.Buffer message) {
                        if (message.binary || message.data.remaining() > 1024) return;
                        byte[] data = new byte[message.data.remaining()];
                        message.data.get(data);
                        withPeer(peer, () -> {
                            try { control(peer, new JSONObject(new String(data, StandardCharsets.UTF_8))); }
                            catch (Exception ignored) {}
                        });
                    }
                });
                sendBattery(peer);
            });
        }
        @Override public void onSignalingChange(PeerConnection.SignalingState state) {}
        @Override public void onIceConnectionChange(PeerConnection.IceConnectionState state) {}
        @Override public void onIceConnectionReceivingChange(boolean receiving) {}
        @Override public void onIceGatheringChange(PeerConnection.IceGatheringState state) {}
        @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
        @Override public void onAddStream(MediaStream stream) {}
        @Override public void onRemoveStream(MediaStream stream) {}
        @Override public void onRenegotiationNeeded() {}
        @Override public void onAddTrack(RtpReceiver receiver, MediaStream[] streams) {}
    }
}
