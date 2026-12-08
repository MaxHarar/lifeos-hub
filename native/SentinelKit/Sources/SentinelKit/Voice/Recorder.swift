@preconcurrency import AVFoundation
import Foundation

/// Turns buffers at any hardware format into 16 kHz mono 16-bit PCM, appended to memory, stopping at six minutes
/// (PLAN § 10, ISC-152). Separate from the microphone so tests can feed it buffers.
public final class PCMSink: @unchecked Sendable {
    // @unchecked: every mutable field is touched only under `lock`.
    private let lock = NSLock()
    private var converter: AVAudioConverter?
    private var sourceFormat: AVAudioFormat?
    private var pcm = Data()
    private var full = false
    public let target: AVAudioFormat

    public init() {
        target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(WAVEncoder.sampleRate),
                               channels: AVAudioChannelCount(WAVEncoder.channels), interleaved: true)!
    }

    /// Converts and keeps one buffer. Returns false once the six-minute cap is reached.
    @discardableResult
    public func append(_ buffer: AVAudioPCMBuffer) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if full { return false }
        if converter == nil || sourceFormat != buffer.format {
            sourceFormat = buffer.format
            converter = AVAudioConverter(from: buffer.format, to: target)
        }
        guard let converter else { return true }
        let ratio = target.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return true }
        // The converter calls this block synchronously, inside convert(), so the flag needs no lock.
        let given = GivenOnce()
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { _, inputStatus in
            if given.done { inputStatus.pointee = .noDataNow; return nil }
            given.done = true
            inputStatus.pointee = .haveData
            return buffer
        }
        guard status != .error, let channel = out.int16ChannelData else { return true }
        let bytes = Int(out.frameLength) * MemoryLayout<Int16>.size
        let room = WAVEncoder.maxPCMBytes - pcm.count
        let take = min(bytes, max(room, 0))
        pcm.append(Data(bytes: channel[0], count: take))
        if pcm.count >= WAVEncoder.maxPCMBytes { full = true; return false }
        return true
    }

    /// The recording so far as a WAV file, in memory.
    public func wav() -> Data {
        lock.lock(); defer { lock.unlock() }
        return WAVEncoder.wav(pcm: pcm)
    }

    public var pcmBytes: Int {
        lock.lock(); defer { lock.unlock() }
        return pcm.count
    }

    public var isFull: Bool {
        lock.lock(); defer { lock.unlock() }
        return full
    }

    /// Drops the recording. Nothing of it remains.
    public func reset() {
        lock.lock(); defer { lock.unlock() }
        pcm = Data()
        full = false
        converter = nil
        sourceFormat = nil
    }
}

/// Hands one buffer to the converter once per call.
private final class GivenOnce: @unchecked Sendable {
    var done = false
}

/// The microphone: `AVAudioEngine`'s input node tapped at the hardware format, into a `PCMSink`.
/// The iPhone's audio session (`.playAndRecord`, `.defaultToSpeaker`) is set by the app target around it.
public final class Recorder: @unchecked Sendable {
    // @unchecked: the engine is started and stopped only from the app's main actor.
    private let engine = AVAudioEngine()
    public let sink = PCMSink()
    private var running = false

    public init() {}

    public func start() throws {
        guard !running else { return }
        sink.reset()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        let sink = self.sink
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
            sink.append(buffer)
        }
        engine.prepare()
        try engine.start()
        running = true
    }

    /// Stops and returns the recording as WAV; the sink is emptied.
    public func stop() -> Data {
        guard running else { return WAVEncoder.wav(pcm: Data()) }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        running = false
        let wav = sink.wav()
        sink.reset()
        return wav
    }

    /// Stops and throws the recording away.
    public func cancel() {
        _ = stop()
    }
}
