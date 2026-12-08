/**
 * native-markdown-parity.test.ts: the web app's own parse() and safeHref() (app/markdown.ts), run over a fixed
 * corpus of ordinary and hostile replies and a seeded random one, written as a fixture the native app's Swift
 * parser must match block for block (native PLAN § 9, § 15).
 *
 * The native parser marks each link as explicit or bare, and draws only explicit ones; the web's tree has no such
 * mark, so the Swift side compares everything else. Trees nested deeper than the native parser's limit (32) are
 * recorded with their depth and checked only for a sane result, since that limit is a documented difference.
 *
 * The corpus is deterministic (seed below), so rerunning rewrites the same bytes.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, safeHref, type Block, type Inline } from "../app/markdown";

const FIXTURES = join(import.meta.dir, "..", "native", "SentinelKit", "Tests", "SentinelKitTests", "Fixtures");
const SEED = 20261207;

function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = generator(SEED);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

const FIXED = [
  "", "plain words", "**bold** and *italic* and _also_ and __strong__ and `code`", "***both*** and **_mixed_**",
  "# One\n## Two\n### Three\n#### Four is text", "#No space", "# Closing hashes ##", "Heading\n===",
  "- one\n- two\n* three\n+ four", "1. one\n2. two\n10. ten", "3. starts at three\n4. four", "- a\n- b\n\n- c after a gap",
  "> quoted\n> still quoted\nlazy line", "---", "***", "___", "- - -", "```\ncode\n```", "```swift\nlet x = 1\n```",
  "```\nunclosed fence\nkeeps going", "    indented is not code here", "[link](https://example.com)",
  "[link](http://example.com/a_b?c=d&e=f#g)", "[mail](mailto:max@example.com)", "bare https://example.org/path and more",
  "bare http://a.b/c.", "(https://in.parens/x)", "[evil](javascript:alert(1))", "[evil](JaVaScRiPt:alert(1))",
  "[data](data:text/html;base64,PHNjcmlwdD4=)", "[file](file:///etc/passwd)", "[rel](/relative/path)", "[tel](tel:+15555550100)",
  "[space](https://a.b/c d)", "[title](https://a.b \"title\")", "[nested **bold** label](https://a.b)", "[[double]](https://a.b)",
  "<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "<a href=\"javascript:alert(1)\">x</a>", "&lt;escaped&gt; &amp;",
  "\u202eevil override\u202c", "zero\u200bwidth", "bom\ufeffhere", "tag\u{e0041}chars", "line\u2028separator", "\u0000\u0001controls",
  "emoji 👨\u200d👩\u200d👧 and 👍🏽 and 🏳\ufe0f\u200d🌈", "é combining", "𝔘𝔫𝔦𝔠𝔬𝔡𝔢", "RTL שלום עליכם mixed", "**unclosed bold", "*unclosed italic",
  "`unclosed code", "a * b * c", "2 * 3 = 6", "snake_case_word and __init__", "**", "****", "``", "[", "]", "[]()", "[a]()",
  "![image](https://example.com/x.png)", "\\*escaped\\*", "line one\nline two\n\nnew paragraph", "trailing spaces  \nnext",
  "crlf\r\nline\r\n\r\npara", "cr\ronly", "tab\tseparated\tvalues", "- [ ] task\n- [x] done", "| a | b |\n|---|---|\n| 1 | 2 |",
  "*".repeat(100) + "x" + "*".repeat(100), "[".repeat(60) + "x" + "](https://a.b)".repeat(60), "> ".repeat(40) + "deep quote",
  "_".repeat(70) + "x", "`".repeat(9) + "x" + "`".repeat(9), "#".repeat(7) + " seven", "1)" + " not a list", "-not a list",
  "Paragraph " + "very long ".repeat(400),
];

const TOKENS = [
  "*", "**", "***", "_", "__", "`", "```", "[", "]", "(", ")", "](", "#", "# ", "## ", "- ", "* ", "1. ", "2. ", "> ", "---", "\n", "\n\n",
  " ", "  ", "\t", "word", "Max", "ok", "https://example.com/x", "http://a.b", "mailto:a@b.co", "javascript:alert(1)", "<b>", "</b>",
  "<script>", "\\", "!", ".", ",", "😀", "é", "\u202e", "\u200b", "\r\n", "\r", "x_y", "a*b",
] as const;

function randomReply(): string {
  const n = 1 + Math.floor(rand() * 18);
  let s = "";
  for (let i = 0; i < n; i++) s += pick(TOKENS);
  return s;
}

/** How deep emphasis, links and quotes nest in a tree. */
function depthOf(blocks: Block[]): number {
  const inl = (c: Inline[]): number => Math.max(0, ...c.map((n) => (n.t === "text" || n.t === "code" ? 0 : 1 + inl(n.c))));
  return Math.max(0, ...blocks.map((b) => {
    if (b.t === "p" || b.t === "h" || b.t === "quote") return inl(b.c);
    if (b.t === "ul" || b.t === "ol") return Math.max(0, ...b.items.map(inl));
    return 0;
  }));
}

const HREFS = [
  "https://example.com", "http://a.b/c", "mailto:max@example.com", "HTTPS://EXAMPLE.COM", "javascript:alert(1)", " javascript:x",
  "java\tscript:x", "data:text/html,x", "file:///etc/passwd", "ftp://a.b", "//evil.example", "/relative", "#frag", "tel:+1555",
  "https://user:pass@a.b/", "https://a.b:99999/", "https://a b", "https://\u202eevil.com", "vbscript:x", "blob:https://a.b/1", "",
];

const docs = [...FIXED, ...Array.from({ length: 700 }, randomReply)].map((src) => {
  const blocks = parse(src);
  return { src, depth: depthOf(blocks), blocks };
});

describe("native markdown parity fixture (native PLAN § 9)", () => {
  test("the parser never throws and never produces markup", () => {
    for (const d of docs) expect(JSON.stringify(d.blocks)).not.toContain("\"html\"");
  });

  test("only http, https and mailto addresses survive as links", () => {
    const hrefs = (c: Inline[]): string[] => c.flatMap((n) => (n.t === "link" ? [n.href, ...hrefs(n.c)] : n.t === "bold" || n.t === "italic" ? hrefs(n.c) : []));
    for (const d of docs) {
      for (const b of d.blocks) {
        const c = b.t === "p" || b.t === "h" || b.t === "quote" ? b.c : b.t === "ul" || b.t === "ol" ? b.items.flat() : [];
        for (const h of hrefs(c)) expect(h).toMatch(/^(https?:|mailto:)/i);
      }
    }
  });

  test("writes the fixture the Swift tests read", () => {
    mkdirSync(FIXTURES, { recursive: true });
    const body = JSON.stringify({
      generated_by: "HUB/test/native-markdown-parity.test.ts", seed: SEED, docs,
      hrefs: HREFS.map((href) => ({ href, safe: safeHref(href) })),
    });
    writeFileSync(join(FIXTURES, "markdown-parity.json"), body);
    expect(docs.length).toBe(FIXED.length + 700);
  });
});
