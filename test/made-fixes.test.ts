/**
 * made-fixes.test.ts: one regression test per finding of the core review (CORE-REVIEW.md) and the security
 * review of f8d553c (SECURITY-FINDINGS.md). Every security test here fails on the code before the fix: the
 * modules are imported as namespaces, so an export the old code lacks fails only the test that needs it.
 * Made-up names only (Globex); no employer term appears in this file.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { HIDDEN_RANGES } from "../door/approvals";
import * as C from "../door/made-checks";
import * as I from "../door/made-ingest";
import * as Lint from "../door/made-lint";
import * as P from "../door/made-probe";
import * as Q from "../door/made-queue";
import * as R from "../door/made-record";
import * as Ret from "../door/made-retention";
import { hubRig, mediaKit, sha256, type HubRig } from "../door/made-testkit";

const media = mediaKit("made-fixes-");
const kit = media.kit;
const SKIP = kit ? "" : ` (skipped: ${media.why})`;
const tm = kit ? test : test.skip;
const dirs: string[] = [];
const rigs: HubRig[] = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "made-fixes-")); dirs.push(d); return d; };
afterAll(() => { kit?.cleanup(); for (const r of rigs) r.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const piece = (k: number) => R.newUlid(1_765_000_000_000 + k, new Uint8Array(10).fill(k));
const T0 = Date.parse("2026-12-08T04:00:00.000Z");
const MIN = 60_000;
const BUNDLE = `${piece(1)}-0123456789ab`;
const rig = (o: Parameters<typeof hubRig>[1] = {}) => { const r = hubRig(kit?.bins ?? null, o); rigs.push(r); return r; };
const jpegish = (n: number) => { const b = new Uint8Array(n).fill(1); b.set([0xff, 0xd8, 0xff, 0xe0]); return b; };
const refusedOrNotOk = (f: () => { ok: boolean }) => { try { return !f().ok; } catch { return true; } };

// ── SECURITY #1 / M1: a prototype key as a series slug ─────────────────────────────────────────────────────
describe("SEC1/M1 series slugs that are Object.prototype keys", () => {
  test("a piece in series `constructor` gets every ask, and the series state is the record's own", () => {
    const rec = R.MadeRecord.open(scratch(), { now: () => T0 });
    rec.append({ ev: "piece", piece: piece(1), title: "First", series: "constructor", template: false });
    expect(R.askPlan(rec.index, piece(1))).toEqual(["script", "frames", "draft", "final"]);
    expect(Object.hasOwn(rec.index.series, "constructor")).toBe(true);
    expect(rec.index.series.constructor).toMatchObject({ pieces: 1, passed: 0 });
    rec.close();
  });
});

// ── SECURITY #2 / M3: losses found by any sweep, and a failed bundle's reservation ─────────────────────────
describe("SEC2/M3 swept losses are reported once; a failed bundle keeps its reservation until its files go", () => {
  const job = (p: string) => ({ piece: p, make: "draft", spec: { template: "explainer-v1", piece: p, shots: [{ n: 1, label: "A shot", seconds: 2 }] }, inputs: [] });

  test("queue: the second miss found by leaseOf is drained exactly once, and the reservation is held until freed", () => {
    let t = T0, k = 0;
    const q = Q.RenderQueue.open(scratch(), { now: () => t, random: (n) => { k++; return Uint8Array.from({ length: n }, (_, i) => (k * 31 + i * 7) & 255); } });
    expect(q.enqueue(job(piece(2)))).toMatchObject({ ok: true });
    const first = q.next();
    if (!("offer" in first)) throw new Error("no offer");
    expect(q.reserve(first.offer.lease_id, 5000)).toMatchObject({ ok: true });
    t += Q.LEASE_S * 1000 + 1;
    const second = q.next();
    expect(second.swept).toHaveLength(1);
    if (!("offer" in second)) throw new Error("no second offer");
    const bundle = second.offer.bundle;
    t += Q.LEASE_S * 1000 + 1;
    expect(q.leaseOf(bundle)).toBeNull(); // its sweep finds the second miss
    expect(q.drainLost()).toEqual([{ job_id: second.offer.job_id, piece: piece(2), bundle, outcome: "failed" }]);
    expect(q.drainLost()).toEqual([]);
    expect(q.next().swept).toEqual([]);
    expect(q.state.reserved[bundle]).toBeDefined();
    expect(q.reservedClosed()).toEqual([bundle]);
    expect(q.freed(bundle)).toBe(true);
    expect(q.state.reserved[bundle]).toBeUndefined();
    expect(q.freed(bundle)).toBe(false);
    expect(q.verify().ok).toBe(true);
    q.close();
  });

  test("listener: a second miss found by a beat is one lost event, and its partial files and reservation go", async () => {
    const r = rig();
    const offer = r.lease(piece(3), "frames");
    expect((await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 10_000 } })).status).toBe(200);
    expect((await r.req("PUT", `/upload/${offer.bundle}/frame-01.jpg?offset=0`, { body: jpegish(100), headers: { "x-chunk-sha256": sha256(jpegish(100)) } })).status).toBe(200);
    r.tick(Q.LEASE_S * 1000 + 1);
    const again = await r.req("GET", "/render/next");
    expect(again.status).toBe(200);
    const lease2 = (again.json as { lease_id: string }).lease_id;
    r.tick(Q.LEASE_S * 1000 + 1);
    expect((await r.req("POST", `/render/${lease2}/beat`, { body: { stage: "rendering", done: 1, total: 2, unit: "shot" } })).status).toBe(410);
    const lost = r.events.filter((e) => e.kind === "lost").map((e) => (e.kind === "lost" ? e.lost.outcome : null));
    expect(lost).toEqual(["requeued", "failed"]);
    expect(existsSync(r.store.partial(offer.bundle))).toBe(false);
    expect(r.q.state.reserved[offer.bundle]).toBeUndefined();
    expect((await r.req("GET", "/render/next")).status).toBe(204);
    expect(r.events.filter((e) => e.kind === "lost")).toHaveLength(2);
  });
});

// ── SECURITY #3 / M2: names joined to punctuation, prefixes, suffixes ──────────────────────────────────────
describe("SEC3/M2 a scan-list term joined to punctuation or a suffix still fails the lint", () => {
  const opts: Lint.LintOptions = { pii: Lint.piiList(["Globex"]) };
  const post = (description: string): Lint.PublicText => ({
    title: "A long swim", description: `${description}\n\n${Lint.DISCLOSURE}`, tags: ["swimming"], cues: ["A long swim."], narrated: "A long swim.",
    synthetic_media: true, made_for_kids: false, privacy: "private",
  });
  const hits = (s: string) => Lint.lintPost(post(s), opts).checks.find((c) => c.name === "pii_term")!.measured;
  for (const s of ["Globex's story", "ex-Globex staff", "Globex/Initech", "#GlobexLife", "Globexes", "G l o b e x"]) {
    test(`"${s}" is found`, () => expect(hits(s)).toBeGreaterThan(0));
  }
  test("a short term is matched as a whole word, plural or possessive, never inside another word", () => {
    const short = { pii: Lint.piiList(["Ibm"]) };
    const h = (s: string) => Lint.lintPost(post(s), short).checks.find((c) => c.name === "pii_term")!.measured;
    expect(h("IBM's lab")).toBe(1);
    expect(h("two IBMs")).toBe(1);
    expect(h("A nimble climb, limbs aching.")).toBe(0);
  });
});

// ── SECURITY #4: one normalizer for terms and text; what is checked is what is posted ──────────────────────
describe("SEC4 terms and text are read the same way", () => {
  const post = (title: string, description = "A swim."): Lint.PublicText => ({
    title, description: `${description}\n\n${Lint.DISCLOSURE}`, tags: ["swimming"], cues: ["A swim."], narrated: "A swim.",
    synthetic_media: true, made_for_kids: false, privacy: "private",
  });
  test("a term with ø matches its own spelling and its plain one", () => {
    const opts = { pii: Lint.piiList(["Søren Corp"]) };
    for (const s of ["Søren Corp", "Soren Corp", "SørenCorp"]) expect(Lint.lintPost(post("A swim", s), opts).checks.find((c) => c.name === "pii_term")!.measured).toBeGreaterThan(0);
  });
  test("a term with a character no look-alike class holds is refused at load", () => {
    expect(() => Lint.piiList(["Ærø Line"])).toThrow(R.Refused);
  });
  test("a field that is not NFC fails the form check", () => {
    const opts = { pii: Lint.piiList(["Globex"]) };
    expect(Lint.lintPost(post("Zoë swims"), opts).findings).toContainEqual({ class: "form", field: "title", at: 0 });
    expect(Lint.lintPost(post("Zoë swims"), opts).findings.filter((f) => f.class === "form")).toEqual([]);
  });
});

// ── SECURITY #5 / M6: IDN and punctuation-led hosts ────────────────────────────────────────────────────────
describe("SEC5/M6 the link allow list sees every host", () => {
  const post = (description: string): Lint.PublicText => ({
    title: "A swim", description: `${description}\n\n${Lint.DISCLOSURE}`, tags: ["swimming"], cues: ["A swim."], narrated: "A swim.",
    synthetic_media: true, made_for_kids: false, privacy: "private",
  });
  const urls = (s: string, allowHosts: string[] = ["youtube.com"]) => Lint.lintPost(post(s), { pii: Lint.piiList(["Globex"]), allowHosts }).checks.find((c) => c.name === "url")!.measured;
  for (const s of ["Visit bücher.example now.", "Visit -evil.example now.", "Visit _evil.example now.", "Visit evil。com now.", "Visit evil．com now."]) {
    test(`"${s}" is a link off the list`, () => expect(urls(s)).toBeGreaterThan(0));
  }
  test("an IDN host on the list, in its punycode form, is allowed both ways; an email is the email class's", () => {
    expect(urls("See https://bücher.example/a today.", ["xn--bcher-kva.example"])).toBe(0);
    expect(urls("See bücher.example today.", ["xn--bcher-kva.example"])).toBe(0);
    expect(urls(["Write to a.person", "@", "example.org today."].join(""))).toBe(0);
  });
});

// ── SECURITY #6 / M7: sample totals per file, computed durations, a deadline ───────────────────────────────
describe("SEC6/M7 the atom walk has one budget per file", () => {
  /** Every trun in the file: per-sample fields cleared and the count set to `count`. */
  function patchTruns(src: string, dst: string, count: number): number {
    const b = readFileSync(src);
    let n = 0;
    for (let i = 4; i + 12 <= b.length; i++) {
      if (b[i] !== 0x74 || b[i + 1] !== 0x72 || b[i + 2] !== 0x75 || b[i + 3] !== 0x6e) continue; // "trun"
      const flags = b.readUInt32BE(i + 4) & 0x00ffffff;
      b.writeUInt32BE((b.readUInt32BE(i + 4) & 0xff000000) | (flags & ~0xf00), i + 4);
      b.writeUInt32BE(count, i + 8);
      n++;
    }
    writeFileSync(dst, b);
    return n;
  }
  tm(`a run of 200,000 samples with no per-sample fields is refused by the file's total${SKIP}`, () => {
    const src = kit!.mp4("m7.mp4", { w: 320, h: 180, sec: 2 });
    const dst = join(scratch(), "m7-patched.mp4");
    expect(patchTruns(src, dst, 200_000)).toBeGreaterThan(0);
    expect(() => P.walkMp4(dst, "rendition")).toThrow(/too many video samples/);
  });
  tm(`a deadline already passed stops the walk${SKIP}`, () => {
    const src = kit!.mp4("m7b.mp4", { w: 320, h: 180, sec: 2 });
    expect(() => P.walkMp4(src, "rendition", { deadline: performance.now() - 1 })).toThrow(/took too long/);
    expect(() => P.walkMp4(src, "rendition")).not.toThrow();
  });
});

// ── M4: symlinked roots and shard folders ──────────────────────────────────────────────────────────────────
describe("M4 no root or store folder is followed through a link", () => {
  test("a records folder that is a link is refused", () => {
    const d = scratch(), real = join(d, "real"), link = join(d, "records");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, link);
    expect(() => R.MadeRecord.open(link, { now: () => T0 })).toThrow(R.Refused);
    expect(readdirSync(real)).toEqual([]);
  });
  test("an upload root that is a link takes no write", () => {
    const d = scratch(), real = join(d, "real"), link = join(d, "upload");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, link);
    expect(refusedOrNotOk(() => new I.UploadStore(link).append(BUNDLE, "frame-01.jpg", 0, jpegish(64)))).toBe(true);
    expect(readdirSync(real)).toEqual([]);
  });
  test("a partial folder that is a link takes no write, and removing it removes only the link", () => {
    const d = scratch(), upload = join(d, "upload"), outside = join(d, "outside");
    mkdirSync(upload, { mode: 0o700 });
    mkdirSync(outside, { mode: 0o700 });
    writeFileSync(join(outside, "keep.txt"), "keep");
    const store = new I.UploadStore(upload);
    symlinkSync(outside, store.partial(BUNDLE));
    expect(refusedOrNotOk(() => store.append(BUNDLE, "frame-01.jpg", 0, jpegish(64)))).toBe(true);
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
    store.remove(BUNDLE);
    expect(existsSync(store.partial(BUNDLE))).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
  });
  test("scratch sweeping refuses an upload or work root that is a link, and removes nothing behind it", () => {
    const d = scratch(), real = join(d, "real"), work = join(d, "work"), link = join(d, "upload");
    mkdirSync(real, { mode: 0o700 }); mkdirSync(work, { mode: 0o700 });
    writeFileSync(join(real, "stray.txt"), "x");
    symlinkSync(real, link);
    expect(() => Ret.sweepScratch({ upload: link, work }, T0)).toThrow(R.Refused);
    expect(readdirSync(real)).toEqual(["stray.txt"]);
  });
  test("retention never unlinks through a shard folder that is a link", () => {
    const root = scratch(), objects = join(root, "objects"), records = join(root, "records"), outside = join(root, "outside");
    mkdirSync(records, { recursive: true });
    let t = T0;
    const rec = R.MadeRecord.open(records, { now: () => t });
    const put = (seed: string, size: number) => {
      const body = Buffer.alloc(size, seed);
      const s = createHash("sha256").update(body).digest("hex");
      mkdirSync(join(objects, "sha256", s.slice(0, 2)), { recursive: true });
      writeFileSync(I.objectPath(objects, s), body);
      return s;
    };
    const P1 = piece(40);
    const script = put("script", 300), narr = put("narr", 4000), cues = put("cues", 300);
    const frame = put("frame-one", 800);
    const appendAll = (evs: R.NewEvent[]) => { for (const e of evs) { if (e.ev === "ask") rec.append({ ...e, id: rec.index.next_ask }); else if (e.ev === "settle") rec.append({ ...e, id: rec.index.pieces[e.piece]!.open! }); else rec.append(e); } };
    appendAll([
      { ev: "piece", piece: P1, title: "The Long Swim", series: null, template: false },
      { ev: "version", piece: P1, role: "script", v: 1, text: { sha256: script, bytes: 300, words: 50 } },
      { ev: "facts", piece: P1, v: 1, facts: [{ n: 1, claim: "He swam the channel.", verdict: "supported", host: "example.org", year: "2015", quote: "swam the channel", checkable: true, source: "https://example.org/a" }] },
      { ev: "ask", piece: P1, id: 0, ask: "read", role: "script", v: 1, verb: "make_narration" },
      { ev: "settle", piece: P1, id: 0, closing: "decided", device: "Max's iPhone" },
      { ev: "version", piece: P1, role: "narration", v: 1, audio: { sha256: narr, bytes: 4000, ms: 8000 } },
      { ev: "version", piece: P1, role: "captions", v: 1, text: { sha256: cues, bytes: 300, cues: 12 } },
      { ev: "version", piece: P1, role: "frames", v: 1, media: [{ sha256: frame, kind: "frame", mime: "image/jpeg", bytes: 800, w: 1280, h: 720, i: 1, label: "Shot 1", at_ms: 0 }] },
      { ev: "ask", piece: P1, id: 0, ask: "look", role: "frames", v: 1, verb: "render_all_shots" },
      { ev: "settle", piece: P1, id: 0, closing: "decided", device: "Max's iPhone" },
    ]);
    // The frame's shard is moved out of the store and a link put in its place.
    const shard = join(objects, "sha256", frame.slice(0, 2));
    renameSync(shard, outside);
    symlinkSync(outside, shard);
    t += 8 * Ret.DAY_MS;
    const out = Ret.applyRetention(rec, objects, t);
    expect(out.unlinked).not.toContain(frame);
    expect(existsSync(join(outside, frame))).toBe(true);
    expect((out as unknown as { outside: string[] }).outside).toContain(frame);
    rec.close();
  });
});

// ── M5: checks run absolute binaries with an empty environment ─────────────────────────────────────────────
describe("M5 the measuring tools", () => {
  const cut = join(tmpdir(), "cut.mp4");
  const fake = (seen: Array<{ cmd: string; opts: Record<string, unknown> }>) =>
    ((cmd: string, _args: string[], opts: Record<string, unknown>) => { seen.push({ cmd, opts }); return { status: 0, signal: null, stdout: JSON.stringify({ format: { duration: "1.5" } }), stderr: "", pid: 1, output: [] }; }) as unknown as C.Tools["spawn"];
  test("the default tools are absolute paths", () => {
    expect(isAbsolute(C.DEFAULT_TOOLS.ffmpeg) && isAbsolute(C.DEFAULT_TOOLS.ffprobe)).toBe(true);
  });
  test("a tool named without its absolute path is refused before anything runs", () => {
    const seen: Array<{ cmd: string; opts: Record<string, unknown> }> = [];
    expect(() => C.measure.durationMs(cut, { ...C.DEFAULT_TOOLS, ffprobe: "ffprobe", spawn: fake(seen) })).toThrow(/absolute path/);
    expect(() => C.measure.durationMs(cut, { ...C.DEFAULT_TOOLS, ffprobe: "/usr/bin/../bin/ffprobe", spawn: fake(seen) })).toThrow(/absolute path/);
    expect(seen).toEqual([]);
  });
  test("the tool runs with an empty environment and no shell", () => {
    const seen: Array<{ cmd: string; opts: Record<string, unknown> }> = [];
    expect(C.measure.durationMs(cut, { ...C.DEFAULT_TOOLS, spawn: fake(seen) })).toBe(1500);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.cmd).toBe(C.DEFAULT_TOOLS.ffprobe);
    expect(seen[0]!.opts.env).toEqual({});
    expect(seen[0]!.opts.shell).toBe(false);
  });
});

// ── L1: lease deadlines on a monotonic clock ───────────────────────────────────────────────────────────────
describe("L1 lease deadlines", () => {
  test("wall-clock steps neither end a beating lease nor keep a silent one", () => {
    let wall = T0, mono = 0, k = 0;
    const q = Q.RenderQueue.open(scratch(), { now: () => wall, mono: () => mono, random: (n) => { k++; return Uint8Array.from({ length: n }, (_, i) => (k * 13 + i) & 255); } } as Q.QueueOptions);
    q.enqueue({ piece: piece(50), make: "draft", spec: { template: "explainer-v1", piece: piece(50), shots: [{ n: 1, label: "A shot", seconds: 2 }] }, inputs: [] });
    const n = q.next();
    if (!("offer" in n)) throw new Error("no offer");
    for (let s = 0; s < 3; s++) {
      wall += 16 * MIN; mono += MIN;
      expect(q.beat(n.offer.lease_id, { stage: "rendering", done: s, total: 3, unit: "shot" })).toMatchObject({ ok: true });
    }
    wall -= 120 * MIN; mono += 16 * MIN;
    expect(q.next().swept).toEqual([{ job_id: n.offer.job_id, piece: piece(50), bundle: n.offer.bundle, outcome: "requeued" }]);
    q.close();
  });
});

// ── L2: invisible characters ───────────────────────────────────────────────────────────────────────────────
describe("L2 invisible characters", () => {
  const chars = [0x034f, 0x2800, 0xfff9, 0x180b, 0x1d173, 0x115f, 0x3164, 0xffa0];
  test("the made hidden set covers every approvals range", () => {
    const has = (cp: number) => (R.MADE_HIDDEN as ReadonlyArray<readonly [number, number]>).some(([lo, hi]) => cp >= lo && cp <= hi);
    for (const [lo, hi] of HIDDEN_RANGES) { expect(has(lo)).toBe(true); expect(has(hi)).toBe(true); }
  });
  for (const cp of chars) {
    const s = `Hello${String.fromCodePoint(cp)}World`;
    test(`U+${cp.toString(16).toUpperCase().padStart(4, "0")} is refused by the record and is a hidden hit in the lint`, () => {
      const rec = R.MadeRecord.open(scratch(), { now: () => T0 });
      expect(() => rec.append({ ev: "piece", piece: piece(60), title: s, series: null, template: false })).toThrow();
      rec.close();
      const r = Lint.lintPost({ title: s, description: `A swim.\n\n${Lint.DISCLOSURE}`, tags: ["swimming"], cues: ["A swim."], narrated: "A swim.", synthetic_media: true, made_for_kids: false, privacy: "private" }, { pii: Lint.piiList(["Globex"]) });
      expect(r.checks.find((c) => c.name === "hidden")!.measured).toBeGreaterThan(0);
    });
  }
});

// ── L5: hub-probe's copy is two files ──────────────────────────────────────────────────────────────────────
describe("L5 the dispatcher's own copy", () => {
  test("made-probe.ts and made-strict.ts alone, in a fresh folder, import and dispatch", async () => {
    const d = scratch(), door = join(import.meta.dir, "..", "door");
    for (const f of ["made-probe.ts", "made-strict.ts"]) copyFileSync(join(door, f), join(d, f));
    const m = await import(join(d, "made-probe.ts"));
    expect(typeof m.dispatch).toBe("function");
    expect(typeof m.walkMp4).toBe("function");
  });
});

// ── L4 and M8: a hub failure during ingest, and the keep-alive while a probe runs ──────────────────────────
describe("L4 and M8 the listener during ingest", () => {
  async function bundled(r: HubRig, k: number) {
    const offer = r.lease(piece(k), "frames");
    expect((await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 10_000 } })).status).toBe(200);
    expect((await r.req("PUT", `/upload/${offer.bundle}/frame-01.jpg?offset=0`, { body: jpegish(100), headers: { "x-chunk-sha256": sha256(jpegish(100)) } })).status).toBe(200);
    return { offer, manifest: { bundle: offer.bundle, files: [{ name: "frame-01.jpg", bytes: 100, sha256: sha256(jpegish(100)) }] } };
  }
  test("L4: an EPERM from the hub is caught and counted, the files go, and the job is lost once, not left leased", async () => {
    const r = rig({ prober: { run: async () => { throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" }); } } });
    const { offer, manifest } = await bundled(r, 70);
    const res = await r.req("POST", `/upload/${offer.bundle}/manifest`, { body: manifest });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.json)).not.toContain("EPERM");
    expect(r.listener.report.ingestErrors).toBe(1);
    expect(existsSync(r.store.partial(offer.bundle))).toBe(false);
    expect(r.q.state.jobs[offer.job_id]!.state).toBe("queued");
    expect(r.events.filter((e) => e.kind === "refused")).toHaveLength(1);
  });
  test("M8: while a probe awaits, the keep-alive beats the lease and other requests are served", async () => {
    let r!: HubRig;
    let alive = false, served = 0;
    r = rig({
      keepAliveMs: 5,
      prober: {
        run: async () => {
          // Thirty simulated minutes pass while the probe runs, in five-minute steps: without the beat the lease ends.
          for (let s = 0; s < 6; s++) { await Bun.sleep(30); r.tick(5 * MIN); }
          served = (await r.req("GET", "/render/next")).status;
          alive = r.q.leaseOf(bundle) !== null;
          throw new R.Refused("the probe stopped here");
        },
      },
    });
    const { offer, manifest } = await bundled(r, 71);
    const bundle = offer.bundle;
    const res = await r.req("POST", `/upload/${offer.bundle}/manifest`, { body: manifest });
    expect(served).toBe(204);
    expect(alive).toBe(true);
    expect(res.status).toBe(422);
    expect(r.listener.report.keepAliveErrors).toBe(0);
  });
});

// ── H1: two users, a strict umask, the media group ─────────────────────────────────────────────────────────
describe("H1 modes and groups", () => {
  const me = process.getuid!(), primary = process.getgid!();
  const other = process.getgroups!().find((g) => g !== primary);
  const st = (o: Partial<{ file: boolean; link: boolean; nlink: number; uid: number; gid: number; mode: number }>) => ({
    isFile: () => o.file ?? true, isSymbolicLink: () => o.link ?? false, nlink: o.nlink ?? 1, uid: o.uid ?? me, gid: o.gid ?? primary, mode: 0o100000 | (o.mode ?? 0o640),
  }) as unknown as Stats;
  test("a file another user owns is refused even when the group can read it", () => {
    const want = { uid: me, gid: primary, mode: 0o640 };
    expect(R.fileFault(st({}), want)).toBeNull();
    expect(R.fileFault(st({ uid: me + 1 }), want)).toBe("belongs to someone else");
    expect(R.fileFault(st({ gid: primary + 1 }), want)).toBe("is not in the media group");
    expect(R.fileFault(st({ mode: 0o644 }), want)).toBe("is not mode 0640");
    expect(R.fileFault(st({ nlink: 2 }), want)).toBe("has another link");
    expect(R.fileFault(st({ file: false, link: true }), want)).toBe("is not a plain file");
  });
  test("the job folder's modes are the ones § 7.1 needs", () => {
    expect(P.JOB_MODES).toEqual({ dir: 0o700, file: 0o640, out: (process.platform === "linux" ? 0o2000 : 0) | 0o770 });
    expect(I.MEDIA_FILE_MODE).toBe(0o640);
    expect(I.OBJECT_DIR_MODE).toBe(0o750);
    expect(I.PARTIAL_DIR_MODE).toBe(0o700);
  });
  const th = kit && other !== undefined ? test : test.skip;
  for (const mask of [0o177, 0o027]) {
    th(`under umask ${mask.toString(8).padStart(4, "0")}, upload, probe and ingest set every mode and the media group themselves${SKIP}`, async () => {
      const G = other!;
      const files = { "frame-01.jpg": new Uint8Array(readFileSync(kit!.jpeg(`h1-${mask}.jpg`, 640, 360))) };
      const r = rig({ gid: G });
      const offer = r.lease(piece(80 + mask % 7), "frames");
      const old = process.umask(mask);
      try {
        expect((await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 2_000_000 } })).status).toBe(200);
        for (const res of await r.upload(offer.bundle, "frame-01.jpg", files["frame-01.jpg"], 4096)) expect(res.status).toBe(200);
        const part = lstatSync(r.store.path(offer.bundle, "frame-01.jpg"));
        expect([part.mode & 0o7777, part.gid, part.uid]).toEqual([0o640, G, me]);
        expect(lstatSync(r.store.partial(offer.bundle)).mode & 0o7777).toBe(0o700);
        const res = await r.req("POST", `/upload/${offer.bundle}/manifest`, { body: r.manifest(offer.bundle, files) });
        expect(res).toEqual({ status: 200, json: { ok: true, parts: 1 } });
        const top = join(r.L.objects, "sha256");
        expect([statSync(top).mode & 0o7777, statSync(top).gid]).toEqual([0o750, G]);
        const shards = readdirSync(top);
        expect(shards.length).toBeGreaterThan(0);
        for (const s of shards) {
          const d = statSync(join(top, s));
          expect([d.mode & 0o7777, d.gid]).toEqual([0o750, G]);
          for (const f of readdirSync(join(top, s))) {
            const o = lstatSync(join(top, s, f));
            expect([o.mode & 0o7777, o.gid, o.uid, o.nlink]).toEqual([0o640, G, me, 1]);
          }
        }
        expect(existsSync(r.store.partial(offer.bundle))).toBe(false);
      } finally { process.umask(old); }
    });
  }
});

// ── Review of ad73a79: three more ways past the lint ──────────────────────────────────────────────────────
describe("review of ad73a79: a host beside an @, a host followed by - or _, and a short term spelt with spaces", () => {
  const post = (description: string): Lint.PublicText => ({
    title: "A swim", description: `${description}\n\n${Lint.DISCLOSURE}`, tags: ["swimming"], cues: ["A swim."], narrated: "A swim.",
    synthetic_media: true, made_for_kids: false, privacy: "private",
  });
  const count = (name: string, s: string, o: Lint.LintOptions) => Lint.lintPost(post(s), o).checks.find((c) => c.name === name)!.measured;
  const base: Lint.LintOptions = { pii: Lint.piiList(["Globex"]), allowHosts: ["youtube.com"] };
  for (const s of ["Go to evil.example@ now.", "Mail a@ evil.example now.", "Find us @evil.example today"]) {
    test(`"${s}": a host that is not inside a whole email address is still a link`, () => expect(count("url", s, base)).toBeGreaterThan(0));
  }
  test("a host inside a whole email address is the email class's, and is reported there", () => {
    expect(count("email", "Write to someone@evil.example today.", base)).toBeGreaterThan(0);
    expect(count("email", "Write to someone@evil。example today.", base)).toBeGreaterThan(0);
  });
  for (const s of ["Visit evil.example- now.", "Visit evil.example-- now.", "Visit evil.example_ now.", "Visit evil.example_tail now."]) {
    test(`"${s}": punctuation after a host does not hide it`, () => expect(count("url", s, base)).toBeGreaterThan(0));
  }
  test("a listed host is still allowed", () => expect(count("url", "Watch at youtube.com today.", base)).toBe(0));
  test("a short term spelt with spaces is found inside a longer run of single letters", () => {
    const short: Lint.LintOptions = { pii: Lint.piiList(["Ibm"]), allowHosts: [] };
    for (const s of ["x I b m y", "a I B M", "I b m z q"]) expect([s, count("pii_term", s, short) > 0]).toEqual([s, true]);
    expect(count("pii_term", "a b c d e", short)).toBe(0);
    // The short term inside an ordinary word is still not a hit: only spaced letters are read this way.
    expect(count("pii_term", "the limb moved", short)).toBe(0);
  });
});
