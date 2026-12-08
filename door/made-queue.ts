/**
 * made-queue.ts: the render queue, its leases, reservations and the daily job cap (MEDIA-DESIGN § 6.3,
 * § 7.2, § 7.5; build step 1.5).
 *
 * The Mac asks `GET /render/next` and gets one job under a lease of 900 seconds, which its heartbeat renews
 * every 60. A lease missed for 15 minutes goes back on the queue; the second time a job's work is lost (a
 * missed lease, or a bundle whose bytes failed their hashes at ingest) the job fails, and the piece's fix
 * card says so ("stopped twice"). One spec is one job and one bundle forever: the job id and the bundle id
 * (`<job_id>-<spec_sha256[0:12]>`, § 7.5) are fixed when the spec is first queued, so the same spec queued
 * again, retried, or leased again after a miss resumes the same bundle and never starts a second.
 *
 * Bytes are reserved before they are sent (F6): a lease reserves the most its bundle may upload, against
 * the media filesystem's cap less what the objects already use and what every other bundle reserved. A
 * reservation that does not fit is refused with 507 and the shortfall, and the job is held (the piece's
 * Held card) until space is freed; nothing is evicted to make room. Each chunk is admitted only if it keeps
 * the bundle inside its reservation, else 507.
 *
 * At most 4 leases in any 24 hours, one lease open at a time (there is one Mac), at most 2 bundles open.
 *
 * `jobs/queue.jsonl` is append-only with one writer, folded by the pure `qstep` like the record. Lease
 * deadlines and heartbeats live in memory only: a restart gives every open lease a fresh 15 minutes.
 * The clock and the random source are injected, so every rule is tested with a fake clock.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { canonical } from "./approvals";
import { checkRoot, hasHidden, own } from "./made-strict";
import { repairTail, type TailRepair } from "./jsonl";
import { takeLock } from "./lock";
import { newUlid, Refused, strict, walkStrings, type Sha, type Ulid, type Unit } from "./made-record";

const { keys, obj, arr, int, oneOf, sha, ulid, iso, no } = strict;

// ── Rules (§ 6.3, § 7.2; § 14 lists the numbers as starting values) ─────────────────────────────────────
export const LEASE_S = 900;
export const DAILY_CAP = 4;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** The second loss of a job's work fails it. */
export const MAX_LOSSES = 2;
export const MAX_BUNDLES = 2;
export const CHUNK_MAX = 8 * 1024 * 1024;
export const SPEC_MAX = 64 * 1024;
export const INPUTS_MAX = 32;
/** Media on the 20 GB volume; 10 GB on the loop image (§ 7.2, D5). */
export const CAP_VOLUME = 15 * 1000 ** 3;
export const CAP_LOOP = 10 * 1000 ** 3;

/** What a job makes: the role of the bundle it uploads. */
export const MAKES = ["frames", "draft", "final"] as const;
export type Make = (typeof MAKES)[number];
export const JOB_STATES = ["queued", "leased", "held", "done", "failed", "cancelled"] as const;
export type JobState = (typeof JOB_STATES)[number];
export const BEAT_STAGES = ["rendering", "assembling", "sending"] as const;
export type BeatStage = (typeof BEAT_STAGES)[number];
export const LEASE_RE = /^[0-9a-f]{32}$/;
export const BUNDLE_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}-[0-9a-f]{12}$/;

export interface JobInput { sha256: Sha; bytes: number }
export interface Job {
  job_id: Ulid; piece: Ulid; make: Make;
  /** Typed by the Mac worker's schema (step 1.6); here only plain JSON, capped and checked for hidden characters and `../`. */
  spec: Record<string, unknown>;
  spec_sha256: Sha; inputs: JobInput[]; bundle: string;
  state: JobState; losses: number; order: number; queued_at: string;
  lease_id: string | null; leased_at: string | null;
}
export interface QueueState {
  lines: number; refused: number; last_at: string | null;
  /** The next place in line. */
  order: number;
  jobs: Record<Ulid, Job>;
  by_spec: Record<Sha, Ulid>;
  /** Bytes reserved per bundle. */
  reserved: Record<string, number>;
  /** The last DAILY_CAP lease times, oldest first: all the cap needs. */
  recent: string[];
}
export const emptyQueue = (): QueueState => ({ lines: 0, refused: 0, last_at: null, order: 1, jobs: {}, by_spec: {}, reserved: {}, recent: [] });

type QBase = { n: number; at: string; job_id: Ulid };
export type QueueEvent =
  | (QBase & { q: "enqueue"; piece: Ulid; make: Make; spec: Record<string, unknown>; spec_sha256: Sha; inputs: JobInput[] })
  | (QBase & { q: "revive" })
  | (QBase & { q: "lease"; lease_id: string })
  | (QBase & { q: "lost"; lease_id: string | null; why: "missed" | "ingest" })
  | (QBase & { q: "reserve"; lease_id: string; bytes: number })
  | (QBase & { q: "hold"; lease_id: string; shortfall: number })
  | (QBase & { q: "resume" })
  | (QBase & { q: "done" })
  | (QBase & { q: "cancel" })
  /** A failed or cancelled job's partial files are gone from disk: only now is its reservation released. */
  | (QBase & { q: "freed" });
export const QUEUE_EVENTS = ["enqueue", "revive", "lease", "lost", "reserve", "hold", "resume", "done", "cancel", "freed"] as const satisfies readonly QueueEvent["q"][];
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type NewQueueEvent = DistributiveOmit<QueueEvent, "n" | "at">;

// ── Specs ───────────────────────────────────────────────────────────────────────────────────────────────
const hidden = hasHidden;
/** Plain JSON only: objects, lists, finite numbers, booleans, null and clean strings; nothing a parser could turn into code or a path. */
function plain(v: unknown, depth = 0): void {
  if (depth > 8) no("the spec is nested too deep");
  if (v === null || typeof v === "boolean") return;
  if (typeof v === "number") { if (!Number.isFinite(v)) no("the spec holds a number that is not finite"); return; }
  if (typeof v === "string") { if (hidden(v)) no("the spec holds a hidden character"); return; }
  if (Array.isArray(v)) { for (const x of v) plain(x, depth + 1); return; }
  if (strict.isObj(v)) { for (const [k, x] of Object.entries(v)) { if (hidden(k)) no("the spec holds a hidden character"); plain(x, depth + 1); } return; }
  no("the spec holds something that is not plain JSON");
}
/** A spec, checked; its hash is the hub's own over its canonical form, never a hash the caller supplied. */
export function checkSpec(spec: unknown): { spec: Record<string, unknown>; spec_sha256: Sha } {
  const o = obj(spec, "spec");
  walkStrings(o);
  plain(o);
  const text = canonical(o);
  if (Buffer.byteLength(text) > SPEC_MAX) no("the spec is longer than 64 KiB");
  return { spec: o, spec_sha256: createHash("sha256").update(text).digest("hex") };
}
function inputs(v: unknown): JobInput[] {
  const list = arr(v, "inputs", INPUTS_MAX).map((x, k) => { const o = obj(x, `inputs[${k}]`); keys(o, ["sha256", "bytes"]); return { sha256: sha(o.sha256, `inputs[${k}].sha256`), bytes: int(o.bytes, 1, 2_000_000_000, `inputs[${k}].bytes`) }; });
  if (new Set(list.map((x) => x.sha256)).size !== list.length) no("an input is listed twice");
  return list;
}
const leaseId = (v: unknown, what = "lease_id"): string => (typeof v === "string" && LEASE_RE.test(v) ? v : no(`${what} is not a lease id`));
export const bundleOf = (job_id: Ulid, spec_sha256: Sha) => `${job_id}-${spec_sha256.slice(0, 12)}`;

// ── The strict reader ───────────────────────────────────────────────────────────────────────────────────
export function parseQueueEvent(line: string): QueueEvent {
  if (line.length > SPEC_MAX * 2 + 4096) no("line too long");
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return no("not JSON"); }
  const o = obj(raw, "event");
  walkStrings(o);
  const q = oneOf(o.q, QUEUE_EVENTS, "q");
  const base = { n: int(o.n, 1, Number.MAX_SAFE_INTEGER, "n"), at: iso(o.at, "at"), job_id: ulid(o.job_id, "job_id") };
  const B = ["q", "n", "at", "job_id"];
  switch (q) {
    case "enqueue": {
      keys(o, [...B, "piece", "make", "spec", "spec_sha256", "inputs"]);
      const s = checkSpec(o.spec);
      if (o.spec_sha256 !== s.spec_sha256) no("spec_sha256 is not the spec's hash");
      return { q, ...base, piece: ulid(o.piece, "piece"), make: oneOf(o.make, MAKES, "make"), spec: s.spec, spec_sha256: s.spec_sha256, inputs: inputs(o.inputs) };
    }
    case "lease": keys(o, [...B, "lease_id"]); return { q, ...base, lease_id: leaseId(o.lease_id) };
    case "lost": keys(o, [...B, "lease_id", "why"]); return { q, ...base, lease_id: o.lease_id === null ? null : leaseId(o.lease_id), why: oneOf(o.why, ["missed", "ingest"] as const, "why") };
    case "reserve": keys(o, [...B, "lease_id", "bytes"]); return { q, ...base, lease_id: leaseId(o.lease_id), bytes: int(o.bytes, 1, CAP_VOLUME, "bytes") };
    case "hold": keys(o, [...B, "lease_id", "shortfall"]); return { q, ...base, lease_id: leaseId(o.lease_id), shortfall: int(o.shortfall, 1, CAP_VOLUME, "shortfall") };
    case "revive": case "resume": case "done": case "cancel": case "freed": keys(o, B); return { q, ...base };
  }
}

// ── The fold ────────────────────────────────────────────────────────────────────────────────────────────
const LIVE: readonly JobState[] = ["queued", "leased", "held"];
/** The queue after one more event, or Refused. Pure, like the record's `step`. */
export function qstep(s: QueueState, e: QueueEvent): QueueState {
  if (e.n !== s.lines + 1) no(`line ${e.n} arrived where line ${s.lines + 1} was due`);
  if (s.last_at !== null && e.at < s.last_at) no("time went backwards");
  const next: QueueState = { ...s, lines: s.lines + 1, last_at: e.at };
  const had = own(s.jobs, e.job_id);
  const put = (j: Job) => { next.jobs = { ...s.jobs, [j.job_id]: j }; return next; };
  const release = (bundle: string) => { if (Object.hasOwn(s.reserved, bundle)) { const { [bundle]: _gone, ...rest } = s.reserved; next.reserved = rest; } };
  const busy = (piece: Ulid, except: Ulid) => Object.values(s.jobs).some((j) => j.piece === piece && j.job_id !== except && LIVE.includes(j.state));
  if (e.q === "enqueue") {
    if (had) no("that job already exists");
    if (Object.hasOwn(s.by_spec, e.spec_sha256)) no("that spec is already a job");
    if (busy(e.piece, e.job_id)) no("the piece already has a job");
    next.by_spec = { ...s.by_spec, [e.spec_sha256]: e.job_id };
    next.order = s.order + 1;
    return put({ job_id: e.job_id, piece: e.piece, make: e.make, spec: e.spec, spec_sha256: e.spec_sha256, inputs: e.inputs, bundle: bundleOf(e.job_id, e.spec_sha256), state: "queued", losses: 0, order: s.order, queued_at: e.at, lease_id: null, leased_at: null });
  }
  if (!had) return no("no such job");
  const j: Job = { ...had };
  switch (e.q) {
    case "revive":
      if (had.state !== "failed" && had.state !== "cancelled") no("only a failed or cancelled job is queued again");
      if (busy(had.piece, had.job_id)) no("the piece already has a job");
      Object.assign(j, { state: "queued", losses: 0, order: s.order, lease_id: null, leased_at: null });
      next.order = s.order + 1;
      return put(j);
    case "lease":
      if (had.state !== "queued") no("only a queued job is leased");
      if (Object.values(s.jobs).some((x) => x.state === "leased")) no("a lease is already open");
      Object.assign(j, { state: "leased", lease_id: e.lease_id, leased_at: e.at });
      next.recent = [...s.recent, e.at].slice(-DAILY_CAP);
      return put(j);
    case "lost": {
      // A missed lease names it; a failed ingest may come after the lease was already lost and requeued.
      if (e.why === "missed" ? had.state !== "leased" || had.lease_id !== e.lease_id : !(had.state === "leased" || had.state === "queued")) no("that job has no work to lose");
      j.losses = had.losses + 1;
      // A failed job keeps its reservation: its partial files are still on disk until the caller removes them
      // and writes `freed`, so the space is never counted free while the bytes are there.
      Object.assign(j, { lease_id: null, leased_at: null, state: j.losses >= MAX_LOSSES ? "failed" : "queued" });
      return put(j);
    }
    case "reserve":
      if (had.state !== "leased" || had.lease_id !== e.lease_id) no("that lease is not open");
      if (e.bytes < (own(s.reserved, had.bundle) ?? 0)) no("a reservation only grows");
      next.reserved = { ...s.reserved, [had.bundle]: e.bytes };
      return put(j);
    case "hold":
      if (had.state !== "leased" || had.lease_id !== e.lease_id) no("that lease is not open");
      Object.assign(j, { state: "held", lease_id: null, leased_at: null });
      return put(j);
    case "resume":
      if (had.state !== "held") no("only a held job resumes");
      Object.assign(j, { state: "queued", order: s.order });
      next.order = s.order + 1;
      return put(j);
    case "done":
      if (had.state !== "leased" && had.state !== "queued") no("only a job with work in flight is done");
      Object.assign(j, { state: "done", lease_id: null, leased_at: null });
      release(had.bundle);
      return put(j);
    case "cancel":
      if (!LIVE.includes(had.state)) no("only a live job is cancelled");
      Object.assign(j, { state: "cancelled", lease_id: null, leased_at: null });
      return put(j);
    case "freed":
      if (had.state !== "failed" && had.state !== "cancelled") no("only a failed or cancelled job's reservation is freed");
      if (!Object.hasOwn(s.reserved, had.bundle)) no("that bundle holds no reservation");
      release(had.bundle);
      return put(j);
  }
  return no("unknown event");
}

export function replayQueue(lines: Iterable<string>, from: QueueState = emptyQueue()): QueueState {
  let s = from;
  for (const line of lines) {
    if (!line.trim()) continue;
    try { s = qstep(s, parseQueueEvent(line)); } catch (err) {
      if (!(err instanceof Refused)) throw err;
      s = { ...s, lines: s.lines + 1, refused: s.refused + 1 };
    }
  }
  return s;
}

// ── The queue, held by its one writer ───────────────────────────────────────────────────────────────────
/** What the listener sends the Mac for `GET /render/next` (§ 6.3). */
export interface Offer { job_id: Ulid; lease_id: string; lease_s: number; bundle: string; spec: Record<string, unknown>; spec_sha256: Sha; inputs: JobInput[] }
/**
 * A job whose lease was missed: back on the queue, or failed for good. On `failed` the caller opens the piece's
 * fix card (`render_failed`), removes the bundle's partial files and then calls `freed(bundle)`.
 */
export interface Lost { job_id: Ulid; piece: Ulid; bundle: string; outcome: "requeued" | "failed" }
export type Next = { swept: Lost[] } & ({ offer: Offer } | { none: "empty" | "leased" | "cap" | "bundles" });
export interface BeatBody { stage: BeatStage; done: number; total: number; unit: Unit }
type Fail<S extends number> = { ok: false; status: S; why: string };

export interface QueueOptions {
  now?: () => number;
  random?: (n: number) => Uint8Array;
  /** Most media bytes on the filesystem: CAP_VOLUME or CAP_LOOP. */
  capBytes?: number;
  /** Bytes the objects already use, measured by the caller. */
  usedBytes?: () => number;
  /**
   * The clock lease deadlines run on, in milliseconds: monotonic, so a wall clock stepped back or forward
   * neither keeps a dead lease nor kills a live one (L1). By default `now` when a test injects one, else
   * `performance.now()`. Wall time (`now`) stays for the record's times and the daily cap.
   */
  mono?: () => number;
}

export class RenderQueue {
  private fd: number;
  private s: QueueState;
  private closed = false;
  private readonly deadline = new Map<string, number>();
  private readonly lastBeat = new Map<string, BeatBody>();
  /** Leases this process saw end (missed, held, cancelled, done), so a late heartbeat hears 410 and stops. */
  private readonly ended = new Set<string>();
  private readonly now: () => number;
  private readonly mono: () => number;
  /** Losses any sweep found that no caller has taken yet (`drainLost`), so none is ever dropped (M3). */
  private pendingLost: Lost[] = [];
  private readonly random: (n: number) => Uint8Array;
  readonly capBytes: number;
  private readonly usedBytes: () => number;
  readonly report: { tail: TailRepair; refused: number };

  static logPath = (dir: string) => join(dir, "queue.jsonl");
  static lockPath = (dir: string) => join(dir, "queue.lock");

  private constructor(readonly dir: string, fd: number, s: QueueState, o: QueueOptions, tail: TailRepair) {
    this.fd = fd; this.s = s;
    this.now = o.now ?? Date.now;
    this.mono = o.mono ?? o.now ?? (() => performance.now());
    this.random = o.random ?? ((n) => crypto.getRandomValues(new Uint8Array(n)));
    this.capBytes = o.capBytes ?? CAP_VOLUME;
    this.usedBytes = o.usedBytes ?? (() => 0);
    this.report = { tail, refused: s.refused };
    // Heartbeats are not kept across a restart: every open lease gets a fresh 15 minutes from now.
    for (const j of Object.values(s.jobs)) if (j.state === "leased" && j.lease_id) this.deadline.set(j.lease_id, this.mono() + LEASE_S * 1000);
  }

  static open(dir: string, opts: QueueOptions = {}): RenderQueue {
    if (!existsSync(dir)) throw new Error("made-queue: the jobs folder does not exist");
    checkRoot(dir, "made-queue: the jobs folder");
    if (opts.capBytes !== undefined && (!Number.isSafeInteger(opts.capBytes) || opts.capBytes < 1 || opts.capBytes > CAP_VOLUME)) throw new Error("made-queue: the cap is at most the volume's 15 GB");
    const log = RenderQueue.logPath(dir);
    takeLock(RenderQueue.lockPath(dir));
    let fd = -1;
    try {
      fd = openSync(log, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error("made-queue: the log is not a plain file");
      if ((st.mode & 0o077) !== 0) throw new Error("made-queue: the log is readable by others; it must be 0600");
      const tail = repairTail(log);
      return new RenderQueue(dir, fd, replayQueue(readFileSync(log, "utf8").split("\n")), opts, tail);
    } catch (err) {
      if (fd >= 0) closeSync(fd);
      rmSync(RenderQueue.lockPath(dir), { force: true });
      throw err;
    }
  }

  get state(): QueueState { return this.s; }

  private write(e: NewQueueEvent): QueueEvent {
    if (this.closed) throw new Error("made-queue: closed");
    const t = Math.max(this.now(), this.s.last_at ? Date.parse(this.s.last_at) : 0);
    const line = JSON.stringify({ ...e, n: this.s.lines + 1, at: new Date(t).toISOString() });
    const ev = parseQueueEvent(line);
    const next = qstep(this.s, ev);
    writeSync(this.fd, line + "\n");
    fsyncSync(this.fd);
    this.s = next;
    return ev;
  }

  private end(lease_id: string): void { this.deadline.delete(lease_id); this.lastBeat.delete(lease_id); this.ended.add(lease_id); }

  private jobOfLease(lease_id: unknown): Job | null {
    if (typeof lease_id !== "string" || !LEASE_RE.test(lease_id)) return null;
    return Object.values(this.s.jobs).find((j) => j.state === "leased" && j.lease_id === lease_id) ?? null;
  }
  /**
   * Bundles with partial files on the hub: a lease is open on them, or bytes are reserved for them (a requeued or
   * held job keeps both, and a failed or cancelled job keeps its reservation until `freed`).
   */
  openBundles(): Set<string> {
    return new Set(Object.values(this.s.jobs).filter((j) => j.state === "leased" || Object.hasOwn(this.s.reserved, j.bundle)).map((j) => j.bundle));
  }
  /** Bundles whose job ended (failed or cancelled) but whose reservation is held: their files are to be removed, then `freed`. */
  reservedClosed(): string[] {
    return Object.values(this.s.jobs).filter((j) => (j.state === "failed" || j.state === "cancelled") && Object.hasOwn(this.s.reserved, j.bundle)).map((j) => j.bundle);
  }
  /**
   * The caller removed a failed or cancelled bundle's partial files: release its reservation. False when the
   * bundle's job is live or done, or holds no reservation (nothing is released then).
   */
  freed(bundle: unknown): boolean {
    const job = Object.values(this.s.jobs).find((j) => j.bundle === bundle);
    if (!job || (job.state !== "failed" && job.state !== "cancelled") || !Object.hasOwn(this.s.reserved, job.bundle)) return false;
    this.write({ q: "freed", job_id: job.job_id });
    return true;
  }
  /** Every loss found since the last call, oldest first, and the list emptied: the listener emits each one. */
  drainLost(): Lost[] { const out = this.pendingLost; this.pendingLost = []; return out; }

  /**
   * Queue a job. The same spec is the same job forever: queued, leased or held, it is returned as it is;
   * done, it is not made again; failed or cancelled, it goes back on the queue with its bundle.
   */
  enqueue(req: { piece: unknown; make: unknown; spec: unknown; inputs: unknown }): { ok: true; job: Job; existing: boolean } | { ok: false; why: "piece_busy" | "another_piece" } {
    const piece = ulid(req.piece, "piece"), make = oneOf(req.make, MAKES, "make");
    const { spec, spec_sha256 } = checkSpec(req.spec);
    const ins = inputs(req.inputs);
    const busy = (except: Ulid | null) => Object.values(this.s.jobs).some((j) => j.piece === piece && j.job_id !== except && LIVE.includes(j.state));
    const known = own(this.s.by_spec, spec_sha256);
    if (known) {
      const j = this.s.jobs[known]!;
      if (j.piece !== piece) return { ok: false, why: "another_piece" };
      if (j.state === "failed" || j.state === "cancelled") {
        if (busy(j.job_id)) return { ok: false, why: "piece_busy" };
        this.write({ q: "revive", job_id: j.job_id });
      }
      return { ok: true, job: this.s.jobs[known]!, existing: true };
    }
    if (busy(null)) return { ok: false, why: "piece_busy" };
    const job_id = newUlid(this.now(), this.random(10));
    this.write({ q: "enqueue", job_id, piece, make, spec, spec_sha256, inputs: ins });
    return { ok: true, job: this.s.jobs[job_id]!, existing: false };
  }

  /**
   * Every lease past its deadline is lost: requeued, or failed on the second loss. Each loss is returned and
   * also kept for `drainLost`, so a sweep run inside `beat`, `reserve`, `leaseOf` or `admit` is never lost.
   */
  sweep(): Lost[] {
    const out: Lost[] = [];
    const now = this.mono();
    for (const j of Object.values(this.s.jobs)) {
      if (j.state !== "leased" || !j.lease_id) continue;
      const due = this.deadline.get(j.lease_id) ?? 0;
      if (now <= due) continue;
      this.end(j.lease_id);
      this.write({ q: "lost", job_id: j.job_id, lease_id: j.lease_id, why: "missed" });
      const after = this.s.jobs[j.job_id]!;
      out.push({ job_id: j.job_id, piece: j.piece, bundle: j.bundle, outcome: after.state === "failed" ? "failed" : "requeued" });
    }
    this.pendingLost.push(...out);
    return out;
  }

  /** `GET /render/next`: at most one lease open, four a day, two bundles open; the oldest job that fits. */
  next(): Next {
    this.sweep();
    const swept = this.drainLost();
    const jobs = Object.values(this.s.jobs);
    if (jobs.some((j) => j.state === "leased")) return { swept, none: "leased" };
    const queued = jobs.filter((j) => j.state === "queued").sort((a, b) => a.order - b.order);
    if (!queued.length) return { swept, none: "empty" };
    const recent = this.s.recent;
    if (recent.length >= DAILY_CAP && this.now() - Date.parse(recent[recent.length - DAILY_CAP]!) < DAY_MS) return { swept, none: "cap" };
    const open = this.openBundles();
    const job = queued.find((j) => open.has(j.bundle) || open.size < MAX_BUNDLES);
    if (!job) return { swept, none: "bundles" };
    const lease_id = Buffer.from(this.random(16)).toString("hex");
    this.write({ q: "lease", job_id: job.job_id, lease_id });
    this.deadline.set(lease_id, this.mono() + LEASE_S * 1000);
    return { swept, offer: { job_id: job.job_id, lease_id, lease_s: LEASE_S, bundle: job.bundle, spec: job.spec, spec_sha256: job.spec_sha256, inputs: job.inputs } };
  }

  /** `POST /render/<lease>/beat`: renews the lease; says whether the counts changed, so the record gains a line only then. */
  beat(lease_id: unknown, body: unknown): { ok: true; job: Job; progress: BeatBody; changed: boolean } | Fail<400 | 404 | 410> {
    this.sweep();
    const job = this.jobOfLease(lease_id);
    if (!job) return typeof lease_id === "string" && this.ended.has(lease_id) ? { ok: false, status: 410, why: "the lease ended; stop the job" } : { ok: false, status: 404, why: "no such lease" };
    let b: BeatBody;
    try {
      const o = obj(body, "beat");
      keys(o, ["stage", "done", "total", "unit"]);
      const total = int(o.total, 1, 1_000_000, "total");
      b = { stage: oneOf(o.stage, BEAT_STAGES, "stage"), done: int(o.done, 0, total, "done"), total, unit: oneOf(o.unit, ["shot", "mb", "check"] as const, "unit") };
    } catch (err) { if (err instanceof Refused) return { ok: false, status: 400, why: err.message }; throw err; }
    this.deadline.set(job.lease_id!, this.mono() + LEASE_S * 1000);
    const last = this.lastBeat.get(job.lease_id!);
    this.lastBeat.set(job.lease_id!, b);
    const changed = !last || last.stage !== b.stage || last.done !== b.done || last.total !== b.total || last.unit !== b.unit;
    return { ok: true, job, progress: b, changed };
  }

  /**
   * `POST /render/<lease>/reserve`: the most the bundle may upload. A repeat that asks no more keeps the
   * reservation; more is granted only if it fits. A shortfall holds the job (507) until space is freed.
   */
  reserve(lease_id: unknown, bytes: unknown): { ok: true; bytes: number } | { ok: false; status: 507; why: string; shortfall: number; piece: Ulid; job_id: Ulid } | Fail<400 | 404> {
    this.sweep();
    const job = this.jobOfLease(lease_id);
    if (!job) return { ok: false, status: 404, why: "no such lease" };
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > this.capBytes) return { ok: false, status: 400, why: "bytes must be a whole number within the cap" };
    const cur = own(this.s.reserved, job.bundle) ?? 0;
    if (bytes <= cur) return { ok: true, bytes: cur };
    const reserved = Object.values(this.s.reserved).reduce((a, b) => a + b, 0);
    const room = Math.max(0, this.capBytes - this.usedBytes() - reserved);
    if (bytes - cur > room) {
      const shortfall = bytes - cur - room;
      this.write({ q: "hold", job_id: job.job_id, lease_id: job.lease_id!, shortfall });
      this.end(job.lease_id!);
      return { ok: false, status: 507, why: "the hub's video space is full", shortfall, piece: job.piece, job_id: job.job_id };
    }
    this.write({ q: "reserve", job_id: job.job_id, lease_id: job.lease_id!, bytes });
    return { ok: true, bytes };
  }

  /** The open lease on a bundle, for the upload routes, which name only the bundle (§ 6.3: it must be the caller's open lease). */
  leaseOf(bundle: unknown): string | null {
    this.sweep();
    return Object.values(this.s.jobs).find((j) => j.state === "leased" && j.bundle === bundle)?.lease_id ?? null;
  }

  /**
   * `PUT /upload/<bundle>/<file>` asks this before it writes a chunk: `have` is what the bundle's partial
   * files hold now (the listener reads it from disk), `n` the chunk's length. Never past the reservation.
   */
  admit(lease_id: unknown, bundle: unknown, have: unknown, n: unknown): { ok: true } | Fail<400 | 404 | 413 | 507> {
    this.sweep();
    const job = this.jobOfLease(lease_id);
    if (!job || job.bundle !== bundle) return { ok: false, status: 404, why: "the bundle is not this lease's" };
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) return { ok: false, status: 400, why: "an empty or broken chunk" };
    if (n > CHUNK_MAX) return { ok: false, status: 413, why: "a chunk is at most 8 MiB" };
    if (typeof have !== "number" || !Number.isSafeInteger(have) || have < 0) return { ok: false, status: 400, why: "the bundle's size is not known" };
    const r = own(this.s.reserved, job.bundle) ?? 0;
    if (have + n > r) return { ok: false, status: 507, why: `past the reservation by ${have + n - r} bytes` };
    return { ok: true };
  }

  /** The bundle passed ingest: the job is done and its reservation is released (its bytes are objects now). */
  done(bundle: unknown): { ok: true; job: Job } | Fail<404 | 409> {
    const job = Object.values(this.s.jobs).find((j) => j.bundle === bundle);
    if (!job) return { ok: false, status: 404, why: "no such bundle" };
    if (job.state !== "leased" && job.state !== "queued") return { ok: false, status: 409, why: `the job is ${job.state}` };
    if (job.lease_id) this.end(job.lease_id);
    this.write({ q: "done", job_id: job.job_id });
    return { ok: true, job: this.s.jobs[job.job_id]! };
  }

  /**
   * The bundle failed ingest (a flipped byte, a missing file): the work is lost once; the second time the job
   * fails. On `failed` the caller removes the partial files and calls `freed`; a requeued job keeps both.
   */
  ingestFailed(bundle: unknown): Lost | null {
    const job = Object.values(this.s.jobs).find((j) => j.bundle === bundle && (j.state === "leased" || j.state === "queued"));
    if (!job) return null;
    if (job.lease_id) this.end(job.lease_id);
    this.write({ q: "lost", job_id: job.job_id, lease_id: null, why: "ingest" });
    const after = this.s.jobs[job.job_id]!;
    return { job_id: job.job_id, piece: job.piece, bundle: job.bundle, outcome: after.state === "failed" ? "failed" : "requeued" };
  }

  /** Space was freed (Remove These, § 4.3): the piece's held job goes back on the queue. */
  resume(piece: Ulid): Job | null {
    const job = Object.values(this.s.jobs).find((j) => j.piece === piece && j.state === "held");
    if (!job) return null;
    this.write({ q: "resume", job_id: job.job_id });
    return this.s.jobs[job.job_id]!;
  }

  /**
   * Stop or Drop: every live job of the piece is cancelled. The reservations stay until the caller deletes the
   * returned bundles' partial files and calls `freed` for each.
   */
  cancelPiece(piece: Ulid): string[] {
    const out: string[] = [];
    for (const j of Object.values(this.s.jobs)) {
      if (j.piece !== piece || !LIVE.includes(j.state)) continue;
      if (j.lease_id) this.end(j.lease_id);
      this.write({ q: "cancel", job_id: j.job_id });
      out.push(j.bundle);
    }
    return out;
  }

  /** Replay the file from disk and compare it with the fold held in memory. */
  verify(): { ok: boolean; replayed: QueueState } {
    const replayed = replayQueue(readFileSync(RenderQueue.logPath(this.dir), "utf8").split("\n"));
    return { ok: JSON.stringify(replayed) === JSON.stringify(this.s), replayed };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
    rmSync(RenderQueue.lockPath(this.dir), { force: true });
  }
}
