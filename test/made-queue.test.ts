/**
 * made-queue.test.ts: the render queue, leases, reservations and the daily job cap (MEDIA-DESIGN § 10 step 1.5).
 *
 * The step's test, with a fake clock: a missed lease requeues; the same spec_sha256 twice keeps one bundle;
 * past the reservation 507. Around it: the second loss fails the job, four leases a day, one lease open at a
 * time, two bundles open, held jobs and their resume, cancel, and the queue's own fold, reader and writer.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newUlid } from "../door/made-record";
import { BUNDLE_RE, CHUNK_MAX, checkSpec, DAY_MS, LEASE_S, parseQueueEvent, RenderQueue, replayQueue, type Offer, type QueueOptions } from "../door/made-queue";

const dirs: string[] = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), "made-q-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const T0 = Date.parse("2026-12-08T02:00:00.000Z");
const piece = (k: number) => newUlid(1_765_000_000_000 + k, new Uint8Array(10).fill(k));
const A = piece(1), B = piece(2), C = piece(3), D = piece(4), E = piece(5);
const MIN = 60_000, MB = 1_000_000;
const spec = (piece: string, extra: Record<string, unknown> = {}) => ({ template: "explainer-v1", piece, shots: [{ n: 1, label: "The James Caird in swell", seconds: 4.5 }], ...extra });
const job = (p: string, extra: Record<string, unknown> = {}) => ({ piece: p, make: "draft", spec: spec(p, extra), inputs: [{ sha256: "a".repeat(64), bytes: 9_000_000 }] });

/** A queue on a fake clock and a counting random source. */
function rig(o: QueueOptions & { d?: string } = {}) {
  let t = T0, k = 0;
  const d = o.d ?? dir();
  const q = RenderQueue.open(d, { now: () => t, random: (n) => { k++; return Uint8Array.from({ length: n }, (_, i) => (k * 31 + i * 7) & 255); }, ...o });
  return { d, q, tick: (ms: number) => { t += ms; }, now: () => t };
}
const offer = (n: ReturnType<RenderQueue["next"]>): Offer => { if (!("offer" in n)) throw new Error(`no offer: ${"none" in n ? n.none : ""}`); return n.offer; };
const beat = { stage: "rendering", done: 3, total: 31, unit: "shot" };

describe("made queue", () => {
  test("a missed lease requeues the same job and bundle; the second miss fails it", () => {
    const { q, tick } = rig();
    const j = q.enqueue(job(A));
    expect(j).toMatchObject({ ok: true, existing: false });
    const first = offer(q.next());
    expect(first).toMatchObject({ lease_s: LEASE_S, spec_sha256: checkSpec(spec(A)).spec_sha256 });
    expect(first.bundle).toMatch(BUNDLE_RE);
    expect(first.bundle).toBe(`${first.job_id}-${first.spec_sha256.slice(0, 12)}`);
    expect(first.lease_id).toMatch(/^[0-9a-f]{32}$/);
    // Heartbeats every minute keep the lease for an hour.
    for (let m = 0; m < 60; m++) { tick(MIN); expect(q.beat(first.lease_id, { ...beat, done: m % 31 })).toMatchObject({ ok: true }); }
    expect(q.next()).toEqual({ swept: [], none: "leased" });
    // 15 minutes without one, and it is lost, back on the queue with the same bundle.
    tick(LEASE_S * 1000);
    expect(q.next()).toEqual({ swept: [], none: "leased" }); // at the deadline exactly it still holds
    tick(1);
    const n2 = q.next();
    expect(n2.swept).toEqual([{ job_id: first.job_id, piece: A, bundle: first.bundle, outcome: "requeued" }]);
    const second = offer(n2);
    expect(second.job_id).toBe(first.job_id);
    expect(second.bundle).toBe(first.bundle);
    expect(second.lease_id).not.toBe(first.lease_id);
    // The old lease's late heartbeat hears that it ended; a lease nobody issued is unknown.
    expect(q.beat(first.lease_id, beat)).toMatchObject({ ok: false, status: 410 });
    expect(q.beat("f".repeat(32), beat)).toMatchObject({ ok: false, status: 404 });
    expect(q.beat("../" + "f".repeat(29), beat)).toMatchObject({ ok: false, status: 404 });
    // The second loss fails it for good.
    tick(LEASE_S * 1000 + 1);
    const n3 = q.next();
    expect(n3).toEqual({ swept: [{ job_id: first.job_id, piece: A, bundle: first.bundle, outcome: "failed" }], none: "empty" });
    expect(q.state.jobs[first.job_id]).toMatchObject({ state: "failed", losses: 2 });
    expect(q.verify().ok).toBe(true);
    q.close();
  });

  test("a heartbeat says when the counts changed, and refuses a body outside its shape", () => {
    const { q, tick } = rig();
    q.enqueue(job(A));
    const o = offer(q.next());
    expect(q.beat(o.lease_id, beat)).toMatchObject({ ok: true, changed: true, progress: beat });
    tick(MIN);
    expect(q.beat(o.lease_id, beat)).toMatchObject({ ok: true, changed: false });
    expect(q.beat(o.lease_id, { ...beat, done: 4 })).toMatchObject({ ok: true, changed: true });
    for (const bad of [null, { ...beat, node: "x" }, { ...beat, done: 32 }, { ...beat, stage: "posting" }, { ...beat, unit: "frame" }, { ...beat, total: 0 }])
      expect(q.beat(o.lease_id, bad)).toMatchObject({ ok: false, status: 400 });
    q.close();
  });

  test("the same spec_sha256 twice keeps one job and one bundle, whatever order its keys came in", () => {
    const { d, q } = rig();
    const one = q.enqueue(job(A));
    const reordered = { piece: A, make: "draft", inputs: [{ bytes: 9_000_000, sha256: "a".repeat(64) }], spec: { shots: [{ seconds: 4.5, label: "The James Caird in swell", n: 1 }], piece: A, template: "explainer-v1" } };
    const two = q.enqueue(reordered);
    expect(two).toMatchObject({ ok: true, existing: true });
    if (!one.ok || !two.ok) throw new Error("enqueue");
    expect(two.job.job_id).toBe(one.job.job_id);
    expect(two.job.bundle).toBe(one.job.bundle);
    expect(readFileSync(RenderQueue.logPath(d), "utf8").trim().split("\n")).toHaveLength(1);
    // Another spec for a piece with a job in flight waits; the same spec for another piece is refused.
    expect(q.enqueue(job(A, { pace: 2 }))).toEqual({ ok: false, why: "piece_busy" });
    expect(q.enqueue({ ...job(B), spec: spec(A) })).toEqual({ ok: false, why: "another_piece" });
    // Leased, then lost: still one bundle. Done: never made again.
    const o = offer(q.next());
    expect(q.enqueue(job(A))).toMatchObject({ ok: true, existing: true, job: { state: "leased" } });
    expect(q.done(o.bundle)).toMatchObject({ ok: true, job: { state: "done" } });
    expect(q.enqueue(job(A))).toMatchObject({ ok: true, existing: true, job: { state: "done", bundle: o.bundle } });
    expect(q.next()).toMatchObject({ none: "empty" });
    // Failed, then retried: back on the queue with the same job and bundle.
    q.enqueue(job(B));
    const ob = offer(q.next());
    expect(q.ingestFailed(ob.bundle)).toMatchObject({ outcome: "requeued" });
    const ob2 = offer(q.next());
    expect(ob2.bundle).toBe(ob.bundle);
    expect(q.ingestFailed(ob2.bundle)).toMatchObject({ outcome: "failed" });
    const retry = q.enqueue(job(B));
    expect(retry).toMatchObject({ ok: true, existing: true, job: { state: "queued", losses: 0, bundle: ob.bundle } });
    expect(offer(q.next()).bundle).toBe(ob.bundle);
    expect(Object.keys(q.state.jobs)).toHaveLength(2);
    q.close();
  });

  test("past the reservation, 507; a reservation that does not fit holds the job until space is freed", () => {
    let used = 0;
    const { q } = rig({ capBytes: 1000 * MB, usedBytes: () => used });
    q.enqueue(job(A));
    const o = offer(q.next());
    // The upload routes name only the bundle: its open lease is found, and no other bundle has one.
    expect(q.leaseOf(o.bundle)).toBe(o.lease_id);
    expect(q.leaseOf(`${o.job_id}-ffffffffffff`)).toBeNull();
    // No chunk before a reservation.
    expect(q.admit(o.lease_id, o.bundle, 0, 1)).toMatchObject({ ok: false, status: 507 });
    expect(q.reserve(o.lease_id, 600 * MB)).toEqual({ ok: true, bytes: 600 * MB });
    expect(q.reserve(o.lease_id, 500 * MB)).toEqual({ ok: true, bytes: 600 * MB }); // asking less keeps it
    expect(q.admit(o.lease_id, o.bundle, 0, CHUNK_MAX)).toEqual({ ok: true });
    expect(q.admit(o.lease_id, o.bundle, 600 * MB - CHUNK_MAX, CHUNK_MAX)).toEqual({ ok: true });
    expect(q.admit(o.lease_id, o.bundle, 600 * MB - CHUNK_MAX + 1, CHUNK_MAX)).toMatchObject({ ok: false, status: 507, why: "past the reservation by 1 bytes" });
    expect(q.admit(o.lease_id, o.bundle, 0, CHUNK_MAX + 1)).toMatchObject({ ok: false, status: 413 });
    expect(q.admit(o.lease_id, o.bundle, -1, 1)).toMatchObject({ ok: false, status: 400 });
    expect(q.admit(o.lease_id, "01ARZ3NDEKTSV4RRFFQ69G5FAV-000000000000", 0, 1)).toMatchObject({ ok: false, status: 404 });
    expect(q.reserve(o.lease_id, 0)).toMatchObject({ ok: false, status: 400 });
    expect(q.reserve(o.lease_id, 1001 * MB)).toMatchObject({ ok: false, status: 400 });
    // Growing within room is granted; the objects already on disk count against it.
    used = 300 * MB;
    expect(q.reserve(o.lease_id, 700 * MB)).toEqual({ ok: true, bytes: 700 * MB });
    // Past the room: 507 with the shortfall, and the job is held; nothing else is touched.
    const r = q.reserve(o.lease_id, 750 * MB);
    expect(r).toEqual({ ok: false, status: 507, why: "the hub's video space is full", shortfall: 50 * MB, piece: A, job_id: o.job_id });
    expect(q.state.jobs[o.job_id]).toMatchObject({ state: "held", lease_id: null });
    expect(q.state.reserved[o.bundle]).toBe(700 * MB);
    expect(q.leaseOf(o.bundle)).toBeNull();
    expect(q.beat(o.lease_id, beat)).toMatchObject({ ok: false, status: 410 });
    expect(q.next()).toMatchObject({ none: "empty" });
    // Space freed (Remove These): it resumes, and the next lease keeps its bundle and its reservation.
    used = 0;
    expect(q.resume(A)).toMatchObject({ state: "queued" });
    const o2 = offer(q.next());
    expect(o2.bundle).toBe(o.bundle);
    expect(q.reserve(o2.lease_id, 750 * MB)).toEqual({ ok: true, bytes: 750 * MB });
    // Done releases the reservation: the bytes are objects now, measured by the caller.
    expect(q.done(o2.bundle)).toMatchObject({ ok: true });
    expect(q.state.reserved).toEqual({});
    expect(q.verify().ok).toBe(true);
    q.close();
  });

  test("every reservation counts against the room: two bundles cannot reserve the same bytes", () => {
    let used = 0;
    const { q, tick } = rig({ capBytes: 1000 * MB, usedBytes: () => used });
    q.enqueue(job(A)); q.enqueue(job(B));
    const a = offer(q.next());
    expect(q.reserve(a.lease_id, 700 * MB)).toMatchObject({ ok: true });
    tick(LEASE_S * 1000 + 1); // A's lease is missed; its bundle keeps its reservation and goes first again
    const again = offer(q.next());
    expect(again.job_id).toBe(a.job_id);
    expect(q.state.reserved[a.bundle]).toBe(700 * MB);
    used = 200 * MB;
    expect(q.reserve(again.lease_id, 900 * MB)).toMatchObject({ ok: false, status: 507, shortfall: 100 * MB }); // A is held, still holding 700 MB
    used = 0;
    const b = offer(q.next());
    expect(b.job_id).not.toBe(a.job_id);
    expect(q.reserve(b.lease_id, 400 * MB)).toMatchObject({ ok: false, status: 507, shortfall: 100 * MB, piece: B });
    q.close();

    const r2 = rig({ capBytes: 1000 * MB });
    r2.q.enqueue(job(A)); r2.q.enqueue(job(B));
    const x = offer(r2.q.next());
    expect(r2.q.reserve(x.lease_id, 700 * MB)).toMatchObject({ ok: true });
    r2.tick(LEASE_S * 1000 + 1);
    // Cancel keeps the reservation while the partial files are on disk; the caller removes them, then frees it.
    const [gone] = r2.q.cancelPiece(A);
    expect(r2.q.state.reserved[x.bundle]).toBe(700 * MB);
    expect(r2.q.freed(gone)).toBe(true);
    const y = offer(r2.q.next());
    expect(y.job_id).not.toBe(x.job_id);
    expect(r2.q.reserve(y.lease_id, 1000 * MB)).toMatchObject({ ok: true });
    r2.q.close();
  });

  test("at most four leases in any 24 hours, counting every lease, a re-lease too", () => {
    const { q, tick } = rig();
    for (const p of [A, B, C, D, E]) q.enqueue(job(p));
    const leased: Offer[] = [];
    for (let k = 0; k < 4; k++) { const o = offer(q.next()); leased.push(o); q.done(o.bundle); tick(60 * MIN); }
    expect(q.next()).toMatchObject({ none: "cap" });
    // The window rolls: 24 hours after the first lease, one more is allowed, then the cap again.
    tick(DAY_MS - 4 * 60 * MIN - 1);
    expect(q.next()).toMatchObject({ none: "cap" });
    tick(1);
    const fifth = offer(q.next());
    expect(q.state.jobs[fifth.job_id]!.piece).toBe(E);
    expect(leased.map((o) => q.state.jobs[o.job_id]!.piece)).toEqual([A, B, C, D]);
    // A missed lease's job goes back on the queue, and leasing it again counts against the cap.
    tick(LEASE_S * 1000 + 1);
    expect(q.next()).toMatchObject({ swept: [{ outcome: "requeued" }], none: "cap" });
    tick(60 * MIN);
    expect(offer(q.next()).job_id).toBe(fifth.job_id);
    q.close();
  });

  test("one lease open at a time, and at most two bundles open", () => {
    const { q, tick } = rig({ capBytes: 10_000 * MB, usedBytes: () => MB });
    for (const p of [A, B, C]) q.enqueue(job(p));
    const a = offer(q.next());
    expect(q.next()).toMatchObject({ none: "leased" });
    expect(q.reserve(a.lease_id, MB)).toMatchObject({ ok: true });
    expect(q.reserve(a.lease_id, 100_000 * MB)).toMatchObject({ ok: false, status: 400 }); // past the cap: refused, nothing held
    tick(LEASE_S * 1000 + 1);
    const a2 = offer(q.next()); // A again: its bundle is open
    expect(a2.job_id).toBe(a.job_id);
    // Hold A, open B's bundle and hold it too: two bundles have partial files on the hub.
    expect(q.reserve(a2.lease_id, 10_000 * MB)).toMatchObject({ ok: false, status: 507 });
    const b = offer(q.next());
    expect(b.job_id).not.toBe(a.job_id);
    expect(q.reserve(b.lease_id, MB)).toMatchObject({ ok: true });
    expect(q.reserve(b.lease_id, 10_000 * MB)).toMatchObject({ ok: false, status: 507 });
    // C would open a third bundle: it waits.
    expect(q.next()).toMatchObject({ none: "bundles" });
    // Cancelling B (Stop): its bundle stays open until the caller deletes its partial files and frees it.
    expect(q.cancelPiece(B)).toEqual([b.bundle]);
    expect(q.next()).toMatchObject({ none: "bundles" });
    expect(q.freed(b.bundle)).toBe(true);
    const c = offer(q.next());
    expect(q.state.jobs[c.job_id]!.piece).toBe(C);
    q.close();
  });

  test("the queue's fold equals its replay; a reopen keeps the state and gives open leases a fresh 15 minutes", () => {
    const { d, q, tick, now } = rig();
    q.enqueue(job(A)); q.enqueue(job(B));
    const a = offer(q.next());
    q.reserve(a.lease_id, 5 * MB);
    tick(MIN);
    const before = structuredClone(q.state);
    expect(replayQueue(readFileSync(RenderQueue.logPath(d), "utf8").split("\n"))).toEqual(before);
    expect(() => RenderQueue.open(d)).toThrow(/already has a door open/);
    q.close();
    let t = now() + 30 * MIN; // the hub was down for half an hour
    const again = RenderQueue.open(d, { now: () => t });
    expect(again.state).toEqual(before);
    expect(again.report).toEqual({ tail: "none", refused: 0 });
    expect(again.beat(a.lease_id, beat)).toMatchObject({ ok: true });
    t += LEASE_S * 1000 + 1;
    expect(again.next().swept).toEqual([{ job_id: a.job_id, piece: A, bundle: a.bundle, outcome: "requeued" }]);
    expect(again.verify().ok).toBe(true);
    again.close();
  });

  test("the queue's strict reader refuses lines outside their shape, and a spec it would not have written", () => {
    const { d, q } = rig();
    q.enqueue(job(A));
    q.close();
    const first = readFileSync(RenderQueue.logPath(d), "utf8").trim();
    const ev = JSON.parse(first) as Record<string, unknown>;
    expect(parseQueueEvent(first)).toMatchObject({ q: "enqueue", piece: A });
    const bad = (o: Record<string, unknown>) => () => parseQueueEvent(JSON.stringify(o));
    expect(bad({ ...ev, path: "/srv/hub-media" })).toThrow(/unknown key/);
    expect(bad({ ...ev, spec_sha256: "b".repeat(64) })).toThrow(/spec's hash/);
    expect(bad({ ...ev, spec: { ...(ev.spec as object), extra: "../../x" } })).toThrow(/\.\.\//);
    expect(bad({ ...ev, q: "run" })).toThrow();
    expect(bad({ ...ev, inputs: [{ sha256: "A".repeat(64), bytes: 1 }] })).toThrow(/sha256/);
    expect(bad({ q: "lease", n: 2, at: ev.at, job_id: ev.job_id, lease_id: "xyz" })).toThrow(/lease id/);
    // A log with a bad line keeps the good ones and counts the rest.
    const lines = [first, JSON.stringify({ ...ev, n: 2, extra: 1 }), "{", JSON.stringify({ q: "cancel", n: 4, at: ev.at, job_id: ev.job_id })];
    const s = replayQueue(lines);
    expect(s.refused).toBe(2);
    expect(s.jobs[ev.job_id as string]!.state).toBe("cancelled");
  });

  test("specs: plain JSON, at most 64 KiB, no hidden characters, no ../; the hub hashes them itself", () => {
    expect(checkSpec({ b: 1, a: [true, null, "x"] }).spec_sha256).toBe(checkSpec({ a: [true, null, "x"], b: 1 }).spec_sha256);
    expect(() => checkSpec([1, 2])).toThrow(/not an object/);
    expect(() => checkSpec({ label: "x​y" })).toThrow(/hidden/);
    expect(() => checkSpec({ label: "../../Users" })).toThrow(/\.\.\//);
    expect(() => checkSpec({ n: Infinity })).toThrow(/finite/);
    expect(() => checkSpec({ f: () => 1 })).toThrow(/plain JSON/);
    expect(() => checkSpec({ big: "x".repeat(64 * 1024) })).toThrow(/64 KiB/);
    let deep: unknown = "x";
    for (let k = 0; k < 12; k++) deep = { deep };
    expect(() => checkSpec(deep)).toThrow(/deep/);
    const { q } = rig();
    expect(() => q.enqueue({ ...job(A), make: "final_cut" })).toThrow(/make/);
    expect(() => q.enqueue({ ...job(A), piece: "not-a-ulid" })).toThrow(/ULID/);
    expect(() => q.enqueue({ ...job(A), inputs: Array.from({ length: 33 }, (_, k) => ({ sha256: k.toString(16).padStart(64, "0"), bytes: 1 })) })).toThrow(/inputs/);
    expect(() => q.enqueue({ ...job(A), inputs: [{ sha256: "a".repeat(64), bytes: 1 }, { sha256: "a".repeat(64), bytes: 2 }] })).toThrow(/twice/);
    q.close();
  });

  test("one writer, a plain 0600 log, and a cap no larger than the volume", () => {
    const d = dir();
    writeFileSync(RenderQueue.logPath(d), "", { mode: 0o600 });
    chmodSync(RenderQueue.logPath(d), 0o640);
    expect(() => RenderQueue.open(d)).toThrow(/0600/);
    expect(() => RenderQueue.open(dir(), { capBytes: 16 * 1000 ** 3 })).toThrow(/15 GB/);
    expect(() => RenderQueue.open(join(d, "missing"))).toThrow(/does not exist/);
    const { d: d2, q } = rig();
    const child = Bun.spawnSync(["bun", "-e", `import { RenderQueue } from ${JSON.stringify(join(import.meta.dir, "..", "door", "made-queue.ts"))}; try { RenderQueue.open(${JSON.stringify(d2)}); } catch (e) { console.log(e.message); process.exit(3); }`], { stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).toBe(3);
    expect(child.stdout.toString()).toMatch(/another door \(pid \d+\) owns/);
    q.close();
  });
});
