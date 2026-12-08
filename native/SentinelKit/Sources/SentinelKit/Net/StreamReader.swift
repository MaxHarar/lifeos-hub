import Foundation

/// How a read of the `POST /ask` stream ended.
public enum StreamEnd: Sendable, Equatable {
    /// The stream ended, or the reader was told to stop after a turn's last event.
    case finished
    /// Nothing arrived, ticks included, for the watchdog's whole silence (ISC-135).
    case silent
    /// A line longer than 4 MiB: a protocol error (ISC-134).
    case lineTooLong
    /// The connection broke.
    case broken(TransportError)
}

/// Reads the stream line by line, racing a watchdog (PLAN § 5).
public enum StreamReader {
    /// Calls `onEvent` for each line, in order, until it returns true, the stream ends, the watchdog fires, a line
    /// is too long, or the connection breaks. Leaving early cancels the stream, which closes the connection.
    public static func read(_ chunks: AsyncThrowingStream<Data, any Error>, watchdog: Watchdog,
                            maxLine: Int = NDJSONSplitter.maxLine,
                            onEvent: @escaping @Sendable (StreamEvent) -> Bool) async -> StreamEnd {
        watchdog.reset()
        return await withTaskGroup(of: StreamEnd.self) { group in
            group.addTask {
                var splitter = NDJSONSplitter(maxLine: maxLine)
                do {
                    for try await chunk in chunks {
                        let lines: [Data]
                        do { lines = try splitter.push(chunk) } catch { return .lineTooLong }
                        for line in lines {
                            watchdog.reset()
                            if onEvent(StreamEvent.decode(line: line)) { return .finished }
                        }
                    }
                    // A read the watchdog cancelled ends here: a half line that was cut off is not an event.
                    if !Task.isCancelled, let last = splitter.finish() {
                        watchdog.reset()
                        _ = onEvent(StreamEvent.decode(line: last))
                    }
                    return .finished
                } catch let e as TransportError {
                    return .broken(e)
                } catch {
                    return .broken(.url(.unknown))
                }
            }
            group.addTask {
                do {
                    try await watchdog.untilSilent()
                    return .silent
                } catch {
                    return .finished // cancelled because the reader ended first
                }
            }
            let first = await group.next() ?? .finished
            group.cancelAll()
            return first
        }
    }
}

/// A row that ends a turn: the reply, or a failure, interruption or stop written by the door
/// (door/thread.ts `ENDS_TURN`). An approval row for the turn does not end it (ISC-95).
public func endsTurn(_ row: Row, turn: Int?) -> Bool {
    guard let turn, row.turn == turn else { return false }
    if row.role == .assistant { return true }
    guard row.role == .system, let status = row.status else { return false }
    return status == .error || status == .interrupted || status == .stopped
}
