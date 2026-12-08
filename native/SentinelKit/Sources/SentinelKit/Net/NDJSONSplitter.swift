import Foundation

/// Cuts the `POST /ask` stream into lines at 0x0A and nowhere else (PLAN § 5, ISC-134).
///
/// `AsyncBytes.lines` is never used: it also splits on U+2028, U+2029 and U+0085, which the door writes raw
/// inside JSON strings (research DOOR.md § 5, measured). 0x0A cannot occur inside a multi-byte UTF-8 sequence,
/// and the door escapes a newline inside a string as `\n`, so a raw 0x0A always ends a line.
public struct NDJSONSplitter: Sendable {
    /// The longest line the app reads: 4 MiB. A longer line ends the stream as a protocol error.
    public static let maxLine = 4 * 1024 * 1024

    public enum Failure: Error, Equatable, Sendable {
        case lineTooLong
    }

    private var buffer: [UInt8] = []
    private let limit: Int

    public init(maxLine: Int = NDJSONSplitter.maxLine) {
        limit = maxLine
    }

    /// Feeds one chunk, of any size and cut anywhere. Returns the lines it completed, without their newline.
    /// Blank lines are dropped: the door never sends one.
    public mutating func push(_ chunk: some Collection<UInt8>) throws(Failure) -> [Data] {
        var lines: [Data] = []
        var start = chunk.startIndex
        while start != chunk.endIndex {
            if let newline = chunk[start...].firstIndex(of: 0x0A) {
                let piece = chunk[start..<newline]
                guard buffer.count + piece.count <= limit else { throw .lineTooLong }
                if buffer.isEmpty {
                    if !piece.isEmpty { lines.append(Data(piece)) }
                } else {
                    buffer.append(contentsOf: piece)
                    lines.append(Data(buffer))
                    buffer.removeAll(keepingCapacity: true)
                }
                start = chunk.index(after: newline)
            } else {
                let piece = chunk[start...]
                guard buffer.count + piece.count <= limit else { throw .lineTooLong }
                buffer.append(contentsOf: piece)
                start = chunk.endIndex
            }
        }
        return lines
    }

    /// The stream ended. A last line with no newline is still a line.
    public mutating func finish() -> Data? {
        defer { buffer.removeAll() }
        return buffer.isEmpty ? nil : Data(buffer)
    }

    /// Bytes held for a line not yet ended.
    public var pending: Int { buffer.count }
}
