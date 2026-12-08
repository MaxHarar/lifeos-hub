/**
 * made-lint.test.ts: build step 1.8, the lint shared by the door and hub-post (MEDIA-DESIGN § 9 M19, ISC-283).
 *
 * One fixture per class. Secret, email and phone shapes are assembled at run time from pieces, so this file
 * holds none whole and the repo's own secret scans stay quiet. The PII terms are made-up names: the real list
 * lives in USER config and is never copied into code or tests.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as L from "../door/made-lint";
import { Refused } from "../door/made-record";

const pii = L.piiList(["Acme Mutual", "Globex"]);
const opts: L.LintOptions = { pii };
const clean: L.PublicText = {
  title: "The Iron Cowboy: 50 Ironmans in 50 Days",
  description: `In 2015 one man swam, rode and ran fifty Ironmans in fifty days, e.g. 140.6 miles a day.\nIt took 3,000 miles of road, at 9:41 PM most nights, for $1,200 of gear. Zoë kept the log.\n\n${L.DISCLOSURE}`,
  tags: ["ultrarunning", "triathlon", "endurance", "Iron Cowboy"],
  cues: ["Fifty Ironmans", "in fifty days."],
  narrated: "Fifty Ironmans in fifty days.",
  synthetic_media: true, made_for_kids: false, privacy: "private",
};
const hits = (r: L.LintResult, c: L.LintClass) => r.checks.find((x) => x.name === c)!.measured;
const withDesc = (s: string): L.PublicText => ({ ...clean, description: `${s}\n\n${L.DISCLOSURE}` });
const join_ = (...p: string[]) => p.join("");

describe("a clean post", () => {
  test("passes every class, each a named check with its count", () => {
    const r = L.lintPost(clean, opts);
    expect(r.checks.map((c) => c.name)).toEqual([...L.LINT_CLASSES]);
    for (const c of r.checks) expect(c).toMatchObject({ status: "pass", measured: 0, unit: "hits" });
    expect(r.status).toBe("pass");
    expect(r.findings).toEqual([]);
  });
});

describe("one fixture per class", () => {
  test("hidden", () => {
    const r = L.lintPost({ ...clean, title: "The Iron\u200b Cowboy" }, opts);
    expect(r.status).toBe("fail");
    expect(r.findings).toContainEqual({ class: "hidden", field: "title", at: 8 });
  });
  test("lookalike: mixed script, confusable script, compatibility forms", () => {
    expect(hits(L.lintPost({ ...clean, title: "\u0422he Iron Cowboy" }, opts), "lookalike")).toBe(1); // Cyrillic Te
    expect(hits(L.lintPost(withDesc("A \u03b2\u03b9\u03bf\u03c2 story."), opts), "lookalike")).toBe(1); // a whole Greek word
    expect(hits(L.lintPost(withDesc("Made by \uff21\uff29 tools."), opts), "lookalike")).toBeGreaterThan(0); // full-width
    expect(hits(L.lintPost(withDesc("The \ufb01nal lap."), opts), "lookalike")).toBe(1); // ligature
  });
  test("url: any shape, off the allow list", () => {
    for (const s of ["See https://evil.example/x now.", "See evil.example now.", "Click javascript:alert(1).", "Visit www.youtube.com today.", "Read node.js docs."])
      expect(hits(L.lintPost(withDesc(s), opts), "url")).toBeGreaterThan(0);
    const allowed = { ...opts, allowHosts: ["youtube.com"] };
    expect(hits(L.lintPost(withDesc("Watch https://youtube.com/@channel next."), allowed), "url")).toBe(0);
    expect(hits(L.lintPost(withDesc("Watch youtube.com next."), allowed), "url")).toBe(0);
    expect(hits(L.lintPost(withDesc("Watch http://youtube.com next."), allowed), "url")).toBe(1); // https only
    expect(hits(L.lintPost(withDesc("Watch https://user@youtube.com next."), allowed), "url")).toBe(1);
    expect(() => L.lintPost(clean, { ...opts, allowHosts: ["YouTube.com/x"] })).toThrow(Refused);
  });
  test("tailnet", () => {
    expect(hits(L.lintPost(withDesc("From hub.tail0d72570.ts.net it came."), opts), "tailnet")).toBeGreaterThanOrEqual(1);
    expect(hits(L.lintPost(withDesc("Over Tailscale."), opts), "tailnet")).toBe(1);
    expect(hits(L.lintPost(withDesc("A tailfeed of birds."), opts), "tailnet")).toBe(0);
  });
  test("address: any IP literal", () => {
    expect(hits(L.lintPost(withDesc(join_("Host 100.", "112.41.107 answered.")), opts), "address")).toBe(1);
    expect(hits(L.lintPost(withDesc("Host 8.8.8.8 answered."), opts), "address")).toBe(1);
    expect(hits(L.lintPost(withDesc("Link fe80::1 up."), opts), "address")).toBe(1);
  });
  test("path", () => {
    for (const s of ["Saved in /Users/someone/x.", "Saved in /home/someone.", "Saved in ~/Dev.", "C:\\Users\\someone", "Under /var/folders/ab."])
      expect(hits(L.lintPost(withDesc(s), opts), "path")).toBe(1);
  });
  test("email, also spelled out", () => {
    expect(hits(L.lintPost(withDesc(join_("Write to a.person", "@", "example.org today.")), opts), "email")).toBe(1);
    expect(hits(L.lintPost(withDesc("Write a.person [at] example [dot] org today."), opts), "email")).toBe(1);
  });
  test("phone", () => {
    for (const s of [join_("Call (555) ", "010-4477."), join_("Call +1 555 ", "010 4477."), join_("Call 555", "0104477", "12."), join_("Call 010", "-4477.")])
      expect(hits(L.lintPost(withDesc(s), opts), "phone")).toBeGreaterThan(0);
  });
  test("pii_term: the USER list, however spelled", () => {
    for (const s of ["I worked at Acme Mutual.", "I worked at AcmeMutual.", "I worked at ACME-MUTUAL.", "A GL0BEX job.", "A Gl\u043ebex job.", "(Globex)"])
      expect(hits(L.lintPost(withDesc(s), opts), "pii_term")).toBeGreaterThan(0);
    expect(hits(L.lintPost(withDesc("At the acme of fitness, mutual respect."), opts), "pii_term")).toBe(0);
    expect(hits(L.lintPost({ ...clean, tags: ["globex"] }, opts), "pii_term")).toBe(1);
  });
  test("secret shapes", () => {
    const shapes = [
      join_("AK", "IA", "Q7ZX3LMN4PRS2TUV"),
      join_("gh", "p_", "a".repeat(18), "B".repeat(18)),
      join_("-----BEGIN ", "OPENSSH PRIVATE KEY-----"),
      join_("ey", "JhbGciOiJIUzI1NiJ9.", "ey", "JzdWIiOiIxIn0.", "c2lnbmF0dXJlMTIz"),
      join_("sk-", "ant-", "x".repeat(30)),
      join_("123e4567", "-e89b-12d3-a456-", "426614174000"),
      join_("api_key", "=", "hunter2hunter2"),
      join_("Zx9", "Qw3Er5Ty7Ui9Op1As3Df5Gh7Jk9Lz1Xc3"),
    ];
    for (const s of shapes) expect(hits(L.lintPost(withDesc(`Here: ${s} end.`), opts), "secret")).toBeGreaterThan(0);
  });
  test("form: YouTube's lengths and characters", () => {
    expect(hits(L.lintPost({ ...clean, title: "x".repeat(101) }, opts), "form")).toBe(1);
    expect(hits(L.lintPost({ ...clean, title: "A <video> title" }, opts), "form")).toBe(2);
    expect(hits(L.lintPost({ ...clean, title: "" }, opts), "form")).toBe(1);
    expect(hits(L.lintPost({ ...clean, tags: ["a,b"] }, opts), "form")).toBe(1);
    expect(hits(L.lintPost({ ...clean, tags: ["Run", "run"] }, opts), "form")).toBe(1);
    expect(hits(L.lintPost({ ...clean, tags: Array.from({ length: 16 }, (_, i) => `tag${String.fromCharCode(97 + i)}`) }, opts), "form")).toBe(1);
    // 15 tags of 30 with spaces count 494 against YouTube's 500, so the per-tag caps keep the total in bounds.
    expect(hits(L.lintPost({ ...clean, tags: Array.from({ length: 15 }, (_, i) => `${String.fromCharCode(97 + i)} ${"x".repeat(28)}`) }, opts), "form")).toBe(0);
    expect(hits(L.lintPost(withDesc("x".repeat(3000)), opts), "form")).toBe(1);
  });
  test("disclosure: the line and the three flags", () => {
    const r = L.lintPost({ ...clean, description: "No disclosure here." }, opts);
    expect(r.findings).toContainEqual({ class: "disclosure", field: "description", at: 19 });
    expect(hits(L.lintPost({ ...clean, description: `${L.DISCLOSURE}\nThen more words.` }, opts), "disclosure")).toBe(1); // not last
    expect(hits(L.lintPost({ ...clean, synthetic_media: false }, opts), "disclosure")).toBe(1);
    expect(hits(L.lintPost({ ...clean, made_for_kids: true }, opts), "disclosure")).toBe(1);
    expect(hits(L.lintPost({ ...clean, privacy: "public" }, opts), "disclosure")).toBe(1);
    expect(L.lintPost({ ...clean, privacy: "public" }, opts).checks.find((c) => c.name === "disclosure")!.detail).toBe("Missing or wrong: privacy.");
  });
  test("captions equal the narrated script", () => {
    expect(hits(L.lintPost({ ...clean, cues: ["Fifty Ironmans", "in forty days."] }, opts), "captions")).toBe(1);
    expect(hits(L.lintPost({ ...clean, narrated: "Fifty Ironmans in fifty days. More." }, opts), "captions")).toBe(1);
    expect(hits(L.lintPost({ ...clean, cues: ["Fifty Ironmans", "in fifty days. Call 8.8.8.8"], narrated: "Fifty Ironmans in fifty days. Call 8.8.8.8" }, opts), "address")).toBe(2); // the cues and the script are public too
  });
});

describe("findings never repeat what they matched", () => {
  test("a secret, an email and a PII term appear nowhere in the result", () => {
    const secret = join_("gh", "p_", "Q".repeat(20), "w".repeat(16));
    const mail = join_("someone", "@", "example.org");
    const r = L.lintPost(withDesc(`Key ${secret} mail ${mail} at Acme Mutual.`), opts);
    const out = JSON.stringify(r);
    expect(r.status).toBe("fail");
    for (const s of [secret, mail, "Acme", "example.org"]) expect(out).not.toContain(s);
    for (const f of r.findings) expect(Object.keys(f).sort()).toEqual(["at", "class", "field"]);
  });
});

describe("text parts at ingest", () => {
  test("a script and a frame label go through the text classes", () => {
    expect(L.lintText("script", "He ran on.", opts).status).toBe("pass");
    const r = L.lintText("frames[3].label", "Shot at /Users/someone", opts);
    expect(r.status).toBe("fail");
    expect(r.checks.map((c) => c.name)).not.toContain("disclosure");
    expect(r.findings).toEqual([{ class: "path", field: "frames[3].label", at: 8 }]);
  });
});

describe("the PII list fails closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "made-lint-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const at = (name: string, body: string) => { const p = join(dir, name); writeFileSync(p, body); return p; };
  test("read from a file; missing, empty, malformed or extra keys refuse", () => {
    expect(L.readPiiList(at("ok.json", JSON.stringify({ format: 1, terms: ["Globex"] }))).terms).toEqual([{ letters: "globex", words: 1 }]);
    expect(() => L.readPiiList(join(dir, "none.json"))).toThrow("the PII scan list is missing");
    expect(() => L.readPiiList(at("empty.json", JSON.stringify({ format: 1, terms: [] })))).toThrow(Refused);
    expect(() => L.readPiiList(at("bad.json", "not json"))).toThrow(Refused);
    expect(() => L.readPiiList(at("extra.json", JSON.stringify({ format: 1, terms: ["Globex"], allow: ["x"] })))).toThrow(Refused);
    expect(() => L.readPiiList(at("short.json", JSON.stringify({ format: 1, terms: ["ab"] })))).toThrow(Refused);
  });
  test("a lint with no list is refused, not passed", () => {
    expect(() => L.lintPost(clean, { pii: { terms: [] } })).toThrow(Refused);
    expect(() => L.lintText("script", "x", { pii: undefined as unknown as L.PiiList })).toThrow(Refused);
  });
});
