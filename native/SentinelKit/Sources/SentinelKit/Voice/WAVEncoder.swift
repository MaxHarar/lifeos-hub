import Foundation

/// 16 kHz, mono, 16-bit PCM in a WAV header, built in memory (PLAN § 10). Nothing is written to a file.
public enum WAVEncoder {
    public static let sampleRate = 16_000
    public static let channels = 1
    public static let bitsPerSample = 16
    public static let headerSize = 44

    /// Six minutes of speech, about 11.5 MB: under the door's 12 MiB cap.
    public static let maxSeconds = 360
    public static var maxPCMBytes: Int { sampleRate * channels * bitsPerSample / 8 * maxSeconds }

    /// Fewer bytes of speech than this is a tap, not words (the web's `MIN_SPEECH_BYTES`).
    public static let minSpeechBytes = 1200

    /// A WAV file around little-endian 16-bit samples.
    public static func wav(pcm: Data) -> Data {
        var out = Data(capacity: headerSize + pcm.count)
        let byteRate = sampleRate * channels * bitsPerSample / 8
        let blockAlign = channels * bitsPerSample / 8
        out.append(contentsOf: Array("RIFF".utf8))
        append32(&out, UInt32(36 + pcm.count))
        out.append(contentsOf: Array("WAVE".utf8))
        out.append(contentsOf: Array("fmt ".utf8))
        append32(&out, 16)
        append16(&out, 1) // PCM
        append16(&out, UInt16(channels))
        append32(&out, UInt32(sampleRate))
        append32(&out, UInt32(byteRate))
        append16(&out, UInt16(blockAlign))
        append16(&out, UInt16(bitsPerSample))
        out.append(contentsOf: Array("data".utf8))
        append32(&out, UInt32(pcm.count))
        out.append(pcm)
        return out
    }

    /// Samples as little-endian bytes.
    public static func pcm(_ samples: [Int16]) -> Data {
        var out = Data(capacity: samples.count * 2)
        for s in samples { append16(&out, UInt16(bitPattern: s)) }
        return out
    }

    static func append16(_ d: inout Data, _ v: UInt16) {
        d.append(UInt8(v & 0xFF)); d.append(UInt8(v >> 8))
    }

    static func append32(_ d: inout Data, _ v: UInt32) {
        for shift in stride(from: 0, to: 32, by: 8) { d.append(UInt8((v >> UInt32(shift)) & 0xFF)) }
    }
}
