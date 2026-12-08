/**
 * markdown.ts: a reply's formatting, shown as formatting.
 *
 * Two halves. `parse` turns text into a small typed tree and touches no browser API, so it is tested
 * directly. `toDom` builds elements from that tree with createElement and textContent only: there is no
 * path here that hands text to the browser as markup, so a reply can never become script (ISA ISC-77).
 *
 * It covers what Sentinel actually writes: paragraphs, headings, bold, italic, inline code, code blocks,
 * bullet and numbered lists, quotes, rules and links. Anything else stays as the text it was.
 */

export type Inline =
  | { t: "text"; v: string }
  | { t: "bold"; c: Inline[] }
  | { t: "italic"; c: Inline[] }
  | { t: "code"; v: string }
  | { t: "link"; href: string; c: Inline[] };

export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "h"; level: 1 | 2 | 3; c: Inline[] }
  | { t: "pre"; v: string; lang: string }
  | { t: "ul"; items: Inline[][] }
  | { t: "ol"; start: number; items: Inline[][] }
  | { t: "quote"; c: Inline[] }
  | { t: "hr" };

/** Only addresses a person would expect a link to open. Everything else is shown as text (ISC-78). */
export function safeHref(raw: string): string | null {
  const s = raw.trim();
  // Control characters and whitespace inside a scheme are how "java\tscript:" gets past a naive check.
  if (/[\u0000-\u001f\u007f\s]/.test(s)) return null;
  return /^(https?:\/\/|mailto:)[^\s]+$/i.test(s) ? s : null;
}

const text = (v: string): Inline => ({ t: "text", v });

function pushText(out: Inline[], v: string): void {
  if (!v) return;
  const last = out[out.length - 1];
  if (last && last.t === "text") last.v += v; else out.push(text(v));
}

/** Inline formatting. A marker with no partner is left as the character it is. */
export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;

    if (ch === "\\" && i + 1 < src.length && /[\\`*_\[\]()#>~-]/.test(src[i + 1]!)) { pushText(out, src[i + 1]!); i += 2; continue; }

    if (ch === "`") {
      const run = /^`+/.exec(src.slice(i))![0];
      const end = src.indexOf(run, i + run.length);
      if (end > i) { out.push({ t: "code", v: src.slice(i + run.length, end).replace(/^ (.+) $/, "$1") }); i = end + run.length; continue; }
      pushText(out, run); i += run.length; continue;
    }

    if (ch === "[") {
      const close = matchBracket(src, i);
      if (close > 0 && src[close + 1] === "(") {
        const paren = src.indexOf(")", close + 2);
        if (paren > 0) {
          const label = src.slice(i + 1, close), target = src.slice(close + 2, paren).split(/\s+"/)[0]!;
          const href = safeHref(target);
          if (href) out.push({ t: "link", href, c: parseInline(label) });
          else pushText(out, src.slice(i, paren + 1));
          i = paren + 1; continue;
        }
      }
    }

    if (ch === "h" || ch === "m") {
      const m = /^(https?:\/\/[^\s<>()\[\]]+[^\s<>()\[\].,;:!?'"])/.exec(src.slice(i));
      if (m && (i === 0 || /[\s(]/.test(src[i - 1]!))) {
        const href = safeHref(m[1]!);
        if (href) { out.push({ t: "link", href, c: [text(m[1]!)] }); i += m[1]!.length; continue; }
      }
    }

    if (ch === "*" || ch === "_") {
      const two = src.startsWith(ch + ch, i);
      const mark = two ? ch + ch : ch;
      // An underscore inside a word (snake_case) is never emphasis.
      const wordInside = ch === "_" && i > 0 && /\w/.test(src[i - 1]!);
      const after = src[i + mark.length];
      if (!wordInside && after !== undefined && !/\s/.test(after)) {
        const end = findClose(src, i + mark.length, mark);
        if (end > 0) {
          out.push({ t: two ? "bold" : "italic", c: parseInline(src.slice(i + mark.length, end)) });
          i = end + mark.length; continue;
        }
      }
      pushText(out, mark); i += mark.length; continue;
    }

    pushText(out, ch); i++;
  }
  return out;
}

function matchBracket(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "\\") { i++; continue; }
    if (s[i] === "[") depth++;
    else if (s[i] === "]" && --depth === 0) return i;
  }
  return -1;
}

function findClose(s: string, from: number, mark: string): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === "\\") { i++; continue; }
    if (s[i] === "`") { const e = s.indexOf("`", i + 1); if (e > 0) { i = e; continue; } }
    if (s.startsWith(mark, i) && !/\s/.test(s[i - 1] ?? " ")) {
      // "**" must not close on the first star of "***", and "_" must not close mid-word.
      if (mark.length === 1 && s[i + 1] === mark && s[i - 1] !== mark) continue;
      if (mark === "_" && /\w/.test(s[i + 1] ?? "")) continue;
      return i;
    }
  }
  return -1;
}

const BULLET = /^\s{0,3}[-*+]\s+(.*)$/, NUMBER = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/, HEAD = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/, FENCE = /^\s{0,3}(```+|~~~+)\s*([\w+-]*)\s*$/, RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/, QUOTE = /^\s{0,3}>\s?(.*)$/;

/** Text to blocks. A reply still being written is valid input: an unclosed code block runs to the end. */
export function parse(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1]!, body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i]!.trim().startsWith(mark[0]!.repeat(mark.length)) && /^\s{0,3}(```+|~~~+)\s*$/.test(lines[i]!))) body.push(lines[i++]!);
      i++;
      blocks.push({ t: "pre", v: body.join("\n"), lang: fence[2] ?? "" });
      continue;
    }

    if (RULE.test(line)) { blocks.push({ t: "hr" }); i++; continue; }

    const head = HEAD.exec(line);
    if (head) { blocks.push({ t: "h", level: Math.min(3, head[1]!.length) as 1 | 2 | 3, c: parseInline(head[2]!) }); i++; continue; }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) body.push(QUOTE.exec(lines[i++]!)![1]!);
      blocks.push({ t: "quote", c: parseInline(body.join("\n")) });
      continue;
    }

    const isBullet = BULLET.test(line), isNumber = !isBullet && NUMBER.test(line);
    if (isBullet || isNumber) {
      const re = isBullet ? BULLET : NUMBER, items: string[] = [];
      const start = isNumber ? Number(NUMBER.exec(line)![1]) : 1;
      while (i < lines.length) {
        const m = re.exec(lines[i]!);
        if (m) { items.push(m[isBullet ? 1 : 2]!); i++; continue; }
        // A line indented under an item continues it; a blank line between items keeps the list going.
        if (items.length && /^\s{2,}\S/.test(lines[i]!)) { items[items.length - 1] += "\n" + lines[i]!.trim(); i++; continue; }
        if (!lines[i]!.trim() && i + 1 < lines.length && re.test(lines[i + 1]!)) { i++; continue; }
        break;
      }
      const parsed = items.map(parseInline);
      blocks.push(isBullet ? { t: "ul", items: parsed } : { t: "ol", start, items: parsed });
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !FENCE.test(lines[i]!) && !HEAD.test(lines[i]!) && !RULE.test(lines[i]!) && !QUOTE.test(lines[i]!) && !(para.length && (BULLET.test(lines[i]!) || NUMBER.test(lines[i]!)))) para.push(lines[i++]!);
    blocks.push({ t: "p", c: parseInline(para.join("\n")) });
  }
  return blocks;
}

/** The words alone, for a card's one-line excerpt and for anything read aloud. */
export function plain(src: string): string {
  const inl = (c: Inline[]): string => c.map((n) => (n.t === "text" || n.t === "code" ? n.v : inl(n.c))).join("");
  return parse(src).map((b) => (b.t === "pre" ? b.v : b.t === "hr" ? "" : b.t === "ul" || b.t === "ol" ? b.items.map(inl).join(" · ") : inl(b.c))).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

// ── Elements. createElement and textContent only. ───────────────────────────
function inlineDom(doc: Document, nodes: Inline[], into: Node): void {
  for (const n of nodes) {
    if (n.t === "text") { into.appendChild(doc.createTextNode(n.v)); continue; }
    if (n.t === "code") { const e = doc.createElement("code"); e.textContent = n.v; into.appendChild(e); continue; }
    if (n.t === "link") {
      const a = doc.createElement("a");
      a.setAttribute("href", n.href); a.setAttribute("target", "_blank"); a.setAttribute("rel", "noopener noreferrer");
      inlineDom(doc, n.c, a); into.appendChild(a); continue;
    }
    const e = doc.createElement(n.t === "bold" ? "strong" : "em");
    inlineDom(doc, n.c, e); into.appendChild(e);
  }
}

export function toDom(doc: Document, src: string): DocumentFragment {
  const frag = doc.createDocumentFragment();
  for (const b of parse(src)) {
    if (b.t === "hr") { frag.appendChild(doc.createElement("hr")); continue; }
    if (b.t === "pre") {
      const pre = doc.createElement("pre"), code = doc.createElement("code");
      code.textContent = b.v; pre.appendChild(code); frag.appendChild(pre); continue;
    }
    if (b.t === "ul" || b.t === "ol") {
      const list = doc.createElement(b.t);
      if (b.t === "ol" && b.start !== 1) list.setAttribute("start", String(b.start));
      for (const item of b.items) { const li = doc.createElement("li"); inlineDom(doc, item, li); list.appendChild(li); }
      frag.appendChild(list); continue;
    }
    const e = doc.createElement(b.t === "p" ? "p" : b.t === "quote" ? "blockquote" : `h${b.level + 2}`);
    inlineDom(doc, b.c, e); frag.appendChild(e);
  }
  return frag;
}
