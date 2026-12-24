import AVKit
import KeepboxCore
import SwiftUI

/// A streamed video with Keepbox's own controls, as ocis-gallery does it: the
/// system player's controls float over the app's bars on iOS 26 and swallow the
/// tap that brings them back, and can't hold more buttons. Here the picture
/// takes no touches, so a tap toggles the app's bars and these controls together.
///
/// AirPlay: the player gets a signed link the server made for this one video
/// (an Apple TV fetches it without our sign-in header) and the header too, for
/// playing on the phone.
@MainActor
@Observable
final class StreamPlayer {
    let player = AVPlayer()
    private(set) var playing = false
    private(set) var time: Double = 0
    private(set) var duration: Double = 0
    /// Playing on a TV (AirPlay) rather than here.
    private(set) var external = false
    private(set) var failed: String?
    private var timeObserver: Any?
    private var observations: [NSKeyValueObservation] = []
    private var seeking = false

    init() {
        player.allowsExternalPlayback = true
        player.usesExternalPlaybackWhileExternalScreenIsActive = true
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.25, preferredTimescale: 600), queue: .main
        ) { [weak self] time in
            MainActor.assumeIsolated { self?.tick(time) }
        }
        observations = [
            player.observe(\.timeControlStatus, options: [.initial, .new]) { [weak self] player, _ in
                let playing = player.timeControlStatus != .paused
                Task { @MainActor in self?.playing = playing }
            },
            player.observe(\.isExternalPlaybackActive, options: [.initial, .new]) { [weak self] player, _ in
                let external = player.isExternalPlaybackActive
                Task { @MainActor in self?.external = external }
            },
        ]
    }

    /// Starts playing: the signed link when the server gives one, else the plain
    /// URL (playable here, not over AirPlay).
    func start(link: () async throws -> URL, fallback: URL, headers: [String: String]) async {
        Self.activateAudio()
        let url = (try? await link()) ?? fallback
        guard !Task.isCancelled else { return }
        let asset = AVURLAsset(url: url, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
        let item = AVPlayerItem(asset: asset)
        item.preferredForwardBufferDuration = 5 // start quickly; buffer as it plays
        player.replaceCurrentItem(with: item)
        player.play()
    }

    func stop() {
        player.pause()
        player.replaceCurrentItem(with: nil)
    }

    func toggle() { playing ? player.pause() : player.play() }

    func skip(_ seconds: Double) { seek(to: max(0, min(duration, time + seconds))) }

    func seek(to seconds: Double) {
        time = seconds
        player.seek(to: CMTime(seconds: seconds, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
    }

    /// While the scrubber is held, the clock follows the finger, not the player.
    func scrubbing(_ active: Bool) {
        seeking = active
        if !active { seek(to: time) }
    }

    func scrub(to seconds: Double) { time = seconds }

    private func tick(_ now: CMTime) {
        if let item = player.currentItem {
            let d = item.duration.seconds
            if d.isFinite, d > 0 { duration = d }
            if item.status == .failed { failed = item.error?.localizedDescription }
        }
        if !seeking, now.seconds.isFinite { time = now.seconds }
    }

    /// Sound plays with the silent switch on, and AirPlay and background play work.
    static func activateAudio() {
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)
    }

    isolated deinit {
        if let timeObserver { player.removeTimeObserver(timeObserver) }
    }
}

/// Just the picture: no system controls, and touches pass through.
struct PlayerSurface: UIViewRepresentable {
    let player: AVPlayer

    final class LayerView: UIView {
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
    }

    func makeUIView(context: Context) -> LayerView {
        let view = LayerView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .black
        view.playerLayer.videoGravity = .resizeAspect
        view.playerLayer.player = player
        return view
    }

    func updateUIView(_ view: LayerView, context: Context) {
        if view.playerLayer.player !== player { view.playerLayer.player = player }
    }
}

/// The system AirPlay picker (TVs first).
struct AirPlayButton: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView {
        let picker = AVRoutePickerView()
        picker.prioritizesVideoDevices = true
        picker.tintColor = .white
        picker.activeTintColor = .tintColor
        picker.accessibilityLabel = "AirPlay"
        return picker
    }

    func updateUIView(_ view: AVRoutePickerView, context: Context) {}
}

/// Play/pause and ten-second skips in the middle, the scrubber along the bottom.
struct StreamControls: View {
    let model: StreamPlayer
    /// Room to leave at the bottom (the viewer's toolbar).
    var bottomInset: CGFloat = 0

    var body: some View {
        ZStack {
            HStack(spacing: 44) {
                Button { model.skip(-10) } label: { Image(systemName: "gobackward.10") }
                    .accessibilityLabel("Back 10 seconds")
                Button { model.toggle() } label: {
                    Image(systemName: model.playing ? "pause.fill" : "play.fill").font(.system(size: 34))
                        .frame(width: 64, height: 64)
                }
                .accessibilityLabel(model.playing ? "Pause" : "Play")
                .accessibilityIdentifier("playPause")
                Button { model.skip(10) } label: { Image(systemName: "goforward.10") }
                    .accessibilityLabel("Forward 10 seconds")
            }
            .font(.title)
            .foregroundStyle(.white)
            .padding(.horizontal, 20)
            .glassEffect(in: .capsule)

            VStack {
                Spacer()
                HStack(spacing: 10) {
                    Text(Self.clock(model.time)).monospacedDigit()
                    Slider(
                        value: Binding(get: { model.time }, set: { model.scrub(to: $0) }),
                        in: 0...max(model.duration, 1),
                        onEditingChanged: { model.scrubbing($0) }
                    )
                    .accessibilityLabel("Position")
                    Text("-" + Self.clock(max(0, model.duration - model.time))).monospacedDigit()
                }
                .font(.caption)
                .foregroundStyle(.white)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .glassEffect(in: .capsule)
                .padding(.horizontal, 16)
                .padding(.bottom, bottomInset)
            }
        }
    }

    static func clock(_ seconds: Double) -> String {
        let s = Int(seconds.isFinite ? seconds : 0)
        return s >= 3600
            ? String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60)
            : String(format: "%d:%02d", s / 60, s % 60)
    }
}

/// Shown instead of the picture while it plays on a TV.
struct PlayingOnTV: View {
    var body: some View {
        ContentUnavailableView("Playing on TV", systemImage: "airplayvideo",
                               description: Text("Use the controls here, or choose this iPhone in AirPlay to bring it back."))
            .foregroundStyle(.white)
    }
}
