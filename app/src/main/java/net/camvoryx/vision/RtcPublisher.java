package net.camvoryx.vision;

import android.content.Context;
import android.os.Handler;
import android.os.PowerManager;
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
    interface Signals {
        void send(JSONObject json);
        void statusChanged();
        void showError(String message);
    }
    private static boolean initialized;
    private final Context context;
    private final Handler handler;
    private final Signals signals;
    private final VisionStore.Config config;
    private final FullFrameCamera.Lens lens;
    private final Map<String, Peer> peers = new HashMap<>();
    private EglBase egl;
    private PeerConnectionFactory factory;
    private JavaAudioDeviceModule audioDevice;
    private VideoSource videoSource;
    private VideoTrack videoTrack;
    private AudioSource audioSource;
    private AudioTrack audioTrack;
    private SurfaceTextureHelper texture;
    private FullFrameCamera camera;
    private boolean cameraClosing;
    private boolean retired;
    private int thermal;
    private JSONObject battery = VisionStore.json();

    RtcPublisher(Context context, Handler handler, VisionStore.Config config, FullFrameCamera.Lens lens, Signals signals) {
        this.context = context;
        this.handler = handler;
        this.config = config;
        this.lens = lens;
        this.signals = signals;
    }

    private void initialize() {
        if (factory != null) return;
        if (!initialized) {
            PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions());
            initialized = true;
        }
        egl = EglBase.create();
        audioDevice = JavaAudioDeviceModule.builder(context).createAudioDeviceModule();
        audioDevice.setAudioRecordEnabled(false);
        factory = PeerConnectionFactory.builder().setAudioDeviceModule(audioDevice)
                .setVideoEncoderFactory(new DefaultVideoEncoderFactory(egl.getEglBaseContext(), true, true))
                .setVideoDecoderFactory(new DefaultVideoDecoderFactory(egl.getEglBaseContext())).createPeerConnectionFactory();
        videoSource = factory.createVideoSource(false);
        videoTrack = factory.createVideoTrack("camvoryx-vision-video", videoSource);
        if (config.mic) {
            audioSource = factory.createAudioSource(new MediaConstraints());
            audioTrack = factory.createAudioTrack("camvoryx-vision-audio", audioSource);
            audioTrack.setEnabled(false);
        }
    }

    void open(String id, String quality) {
        if (retired || peers.containsKey(id) || peers.size() >= 4) return;
        boolean hd = "hd".equals(quality);
        List<VisionStore.Level> levels = new ArrayList<>();
        for (VisionStore.Level level : config.levels) {
            if ((level.height() >= 720) == hd && level.height() <= lens.maxHeight()) levels.add(level);
        }
        if (levels.isEmpty()) { signals.send(VisionStore.json("type", "end", "id", id)); return; }
        peers.put(id, new Peer(id, levels, config.slow ? 0 : levels.size() - 1));
        handler.postDelayed(() -> {
            Peer peer = peers.get(id);
            if (peer != null && !peer.connected) end(id, true);
        }, 42000);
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
                    } else if (transceiver.getMediaType() == MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO && audioTrack != null) {
                        transceiver.getSender().setTrack(audioTrack, false);
                        transceiver.setDirection(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY);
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
        if (peer.battery != null && peer.battery.state() == DataChannel.State.OPEN) {
            peer.battery.send(new DataChannel.Buffer(ByteBuffer.wrap(battery.toString().getBytes(StandardCharsets.UTF_8)), false));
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
            for (Peer peer : peers.values()) peer.index = 0;
        }
        updateCapture();
    }

    private void updateCapture() {
        if (retired || thermal >= PowerManager.THERMAL_STATUS_CRITICAL || viewers() == 0) {
            if (audioTrack != null) audioTrack.setEnabled(false);
            if (audioDevice != null) audioDevice.setAudioRecordEnabled(false);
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
        Size size = lens.at(maxHeight);
        if (camera == null) {
            texture = SurfaceTextureHelper.create("camvoryx-camera", egl.getEglBaseContext());
            if (texture == null) { failCamera("Kamera görüntü kanalı açılamadı."); return; }
            camera = new FullFrameCamera(context, lens, texture, videoSource.getCapturerObserver(), this::failCamera);
            VisionStore.log("İlk izleyici bağlandı. Kamera açılıyor.");
        }
        camera.setProfile(size, maxFps);
        if (audioTrack != null) audioTrack.setEnabled(true);
        if (audioDevice != null) audioDevice.setAudioRecordEnabled(audioTrack != null);
        for (Peer peer : peers.values()) if (peer.connected) applyEncoding(peer, size);
        signals.statusChanged();
    }

    private void applyEncoding(Peer peer, Size input) {
        RtpParameters parameters = peer.video.getParameters();
        VisionStore.Level level = peer.level();
        double scale = Math.max(1, FullFrameCamera.shortEdge(input) / (double) level.height());
        for (RtpParameters.Encoding encoding : parameters.encodings) {
            encoding.maxBitrateBps = level.bitrate(config.slow);
            encoding.maxFramerate = level.fps();
            encoding.scaleResolutionDownBy = scale;
        }
        parameters.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION;
        peer.video.setParameters(parameters);
    }

    private void failCamera(String message) {
        handler.post(() -> {
            signals.showError(message);
            for (String id : new ArrayList<>(peers.keySet())) end(id, true);
        });
    }

    private void stopCamera() {
        if (camera == null || cameraClosing) return;
        cameraClosing = true;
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
        peer.connection.getStats(report -> {
            double available = -1;
            for (var stat : report.getStatsMap().values()) {
                if (!"candidate-pair".equals(stat.getType()) || !"succeeded".equals(stat.getMembers().get("state"))) continue;
                Object estimate = stat.getMembers().get("availableOutgoingBitrate");
                if (estimate instanceof Number value) available = Math.max(available, value.doubleValue());
            }
            double estimate = available;
            withPeer(peer, () -> { if (peer.statsTicket == ticket) adapt(peer, estimate); });
        });
        handler.postDelayed(() -> qualityCheck(peer, ticket), 4000);
    }

    private void adapt(Peer peer, double estimate) {
        if (!peer.connected || estimate <= 0 || thermal >= PowerManager.THERMAL_STATUS_SEVERE) return;
        int previous = peer.index;
        if (estimate < peer.level().bitrate(config.slow) * (config.slow ? 1.15 : .9)) {
            peer.index = Math.max(0, peer.index - 1);
            peer.stable = 0;
        } else if (peer.index + 1 < peer.levels.size() &&
                estimate > peer.levels.get(peer.index + 1).bitrate(config.slow) * (config.slow ? 1.45 : 1.18)) {
            if (++peer.stable >= (config.slow ? 5 : 2)) { peer.index++; peer.stable = 0; }
        } else peer.stable = 0;
        if (previous != peer.index) {
            VisionStore.log("Ağ profili " + peer.level().height() + "p seçti.");
            updateCapture();
        }
    }

    void end(String id, boolean notify) {
        Peer peer = peers.remove(id);
        if (peer == null) return;
        if (notify) signals.send(VisionStore.json("type", "end", "id", id));
        if (peer.battery != null) peer.battery.dispose();
        if (peer.connection != null) peer.connection.dispose();
        updateCapture();
        if (peers.isEmpty() && !cameraClosing) releaseFactory();
    }

    void shutdown() {
        retired = true;
        for (String id : new ArrayList<>(peers.keySet())) end(id, false);
        if (!cameraClosing) releaseFactory();
    }

    private void releaseFactory() {
        if (factory == null) return;
        if (audioTrack != null) { audioTrack.dispose(); audioTrack = null; }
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
        final List<VisionStore.Level> levels;
        final List<IceCandidate> pending = new ArrayList<>();
        PeerConnection connection;
        RtpSender video;
        DataChannel battery;
        int index;
        int stable;
        boolean remoteReady;
        boolean connected;
        int statsTicket;
        Peer(String id, List<VisionStore.Level> levels, int index) { this.id = id; this.levels = levels; this.index = index; }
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
                    int ticket = ++peer.statsTicket;
                    if (connected) {
                        signals.send(VisionStore.json("type", "connected", "id", peer.id));
                        qualityCheck(peer, ticket);
                    } else {
                        handler.postDelayed(() -> {
                            if (peers.get(peer.id) == peer && !peer.connected && peer.statsTicket == ticket) end(peer.id, true);
                        }, 8000);
                    }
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
                    @Override public void onStateChange() { withPeer(peer, () -> sendBattery(peer)); }
                    @Override public void onMessage(DataChannel.Buffer message) {}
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
