import { describe, expect, test } from "bun:test";
import { parse, parseInline, plain, safeHref, toDom, type Inline } from "../app/markdown";

const kinds = (src: string) => parse(src).map((b) => b.t);
const flat = (c: Inline[]): string => c.map((n) => (n.t === "text" || n.t === "code" ? n.v : flat(n.c))).join("");

/** A stand-in document that records what was built. It has no way to accept markup: no innerHTML at all. */
function fakeDoc() {
  const calls = { created: [] as string[] };
  const make = (tag: string) => {
    const kids: unknown[] = [], attrs: Record<string, string> = {};
    const el = {
      tag, kids, attrs, textContent: "",
      appendChild(k: unknown) { kids.push(k); return k; },
      setAttribute(k: string, v: string) { attrs[k] = v; },
    };
    return new Proxy(el, { set(t, k, v) { if (k === "innerHTML" || k === "outerHTML") throw new Error("markup path used"); (t as Record<string | symbol, unknown>)[k] = v; return true; } });
  };
  const doc = {
    createElement(tag: string) { calls.created.push(tag); return make(tag); },
    createTextNode(v: string) { return { text: v }; },
    createDocumentFragment() { return make("#fragment"); },
  };
  return { doc: doc as unknown as Document, calls };
}
type El = { tag: string; kids: (El | { text: string })[]; attrs: Record<string, string>; textContent: string };
const words = (n: El | { text: string }): string => ("text" in n ? n.text : n.textContent + n.kids.map(words).join(""));
const tags = (n: El | { text: string }): string[] => ("text" in n ? [] : [n.tag, ...n.kids.flatMap(tags)]);

describe("formats (ISC-76)", () => {
  test("formats: each construct becomes its own typed node", () => {
    expect(kinds("# Title\n\nA line.\n\n- one\n- two\n\n1. first\n2. second\n\n```ts\nconst a = 1;\n```\n\n> quoted\n\n---")).toEqual(["h", "p", "ul", "ol", "pre", "quote", "hr"]);
    expect(parseInline("a **bold** and *it* and `code` here").map((n) => n.t)).toEqual(["text", "bold", "text", "italic", "text", "code", "text"]);
  });

  test("formats: no formatting symbol survives into the words shown", () => {
    const src = "**Recovery:** rest, then `easy` miles.\n\n- **Mon:** off\n- *Tue:* 4 mi\n\n## Notes\n\nSee [the plan](https://example.com/plan).";
    const { doc } = fakeDoc();
    const shown = words(toDom(doc, src) as unknown as El);
    expect(shown).not.toMatch(/[*`#\[\]]|\]\(/);
    expect(shown).toContain("Recovery:");
    expect(shown).toContain("the plan");
  });

  test("formats: a list keeps every item, including across a blank line and a wrapped line", () => {
    const b = parse("- one\n\n- two\n  still two\n- three")[0]!;
    expect(b.t).toBe("ul");
    expect(b.t === "ul" && b.items.map(flat)).toEqual(["one", "two\nstill two", "three"]);
    const n = parse("3. c\n4. d")[0]!;
    expect(n.t === "ol" && n.start).toBe(3);
  });

  test("formats: text that only looks like formatting is left alone", () => {
    expect(flat(parseInline("snake_case_name and 2 * 3 * 4 and a_b"))).toBe("snake_case_name and 2 * 3 * 4 and a_b");
    expect(parseInline("snake_case_name").every((n) => n.t === "text")).toBe(true);
    expect(parseInline("2 * 3 * 4").every((n) => n.t === "text")).toBe(true);
    expect(flat(parseInline("a lone ` tick and a lone * star"))).toBe("a lone ` tick and a lone * star");
    expect(flat(parseInline("escaped \\*not bold\\*"))).toBe("escaped *not bold*");
  });

  test("formats: a reply still being written renders without waiting for its closing marks", () => {
    const half = parse("Here it is:\n\n```sh\necho one\necho tw");
    expect(half.map((b) => b.t)).toEqual(["p", "pre"]);
    expect(half[1]!.t === "pre" && half[1]!.v).toBe("echo one\necho tw");
    expect(flat(parseInline("an **unfinished bold"))).toBe("an **unfinished bold");
  });

  test("formats: code is kept exactly, with nothing inside it treated as formatting", () => {
    const b = parse("```\n**not bold** <b>x</b>\n  indented\n```")[0]!;
    expect(b.t === "pre" && b.v).toBe("**not bold** <b>x</b>\n  indented");
    const i = parseInline("run `rm -rf *.tmp` now");
    expect(i[1]).toEqual({ t: "code", v: "rm -rf *.tmp" });
  });

  test("formats: the plain words of a reply, for a card's excerpt", () => {
    expect(plain("**Tapering** works because:\n\n- volume drops\n- `intensity` stays")).toBe("Tapering works because: volume drops · intensity stays");
  });
});

describe("never markup (ISC-77)", () => {
  test("never markup: hostile markup in a reply stays text", () => {
    const src = "<script>alert(1)</script> and <img src=x onerror=alert(2)> and **<b>bold</b>**";
    const { doc, calls } = fakeDoc();
    const frag = toDom(doc, src) as unknown as El;
    expect(words(frag)).toContain("<script>alert(1)</script>");
    expect(words(frag)).toContain("<img src=x onerror=alert(2)>");
    expect(calls.created).not.toContain("script");
    expect(calls.created).not.toContain("img");
    // Only the elements the renderer is meant to make, whatever the reply says.
    for (const t of calls.created) expect(["p", "strong", "em", "code", "pre", "a", "ul", "ol", "li", "blockquote", "hr", "h3", "h4", "h5"]).toContain(t);
  });

  test("never markup: the renderer has no path that sets HTML", async () => {
    const source = await Bun.file(new URL("../app/markdown.ts", import.meta.url)).text();
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(code).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|createContextualFragment|\beval\(|new Function/);
    // toDom over hostile input must not touch the trap the stand-in document sets on innerHTML.
    const { doc } = fakeDoc();
    expect(() => toDom(doc, "<svg onload=alert(1)>\n\n```\n<script>x</script>\n```\n\n- <iframe>")).not.toThrow();
  });

  test("never markup: an attribute can only ever be a checked address, a fixed target or a list start", () => {
    const { doc } = fakeDoc();
    const frag = toDom(doc, '[x](https://ok.example/a"onmouseover="alert(1)) and 7. seven') as unknown as El;
    const all = (n: El | { text: string }): El[] => ("text" in n ? [] : [n, ...n.kids.flatMap(all)]);
    for (const el of all(frag)) for (const k of Object.keys(el.attrs)) expect(["href", "target", "rel", "start"]).toContain(k);
  });
});

describe("safe links (ISC-78)", () => {
  test("safe links: only http, https and mailto become links", () => {
    expect(safeHref("https://example.com/a?b=1#c")).toBe("https://example.com/a?b=1#c");
    expect(safeHref("http://example.com")).toBe("http://example.com");
    expect(safeHref("mailto:someone@example.com")).toBe("mailto:someone@example.com");
    for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "java\tscript:alert(1)", " javascript:alert(1)", "data:text/html,<script>1</script>", "file:///etc/passwd", "vbscript:x", "//evil.example", "/relative", "blob:https://x", "https://ok.example/ x"]) expect(safeHref(bad)).toBeNull();
  });

  test("safe links: a link with another scheme is shown as the text it was", () => {
    const { doc } = fakeDoc();
    const frag = toDom(doc, "[click](javascript:alert(1)) and [data](data:text/html,hi) and [ok](https://example.com)") as unknown as El;
    const links = (n: El | { text: string }): El[] => ("text" in n ? [] : [...(n.tag === "a" ? [n] : []), ...n.kids.flatMap(links)]);
    const found = links(frag);
    expect(found.length).toBe(1);
    expect(found[0]!.attrs.href).toBe("https://example.com");
    expect(found[0]!.attrs.rel).toBe("noopener noreferrer");
    expect(words(frag)).toContain("[click](javascript:alert(1))");
    expect(tags(frag)).not.toContain("script");
  });

  test("safe links: a bare address is linked, and trailing punctuation stays outside it", () => {
    const i = parseInline("see https://example.com/x. Then go.");
    expect(i[1]).toEqual({ t: "link", href: "https://example.com/x", c: [{ t: "text", v: "https://example.com/x" }] });
    expect(parseInline("nothttps://example.com").every((n) => n.t === "text")).toBe(true);
  });
});
