/**
 * made-record.test.ts: the record of made things (MEDIA-DESIGN § 10 step 1.2).
 *
 * The step's test: the fold equals the replay; the strict reader drops unknown keys, long strings and `../`;
 * a second writer is refused. Around it, the rules the fold keeps: one open ask per piece, only the newest
 * version asked about, bytes playable only while an ask is open on them (§ 2.3), text only after the post
 * approval, and the door's typed requests answered without a socket.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeRows, askPlan, charLength, cleanText, doorRequest, emptyIndex, etaSeconds, live, MadeRecord, newUlid, parseEvent, postFacts, recordView,
  Refused, replay, step, type Event, type Index, type NewEvent, type Part,
} from "../door/made-record";

const dirs: string[] = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), "made-rec-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const sha = (s: string | number) => createHash("sha256").update(String(s)).digest("hex");
const ulid = (k: number) => newUlid(1_765_000_000_000 + k, new Uint8Array(10).fill(k));
const P = ulid(1), Q = ulid(2), R2 = ulid(3);
const T0 = Date.parse("2026-12-08T01:00:00.000Z");

/** A rendition of `ms` in 2-second fragments, with a segment table that covers the file. */
function rendition(seed: string, h: number, ms: number, bytes = 1_000_000): Part {
  const n = Math.ceil(ms / 2000), len = Math.floor((bytes - 1000) / n);
  const segs: Array<[number, number, number]> = Array.from({ length: n }, (_, k) => [1000 + k * len, len, k === n - 1 ? ms - 2000 * (n - 1) : 2000]);
  return { sha256: sha(seed), kind: "rendition", mime: "video/mp4", bytes, w: Math.round((h * 16) / 9), h, ms, codecs: "avc1.640028,mp4a.40.2", bandwidth: 4_000_000, segments: { init: [0, 1000], segs } };
}
const jpeg = (seed: string, kind: "poster" | "frame" | "thumb", extra: Partial<Part> = {}): Part => ({ sha256: sha(seed), kind, mime: "image/jpeg", bytes: 80_000, w: 1280, h: 720, ...extra });
const frames = (n: number) => Array.from({ length: n }, (_, k) => jpeg(`frame-${k + 1}`, "frame", { i: k + 1, label: `Shot ${k + 1}`, at_ms: k * 4000 }));
const facts = [{ n: 1, claim: "He finished 50 Ironmans in 50 days.", verdict: "supported" as const, host: "example.org", year: "2015", quote: "50 in 50", checkable: true, source: "https://example.org/a" }];

/** One whole piece, from creation to public, as the events hub-made would write. */
function lifecycle(piece: string, series: string | null): NewEvent[] {
  const draft1 = rendition(`${piece}-d1`, 720, 8000), draft2 = rendition(`${piece}-d2`, 720, 8000);
  const full = rendition(`${piece}-full`, 1080, 8000, 2_000_000), low = rendition(`${piece}-540`, 540, 8000, 600_000);
  return [
    { ev: "piece", piece, title: "The Iron Cowboy", series, template: false },
    { ev: "stage", piece, stage: "checking_facts" },
    { ev: "version", piece, role: "script", v: 1, text: { sha256: sha(`${piece}-script`), bytes: 7000, words: 1184 } },
    { ev: "facts", piece, v: 1, facts },
    { ev: "ask", piece, id: 0, ask: "read", role: "script", v: 1, verb: "make_narration" },
    { ev: "settle", piece, id: 0, closing: "decided", device: "Max's iPhone" },
    { ev: "stage", piece, stage: "narrating" },
    { ev: "version", piece, role: "narration", v: 1, audio: { sha256: sha(`${piece}-narr`), bytes: 9_000_000, ms: 8000 } },
    { ev: "version", piece, role: "captions", v: 1, text: { sha256: sha(`${piece}-cues`), bytes: 4000, cues: 142 } },
    { ev: "stage", piece, stage: "waiting_mac", reason: "asleep" },
    { ev: "stage", piece, stage: "rendering" },
    { ev: "progress", piece, done: 1, total: 3, unit: "shot" },
    { ev: "version", piece, role: "frames", v: 1, media: frames(3) },
    { ev: "ask", piece, id: 0, ask: "look", role: "frames", v: 1, verb: "render_all_shots" },
    { ev: "settle", piece, id: 0, closing: "decided", device: "Max's iPhone" },
    { ev: "stage", piece, stage: "assembling" },
    { ev: "version", piece, role: "draft", v: 1, media: [draft1, jpeg(`${piece}-poster1`, "poster")], cues: sha(`${piece}-cues`) },
    { ev: "ask", piece, id: 0, ask: "watch", role: "draft", v: 1, verb: "render_final" },
    { ev: "settle", piece, id: 0, closing: "sent_back", device: "Max's iPhone" },
    { ev: "revise", piece, id: 0, from_stage: "render", answers: [{ note: 1, text: "Trimmed the opening shot." }] },
    { ev: "stage", piece, stage: "rendering" },
    { ev: "version", piece, role: "draft", v: 2, media: [draft2, jpeg(`${piece}-poster2`, "poster")], cues: sha(`${piece}-cues`), changed: [{ from_ms: 0, to_ms: 2000, what: "shot", shot: 1 }] },
    { ev: "ask", piece, id: 0, ask: "watch", role: "draft", v: 2, verb: "render_final" },
    { ev: "settle", piece, id: 0, closing: "decided", device: "Max's iPhone" },
    { ev: "stage", piece, stage: "assembling" },
    { ev: "version", piece, role: "final", v: 1, media: [full, low, jpeg(`${piece}-posterF`, "poster"), jpeg(`${piece}-t1`, "thumb", { i: 1 }), jpeg(`${piece}-t2`, "thumb", { i: 2 })], cues: sha(`${piece}-cues`) },
    { ev: "package", piece, v: 1, pkg: 1, title: "The Iron Cowboy: 50 Ironmans in 50 Days", description: "Line one.\nLine two.", tags: ["ultrarunning", "triathlon"], thumb: sha(`${piece}-t2`) },
    { ev: "ask", piece, id: 0, ask: "watch", role: "final", v: 1, verb: "post" },
  ];
}
const afterPost = (piece: string): NewEvent[] => [
  { ev: "settle", piece, id: 0, closing: "post_approved", device: "Max's iPhone", approval: 9, pkg: 1, publish_at: "2026-12-10T14:00:00.000Z" },
  { ev: "youtube", piece, state: "uploading" },
  { ev: "progress", piece, done: 100, total: 612, unit: "mb" },
  { ev: "youtube", piece, state: "processing", video_id: "dQw4w9WgXcQ" },
  { ev: "youtube", piece, state: "scheduled", video_id: "dQw4w9WgXcQ" },
  { ev: "youtube", piece, state: "public", video_id: "dQw4w9WgXcQ" },
];

/** Asks and settles name the ask by id; the fixtures say 0 and the helper fills in the open or next id. */
function write(rec: MadeRecord, evs: NewEvent[]): Event[] {
  return evs.map((e) => {
    if (e.ev === "ask") return rec.append({ ...e, id: rec.index.next_ask });
    if (e.ev === "settle" || e.ev === "revise") {
      const p = rec.index.pieces[e.piece]!;
      const id = e.ev === "settle" ? p.open! : [...p.asks].reverse().find((a) => a.closing === "sent_back")!.id;
      return rec.append({ ...e, id });
    }
    return rec.append(e);
  });
}
function clock(start = T0) { let t = start; return { now: () => t, tick: (ms = 1000) => { t += ms; } }; }
function openRec(d = dir()) { const c = clock(); const rec = MadeRecord.open(d, { now: () => { c.tick(); return c.now(); } }); return { d, rec, c }; }
const deepFreeze = <T>(v: T): T => { if (v && typeof v === "object") { Object.freeze(v); for (const x of Object.values(v)) deepFreeze(x); } return v; };
const line = (o: Record<string, unknown>) => JSON.stringify(o);

describe("made record: the fold", () => {
  test("fold equals replay: written one at a time, replayed from the file, reopened, and stepped by hand all agree", () => {
    const { d, rec } = openRec();
    const evs = write(rec, [...lifecycle(P, "iron"), ...afterPost(P), ...lifecycle(Q, "iron").slice(0, 6)]);
    expect(rec.index.refused).toBe(0);
    expect(rec.index.lines).toBe(evs.length);
    // From the file.
    const fromFile = replay(readFileSync(MadeRecord.logPath(d), "utf8").split("\n"));
    expect(fromFile).toEqual(rec.index);
    expect(rec.verify().ok).toBe(true);
    // By hand, from the events the writer returned, each through the reader again.
    let ix: Index = emptyIndex();
    for (const e of evs) ix = step(ix, parseEvent(JSON.stringify(e)));
    expect(ix).toEqual(rec.index);
    // The index file is that same fold, and a reopen finds it matching.
    expect(JSON.parse(readFileSync(MadeRecord.indexPath(d), "utf8"))).toEqual(rec.index);
    rec.close();
    const again = MadeRecord.open(d);
    expect(again.report).toEqual({ tail: "none", refused: 0, index: "matched" });
    expect(again.index).toEqual(fromFile);
    again.close();
  });

  test("the fold is pure: it never changes the index it is given", () => {
    const { rec } = openRec();
    write(rec, lifecycle(P, "iron").slice(0, 4));
    const before = JSON.stringify(rec.index);
    const frozen = deepFreeze(structuredClone(rec.index));
    const e = parseEvent(line({ ev: "ask", n: frozen.lines + 1, at: "2026-12-09T00:00:00.000Z", piece: P, id: frozen.next_ask, ask: "read", role: "script", v: 1, verb: "make_narration" }));
    const after = step(frozen, e);
    expect(JSON.stringify(frozen)).toBe(before);
    expect(after.pieces[P]!.stage).toBe("ready");
    expect(frozen.pieces[P]!.stage).toBe("checking_facts");
    rec.close();
  });

  test("a whole piece: stages, asks, versions, then text only after the post approval", () => {
    const { rec } = openRec();
    write(rec, lifecycle(P, "iron"));
    const p = rec.index.pieces[P]!;
    expect(p.stage).toBe("ready");
    expect(p.asks.map((a) => [a.ask, a.role, a.v, a.closing])).toEqual([["read", "script", 1, "decided"], ["look", "frames", 1, "decided"], ["watch", "draft", 1, "sent_back"], ["watch", "draft", 2, "decided"], ["watch", "final", 1, null]]);
    expect(p.answers).toEqual([expect.objectContaining({ note: 1, text: "Trimmed the opening shot.", from_stage: "render" })]);
    // Live: the open final's renditions, poster, and the one thumbnail the package chose; never the other candidate.
    const full = sha(`${P}-full`);
    expect(live(rec.index, full)?.part.kind).toBe("rendition");
    expect(live(rec.index, sha(`${P}-540`))?.part.h).toBe(540);
    expect(live(rec.index, sha(`${P}-t2`))?.part.kind).toBe("thumb");
    expect(live(rec.index, sha(`${P}-t1`))).toBeNull();
    // Settled asks are not live (§ 2.3): earlier drafts, frames, script.
    for (const s of [sha(`${P}-d1`), sha(`${P}-d2`), sha("frame-1"), sha(`${P}-script`), sha(`${P}-narr`)]) expect(live(rec.index, s)).toBeNull();
    // The post card's facts come from the record.
    expect(postFacts(rec.index, P, 1)).toEqual({ piece: P, role: "final", v: 1, pkg: 1, video_sha256: full, thumb_sha256: sha(`${P}-t2`), cues_sha256: sha(`${P}-cues`), title: "The Iron Cowboy: 50 Ironmans in 50 Days", description: "Line one.\nLine two.", tags: ["ultrarunning", "triathlon"], ms: 8000, bytes: 2_000_000, w: 1920, h: 1080 });
    write(rec, afterPost(P));
    const q = rec.index.pieces[P]!;
    expect(q.stage).toBe("public");
    expect(q.posted).toMatchObject({ v: 1, pkg: 1, approval: 9 });
    expect(q.youtube).toMatchObject({ state: "public", video_id: "dQw4w9WgXcQ" });
    expect(live(rec.index, full)).toBeNull();
    expect(recordView(rec.index, P)!.current).toBeNull();
    // Text only: no new version, package, stage or drop; the upload's own fix cards still open.
    expect(() => rec.append({ ev: "version", piece: P, role: "draft", v: 3, media: [rendition("x", 720, 8000), jpeg("xp", "poster")] })).toThrow(Refused);
    expect(() => rec.append({ ev: "drop", piece: P, device: "Max's iPhone" })).toThrow(Refused);
    expect(() => rec.append({ ev: "ask", piece: P, id: rec.index.next_ask, ask: "fix", verb: null, code: "render_failed" })).toThrow(Refused);
    rec.append({ ev: "ask", piece: P, id: rec.index.next_ask, ask: "fix", verb: null, code: "locked_private" });
    // Retention removes bytes, keeps text, and takes the segment tables with the bytes.
    rec.append({ ev: "purge", piece: P, shas: [full, sha(`${P}-540`)] });
    expect(() => rec.append({ ev: "purge", piece: P, shas: [sha(`${P}-script`)] })).toThrow(/kept forever/);
    expect(rec.index.pieces[P]!.versions.find((x) => x.role === "final")!.media[0]!.segments).toBeUndefined();
    expect(rec.verify().ok).toBe(true);
    rec.close();
  });

  test("one open ask per piece: a new ask supersedes the open one; only the newest version is asked about", () => {
    const { rec } = openRec();
    const evs = lifecycle(P, "iron");
    write(rec, evs.slice(0, evs.findIndex((e) => e.ev === "ask" && e.role === "draft")));
    write(rec, [{ ev: "ask", piece: P, id: 0, ask: "watch", role: "draft", v: 1, verb: "render_final" }]);
    // A newer draft arrives while v1 is open (U1); its ask supersedes v1's.
    rec.append({ ev: "version", piece: P, role: "draft", v: 2, media: [rendition("d2b", 720, 8000), jpeg("p2b", "poster")], cues: sha(`${P}-cues`) });
    expect(recordView(rec.index, P)!.newer).toEqual({ role: "draft", v: 2 });
    expect(() => rec.append({ ev: "ask", piece: P, id: rec.index.next_ask, ask: "watch", role: "draft", v: 1, verb: "render_final" })).toThrow(/newest version/);
    rec.append({ ev: "ask", piece: P, id: rec.index.next_ask, ask: "watch", role: "draft", v: 2, verb: "render_final" });
    const asks = rec.index.pieces[P]!.asks;
    expect(asks.at(-2)!.closing).toBe("superseded");
    expect(asks.filter((a) => a.closing === null)).toHaveLength(1);
    expect(live(rec.index, sha(`${P}-d1`))).toBeNull();
    expect(live(rec.index, sha("d2b"))).not.toBeNull();
    rec.close();
  });

  test("the fold refuses what the writer must never write, and a refusal writes nothing", () => {
    const { d, rec } = openRec();
    write(rec, lifecycle(P, "iron").slice(0, 4));
    const size = statSync(MadeRecord.logPath(d)).size;
    const refuse = (e: NewEvent, why: RegExp) => expect(() => rec.append(e)).toThrow(why);
    refuse({ ev: "piece", piece: P, title: "Again", series: null, template: false }, /already exists/);
    refuse({ ev: "stage", piece: Q, stage: "writing" }, /no such piece/);
    refuse({ ev: "version", piece: P, role: "script", v: 3, text: { sha256: sha(1), bytes: 1, words: 1 } }, /not the next version/);
    refuse({ ev: "version", piece: P, role: "thumb", v: 1, media: [jpeg("t", "thumb", { i: 1 })] }, /ride inside a final/);
    refuse({ ev: "version", piece: P, role: "draft", v: 1, media: [rendition("big", 1080, 8000), jpeg("p", "poster")] }, /at most 720p/);
    refuse({ ev: "version", piece: P, role: "draft", v: 1, media: [rendition("d", 720, 8000), jpeg("p", "poster")], cues: sha("not-a-caption") }, /not one of this piece's captions/);
    refuse({ ev: "version", piece: P, role: "final", v: 1, media: [rendition("f", 1080, 8000), jpeg("p", "poster")] }, /full rendition, the 540p/);
    refuse({ ev: "ask", piece: P, id: rec.index.next_ask + 1, ask: "read", role: "script", v: 1, verb: "make_narration" }, /next ask id/);
    refuse({ ev: "ask", piece: P, id: rec.index.next_ask, ask: "read", role: "script", v: 1, verb: "render_final" }, /verb for script/);
    refuse({ ev: "ask", piece: P, id: rec.index.next_ask, ask: "watch", role: "script", v: 1, verb: "make_narration" }, /not about script/);
    refuse({ ev: "ask", piece: P, id: rec.index.next_ask, ask: "space", verb: null, code: "render_failed" }, /hub_space/);
    refuse({ ev: "ask", piece: P, id: rec.index.next_ask, ask: "fix", verb: null, code: "upload_failed" }, /after a post approval/);
    refuse({ ev: "settle", piece: P, id: 1, closing: "decided", device: "Max's iPhone" }, /not open/);
    refuse({ ev: "youtube", piece: P, state: "uploading" }, /nothing was approved/);
    refuse({ ev: "progress", piece: P, done: 1, total: 2, unit: "shot" }, /no progress/);
    expect(statSync(MadeRecord.logPath(d)).size).toBe(size);
    // With an ask open the work waits on him: no stage moves it, and its final's package cannot change.
    rec.append({ ev: "ask", piece: P, id: rec.index.next_ask, ask: "read", role: "script", v: 1, verb: "make_narration" });
    refuse({ ev: "stage", piece: P, stage: "rendering" }, /ask is open/);
    refuse({ ev: "settle", piece: P, id: rec.index.pieces[P]!.open!, closing: "retried", device: "Max's iPhone" }, /retry/);
    refuse({ ev: "settle", piece: P, id: rec.index.pieces[P]!.open!, closing: "post_approved", device: "Max's iPhone", approval: 1, pkg: 1, publish_at: "2027-01-01T00:00:00.000Z" }, /approved for posting/);
    rec.close();
  });

  test("a final is asked about only with its package, and its package cannot change while it is asked about", () => {
    const { rec } = openRec();
    const evs = lifecycle(P, "iron");
    const pk = evs.findIndex((e) => e.ev === "package");
    write(rec, evs.slice(0, pk));
    expect(() => rec.append({ ev: "ask", piece: P, id: rec.index.next_ask, ask: "watch", role: "final", v: 1, verb: "post" })).toThrow(/with its package/);
    expect(() => rec.append({ ...(evs[pk] as Extract<NewEvent, { ev: "package" }>), thumb: sha("not-a-thumb") })).toThrow(/not one of that final's/);
    write(rec, evs.slice(pk));
    expect(() => rec.append({ ...(evs[pk] as Extract<NewEvent, { ev: "package" }>), pkg: 2 })).toThrow(/cannot change under it/);
    // Sent back for the words only (U4): package 2 keeps the master's hash.
    write(rec, [{ ev: "settle", piece: P, id: 0, closing: "sent_back", device: "Max's Mac" }, { ev: "revise", piece: P, id: 0, from_stage: "package", answers: [] }]);
    rec.append({ ...(evs[pk] as Extract<NewEvent, { ev: "package" }>), pkg: 2, title: "The Iron Cowboy", thumb: sha(`${P}-t1`) });
    rec.append({ ev: "ask", piece: P, id: rec.index.next_ask, ask: "watch", role: "final", v: 1, verb: "post" });
    const f = postFacts(rec.index, P, 1);
    expect(f).toMatchObject({ pkg: 2, title: "The Iron Cowboy", video_sha256: sha(`${P}-full`), thumb_sha256: sha(`${P}-t1`) });
    expect(() => rec.append({ ev: "settle", piece: P, id: rec.index.pieces[P]!.open!, closing: "post_approved", device: "Max's iPhone", approval: 3, pkg: 1, publish_at: "2027-01-01T00:00:00.000Z" })).toThrow(/another package/);
    expect(() => rec.append({ ev: "settle", piece: P, id: rec.index.pieces[P]!.open!, closing: "post_approved", device: "Max's iPhone", approval: 3, pkg: 2, publish_at: "2026-12-01T00:00:00.000Z" })).toThrow(/has passed/);
    expect(() => rec.append({ ev: "settle", piece: P, id: rec.index.pieces[P]!.open!, closing: "decided", device: "Max's iPhone" })).toThrow(/post approval/);
    rec.close();
  });

  test("the ask plan: every ask for a series' first piece, then finals only; two finals sent back in a row bring the draft back", () => {
    const { rec } = openRec();
    write(rec, [{ ev: "piece", piece: P, title: "First", series: "iron", template: false }]);
    expect(askPlan(rec.index, P)).toEqual(["script", "frames", "draft", "final"]);
    write(rec, [...lifecycle(Q, "iron"), ...afterPost(Q).slice(0, 1)]);
    write(rec, [{ ev: "piece", piece: R2, title: "Third", series: "iron", template: false }]);
    expect(askPlan(rec.index, R2)).toEqual(["final"]);
    expect(askPlan(rec.index, P)).toEqual(["final"]);
    rec.append({ ev: "piece", piece: ulid(9), title: "Loose", series: null, template: false });
    rec.append({ ev: "piece", piece: ulid(10), title: "New look", series: "iron", template: true });
    expect(askPlan(rec.index, ulid(9))).toEqual(["script", "frames", "draft", "final"]);
    expect(askPlan(rec.index, ulid(10))).toEqual(["script", "frames", "draft", "final"]);
    expect(rec.index.series.iron).toEqual({ pieces: 4, passed: 1, finals_back_row: 0, draft_back: false });
    // Sending back is only for read, look and watch: a fix ask cannot feed the counter.
    rec.append({ ev: "ask", piece: R2, id: rec.index.next_ask, ask: "fix", verb: null, code: "render_failed" });
    expect(() => rec.append({ ev: "settle", piece: R2, id: rec.index.pieces[R2]!.open!, closing: "sent_back", device: "Max's iPhone" })).toThrow(/sent back/);
    rec.close();
    // The counter itself, through the fold, on a fresh record.
    const { rec: r2 } = openRec();
    write(r2, [...lifecycle(P, "run"), { ev: "settle", piece: P, id: 0, closing: "sent_back", device: "Max's iPhone" }]);
    expect(r2.index.series.run).toMatchObject({ finals_back_row: 1, draft_back: false });
    write(r2, [{ ev: "revise", piece: P, id: 0, from_stage: "package", answers: [] }]);
    r2.append({ ev: "package", piece: P, v: 1, pkg: 2, title: "Second words", description: "Two.", tags: [], thumb: sha(`${P}-t1`) });
    write(r2, [{ ev: "ask", piece: P, id: 0, ask: "watch", role: "final", v: 1, verb: "post" }, { ev: "settle", piece: P, id: 0, closing: "sent_back", device: "Max's iPhone" }]);
    expect(r2.index.series.run).toMatchObject({ finals_back_row: 2, draft_back: true });
    r2.append({ ev: "piece", piece: Q, title: "Next", series: "run", template: false });
    expect(askPlan(r2.index, Q)).toEqual(["script", "frames", "draft", "final"]); // nothing in "run" has passed yet
    // A final that passes after a send-back keeps the draft ask; one that passes clean clears it.
    write(r2, [{ ev: "revise", piece: P, id: 0, from_stage: "package", answers: [] }]);
    r2.append({ ev: "package", piece: P, v: 1, pkg: 3, title: "Third words", description: "Three.", tags: [], thumb: sha(`${P}-t1`) });
    write(r2, [{ ev: "ask", piece: P, id: 0, ask: "watch", role: "final", v: 1, verb: "mark_ready" }, { ev: "settle", piece: P, id: 0, closing: "decided", device: "Max's iPhone" }]);
    expect(r2.index.series.run).toMatchObject({ passed: 1, finals_back_row: 0, draft_back: true });
    expect(askPlan(r2.index, Q)).toEqual(["draft", "final"]);
    r2.close();
  });

  test("time left only when two heartbeats agree, rounded to 5 minutes; the writer's clock never runs backwards", () => {
    const c = clock();
    const d = dir();
    const rec = MadeRecord.open(d, { now: c.now });
    write(rec, [{ ev: "piece", piece: P, title: "Beats", series: null, template: false }, { ev: "stage", piece: P, stage: "rendering" }]);
    const beat = (done: number, ms: number) => { c.tick(ms); rec.append({ ev: "progress", piece: P, done, total: 31, unit: "shot" }); };
    beat(1, 60_000); beat(2, 60_000);
    expect(etaSeconds(rec.index.pieces[P]!)).toBeNull(); // one rate only
    beat(3, 60_000);
    expect(etaSeconds(rec.index.pieces[P]!)).toBe(1800); // 28 shots at 1 a minute
    beat(4, 300_000);
    expect(etaSeconds(rec.index.pieces[P]!)).toBeNull(); // rates 1/min and 0.2/min disagree
    expect(() => rec.append({ ev: "progress", piece: P, done: 2, total: 31, unit: "shot" })).toThrow(/backwards/);
    c.tick(-3_600_000);
    const e = rec.append({ ev: "progress", piece: P, done: 5, total: 31, unit: "shot" });
    expect(e.at).toBe(rec.index.pieces[P]!.beats.at(-2)!.at); // clamped to the last time, never earlier
    rec.close();
  });

  test("the board's rows and the door's typed requests, answered without a socket", () => {
    const { rec } = openRec();
    write(rec, [...lifecycle(P, "iron"), ...afterPost(P)]);
    write(rec, [{ ev: "piece", piece: Q, title: "Shackleton's Boat", series: "iron", template: false }, { ev: "stage", piece: Q, stage: "rendering" }, { ev: "progress", piece: Q, done: 14, total: 31, unit: "shot" }]);
    write(rec, [{ ev: "piece", piece: R2, title: "Dropped one", series: null, template: false }, { ev: "drop", piece: R2, device: "Max's iPhone" }]);
    const day = rec.index.pieces[P]!.since;
    expect(activeRows(rec.index, day).map((r) => r.piece).sort()).toEqual([P, Q].sort());
    expect(activeRows(rec.index, "2099-01-01T00:00:00.000Z").map((r) => r.piece)).toEqual([Q]); // published shows on its day only
    expect(activeRows(rec.index, day).find((r) => r.piece === Q)).toMatchObject({ stage: "rendering", done: 14, total: 31, unit: "shot" });

    const ask = (r: unknown) => doorRequest(rec.index, r);
    expect(ask({ op: "active", day_start: day })).toMatchObject({ ok: true });
    for (const bad of [null, "active", { op: "active" }, { op: "active", day_start: day, node: "x" }, { op: "rm" }, { op: "view", piece: "../" + P }, { op: "view", piece: P.toLowerCase() }, { op: "live", sha256: sha(1).toUpperCase() }, { op: "live", sha256: sha(1) + "\n" }, { op: "post", piece: P, v: 0 }])
      expect(ask(bad)).toEqual({ ok: false, error: "bad_request" });
    expect(ask({ op: "view", piece: ulid(77) })).toEqual({ ok: false, error: "not_found" });
    const v = ask({ op: "view", piece: P });
    expect(v.ok && "view" in v && v.view.stage).toBe("public");
    expect(v.ok && "view" in v && v.view.facts).toEqual([{ n: 1, claim: facts[0]!.claim, verdict: "supported", host: "example.org", year: "2015", quote: "50 in 50", checkable: true, has_source: true }]);
    expect(JSON.stringify(v)).not.toContain("https://");
    expect(JSON.stringify(v).length).toBeLessThan(256 * 1024);
    // Text: any script version of that piece, never another hash or another piece's script (F16).
    expect(ask({ op: "text", piece: P, sha256: sha(`${P}-script`) })).toEqual({ ok: true, text: { piece: P, v: 1, sha256: sha(`${P}-script`), bytes: 7000 } });
    expect(ask({ op: "text", piece: P, sha256: sha(`${P}-cues`) })).toEqual({ ok: false, error: "not_script" });
    expect(ask({ op: "text", piece: Q, sha256: sha(`${P}-script`) })).toEqual({ ok: false, error: "not_script" });
    // Live: nothing of a posted piece; the post facts are refused once posting was approved.
    expect(ask({ op: "live", sha256: sha(`${P}-full`) })).toEqual({ ok: false, error: "not_live" });
    expect(ask({ op: "post", piece: P, v: 1 })).toEqual({ ok: false, error: "refused", why: "no_post_ask" });
    rec.close();

    const { rec: r2 } = openRec();
    write(r2, lifecycle(P, "iron"));
    const hit = doorRequest(r2.index, { op: "live", sha256: sha(`${P}-540`) });
    expect(hit.ok && "live" in hit && hit.live.renditions.map((m) => m.h)).toEqual([1080, 540]);
    expect(hit.ok && "live" in hit && hit.live.part.segments!.segs.length).toBe(4);
    const pv = recordView(r2.index, P)!;
    expect(pv.current!.media.map((m) => m.kind)).toEqual(["rendition", "rendition", "poster", "thumb"]);
    expect(pv.current!.media.some((m) => m.segments)).toBe(false);
    r2.close();
  });
});

describe("made record: the strict reader", () => {
  const ok = { ev: "piece", n: 1, at: "2026-12-08T01:00:00.000Z", piece: P, title: "The Iron Cowboy", series: "iron", template: false };
  const part = { sha256: sha("f"), kind: "frame", mime: "image/jpeg", bytes: 10, w: 10, h: 10, i: 1, label: "Shot 1", at_ms: 0 };
  const frameLine = (p: Record<string, unknown>) => line({ ev: "version", n: 2, at: "2026-12-08T01:00:01.000Z", piece: P, role: "frames", v: 1, media: [p] });

  test("a line of the declared shape is read", () => {
    expect(parseEvent(line(ok))).toEqual(ok as Event);
    expect(parseEvent(frameLine(part))).toMatchObject({ ev: "version", media: [part] });
  });

  test("drops unknown keys, at the top and inside", () => {
    expect(() => parseEvent(line({ ...ok, path: "/srv/x" }))).toThrow(/unknown key/);
    expect(() => parseEvent(line({ ...ok, thumbnail_url: "https://x" }))).toThrow(/unknown key/);
    expect(() => parseEvent(frameLine({ ...part, url: "https://x" }))).toThrow(/unknown key/);
    expect(() => parseEvent(frameLine({ ...part, segments: { init: [0, 1], segs: [] } }))).toThrow(/unknown key/);
    expect(() => parseEvent('{"ev":"piece","n":1,"at":"2026-12-08T01:00:00.000Z","piece":"' + P + '","title":"T","series":null,"template":false,"__proto__":{"x":1}}')).toThrow(/unknown key/);
    expect(() => parseEvent(line({ ...ok, ev: "library" }))).toThrow(/ev/);
  });

  test("drops long strings, counted in characters", () => {
    expect(parseEvent(line({ ...ok, title: "é".repeat(80) }))).toMatchObject({ title: "é".repeat(80) });
    expect(() => parseEvent(line({ ...ok, title: "x".repeat(81) }))).toThrow(/longer than 80/);
    expect(() => parseEvent(line({ ...ok, title: "😀".repeat(81) }))).toThrow(/longer than 80/);
    expect(() => parseEvent(frameLine({ ...part, label: "y".repeat(81) }))).toThrow(/longer/);
    const pkg = { ev: "package", n: 2, at: "2026-12-08T01:00:01.000Z", piece: P, v: 1, pkg: 1, title: "T", description: "d".repeat(3000), tags: ["a"], thumb: sha(1) };
    expect(parseEvent(line(pkg))).toMatchObject({ ev: "package" });
    expect(() => parseEvent(line({ ...pkg, description: "d".repeat(3001) }))).toThrow(/longer than 3000/);
    expect(() => parseEvent(line({ ...pkg, tags: Array.from({ length: 16 }, (_, k) => `t${k}`) }))).toThrow(/tags/);
    expect(() => parseEvent("x".repeat((1 << 20) + 1))).toThrow(/too long/);
  });

  test("drops ../ anywhere: words, labels, keys", () => {
    expect(() => parseEvent(line({ ...ok, title: "Up ../ down" }))).toThrow(/\.\.\//);
    expect(() => parseEvent(line({ ...ok, title: "..\\windows" }))).toThrow(/\.\.\//);
    expect(() => parseEvent(frameLine({ ...part, label: "../../etc/passwd" }))).toThrow(/\.\.\//);
    expect(() => parseEvent(line({ ...ok, ["../k"]: 1 }))).toThrow(/\.\.\//);
    expect(() => parseEvent(line({ ...ok, series: "../iron" }))).toThrow();
  });

  test("drops hidden characters, broken text, bad hashes, ids and times", () => {
    expect(() => parseEvent(line({ ...ok, title: "Iron\u200bCowboy" }))).toThrow(/hidden/);
    expect(() => parseEvent(line({ ...ok, title: "Iron\u202eCowboy" }))).toThrow(/hidden/);
    expect(() => parseEvent(line({ ...ok, title: "Iron\nCowboy" }))).toThrow(/one line/);
    expect(() => parseEvent('{"ev":"piece","n":1,"at":"2026-12-08T01:00:00.000Z","piece":"' + P + '","title":"\\ud800","series":null,"template":false}')).toThrow(/well-formed/);
    for (const bad of [sha(1).toUpperCase(), sha(1) + "0", sha(1).slice(1), sha(1) + "\n", ` ${sha(1)}`]) expect(() => parseEvent(frameLine({ ...part, sha256: bad }))).toThrow(/sha256/);
    expect(() => parseEvent(line({ ...ok, piece: "01ARZ3NDEKTSV4RRFFQ69G5FAV".toLowerCase() }))).toThrow(/ULID/);
    expect(() => parseEvent(line({ ...ok, piece: "81ARZ3NDEKTSV4RRFFQ69G5FAV" }))).toThrow(/ULID/);
    expect(() => parseEvent(line({ ...ok, at: "2026-12-08 01:00:00" }))).toThrow(/UTC time/);
    expect(() => parseEvent(line({ ...ok, at: "2026-02-30T01:00:00.000Z" }))).toThrow(/UTC time/);
    expect(() => parseEvent(frameLine({ ...part, mime: "image/png" }))).toThrow(/mime/);
    expect(() => parseEvent(frameLine({ ...part, kind: "rendition" }))).toThrow();
    expect(() => parseEvent(frameLine({ ...part, w: 3840 }))).toThrow(/w must/);
  });

  test("segment tables must cover the file in order", () => {
    const r = rendition("seg", 720, 8000);
    const vline = (m: Part) => line({ ev: "version", n: 2, at: "2026-12-08T01:00:01.000Z", piece: P, role: "draft", v: 1, media: [m, jpeg("p", "poster")] });
    expect(parseEvent(vline(r))).toMatchObject({ ev: "version" });
    const segs = r.segments!.segs;
    expect(() => parseEvent(vline({ ...r, segments: { init: [0, 1000], segs: [segs[1]!, segs[0]!, ...segs.slice(2)] } }))).toThrow(/overlaps/);
    expect(() => parseEvent(vline({ ...r, segments: { init: [0, 1000], segs: [...segs.slice(0, 3), [segs[3]![0], r.bytes, 2000]] } }))).toThrow(/past the file/);
    expect(() => parseEvent(vline({ ...r, segments: { init: [0, 1000], segs: segs.slice(0, 2) } }))).toThrow(/lasts/);
  });

  test("a replayed log skips and counts every line the reader or the fold refuses, and keeps folding after it", () => {
    const good = line(ok);
    const lines = [
      good,
      line({ ev: "stage", n: 2, at: "2026-12-08T01:00:02.000Z", piece: P, stage: "rendering", extra: 1 }),
      "not json",
      line({ ev: "stage", n: 4, at: "2026-12-08T01:00:03.000Z", piece: P, stage: "rendering" }),
      line({ ev: "stage", n: 4, at: "2026-12-08T01:00:04.000Z", piece: P, stage: "assembling" }), // a repeated line number
      line({ ev: "stage", n: 6, at: "2026-12-08T00:00:00.000Z", piece: P, stage: "assembling" }), // time went back
      line({ ev: "stage", n: 7, at: "2026-12-08T01:00:05.000Z", piece: P, stage: "assembling" }),
    ];
    const ix = replay(lines);
    expect(ix.lines).toBe(7);
    expect(ix.refused).toBe(4);
    expect(ix.pieces[P]!.stage).toBe("assembling");
    expect(ix.pieces[P]!.timeline.map((t) => t.stage)).toEqual(["writing", "rendering", "assembling"]);
  });

  test("cleanText removes hidden characters and counts them; it never shortens", () => {
    expect(cleanText("The\u200b Iron\u202e Cowboy\n")).toEqual({ text: "The Iron Cowboy", hidden: 2 });
    expect(cleanText("a\n\nb", true)).toEqual({ text: "a\n\nb", hidden: 0 });
    expect(charLength(cleanText("x".repeat(200)).text)).toBe(200);
  });
});

describe("made record: one writer", () => {
  test("a second writer is refused, in this process and from another; the next writer opens after close", () => {
    const { d, rec } = openRec();
    rec.append({ ev: "piece", piece: P, title: "Mine", series: null, template: false });
    expect(() => MadeRecord.open(d)).toThrow(/already has a door open/);
    const mod = join(import.meta.dir, "..", "door", "made-record.ts");
    const child = Bun.spawnSync(["bun", "-e", `import { MadeRecord } from ${JSON.stringify(mod)}; try { MadeRecord.open(${JSON.stringify(d)}); console.log("opened"); } catch (e) { console.log("refused: " + e.message); process.exit(3); }`], { stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).toBe(3);
    expect(child.stdout.toString()).toMatch(/refused: another door \(pid \d+\) owns/);
    expect(readFileSync(MadeRecord.logPath(d), "utf8").trim().split("\n")).toHaveLength(1);
    rec.close();
    expect(() => rec.append({ ev: "stage", piece: P, stage: "rendering" })).toThrow(/closed/);
    const next = MadeRecord.open(d);
    expect(next.index.pieces[P]!.title).toBe("Mine");
    next.close();
  });

  test("a link in the log's place, or a log others can read, is refused", () => {
    const d = dir(), target = join(dir(), "elsewhere.jsonl");
    writeFileSync(target, "", { mode: 0o600 });
    symlinkSync(target, MadeRecord.logPath(d));
    expect(() => MadeRecord.open(d)).toThrow(/ELOOP/);
    expect(() => MadeRecord.open(d)).toThrow(/ELOOP/); // the failed open left no lock behind
    const d2 = dir();
    writeFileSync(MadeRecord.logPath(d2), "", { mode: 0o600 });
    chmodSync(MadeRecord.logPath(d2), 0o644);
    expect(() => MadeRecord.open(d2)).toThrow(/0600/);
    expect(() => MadeRecord.open(join(d2, "missing"))).toThrow(/does not exist/);
    const d3 = dir();
    const r = MadeRecord.open(d3);
    r.append({ ev: "piece", piece: P, title: "Mode", series: null, template: false });
    r.close();
    expect(statSync(MadeRecord.logPath(d3)).mode & 0o777).toBe(0o600);
    expect(statSync(MadeRecord.indexPath(d3)).mode & 0o777).toBe(0o600);
  });

  test("an edited index is rebuilt from the log, and a torn last line is cut", () => {
    const { d, rec } = openRec();
    write(rec, lifecycle(P, "iron").slice(0, 5));
    const truth = structuredClone(rec.index);
    rec.close();
    const edited = JSON.parse(readFileSync(MadeRecord.indexPath(d), "utf8")) as Index;
    edited.pieces[P]!.stage = "public";
    writeFileSync(MadeRecord.indexPath(d), JSON.stringify(edited));
    appendFileSync(MadeRecord.logPath(d), '{"ev":"stage","n":6,"at":"2026-12-09T00:00:00.000Z","pie');
    const again = MadeRecord.open(d);
    expect(again.report).toEqual({ tail: "torn_line_dropped", refused: 0, index: "rebuilt" });
    expect(again.index).toEqual(truth);
    expect(JSON.parse(readFileSync(MadeRecord.indexPath(d), "utf8"))).toEqual(truth);
    again.close();
  });

  test("ids: ULIDs sort by time and match the grammar", () => {
    const a = newUlid(1_765_000_000_000, new Uint8Array(10)), b = newUlid(1_765_000_000_001, new Uint8Array(10).fill(255));
    expect(a < b).toBe(true);
    expect(a).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(newUlid(Date.now())).toHaveLength(26);
  });
});
