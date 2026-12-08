@preconcurrency import AVFoundation
import Foundation

/// Plays a spoken reply from memory: MP3 from the hub, WAV from the local door (PLAN § 10, ISC-153).
/// `AVAudioPlayer(data:)`, so no audio file is ever written.
public final class SpeechPlayer: @unchecked Sendable {
    // @unchecked: used only from the app's main actor.
    private var player: AVAudioPlayer?

    public enum Failure: Error, Equatable, Sendable { case unplayable }

    public init() {}

    /// Prepares the audio and returns its length in seconds.
    @discardableResult
    public func load(_ audio: Data) throws(Failure) -> TimeInterval {
        stop()
        guard !audio.isEmpty, audio.count <= DoorClient.maxAudio else { throw .unplayable }
        do {
            let p = try AVAudioPlayer(data: audio)
            guard p.prepareToPlay(), p.duration > 0 else { throw Failure.unplayable }
            player = p
            return p.duration
        } catch {
            throw .unplayable
        }
    }

    public func play() -> Bool { player?.play() ?? false }

    public var isPlaying: Bool { player?.isPlaying ?? false }

    /// "Speaking · tap to stop": stops and releases the audio.
    public func stop() {
        player?.stop()
        player = nil
    }
}
