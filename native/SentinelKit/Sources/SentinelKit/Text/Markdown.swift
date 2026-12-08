import Foundation

/// A port of the web's `app/markdown.ts` (PLAN § 9, ISC-139): the same node types from the same text.
///
/// JavaScript reads strings as UTF-16 code units, and its `\s`, `\w`, `.` and `trim()` have exact meanings; this
/// port works on UTF-16 code units with those same meanings, so the two parsers agree on hostile text too. Held to
/// the web's own output by `MarkdownParityTests`, whose fixtures `test/native-markdown-parity.test.ts` writes.
///
/// One deliberate difference, outside the tree the web compares: a link node records whether it came from explicit
/// `[label](address)` syntax. The web also links a bare address; the renderer draws only explicit links, and only
/// where `LinkPolicy` passes (S15 is stricter than parity).
public enum Markdown {
    public indirect enum Inline: Sendable, Equatable {
        case text(String)
        case bold([Inline])
        case italic([Inline])
        case code(String)
        case link(href: String, children: [Inline], explicit: Bool)
    }

    public enum Block: Sendable, Equatable {
        case paragraph([Inline])
        case heading(level: Int, [Inline])
        case code(String, lang: String)
        case bullets([[Inline]])
        case numbers(start: Int, [[Inline]])
        case quote([Inline])
        case rule
    }

    /// Emphasis and link labels nest at most this deep; deeper text stays text. The web has no such limit, but no
    /// real reply nests a tenth of this, and the limit keeps hostile input from exhausting the stack.
    public static let maxDepth = 32

    // MARK: Character classes, as JavaScript defines them

    typealias U = UInt16

    /// `\s` and `String.prototype.trim()`: WhiteSpace and LineTerminator.
    static func isSpace(_ c: U) -> Bool {
        switch c {
        case 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: return true
        case 0x2000...0x200A: return true
        default: return false
        }
    }

    /// What `.` does not match.
    static func isTerminator(_ c: U) -> Bool { c == 0x0A || c == 0x0D || c == 0x2028 || c == 0x2029 }

    /// `\w`: ASCII letters, digits and underscore.
    static func isWord(_ c: U) -> Bool {
        (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A) || c == 0x5F
    }

    static func isDigit(_ c: U) -> Bool { c >= 0x30 && c <= 0x39 }

    static func string(_ s: ArraySlice<U>) -> String { String(decoding: s, as: UTF16.self) }
    static func string(_ s: [U]) -> String { String(decoding: s, as: UTF16.self) }

    static func trimmed(_ s: ArraySlice<U>) -> ArraySlice<U> {
        var a = s.startIndex, b = s.endIndex
        while a < b, isSpace(s[a]) { a += 1 }
        while b > a, isSpace(s[b - 1]) { b -= 1 }
        return s[a..<b]
    }

    static func isBlank(_ s: ArraySlice<U>) -> Bool { s.allSatisfy(isSpace) }

    // MARK: safeHref

    /// The web's `safeHref`, exactly: trimmed; no control character or whitespace anywhere; then http, https or
    /// mailto, case-insensitive, followed by at least one non-space character.
    public static func safeHref(_ raw: String) -> String? {
        let s = Array(trimmed(ArraySlice(raw.utf16)))
        if s.contains(where: { $0 <= 0x1F || $0 == 0x7F || isSpace($0) }) { return nil }
        // `/i` without the `u` flag folds ASCII letters only: no other character can match an ASCII one.
        func asciiLower(_ c: U) -> U { (c >= 0x41 && c <= 0x5A) ? c + 0x20 : c }
        for prefix in ["https://", "http://", "mailto:"] {
            let p = Array(prefix.utf16)
            if s.count > p.count, zip(s, p).allSatisfy({ asciiLower($0) == $1 }) { return string(s) }
        }
        return nil
    }

    // MARK: Inline

    public static func parseInline(_ text: String) -> [Inline] {
        parseInline(Array(text.utf16)[...], depth: 0)
    }

    /// Builds the inline list; text is kept as UTF-16 until a node is finished, so a surrogate pair pushed one
    /// unit at a time joins up exactly as the web's string concatenation does.
    struct InlineBuilder {
        var out: [Inline] = []
        var pending: [U] = []

        mutating func text(_ units: some Collection<U>) { pending.append(contentsOf: units) }
        mutating func node(_ n: Inline) { flush(); out.append(n) }
        mutating func flush() {
            if !pending.isEmpty { out.append(.text(Markdown.string(pending))); pending.removeAll() }
        }
        mutating func finish() -> [Inline] { flush(); return out }
    }

    static let escapable: Set<U> = Set("\\`*_[]()#>~-".utf16)

    static func parseInline(_ src: ArraySlice<U>, depth: Int) -> [Inline] {
        if depth > maxDepth { return src.isEmpty ? [] : [.text(string(src))] }
        var b = InlineBuilder()
        let n = src.endIndex
        var i = src.startIndex
        let start = src.startIndex
        while i < n {
            let ch = src[i]

            if ch == 0x5C, i + 1 < n, escapable.contains(src[i + 1]) {
                b.text(CollectionOfOne(src[i + 1])); i += 2; continue
            }

            if ch == 0x60 { // `
                var r = i
                while r < n, src[r] == 0x60 { r += 1 }
                let run = r - i
                if let end = indexOf(src, run: run, char: 0x60, from: i + run), end > i {
                    b.node(.code(codeContent(src[(i + run)..<end])))
                    i = end + run; continue
                }
                b.text(src[i..<r]); i = r; continue
            }

            if ch == 0x5B { // [
                let close = matchBracket(src, i)
                if close > 0, close + 1 < n, src[close + 1] == 0x28 {
                    if let paren = firstIndex(src, of: 0x29, from: close + 2) {
                        let label = src[(i + 1)..<close]
                        let target = splitBeforeSpaceQuote(src[(close + 2)..<paren])
                        if let href = safeHref(string(target)) {
                            b.node(.link(href: href, children: parseInline(label, depth: depth + 1), explicit: true))
                        } else {
                            b.text(src[i...paren])
                        }
                        i = paren + 1; continue
                    }
                }
            }

            if ch == 0x68 || ch == 0x6D { // h, m
                if let m = bareAddress(src, at: i), i == start || isSpace(src[i - 1]) || src[i - 1] == 0x28 {
                    let raw = string(m)
                    if let href = safeHref(raw) {
                        b.node(.link(href: href, children: [.text(raw)], explicit: false))
                        i += m.count; continue
                    }
                }
            }

            if ch == 0x2A || ch == 0x5F { // * _
                let two = i + 1 < n && src[i + 1] == ch
                let markLength = two ? 2 : 1
                let wordInside = ch == 0x5F && i > start && isWord(src[i - 1])
                let afterIndex = i + markLength
                if !wordInside, afterIndex < n, !isSpace(src[afterIndex]) {
                    if let end = findClose(src, from: afterIndex, mark: ch, length: markLength) {
                        let inner = parseInline(src[afterIndex..<end], depth: depth + 1)
                        b.node(two ? .bold(inner) : .italic(inner))
                        i = end + markLength; continue
                    }
                }
                b.text(src[i..<(i + markLength)]); i += markLength; continue
            }

            b.text(CollectionOfOne(ch)); i += 1
        }
        return b.finish()
    }

    /// `` `x` ``'s content with the web's `.replace(/^ (.+) $/, "$1")`: one space each side stripped when at least one
    /// character sits between and none of the middle is a line terminator.
    static func codeContent(_ s: ArraySlice<U>) -> String {
        if s.count >= 3, s.first == 0x20, s.last == 0x20 {
            let middle = s[(s.startIndex + 1)..<(s.endIndex - 1)]
            if !middle.contains(where: isTerminator) { return string(middle) }
        }
        return string(s)
    }

    /// `src.indexOf("`".repeat(run), from)`.
    static func indexOf(_ s: ArraySlice<U>, run: Int, char: U, from: Int) -> Int? {
        guard run > 0 else { return nil }
        var i = from
        var count = 0
        while i < s.endIndex {
            if s[i] == char {
                count += 1
                if count == run { return i - run + 1 }
            } else {
                count = 0
            }
            i += 1
        }
        return nil
    }

    static func firstIndex(_ s: ArraySlice<U>, of c: U, from: Int) -> Int? {
        var i = from
        while i < s.endIndex { if s[i] == c { return i }; i += 1 }
        return nil
    }

    /// `target.split(/\s+"/)[0]`: the text before the first run of whitespace followed by a double quote.
    static func splitBeforeSpaceQuote(_ s: ArraySlice<U>) -> ArraySlice<U> {
        var i = s.startIndex
        while i < s.endIndex {
            if isSpace(s[i]) {
                var j = i
                while j < s.endIndex, isSpace(s[j]) { j += 1 }
                if j < s.endIndex, s[j] == 0x22 { return s[s.startIndex..<i] }
                i = j
            } else {
                i += 1
            }
        }
        return s
    }

    static func matchBracket(_ s: ArraySlice<U>, _ open: Int) -> Int {
        var depth = 0
        var i = open
        while i < s.endIndex {
            if s[i] == 0x5C { i += 2; continue }
            if s[i] == 0x5B { depth += 1 }
            else if s[i] == 0x5D { depth -= 1; if depth == 0 { return i } }
            i += 1
        }
        return -1
    }

    static func findClose(_ s: ArraySlice<U>, from: Int, mark: U, length: Int) -> Int? {
        var i = from
        while i < s.endIndex {
            if s[i] == 0x5C { i += 2; continue }
            if s[i] == 0x60, let e = firstIndex(s, of: 0x60, from: i + 1), e > 0 { i = e + 1; continue }
            let startsWithMark = i + length <= s.endIndex && s[i..<(i + length)].allSatisfy { $0 == mark }
            let before: U = i > s.startIndex ? s[i - 1] : 0x20
            if startsWithMark && !isSpace(before) {
                // "**" must not close on the first star of "***", and "_" must not close mid-word.
                if length == 1, i + 1 < s.endIndex, s[i + 1] == mark, before != mark { i += 1; continue }
                // The web tests `mark === "_"`, the whole mark, so this rule never applies to "__".
                if length == 1, mark == 0x5F, i + 1 < s.endIndex, isWord(s[i + 1]) { i += 1; continue }
                return i
            }
            i += 1
        }
        return nil
    }

    /// `/^(https?:\/\/[^\s<>()\[\]]+[^\s<>()\[\].,;:!?'"])/` at `at`.
    static func bareAddress(_ s: ArraySlice<U>, at: Int) -> ArraySlice<U>? {
        let http: [U] = Array("http".utf16)
        guard at + 4 <= s.endIndex, Array(s[at..<(at + 4)]) == http else { return nil }
        var i = at + 4
        if i < s.endIndex, s[i] == 0x73 { i += 1 } // s
        let sep: [U] = Array("://".utf16)
        guard i + 3 <= s.endIndex, Array(s[i..<(i + 3)]) == sep else { return nil }
        i += 3
        let runStart = i
        func outside(_ c: U) -> Bool { isSpace(c) || c == 0x3C || c == 0x3E || c == 0x28 || c == 0x29 || c == 0x5B || c == 0x5D }
        while i < s.endIndex, !outside(s[i]) { i += 1 }
        let tailBanned: Set<U> = Set(".,;:!?'\"".utf16)
        var e = i - 1
        while e > runStart, tailBanned.contains(s[e]) { e -= 1 }
        // [^...]+ needs at least one unit before the final one.
        guard e > runStart, !tailBanned.contains(s[e]) else { return nil }
        return s[at...e]
    }

    // MARK: Blocks

    public static func parse(_ text: String) -> [Block] {
        var units: [U] = []
        units.reserveCapacity(text.utf16.count)
        var it = text.utf16.makeIterator()
        var pendingCR = false
        while let c = it.next() {
            if pendingCR {
                pendingCR = false
                if c == 0x0A { continue }
            }
            if c == 0x0D { units.append(0x0A); pendingCR = true } else { units.append(c) }
        }
        var lines: [ArraySlice<U>] = []
        var lineStart = 0
        for (k, c) in units.enumerated() where c == 0x0A {
            lines.append(units[lineStart..<k])
            lineStart = k + 1
        }
        lines.append(units[lineStart..<units.count])

        var blocks: [Block] = []
        var i = 0
        while i < lines.count {
            let line = lines[i]
            if isBlank(line) { i += 1; continue }

            if let fence = fence(line) {
                var body: [ArraySlice<U>] = []
                i += 1
                while i < lines.count, !closesFence(lines[i], mark: fence.mark, length: fence.length) { body.append(lines[i]); i += 1 }
                i += 1
                blocks.append(.code(join(body), lang: string(fence.lang)))
                continue
            }

            if isRule(line) { blocks.append(.rule); i += 1; continue }

            if let head = heading(line) {
                blocks.append(.heading(level: min(3, head.level), parseInline(head.content, depth: 0)))
                i += 1; continue
            }

            if quote(line) != nil {
                var body: [ArraySlice<U>] = []
                while i < lines.count, let q = quote(lines[i]) { body.append(q); i += 1 }
                blocks.append(.quote(parseInline(ArraySlice(joinUnits(body)), depth: 0)))
                continue
            }

            let isBullet = bullet(line) != nil
            let numbered = isBullet ? nil : number(line)
            if isBullet || numbered != nil {
                var items: [[U]] = []
                let start = numbered?.start ?? 1
                func item(_ l: ArraySlice<U>) -> ArraySlice<U>? { isBullet ? bullet(l) : number(l)?.content }
                while i < lines.count {
                    if let m = item(lines[i]) { items.append(Array(m)); i += 1; continue }
                    // A line indented under an item continues it; a blank line between items keeps the list going.
                    if !items.isEmpty, continues(lines[i]) {
                        items[items.count - 1] += [0x0A] + Array(trimmed(lines[i]))
                        i += 1; continue
                    }
                    if isBlank(lines[i]), i + 1 < lines.count, item(lines[i + 1]) != nil { i += 1; continue }
                    break
                }
                let parsed = items.map { parseInline(ArraySlice($0), depth: 0) }
                blocks.append(isBullet ? .bullets(parsed) : .numbers(start: start, parsed))
                continue
            }

            var para: [ArraySlice<U>] = []
            while i < lines.count {
                let l = lines[i]
                if isBlank(l) || fence(l) != nil || heading(l) != nil || isRule(l) || quote(l) != nil { break }
                if !para.isEmpty && (bullet(l) != nil || number(l) != nil) { break }
                para.append(l); i += 1
            }
            blocks.append(.paragraph(parseInline(ArraySlice(joinUnits(para)), depth: 0)))
        }
        return blocks
    }

    static func joinUnits(_ lines: [ArraySlice<U>]) -> [U] {
        var out: [U] = []
        for (k, l) in lines.enumerated() {
            if k > 0 { out.append(0x0A) }
            out.append(contentsOf: l)
        }
        return out
    }

    static func join(_ lines: [ArraySlice<U>]) -> String { string(joinUnits(lines)) }

    /// `^\s{0,3}`: the index after at most three leading whitespace units, or nil when there are more.
    static func indent(_ l: ArraySlice<U>) -> Int? {
        var i = l.startIndex
        while i < l.endIndex, isSpace(l[i]) { i += 1 }
        return i - l.startIndex <= 3 ? i : nil
    }

    /// `\s+(.*)$` from `from`: at least one whitespace unit, then a rest with no line terminator.
    static func spacedRest(_ l: ArraySlice<U>, from: Int) -> ArraySlice<U>? {
        guard from < l.endIndex, isSpace(l[from]) else { return nil }
        var i = from
        while i < l.endIndex, isSpace(l[i]) { i += 1 }
        let rest = l[i..<l.endIndex]
        return rest.contains(where: isTerminator) ? nil : rest
    }

    /// BULLET `/^\s{0,3}[-*+]\s+(.*)$/`.
    static func bullet(_ l: ArraySlice<U>) -> ArraySlice<U>? {
        guard let i = indent(l), i < l.endIndex, [0x2D, 0x2A, 0x2B].contains(l[i]) else { return nil }
        return spacedRest(l, from: i + 1)
    }

    /// NUMBER `/^\s{0,3}(\d{1,9})[.)]\s+(.*)$/`.
    static func number(_ l: ArraySlice<U>) -> (start: Int, content: ArraySlice<U>)? {
        guard let i = indent(l) else { return nil }
        var j = i
        while j < l.endIndex, isDigit(l[j]) { j += 1 }
        guard (1...9).contains(j - i), j < l.endIndex, l[j] == 0x2E || l[j] == 0x29 else { return nil }
        guard let rest = spacedRest(l, from: j + 1), let start = Int(string(l[i..<j])) else { return nil }
        return (start, rest)
    }

    /// HEAD `/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/`.
    static func heading(_ l: ArraySlice<U>) -> (level: Int, content: ArraySlice<U>)? {
        guard let i = indent(l) else { return nil }
        var j = i
        while j < l.endIndex, l[j] == 0x23 { j += 1 }
        guard (1...6).contains(j - i), j < l.endIndex, isSpace(l[j]) else { return nil }
        var k = j
        while k < l.endIndex, isSpace(l[k]) { k += 1 }
        // The lazy capture: the shortest content whose remainder is \s*#*\s* to the end.
        var end = k
        while true {
            if closingHashes(l[end..<l.endIndex]) { return (j - i, l[k..<end]) }
            if end == l.endIndex || isTerminator(l[end]) { return nil }
            end += 1
        }
    }

    static func closingHashes(_ s: ArraySlice<U>) -> Bool {
        var i = s.startIndex
        while i < s.endIndex, isSpace(s[i]) { i += 1 }
        while i < s.endIndex, s[i] == 0x23 { i += 1 }
        while i < s.endIndex, isSpace(s[i]) { i += 1 }
        return i == s.endIndex
    }

    struct Fence { let mark: U; let length: Int; let lang: ArraySlice<U> }

    /// FENCE `/^\s{0,3}(```+|~~~+)\s*([\w+-]*)\s*$/`.
    static func fence(_ l: ArraySlice<U>) -> Fence? {
        guard let i = indent(l), i < l.endIndex, l[i] == 0x60 || l[i] == 0x7E else { return nil }
        let mark = l[i]
        var j = i
        while j < l.endIndex, l[j] == mark { j += 1 }
        guard j - i >= 3 else { return nil }
        var k = j
        while k < l.endIndex, isSpace(l[k]) { k += 1 }
        let langStart = k
        while k < l.endIndex, isWord(l[k]) || l[k] == 0x2B || l[k] == 0x2D { k += 1 }
        let lang = l[langStart..<k]
        while k < l.endIndex, isSpace(l[k]) { k += 1 }
        return k == l.endIndex ? Fence(mark: mark, length: j - i, lang: lang) : nil
    }

    /// The web's closing test: the trimmed line starts with the opening run, and the line is a bare fence.
    static func closesFence(_ l: ArraySlice<U>, mark: U, length: Int) -> Bool {
        let t = trimmed(l)
        guard t.count >= length, t.prefix(length).allSatisfy({ $0 == mark }) else { return false }
        guard let i = indent(l), i < l.endIndex, l[i] == 0x60 || l[i] == 0x7E else { return false }
        let c = l[i]
        var j = i
        while j < l.endIndex, l[j] == c { j += 1 }
        guard j - i >= 3 else { return false }
        while j < l.endIndex, isSpace(l[j]) { j += 1 }
        return j == l.endIndex
    }

    /// RULE `/^\s{0,3}([-*_])(\s*\1){2,}\s*$/`: one of - * _ at least three times, nothing else but whitespace.
    static func isRule(_ l: ArraySlice<U>) -> Bool {
        guard let i = indent(l), i < l.endIndex, [0x2D, 0x2A, 0x5F].contains(l[i]) else { return false }
        let c = l[i]
        var count = 0
        for u in l[i...] {
            if u == c { count += 1 } else if !isSpace(u) { return false }
        }
        return count >= 3
    }

    /// QUOTE `/^\s{0,3}>\s?(.*)$/`.
    static func quote(_ l: ArraySlice<U>) -> ArraySlice<U>? {
        guard let i = indent(l), i < l.endIndex, l[i] == 0x3E else { return nil }
        var j = i + 1
        if j < l.endIndex, isSpace(l[j]) { j += 1 }
        let rest = l[j..<l.endIndex]
        return rest.contains(where: isTerminator) ? nil : rest
    }

    /// `/^\s{2,}\S/`.
    static func continues(_ l: ArraySlice<U>) -> Bool {
        var i = l.startIndex
        while i < l.endIndex, isSpace(l[i]) { i += 1 }
        return i - l.startIndex >= 2 && i < l.endIndex
    }

    // MARK: Plain words

    /// The web's `plain()`: the words alone, for a one-line excerpt and for anything read aloud.
    public static func plain(_ text: String) -> String {
        func inl(_ c: [Inline]) -> String {
            c.map { n -> String in
                switch n {
                case .text(let v), .code(let v): return v
                case .bold(let c), .italic(let c): return inl(c)
                case .link(_, let c, _): return inl(c)
                }
            }.joined()
        }
        let parts: [String] = parse(text).map { b in
            switch b {
            case .code(let v, _): return v
            case .rule: return ""
            case .bullets(let items), .numbers(_, let items): return items.map(inl).joined(separator: " · ")
            case .paragraph(let c), .heading(_, let c), .quote(let c): return inl(c)
            }
        }.filter { !$0.isEmpty }
        let joined = Array(parts.joined(separator: " ").utf16)
        var out: [U] = []
        var inSpace = false
        for c in joined {
            if isSpace(c) { if !inSpace { out.append(0x20); inSpace = true } } else { out.append(c); inSpace = false }
        }
        return string(trimmed(ArraySlice(out)))
    }
}
