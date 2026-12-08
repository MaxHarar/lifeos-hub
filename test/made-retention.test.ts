/**
 * made-retention.test.ts: refcounted retention on a fake clock (MEDIA-DESIGN § 10 step 1.9; § 7.4; F16; M28).
 *
 * The step's test: every row of § 7.4, each checked the second before its time and at its time; the `purge`
 * events the record gains (written before any unlink, in chunks the record accepts); and `-t "shared object
 * kept"`: an object one piece is done with stays while another piece still needs it, then goes for both.
 * Around it: text is never purged, a crash between the record line and the unlink heals on the next run,
 * scratch folders go after a day without any link followed, and the record's sentence for a piece whose video
 * files are gone. No ffmpeg: the objects are small files named by their own hash.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { objectPath } from "../door/made-ingest";
import { CAP, MadeRecord, newUlid, type NewEvent, type Part, type Sha } from "../door/made-record";
import { applyRetention, DAY_MS, purgeLine, retentionPlan, sweepOrphans, sweepScratch, versionDue } from "../door/made-retention";

const dirs: string[] = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "made-ret-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const piece = (k: number) => newUlid(1_765_000_000_000 + k, new Uint8Array(10).fill(k));
const T0 = Date.parse("2026-11-01T12:00:00.000Z");
const HOUR = 3_600_000;

/** A record and an objects folder on one fake clock; every part is a real file named by its own hash. */
function hub() {
  const root = scratch(), objects = join(root, "objects"), records = join(root, "records");
  mkdirSync(records, { recursive: true });
  let t = T0;
  const rec = MadeRecord.open(records, { now: () => t });
  const put = (seed: string, size = 2000): Sha => {
    const body = Buffer.alloc(size, seed);
    const s = createHash("sha256").update(body).digest("hex");
    mkdirSync(join(objects, "sha256", s.slice(0, 2)), { recursive: true });
    writeFileSync(objectPath(objects, s), body);
    return s;
  };
  const rendition = (seed: string, h: number, ms = 8000): Part => {
    const bytes = 2000, n = Math.ceil(ms / 2000), len = Math.floor((bytes - 100) / n);
    return { sha256: put(seed, bytes), kind: "rendition", mime: "video/mp4", bytes, w: Math.round((h * 16) / 9), h, ms, codecs: "avc1.640028,mp4a.40.2", bandwidth: 2_000_000,
      segments: { init: [0, 100], segs: Array.from({ length: n }, (_, k) => [100 + k * len, len, k === n - 1 ? ms - 2000 * (n - 1) : 2000] as [number, number, number]) } };
  };
  const jpeg = (seed: string, kind: "frame" | "poster" | "thumb", extra: Partial<Part> = {}): Part => ({ sha256: put(seed, 800), kind, mime: "image/jpeg", bytes: 800, w: 1280, h: 720, ...extra });
  const frames = (seed: string, n: number) => Array.from({ length: n }, (_, k) => jpeg(`${seed}-f${k + 1}`, "frame", { i: k + 1, label: `Shot ${k + 1}`, at_ms: k * 4000 }));
  /** Asks and settles name the ask by id: 0 in the lists below means "the next" or "the open one". */
  const write = (evs: NewEvent[]) => {
    for (const e of evs) {
      if (e.ev === "ask") rec.append({ ...e, id: rec.index.next_ask });
      else if (e.ev === "settle") rec.append({ ...e, id: rec.index.pieces[e.piece]!.open! });
      else rec.append(e);
    }
  };
  const has = (s: Sha) => existsSync(objectPath(objects, s));
  const run = (keep: ReadonlySet<Sha> = new Set()) => applyRetention(rec, objects, t, keep);
  return { rec, objects, root, put, rendition, jpeg, frames, write, has, run, now: () => t, at: (ms: number) => { t = ms; }, close: () => rec.close() };
}
type Hub = ReturnType<typeof hub>;

/** A piece's opening: its script, narration and captions (text and audio), ready for frames. */
function opening(h: Hub, P: string) {
  const script = h.put(`${P}-script`, 300), cues = h.put(`${P}-cues`, 300), narration = h.put(`${P}-narr`, 4000);
  h.write([
    { ev: "piece", piece: P, title: "The Long Swim", series: null, template: false },
    { ev: "version", piece: P, role: "script", v: 1, text: { sha256: script, bytes: 300, words: 50 } },
    { ev: "facts", piece: P, v: 1, facts: [{ n: 1, claim: "He swam the channel.", verdict: "supported", host: "example.org", year: "2015", quote: "swam the channel", checkable: true, source: "https://example.org/a" }] },
    { ev: "ask", piece: P, id: 0, ask: "read", role: "script", v: 1, verb: "make_narration" },
    { ev: "settle", piece: P, id: 0, closing: "decided", device: "Max's iPhone" },
    { ev: "version", piece: P, role: "narration", v: 1, audio: { sha256: narration, bytes: 4000, ms: 8000 } },
    { ev: "version", piece: P, role: "captions", v: 1, text: { sha256: cues, bytes: 300, cues: 12 } },
  ]);
  return { script, cues, narration };
}
const shas = (parts: Part[]) => parts.map((p) => p.sha256);

describe("§ 7.4 rows", () => {
  test("test frames: kept until 7 days after the frames ask settles, then purged with a purge event", () => {
    const h = hub(), P = piece(1);
    opening(h, P);
    const f = h.frames(`${P}-a`, 3);
    h.write([{ ev: "version", piece: P, role: "frames", v: 1, media: f }, { ev: "ask", piece: P, id: 0, ask: "look", role: "frames", v: 1, verb: "render_all_shots" }]);
    h.at(T0 + 30 * DAY_MS);
    expect(h.run().events).toBe(0); // under an open ask: live, whatever the date
    const settled = T0 + 31 * DAY_MS;
    h.at(settled);
    h.write([{ ev: "settle", piece: P, id: 0, closing: "decided", device: "Max's iPhone" }]);
    h.at(settled + 7 * DAY_MS - 1);
    expect(h.run().events).toBe(0);
    expect(shas(f).every(h.has)).toBe(true);
    h.at(settled + 7 * DAY_MS);
    const r = h.run();
    expect(r.events).toBe(1);
    expect(r.unlinked).toEqual([...shas(f)].sort());
    expect(shas(f).some(h.has)).toBe(false);
    const last = h.rec.index.pieces[P]!;
    expect(last.purged).toEqual([...shas(f)].sort());
    expect(last.purged_at).toBe(new Date(settled + 7 * DAY_MS).toISOString());
    // Text and the narration (with the piece's finals, which do not exist yet) stay.
    expect(retentionPlan(h.rec.index, h.now() + 3650 * DAY_MS).purge).toEqual({});
    h.close();
  });

  test("test frames sent back: the clock starts at the settle, and a newer frames version is held by its own ask", () => {
    const h = hub(), P = piece(2);
    opening(h, P);
    const f1 = h.frames(`${P}-a`, 2), f2 = h.frames(`${P}-b`, 2);
    h.write([{ ev: "version", piece: P, role: "frames", v: 1, media: f1 }, { ev: "ask", piece: P, id: 0, ask: "look", role: "frames", v: 1, verb: "render_all_shots" }]);
    h.at(T0 + DAY_MS);
    h.write([{ ev: "settle", piece: P, id: 0, closing: "sent_back", device: "Max's iPhone" }]);
    h.at(T0 + 3 * DAY_MS);
    h.write([{ ev: "version", piece: P, role: "frames", v: 2, media: f2 }, { ev: "ask", piece: P, id: 0, ask: "look", role: "frames", v: 2, verb: "render_all_shots" }]);
    expect(versionDue(h.rec.index.pieces[P]!, h.rec.index.pieces[P]!.versions.find((v) => v.role === "frames" && v.v === 1)!)).toEqual({ due: T0 + 8 * DAY_MS, rule: "frames_settled" });
    h.at(T0 + 8 * DAY_MS);
    expect(h.run().unlinked).toEqual([...shas(f1)].sort());
    expect(shas(f2).every(h.has)).toBe(true);
    h.close();
  });

  test("draft renditions and poster: 7 days after superseded (a sent-back draft waits for the next) or after decided", () => {
    const h = hub(), P = piece(3);
    const { cues } = opening(h, P);
    const d1 = [h.rendition(`${P}-d1`, 720), h.jpeg(`${P}-p1`, "poster")], d2 = [h.rendition(`${P}-d2`, 720), h.jpeg(`${P}-p2`, "poster")];
    h.write([{ ev: "version", piece: P, role: "draft", v: 1, media: d1, cues }, { ev: "ask", piece: P, id: 0, ask: "watch", role: "draft", v: 1, verb: "render_final" }]);
    h.at(T0 + DAY_MS);
    h.write([{ ev: "settle", piece: P, id: 0, closing: "sent_back", device: "Max's iPhone" }]);
    h.at(T0 + 20 * DAY_MS);
    expect(h.run().events).toBe(0); // sent back but not superseded: the cut he sent back stays until the next one exists
    const t2 = T0 + 21 * DAY_MS;
    h.at(t2);
    h.write([{ ev: "version", piece: P, role: "draft", v: 2, media: d2, cues }, { ev: "ask", piece: P, id: 0, ask: "watch", role: "draft", v: 2, verb: "render_final" }]);
    h.at(t2 + 7 * DAY_MS - 1);
    expect(h.run().events).toBe(0);
    h.at(t2 + 7 * DAY_MS);
    expect(h.run().unlinked).toEqual([...shas(d1)].sort());
    const decided = t2 + 8 * DAY_MS;
    h.at(decided);
    h.write([{ ev: "settle", piece: P, id: 0, closing: "decided", device: "Max's iPhone" }]);
    h.at(decided + 7 * DAY_MS - 1);
    expect(h.run().events).toBe(0);
    h.at(decided + 7 * DAY_MS);
    expect(h.run().unlinked).toEqual([...shas(d2)].sort());
    h.close();
  });

  test("final renditions, poster, thumbnails: kept until YouTube reports processed, then 7 days; the narration goes with them", () => {
    const h = hub(), P = piece(4);
    const { cues, narration, script } = opening(h, P);
    const full = h.rendition(`${P}-full`, 1080), low = h.rendition(`${P}-540`, 540), poster = h.jpeg(`${P}-pf`, "poster"), t1 = h.jpeg(`${P}-t1`, "thumb", { i: 1 }), t2 = h.jpeg(`${P}-t2`, "thumb", { i: 2 });
    const fin = [full, low, poster, t1, t2];
    h.write([
      { ev: "version", piece: P, role: "final", v: 1, media: fin, cues },
      { ev: "package", piece: P, v: 1, pkg: 1, title: "The Long Swim", description: "One line.", tags: ["swimming"], thumb: t2.sha256 },
      { ev: "ask", piece: P, id: 0, ask: "watch", role: "final", v: 1, verb: "post" },
    ]);
    h.at(T0 + DAY_MS);
    h.write([
      { ev: "settle", piece: P, id: 0, closing: "post_approved", device: "Max's iPhone", approval: 9, pkg: 1, publish_at: "2026-11-05T14:00:00.000Z" },
      { ev: "youtube", piece: P, state: "uploading" },
    ]);
    h.at(T0 + 2 * DAY_MS);
    h.write([{ ev: "youtube", piece: P, state: "processing", video_id: "dQw4w9WgXcQ" }]);
    h.at(T0 + 90 * DAY_MS);
    expect(h.run().events).toBe(0); // never reported processed: kept for a re-cut or a retry, however long
    expect(retentionPlan(h.rec.index, h.now()).kept).toContainEqual({ sha: full.sha256, why: "posted_unprocessed" });
    const processed = T0 + 91 * DAY_MS;
    h.at(processed);
    h.write([{ ev: "youtube", piece: P, state: "scheduled", video_id: "dQw4w9WgXcQ" }]);
    h.at(processed + 7 * DAY_MS - 1);
    expect(h.run().events).toBe(0);
    expect(purgeLine(h.rec.index.pieces[P]!)).toBeNull();
    h.at(processed + 7 * DAY_MS);
    const r = h.run();
    expect(r.unlinked).toEqual([...shas(fin), narration].sort());
    expect(h.has(script) && h.has(cues)).toBe(true);
    expect(purgeLine(h.rec.index.pieces[P]!)).toBe("The video files left the hub on Feb 7.");
    // Later YouTube states change nothing: the bytes are gone and the run is idempotent.
    h.write([{ ev: "youtube", piece: P, state: "public", video_id: "dQw4w9WgXcQ" }]);
    expect(h.run()).toMatchObject({ events: 0, unlinked: [], missing: [] });
    h.close();
  });

  test("a final marked ready with no credential (L0): 30 days after Mark Ready", () => {
    const h = hub(), P = piece(5);
    const { cues, narration } = opening(h, P);
    const t1 = h.jpeg(`${P}-t1`, "thumb", { i: 1 });
    const fin = [h.rendition(`${P}-full`, 1080), h.rendition(`${P}-540`, 540), h.jpeg(`${P}-pf`, "poster"), t1];
    h.write([
      { ev: "version", piece: P, role: "final", v: 1, media: fin, cues },
      { ev: "package", piece: P, v: 1, pkg: 1, title: "The Long Swim", description: "One line.", tags: ["swimming"], thumb: t1.sha256 },
      { ev: "ask", piece: P, id: 0, ask: "watch", role: "final", v: 1, verb: "mark_ready" },
    ]);
    const ready = T0 + 2 * DAY_MS;
    h.at(ready);
    h.write([{ ev: "settle", piece: P, id: 0, closing: "decided", device: "Max's iPhone" }]);
    h.at(ready + 30 * DAY_MS - 1);
    expect(h.run().events).toBe(0);
    expect(retentionPlan(h.rec.index, h.now()).kept).toContainEqual({ sha: fin[0]!.sha256, why: "final_ready" });
    h.at(ready + 30 * DAY_MS);
    expect(h.run().unlinked).toEqual([...shas(fin), narration].sort());
    h.close();
  });

  test("script, cue text, record: forever; the record refuses a text purge and the plan never lists one", () => {
    const h = hub(), P = piece(6);
    const { script, cues } = opening(h, P);
    h.write([{ ev: "drop", piece: P, device: "Max's iPhone" }]);
    h.at(T0 + 10 * 365 * DAY_MS);
    const r = h.run();
    expect(h.has(script) && h.has(cues)).toBe(true);
    expect(Object.values(r.plan.purge).flat()).not.toContain(script);
    expect(() => h.rec.append({ ev: "purge", piece: P, shas: [script] })).toThrow(/kept forever/);
    expect(h.rec.verify().ok).toBe(true);
    h.close();
  });

  test("a dropped piece: every byte 7 days after the drop, even what an ask was open on; the record stays", () => {
    const h = hub(), P = piece(7);
    const { cues, narration, script } = opening(h, P);
    const f = h.frames(`${P}-a`, 2), d1 = [h.rendition(`${P}-d1`, 720), h.jpeg(`${P}-p1`, "poster")];
    h.write([
      { ev: "version", piece: P, role: "frames", v: 1, media: f },
      { ev: "ask", piece: P, id: 0, ask: "look", role: "frames", v: 1, verb: "render_all_shots" },
      { ev: "settle", piece: P, id: 0, closing: "decided", device: "Max's iPhone" },
      { ev: "version", piece: P, role: "draft", v: 1, media: d1, cues },
      { ev: "ask", piece: P, id: 0, ask: "watch", role: "draft", v: 1, verb: "render_final" },
    ]);
    const dropped = T0 + HOUR;
    h.at(dropped);
    h.write([{ ev: "drop", piece: P, device: "Max's iPhone" }]);
    h.at(dropped + 7 * DAY_MS - 1);
    expect(h.run().events).toBe(0);
    h.at(dropped + 7 * DAY_MS);
    expect(h.run().unlinked).toEqual([...shas(f), ...shas(d1), narration].sort());
    expect(h.has(script) && h.has(cues)).toBe(true);
    expect(h.rec.index.pieces[P]).toMatchObject({ stage: "dropped", title: "The Long Swim" });
    expect(purgeLine(h.rec.index.pieces[P]!)).toBe("The video files left the hub on Nov 8.");
    h.close();
  });

  test("partial uploads and work folders: 24 hours after their last write; links and strays go at once, never followed", () => {
    const root = scratch(), upload = join(root, "upload"), work = join(root, "work"), outside = scratch();
    mkdirSync(upload); mkdirSync(work);
    const now = T0 + 100 * DAY_MS;
    const age = (path: string, ms: number) => utimesSync(path, (now - ms) / 1000, (now - ms) / 1000);
    const fresh = join(upload, `${piece(8)}-0123456789ab.partial`), stale = join(upload, `${piece(9)}-0123456789ab.partial`);
    mkdirSync(fresh); mkdirSync(stale);
    writeFileSync(join(fresh, "full.mp4"), "x"); writeFileSync(join(stale, "full.mp4"), "x");
    age(join(fresh, "full.mp4"), 23 * HOUR); age(fresh, 30 * HOUR); // the folder is old, its file was written 23 h ago
    age(join(stale, "full.mp4"), 25 * HOUR); age(stale, 25 * HOUR);
    writeFileSync(join(outside, "victim"), "untouched");
    symlinkSync(outside, join(upload, `${piece(10)}-0123456789ab.partial`));
    writeFileSync(join(upload, "stray.txt"), "x");
    const jobFresh = join(work, "0123456789abcdef"), jobStale = join(work, "fedcba9876543210");
    mkdirSync(jobFresh); mkdirSync(jobStale);
    age(jobFresh, 2 * HOUR); age(jobStale, 24 * HOUR + 1);
    mkdirSync(join(work, "not-a-job"));
    const held = join(upload, `${piece(19)}-0123456789ab.partial`);
    mkdirSync(held); writeFileSync(join(held, "full.mp4"), "x");
    age(join(held, "full.mp4"), 30 * DAY_MS); age(held, 30 * DAY_MS);
    const r = sweepScratch({ upload, work }, now, new Set([`${piece(19)}-0123456789ab`]));
    expect(r.removed).toEqual([`upload/${piece(10)}-0123456789ab.partial`, `upload/${piece(9)}-0123456789ab.partial`, "upload/stray.txt", "work/fedcba9876543210", "work/not-a-job"].sort());
    expect(existsSync(join(held, "full.mp4"))).toBe(true); // a held job keeps its partial files however old
    expect(existsSync(fresh) && existsSync(jobFresh)).toBe(true);
    expect(readFileSync(join(outside, "victim"), "utf8")).toBe("untouched");
  });
});

describe("shared object kept (M28, F16)", () => {
  test("an object one piece is done with stays while another piece still needs it, then goes for both with a purge event in each", () => {
    const h = hub(), A = piece(11), B = piece(12);
    const oa = opening(h, A), ob = opening(h, B);
    const ca = oa.cues, cb = ob.cues;
    const shared = h.jpeg("the-same-poster", "poster");
    const da = [h.rendition(`${A}-d1`, 720), shared], db = [h.rendition(`${B}-d1`, 720), shared];
    h.write([
      { ev: "version", piece: A, role: "draft", v: 1, media: da, cues: ca },
      { ev: "version", piece: B, role: "draft", v: 1, media: db, cues: cb },
      { ev: "ask", piece: B, id: 0, ask: "watch", role: "draft", v: 1, verb: "render_final" },
      { ev: "drop", piece: A, device: "Max's iPhone" },
    ]);
    h.at(T0 + 8 * DAY_MS);
    const r1 = h.run();
    expect(r1.plan.kept).toContainEqual({ sha: shared.sha256, why: "live" });
    expect(r1.unlinked).toEqual([da[0]!.sha256, oa.narration].sort());
    expect(h.has(shared.sha256)).toBe(true);
    expect(h.rec.index.pieces[A]!.purged).not.toContain(shared.sha256);
    // B's ask settles: B's draft is decided, and seven days on the shared poster goes from both records.
    h.write([{ ev: "settle", piece: B, id: 0, closing: "decided", device: "Max's iPhone" }]);
    const decided = h.now();
    h.at(decided + DAY_MS);
    expect(retentionPlan(h.rec.index, h.now()).kept).toContainEqual({ sha: shared.sha256, why: "shared" });
    h.at(decided + 7 * DAY_MS);
    const r2 = h.run();
    expect(r2.plan.purge[A]).toEqual([shared.sha256]);
    expect(r2.plan.purge[B]).toEqual([db[0]!.sha256, shared.sha256].sort());
    expect(r2.events).toBe(2);
    expect(h.has(shared.sha256)).toBe(false);
    expect(h.rec.index.pieces[A]!.purged).toContain(shared.sha256);
    expect(h.rec.index.pieces[B]!.purged).toContain(shared.sha256);
    h.close();
  });

  test("a hash a queued, leased or held job still reads stays whatever the record says", () => {
    const h = hub(), P = piece(13);
    const { narration } = opening(h, P);
    h.write([{ ev: "drop", piece: P, device: "Max's iPhone" }]);
    h.at(T0 + 30 * DAY_MS);
    const r = h.run(new Set([narration]));
    expect(r.plan.kept).toContainEqual({ sha: narration, why: "job_input" });
    expect(h.has(narration)).toBe(true);
    h.close();
  });

  test("two versions of one piece naming the same bytes: kept while either still needs them", () => {
    const h = hub(), P = piece(14);
    const { cues } = opening(h, P);
    const poster = h.jpeg(`${P}-same`, "poster");
    const d1 = [h.rendition(`${P}-d1`, 720), poster], d2 = [h.rendition(`${P}-d2`, 720), poster];
    h.write([{ ev: "version", piece: P, role: "draft", v: 1, media: d1, cues }]);
    h.at(T0 + DAY_MS);
    h.write([{ ev: "version", piece: P, role: "draft", v: 2, media: d2, cues }, { ev: "ask", piece: P, id: 0, ask: "watch", role: "draft", v: 2, verb: "render_final" }]);
    h.at(T0 + 9 * DAY_MS);
    const r = h.run();
    expect(r.unlinked).toEqual([d1[0]!.sha256]);
    expect(h.has(poster.sha256)).toBe(true);
    h.close();
  });
});

describe("purge events", () => {
  test("written before any unlink, at most the record's cap per event; a crash between the two heals on the next run", () => {
    const h = hub(), P = piece(15);
    opening(h, P);
    // Ten frames versions of 60: nine are superseded, 540 hashes, more than one purge event holds.
    for (let v = 1; v <= 10; v++) h.write([{ ev: "version", piece: P, role: "frames", v, media: h.frames(`${P}-v${v}`, CAP.frames) }]);
    h.at(T0 + 8 * DAY_MS);
    const plan = retentionPlan(h.rec.index, h.now());
    expect(plan.purge[P]!.length).toBe(540);
    const before = h.rec.index.lines;
    const r = h.run();
    expect(r.events).toBe(2);
    expect(h.rec.index.lines).toBe(before + 2);
    expect(r.unlinked.length).toBe(540);
    // A run that wrote its line and stopped: the record says gone, the file is still there. The next run removes it, writing nothing.
    const last = h.rec.index.pieces[P]!.versions.find((v) => v.role === "frames" && v.v === 10)!;
    h.write([{ ev: "drop", piece: P, device: "Max's iPhone" }]);
    h.at(h.now() + 7 * DAY_MS);
    h.rec.append({ ev: "purge", piece: P, shas: last.media.map((m) => m.sha256) });
    expect(last.media.every((m) => h.has(m.sha256))).toBe(true);
    const healed = h.run();
    expect(healed.events).toBe(1); // the narration, which was still due
    expect(last.media.some((m) => h.has(m.sha256))).toBe(false);
    expect(h.run()).toMatchObject({ events: 0, unlinked: [], missing: [] });
    h.close();
  });

  test("an object already gone is noted as missing, not an error, and its purge still lands in the record", () => {
    const h = hub(), P = piece(16);
    const { narration } = opening(h, P);
    h.write([{ ev: "drop", piece: P, device: "Max's iPhone" }]);
    rmSync(objectPath(h.objects, narration));
    h.at(T0 + 7 * DAY_MS);
    expect(h.run()).toMatchObject({ events: 1, unlinked: [], missing: [narration] });
    expect(h.rec.index.pieces[P]!.purged).toEqual([narration]);
    h.close();
  });
});

describe("orphans and the sentence", () => {
  test("an object no version names goes after a day; named, young or a job's input stays", () => {
    const h = hub(), P = piece(17);
    const { script } = opening(h, P);
    const orphan = h.put("orphan"), young = h.put("young"), input = h.put("input");
    const old = (s: Sha) => utimesSync(objectPath(h.objects, s), (T0 - 2 * DAY_MS) / 1000, (T0 - 2 * DAY_MS) / 1000);
    for (const s of [orphan, input, script]) old(s);
    utimesSync(objectPath(h.objects, young), (T0 - HOUR) / 1000, (T0 - HOUR) / 1000);
    expect(sweepOrphans(h.rec.index, h.objects, T0, new Set([input])).removed).toEqual([orphan]);
    expect(h.has(young) && h.has(input) && h.has(script)).toBe(true);
    h.close();
  });

  test("the sentence uses his time zone: a purge at 03:00 UTC on Nov 14 is Nov 13 in New York", () => {
    const h = hub(), P = piece(18);
    const { narration } = opening(h, P);
    h.write([{ ev: "drop", piece: P, device: "Max's iPhone" }]);
    h.at(Date.parse("2026-11-14T03:00:00.000Z"));
    h.rec.append({ ev: "purge", piece: P, shas: [narration] });
    expect(purgeLine(h.rec.index.pieces[P]!)).toBe("The video files left the hub on Nov 13.");
    expect(purgeLine(h.rec.index.pieces[P]!, "UTC")).toBe("The video files left the hub on Nov 14.");
    h.close();
  });
});
