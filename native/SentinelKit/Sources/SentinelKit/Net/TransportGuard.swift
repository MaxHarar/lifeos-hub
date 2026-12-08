import Darwin
import Foundation

/// The address guard (PLAN § 5, ISC-185, research SECURITY.md D5).
///
/// Release: the hub's name must resolve to, and every answer must come from, an IPv4 address inside the
/// tailnet's 100.64.0.0/10. Debug: the literal 127.0.0.1 and nothing else. Only the address actually used is
/// judged, so an AAAA answer cannot end a good session. The guard catches mistakes at the DNS level only; the
/// control is the system's certificate check of the hub's name, which the app never overrides (S3, S4).
public enum TransportGuard {
    public enum Mode: Sendable, Equatable {
        /// 100.64.0.0/10 only.
        case tailnet
        /// 127.0.0.1 only.
        case loopback
    }

    /// The mode for an endpoint: the loopback address in Debug, the tailnet otherwise. The loopback test is compiled
    /// into Debug only, so no Release binary holds the loopback address (ISC-173; release-scan found it there).
    public static func mode(for endpoint: URL) -> Mode {
        #if DEBUG
        if endpoint.host == "127.0.0.1" { return .loopback }
        #endif
        return .tailnet
    }

    /// Judges one address string as `URLSessionTaskTransactionMetrics.remoteAddress` gives it. No address fails.
    public static func allows(_ address: String?, mode: Mode) -> Bool {
        guard let address, let v4 = ipv4(address) else { return false }
        switch mode {
        case .loopback:
            return v4 == (127, 0, 0, 1)
        case .tailnet:
            // 100.64.0.0/10: first octet 100, top two bits of the second octet 01, so 64 to 127.
            return v4.0 == 100 && (64...127).contains(v4.1)
        }
    }

    /// Reads a dotted-quad IPv4 address strictly: four decimal octets, no leading zeros, nothing else.
    /// The IPv4-mapped IPv6 form (`::ffff:a.b.c.d`) is the same address and reads the same.
    static func ipv4(_ s: String) -> (UInt8, UInt8, UInt8, UInt8)? {
        var text = Substring(s)
        let mapped = "::ffff:"
        if text.lowercased().hasPrefix(mapped) { text = text.dropFirst(mapped.count) }
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var octets: [UInt8] = []
        for p in parts {
            guard (1...3).contains(p.count), p.allSatisfy({ $0.isASCII && $0.isNumber }),
                  !(p.count > 1 && p.first == "0"), let v = UInt8(p) else { return nil }
            octets.append(v)
        }
        return (octets[0], octets[1], octets[2], octets[3])
    }

    /// Before a session starts: resolves the endpoint's host and passes only if an IPv4 address it got is allowed.
    /// A literal address is judged as it is. The lookup blocks, so it runs off the caller's executor, and the
    /// system resolver bounds its own time.
    public static func preflight(_ endpoint: URL) async -> Bool {
        guard let host = endpoint.host else { return false }
        let mode = mode(for: endpoint)
        if ipv4(host) != nil { return allows(host, mode: mode) }
        if mode == .loopback { return false }
        let addresses = await Task.detached(priority: .userInitiated) { resolveIPv4(host) }.value
        return addresses.contains { allows($0, mode: .tailnet) }
    }

    /// The IPv4 addresses the system resolver gives for a name, as dotted quads.
    static func resolveIPv4(_ host: String) -> [String] {
        var hints = addrinfo()
        hints.ai_family = AF_INET
        hints.ai_socktype = SOCK_STREAM
        var result: UnsafeMutablePointer<addrinfo>? = nil
        guard getaddrinfo(host, nil, &hints, &result) == 0, let first = result else { return [] }
        defer { freeaddrinfo(first) }
        var out: [String] = []
        var cursor: UnsafeMutablePointer<addrinfo>? = first
        while let entry = cursor {
            if entry.pointee.ai_family == AF_INET, let raw = entry.pointee.ai_addr {
                var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                let ok = raw.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { sin -> Bool in
                    var addr = sin.pointee.sin_addr
                    return inet_ntop(AF_INET, &addr, &buffer, socklen_t(INET_ADDRSTRLEN)) != nil
                }
                if ok, let s = String(validating: buffer.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self) {
                    out.append(s)
                }
            }
            cursor = entry.pointee.ai_next
        }
        return out
    }
}
