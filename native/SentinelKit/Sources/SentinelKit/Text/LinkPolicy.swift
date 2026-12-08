import Foundation

/// Which addresses may become a tappable link (PLAN § 9, ISC-180, SECURITY.md S15).
///
/// `http`, `https` or `mailto` only; printable ASCII only, so no control, space, direction or look-alike
/// character; an ASCII host of letters, digits, dots and hyphens; no user name or password. Anything else stays
/// text. A tap still goes through the confirm sheet, which shows the scheme and host large.
public enum LinkPolicy {
    public static func url(for href: String) -> URL? {
        let u = Array(href.utf8)
        guard (1...2048).contains(u.count), u.allSatisfy({ $0 >= 0x21 && $0 <= 0x7E }) else { return nil }
        let lower = href.lowercased()
        if lower.hasPrefix("mailto:") { return mailto(href) }
        let rest: Substring
        if lower.hasPrefix("https://") { rest = href.dropFirst(8) }
        else if lower.hasPrefix("http://") { rest = href.dropFirst(7) }
        else { return nil }
        let authority = rest.prefix { $0 != "/" && $0 != "?" && $0 != "#" }
        guard !authority.contains("@"), !authority.contains("\\") else { return nil }
        var host = Substring(authority)
        if let colon = authority.lastIndex(of: ":") {
            let port = authority[authority.index(after: colon)...]
            guard !port.isEmpty, port.count <= 5, port.allSatisfy(\.isASCII), port.allSatisfy(\.isNumber),
                  let p = Int(port), (1...65535).contains(p) else { return nil }
            host = authority[..<colon]
        }
        guard isHost(host) else { return nil }
        guard let url = URL(string: href), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              url.host?.lowercased() == host.lowercased(), url.user == nil, url.password == nil else { return nil }
        return url
    }

    public static func allows(_ href: String) -> Bool { url(for: href) != nil }

    /// `mailto:name@host` and nothing more: no second address, no headers that could fill in a message.
    static func mailto(_ href: String) -> URL? {
        let address = href.dropFirst("mailto:".count)
        let parts = address.split(separator: "@", omittingEmptySubsequences: false)
        guard parts.count == 2, (1...64).contains(parts[0].count),
              parts[0].allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "._%+-".contains($0)) }),
              isHost(parts[1]), parts[1].contains(".") else { return nil }
        return URL(string: "mailto:" + address)
    }

    /// Letters, digits, dots and hyphens; 1 to 253 characters; no empty label; no label starting or ending with a hyphen.
    static func isHost(_ host: Substring) -> Bool {
        guard (1...253).contains(host.count),
              host.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-") }) else { return false }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        return labels.allSatisfy { !$0.isEmpty && $0.count <= 63 && $0.first != "-" && $0.last != "-" }
    }
}
