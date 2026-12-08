/**
 * The made-things contract (MEDIA-DESIGN § 3, § 9 M2; build step 2.1): the value lists equal the record's, the
 * features appear only when hub-made is on, and the allow-list decoder refuses any key it does not declare.
 */
import { describe, expect, test } from "bun:test";
import * as C from "../door/contract";
import { ASKS, FAIL_CODES, MEDIA_KINDS, MIMES, PRESENTERS, ROLES, STAGES, UNITS, VERBS, WRITTEN_CLOSINGS } from "../door/made-record";
import { MADE_HIDDEN } from "../door/made-strict";

const SHA = "a".repeat(64), SHA2 = "b".repeat(64), PIECE = "01JF0000000000000000000000";
const AT = "2026-12-08T03:00:00.000Z";

/** A whole, valid view of a draft waiting to be watched. */
export function sampleView(): C.MadeView {
  return {
    piece: PIECE, title: "The Iron Cowboy", series: null, stage: "ready", since: AT,
    ask: { id: 1, ask: "watch", role: "draft", v: 1, verb: "render_final", code: null },
    settled: null, newer: null, outside: [],
    current: {
      role: "draft", v: 1, pkg: 0, presenter: "video", made_at: AT,
      video: { renditions: [{ sha256: SHA, kind: "rendition", mime: "video/mp4", bytes: 1000, w: 1280, h: 720, ms: 4000 }], ms: 4000 },
      poster: { sha256: SHA2, kind: "poster", mime: "image/jpeg", bytes: 500, w: 1280, h: 720 },
    },
    history: [], notes: [], facts: [], package: null, published: null,
    record: [{ stage: "writing", at: AT, state: "done" }, { stage: "ready", at: AT, state: "running" }],
    progress: null, eta_s: null, cost: { usd_api: 0, mac_min: 0 }, position: null, played: null, gate: null,
    can: { stop: false, drop: true, retry: false },
  };
}

describe("made contract: lists and features (step 2.1)", () => {
  test("every value list equals the record's own, and the hidden ranges equal made-strict's", () => {
    expect([...C.MADE_ROLES]).toEqual([...ROLES]);
    expect([...C.MADE_PRESENTERS]).toEqual([...PRESENTERS]);
    expect([...C.MADE_ASKS]).toEqual([...ASKS]);
    expect([...C.MADE_VERBS]).toEqual([...VERBS]);
    expect([...C.MADE_STAGES]).toEqual([...STAGES]);
    expect([...C.MADE_FAIL_CODES]).toEqual([...FAIL_CODES]);
    expect([...C.MADE_MEDIA_KINDS]).toEqual([...MEDIA_KINDS]);
    expect([...C.MADE_MIMES]).toEqual([...MIMES]);
    expect([...C.MADE_UNITS]).toEqual([...UNITS]);
    for (const c of WRITTEN_CLOSINGS) expect(C.MADE_CLOSINGS as readonly string[]).toContain(c);
    expect(C.MADE_HIDDEN_RANGES.map((r) => [...r])).toEqual(MADE_HIDDEN.map((r) => [...r]));
  });

  test("made is named only when hub-made answers; made_post only beside it; the older facts give the older list", () => {
    expect(C.features({ approvals: false, sentinelUi: false })).toEqual([]);
    expect(C.features({ approvals: true, sentinelUi: true })).toEqual(["approval_input", "focus", "questions"]);
    expect(C.features({ approvals: false, sentinelUi: false, made: true })).toEqual(["made"]);
    expect(C.features({ approvals: true, sentinelUi: true, made: true, madePost: true })).toEqual(["approval_input", "focus", "questions", "made", "made_post"]);
    expect(C.features({ approvals: false, sentinelUi: false, made: false, madePost: true })).toEqual([]);
    // No made name is reserved, and the player's names are.
    for (const f of ["made", "made_post"]) expect(C.RESERVED_NAMES as readonly string[]).not.toContain(f);
    for (const r of ["player", "player_ui", "media_ui"]) expect(C.RESERVED_NAMES as readonly string[]).toContain(r);
  });
});

describe("made contract: the allow-list decoder (M2)", () => {
  test("a whole view decodes to itself", () => {
    const v = sampleView();
    expect(C.decodeMadeView(JSON.parse(JSON.stringify(v)))).toEqual(v);
  });

  test("an address-shaped key anywhere refuses the view: thumbnail_url, URL, uri, each alone", () => {
    for (const key of ["thumbnail_url", "URL", "uri"]) {
      const top = { ...sampleView(), [key]: "https://evil.example/x.jpg" };
      expect(() => C.decodeMadeView(top)).toThrow(C.MadeRefused);
      const inMedia = sampleView();
      (inMedia.current!.poster as unknown as Record<string, unknown>)[key] = "https://evil.example/x.jpg";
      expect(() => C.decodeMadeView(inMedia)).toThrow(C.MadeRefused);
      const inVersion = sampleView();
      (inVersion.current as unknown as Record<string, unknown>)[key] = "https://evil.example/x.jpg";
      expect(() => C.decodeMadeView(inVersion)).toThrow(C.MadeRefused);
    }
  });

  test("a hash with a trailing newline, upper case, or one character long or short is refused", () => {
    for (const bad of [`${SHA}\n`, SHA.toUpperCase(), SHA.slice(1), `${SHA}0`, `../${SHA.slice(3)}`]) {
      const v = sampleView();
      v.current!.video!.renditions[0]!.sha256 = bad;
      expect(() => C.decodeMadeView(v)).toThrow(C.MadeRefused);
    }
    expect(C.isMadeSha(`${SHA}\n`)).toBe(false);
    expect(() => C.madeMediaPath(`${SHA}\n`)).toThrow(C.MadeRefused);
    expect(C.madeMediaPath(SHA)).toBe(`/media/${SHA}`);
    expect(C.madePlaylistPath(SHA)).toBe(`/hls/${SHA}.m3u8`);
  });

  test("text stays text: a hidden character, a newline in a one-line field, or an over-long title is refused; markup is kept as typed", () => {
    const zw = sampleView(); zw.title = "The Iron​ Cowboy";
    expect(() => C.decodeMadeView(zw)).toThrow(C.MadeRefused);
    const nl = sampleView(); nl.title = "Two\nlines";
    expect(() => C.decodeMadeView(nl)).toThrow(C.MadeRefused);
    const long = sampleView(); long.title = "x".repeat(81);
    expect(() => C.decodeMadeView(long)).toThrow(C.MadeRefused);
    const markup = sampleView(); markup.title = "<video src=x>[a](javascript:alert(1)) https://evil.example";
    expect(C.decodeMadeView(markup).title).toBe(markup.title);
  });

  test("a rendition that says image/jpeg, a poster that is a rendition, and a current version other than the one asked about are refused", () => {
    const a = sampleView(); a.current!.video!.renditions[0]!.mime = "image/jpeg";
    expect(() => C.decodeMadeView(a)).toThrow(C.MadeRefused);
    const b = sampleView(); b.current!.poster = { ...b.current!.video!.renditions[0]! };
    expect(() => C.decodeMadeView(b)).toThrow(C.MadeRefused);
    const c = sampleView(); c.current!.v = 2;
    expect(() => C.decodeMadeView(c)).toThrow(C.MadeRefused);
  });

  test("active rows and feed items decode against their own lists", () => {
    const row = { piece: PIECE, title: "T", stage: "rendering", words: "Rendering T · shot 1 of 3", done: 1, total: 3, unit: "shot", since: AT, due: null };
    expect(C.decodeMadeActive([row])).toEqual([row as C.MadeActiveRow]);
    expect(() => C.decodeMadeActive([{ ...row, url: "x" }])).toThrow(C.MadeRefused);
    expect(() => C.decodeMadeActive([{ ...row, unit: undefined }])).toThrow(C.MadeRefused);
    expect(() => C.decodeMadeActive(Array(21).fill(row))).toThrow(C.MadeRefused);
    const item = { piece: PIECE, ask: "watch", role: "draft", v: 1, facts: { ms: 4000 } };
    expect(C.decodeMadeFeedItem(item)).toEqual(item as C.MadeFeedItem);
    expect(() => C.decodeMadeFeedItem({ ...item, thumbnail_url: "x" })).toThrow(C.MadeRefused);
    expect(() => C.decodeMadeFeedItem({ ...item, code: "render_failed" })).toThrow(C.MadeRefused);
  });
});
