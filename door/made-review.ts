/**
 * made-review.ts: the door's own log of his half of made things (MEDIA-DESIGN § 2.5, § 6.1, § 7.2; build step 2.4).
 *
 * One writer: the door. hub-made never reads or writes this file, and the door never writes hub-made's record.
 * `review.jsonl` sits in the door's state folder, mode 0600, append-only, capped at 50 MB: past the cap every
 * write is refused (507) and the door says so once in its log. Each line is one event; what the app sees is the
 * events folded:
 *
 *   note      a note, new or upserted in place (the same `n`): his words, where, how, from which device
 *   withdraw  an open note withdrawn
 *   whole     an open note's moment cleared, so it is about the whole cut (U3)
 *   watched   where he is in a version on one device, what he claims to have played, what the door served
 *   seen      his device's claim for the Post… gate's two client halves (the thumbnail, the description's end)
 *   later     an open ask moved to the board
 *
 * Folded in memory, written seldom: `/watched` arrives every 10 s while a film plays, and a row is written at
 * most once a minute per version per device (F6), so 1,000 calls in a minute add at most one row. Bytes served
 * are counted here too (F4): a /media body that streamed to its end marks the segments it covered as served to
 * that device, and the view's `played.served_ms` and `gate.end_served` come from those marks, never from a claim.
 *
 * Notes are written seldom too: an upsert that changes nothing writes nothing, and a note's rows are at most one
 * per `NOTE_WRITE_MS`, the latest words folded in memory at once and written when that time is up. Every row also
 * spends from its device's budget (`DEVICE_BURST` rows, one more each `DEVICE_REFILL_MS`); past it the write is
 * refused with TooManyWrites (429), so one device cannot fill the log to its cap.
 *
 * Nothing here starts a turn, opens a card, or reaches hub-made. Text is his words: hidden characters removed
 * and counted, one line, at most 280 characters (M17), and held to the contract's own rule for a note's words, so
 * the log never stores what a view would refuse. No row with an ill-formed string (a lone surrogate) is written.
 */
import { appendFileSync, closeSync, existsSync, lstatSync, openSync } from "node:fs";
import { readLines, repairTail } from "./jsonl";
import { isMadeWords, type MadeNote, type MadeNoteAt, type MadeRole } from "./contract";
import { cleanText, charLength, type Role } from "./made-record";

/** The log's cap (§ 7.2). Past it, every write is refused with 507. */
export const REVIEW_CAP_BYTES = 50 * 1024 * 1024;
/** At most this many notes on one version, withdrawn ones counted (each is a row he made). */
export const NOTES_PER_VERSION = 30;
/** A note may still land on a version superseded less than this long ago (U1). */
export const SUPERSEDED_GRACE_MS = 30 * 60_000;
/** A `watched` row is written at most this often per version per device (F6). */
export const WATCHED_WRITE_MS = 60_000;
/** The most spans one `/watched` call may carry, and the most merged spans kept per version per device. */
export const SPANS_MAX = 200;
export const SPANS_KEPT = 400;
export const NOTE_TEXT_MAX = 280;
export const DEVICE_MAX = 40;
/** A note's rows are at most one per this long; the words between are folded in memory and written when it is up. */
export const NOTE_WRITE_MS = 5_000;
/** Each device may write this many rows at once, and one more each DEVICE_REFILL_MS (900 an hour). */
export const DEVICE_BURST = 60;
export const DEVICE_REFILL_MS = 4_000;

export class ReviewFull extends Error { constructor() { super("the review log is full"); this.name = "ReviewFull"; } }
/** A device has spent its write budget for now: nothing was written. */
export class TooManyWrites extends Error { constructor() { super("this device is writing too often"); this.name = "TooManyWrites"; } }
/** A row held a string that is not well-formed Unicode: nothing was written. */
export class IllFormed extends Error { constructor() { super("a review row held ill-formed text"); this.name = "IllFormed"; } }

/** Whether every string in a value (keys included) is well-formed Unicode. */
function wellFormed(v: unknown): boolean {
  if (typeof v === "string") return v.isWellFormed();
  if (Array.isArray(v)) return v.every(wellFormed);
  if (v && typeof v === "object") return Object.entries(v).every(([k, x]) => k.isWellFormed() && wellFormed(x));
  return true;
}
const sameAt = (a: MadeNoteAt, b: MadeNoteAt): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The limits on how often the log is written; tests set small ones. */
export interface ReviewLimits { noteWriteMs?: number; deviceBurst?: number; deviceRefillMs?: number }

export type Span = [number, number];
interface NoteRec {
  n: number; role: MadeRole; v: number; at: MadeNoteAt; text: string; via: "voice" | "typed";
  device: string; node: string; client_id: string; made: string; state: "open" | "withdrawn"; hidden: number;
}
interface Watch {
  role: MadeRole; v: number; node: string; device: string;
  position_ms: number; spans: Span[]; at: string;
  /** When a row was last written for this key (ms since the epoch); 0: never. */
  written: number;
  end_at: string | null;
}
type Event =
  | ({ ev: "note"; piece: string; hidden: number } & Omit<NoteRec, "state" | "hidden">)
  | { ev: "withdraw"; piece: string; n: number; node: string; device: string; t: string }
  | { ev: "whole"; piece: string; n: number; node: string; device: string; t: string }
  | { ev: "watched"; piece: string; role: MadeRole; v: number; node: string; device: string; position_ms: number; spans: Span[]; served: Record<string, number[]>; end_at: string | null; t: string }
  | { ev: "seen"; piece: string; v: number; what: "thumb" | "desc_end"; node: string; device: string; t: string }
  | { ev: "later"; piece: string; ask: number; node: string; device: string; t: string };

/** Merge spans into sorted, disjoint ones; past `SPANS_KEPT`, the nearest neighbours are joined, never dropped. */
export function mergeSpans(spans: Span[]): Span[] {
  const s = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Span[] = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  while (out.length > SPANS_KEPT) {
    let k = 0, gap = Infinity;
    for (let i = 0; i + 1 < out.length; i++) { const g = out[i + 1]![0] - out[i]![1]; if (g < gap) { gap = g; k = i; } }
    out.splice(k, 2, [out[k]![0], out[k + 1]![1]]);
  }
  return out;
}
export const spanTotal = (spans: Span[]): number => spans.reduce((n, [a, b]) => n + (b - a), 0);

/** A device name fit to show: from the door's own identity of the caller, never from a request body. */
export function deviceName(node: string | null): string {
  if (!node) return "unknown device";
  const { text } = cleanText(node);
  const kept = text.replace(/[^A-Za-z0-9 ._'-]/g, "").trim();
  return kept ? Array.from(kept).slice(0, DEVICE_MAX).join("").trim() : "unknown device";
}

/** His words for a note: hidden characters removed and counted, one line, 1..280 characters; null when nothing is left. */
export function noteText(raw: string): { text: string; hidden: number } | null {
  // A lone surrogate survives JSON.parse and NFC alike; it is refused here, before anything is cleaned.
  if (!raw.isWellFormed()) return null;
  const { text, hidden } = cleanText(raw.replace(/\r/g, " "));
  if (!text || charLength(text) > NOTE_TEXT_MAX || !isMadeWords(text, NOTE_TEXT_MAX)) return null;
  return { text, hidden };
}

/** One rendition's segment table, as the served count needs it: each fragment's byte range and length in time. */
export interface SegTable { sha: string; segs: Array<[number, number, number]> }

export class ReviewLog {
  private notes = new Map<string, Map<number, NoteRec>>();
  private watch = new Map<string, Watch>();
  private seenBy = new Map<string, Set<"thumb" | "desc_end">>();
  private laters = new Map<string, { ask: number; t: string }>();
  /** piece|role|v|node → rendition sha → indexes of segments served whole to that device. */
  private served = new Map<string, Map<string, Set<number>>>();
  /** rendition sha → its segment table, learned when bytes were served. */
  private tables = new Map<string, SegTable>();
  private size: number;
  private fullSaid = false;
  /** piece|n → when that note last had a row written (ms since the epoch). */
  private noteWritten = new Map<string, number>();
  /** piece|n → its newest row, folded but not yet written, and the timer that writes it. */
  private pending = new Map<string, { e: Extract<Event, { ev: "note" }>; timer: ReturnType<typeof setTimeout> | null }>();
  /** node → its write budget: tokens left and when they were last counted. */
  private budget = new Map<string, { tokens: number; at: number }>();
  private readonly noteWriteMs: number;
  private readonly deviceBurst: number;
  private readonly deviceRefillMs: number;

  private constructor(private readonly path: string, private readonly now: () => number, private readonly cap: number, private readonly log: (line: string) => void, size: number, limits: ReviewLimits) {
    this.size = size;
    this.noteWriteMs = limits.noteWriteMs ?? NOTE_WRITE_MS;
    this.deviceBurst = limits.deviceBurst ?? DEVICE_BURST;
    this.deviceRefillMs = limits.deviceRefillMs ?? DEVICE_REFILL_MS;
  }

  /** Open (or start) the log. A link or a non-file where the log goes is refused: the door never writes through one. */
  static open(path: string, o: { now?: () => number; capBytes?: number; log?: (line: string) => void; limits?: ReviewLimits } = {}): ReviewLog {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new Error("made-review: something that is not a plain file is where the review log goes");
    if (!st) closeSync(openSync(path, "a", 0o600));
    repairTail(path);
    const size = lstatSync(path).size;
    const r = new ReviewLog(path, o.now ?? Date.now, o.capBytes ?? REVIEW_CAP_BYTES, o.log ?? (() => {}), size, o.limits ?? {});
    const { rows, bad } = readLines<Event>(path);
    for (const e of rows) { try { r.fold(e); } catch { /* a row this fold cannot read is skipped, as an unreadable line is */ } }
    if (bad) r.log(`made: ${bad} unreadable lines in the review log were skipped`);
    return r;
  }

  private iso(): string { return new Date(this.now()).toISOString(); }

  /** Spend `rows` rows from a device's budget, or TooManyWrites with nothing spent. The budget refills one row per deviceRefillMs. */
  private spend(node: string, rows = 1): void {
    const t = this.now();
    const b = this.budget.get(node) ?? { tokens: this.deviceBurst, at: t };
    const earned = Math.floor(Math.max(0, t - b.at) / this.deviceRefillMs);
    if (earned > 0) { b.tokens = Math.min(this.deviceBurst, b.tokens + earned); b.at = b.tokens === this.deviceBurst ? t : b.at + earned * this.deviceRefillMs; }
    if (b.tokens < rows) { this.budget.set(node, b); throw new TooManyWrites(); }
    b.tokens -= rows;
    this.budget.set(node, b);
  }

  private write(e: Event, spend = true): void {
    if (!wellFormed(e)) throw new IllFormed();
    const line = JSON.stringify(e) + "\n";
    const n = Buffer.byteLength(line);
    if (this.size + n > this.cap) {
      if (!this.fullSaid) { this.fullSaid = true; this.log("made: the review log is full; notes and positions are refused until it is cleared"); }
      throw new ReviewFull();
    }
    if (!existsSync(this.path) || !lstatSync(this.path).isFile()) throw new Error("made-review: the review log is gone or is not a plain file");
    if (spend) this.spend(e.node);
    appendFileSync(this.path, line, { mode: 0o600 });
    this.size += n;
    this.fold(e);
  }

  private fold(e: Event): void {
    switch (e.ev) {
      case "note": {
        const m = this.notes.get(e.piece) ?? new Map<number, NoteRec>();
        const had = m.get(e.n);
        m.set(e.n, { n: e.n, role: e.role, v: e.v, at: e.at, text: e.text, via: e.via, device: e.device, node: e.node, client_id: e.client_id, made: had?.made ?? e.made, state: "open", hidden: e.hidden });
        this.notes.set(e.piece, m);
        return;
      }
      case "withdraw": case "whole": {
        const x = this.notes.get(e.piece)?.get(e.n);
        if (!x) return;
        if (e.ev === "withdraw") x.state = "withdrawn"; else x.at = null;
        return;
      }
      case "watched": {
        const key = `${e.piece}|${e.role}|${e.v}|${e.node}`;
        const had = this.watch.get(key);
        this.watch.set(key, { role: e.role, v: e.v, node: e.node, device: e.device, position_ms: e.position_ms, spans: mergeSpans([...(had?.spans ?? []), ...e.spans]), at: e.t, written: Date.parse(e.t), end_at: e.end_at ?? had?.end_at ?? null });
        const srv = this.served.get(key) ?? new Map<string, Set<number>>();
        for (const [sha, idx] of Object.entries(e.served ?? {})) { const s = srv.get(sha) ?? new Set<number>(); for (const i of idx) s.add(i); srv.set(sha, s); }
        this.served.set(key, srv);
        return;
      }
      case "seen": {
        const key = `${e.piece}|${e.v}|${e.node}`;
        const s = this.seenBy.get(key) ?? new Set();
        s.add(e.what);
        this.seenBy.set(key, s);
        return;
      }
      case "later": this.laters.set(e.piece, { ask: e.ask, t: e.t }); return;
    }
  }

  // ── Notes ─────────────────────────────────────────────────────────────────────────────────────────────
  private nextN(piece: string): number { let n = 0; for (const k of this.notes.get(piece)?.keys() ?? []) n = Math.max(n, k); return n + 1; }

  /**
   * A note, new or upserted: the same client_id from the same device, while the note is open, updates it in place
   * (U5). Another device's client_id, or a closed note's, is refused. At most 30 notes on one version.
   */
  upsertNote(piece: string, x: { role: MadeRole; v: number; at: MadeNoteAt; text: string; hidden: number; via: "voice" | "typed"; client_id: string; node: string; device: string }):
    { ok: true; note: MadeNote; created: boolean } | { ok: false; code: "client_id_taken" | "note_closed" | "too_many_notes" } {
    const m = this.notes.get(piece);
    const prior = m ? [...m.values()].find((r) => r.client_id === x.client_id) : undefined;
    if (prior) {
      if (prior.node !== x.node) return { ok: false, code: "client_id_taken" };
      if (prior.state !== "open") return { ok: false, code: "note_closed" };
      if (prior.role !== x.role || prior.v !== x.v) return { ok: false, code: "client_id_taken" };
      // The same words in the same place: nothing to write.
      if (sameAt(prior.at, x.at) && prior.text === x.text && prior.via === x.via && prior.hidden === x.hidden && prior.device === x.device) return { ok: true, note: this.noteOf(piece, prior.n)!, created: false };
      const e = { ev: "note" as const, piece, n: prior.n, role: x.role, v: x.v, at: x.at, text: x.text, via: x.via, device: x.device, node: x.node, client_id: x.client_id, made: prior.made, hidden: x.hidden };
      if (!wellFormed(e)) throw new IllFormed();
      const key = `${piece}|${prior.n}`;
      const since = this.now() - (this.noteWritten.get(key) ?? 0);
      if (!this.pending.has(key) && since >= this.noteWriteMs) { this.writeNote(key, e); return { ok: true, note: this.noteOf(piece, prior.n)!, created: false }; }
      // Written under NOTE_WRITE_MS ago: the newest words are his at once, and their row waits for the time to be up.
      this.fold(e);
      const had = this.pending.get(key);
      this.pending.set(key, { e, timer: had?.timer ?? this.flushAfter(key, Math.max(0, this.noteWriteMs - since)) });
      return { ok: true, note: this.noteOf(piece, prior.n)!, created: false };
    }
    const onVersion = m ? [...m.values()].filter((r) => r.role === x.role && r.v === x.v).length : 0;
    if (onVersion >= NOTES_PER_VERSION) return { ok: false, code: "too_many_notes" };
    const n = this.nextN(piece);
    this.writeNote(`${piece}|${n}`, { ev: "note", piece, n, role: x.role, v: x.v, at: x.at, text: x.text, via: x.via, device: x.device, node: x.node, client_id: x.client_id, made: this.iso(), hidden: x.hidden });
    return { ok: true, note: this.noteOf(piece, n)!, created: true };
  }

  private writeNote(key: string, e: Extract<Event, { ev: "note" }>, spend = true): void {
    this.write(e, spend);
    this.noteWritten.set(key, this.now());
  }

  /** A timer that writes a note's waiting row; it never holds the process open. */
  private flushAfter(key: string, ms: number): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => this.flushNote(key), ms);
    (t as { unref?: () => void }).unref?.();
    return t;
  }

  /**
   * Write a note's waiting row now. From its timer it spends the device's budget, and a device over it waits for its
   * next row. `now` (before what closes the note, and when the door closes) writes it whatever the budget says: those
   * words were already taken. Never throws: a row that cannot be written stays in memory only, said in the log.
   */
  private flushNote(key: string, now = false): void {
    const p = this.pending.get(key);
    if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    this.pending.delete(key);
    try { this.writeNote(key, p.e, !now); }
    catch (err) {
      if (err instanceof TooManyWrites) { this.pending.set(key, { e: p.e, timer: this.flushAfter(key, this.deviceRefillMs) }); return; }
      this.log("made: a note's newest words could not be written");
    }
  }

  /** Write every waiting note row now (the door calls this when it closes). */
  flush(): void { for (const key of [...this.pending.keys()]) this.flushNote(key, true); }

  /** Withdraw an open note, or clear its moment (whole). Open notes only. */
  closeNote(piece: string, n: number, how: "withdraw" | "whole", node: string, device: string): { ok: true; note: MadeNote } | { ok: false; code: "no_such_note" | "note_closed" } {
    const x = this.notes.get(piece)?.get(n);
    if (!x) return { ok: false, code: "no_such_note" };
    if (x.state !== "open") return { ok: false, code: "note_closed" };
    // Every row this call writes is paid for first: the closing row, and the note's waiting row if there is one.
    // Over the budget nothing is written (429), so closing a note is no way around the write budget.
    const key = `${piece}|${n}`;
    this.spend(node, this.pending.has(key) ? 2 : 1);
    // The note's own newest words are written before what closes it, so the log reads in order.
    this.flushNote(key, true);
    this.write({ ev: how, piece, n, node, device, t: this.iso() }, false);
    return { ok: true, note: this.noteOf(piece, n)! };
  }

  noteOf(piece: string, n: number): MadeNote | null {
    const x = this.notes.get(piece)?.get(n);
    return x ? { n: x.n, role: x.role, v: x.v, at: x.at, text: x.text, via: x.via, device: x.device, made: x.made, state: x.state } : null;
  }
  /** Every note on a piece, oldest first, at most the view's 600 (the newest kept). */
  notesOf(piece: string): MadeNote[] {
    const all = [...(this.notes.get(piece)?.keys() ?? [])].sort((a, b) => a - b).slice(-600);
    return all.map((n) => this.noteOf(piece, n)!);
  }
  noteCount(piece: string, role: Role, v: number): number { return [...(this.notes.get(piece)?.values() ?? [])].filter((r) => r.role === role && r.v === v).length; }

  // ── Watching ──────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Where he is and what he played, folded in memory at once; a row is written only when this version on this
   * device has had none for a minute, or the end was just reached. Returns whether a row was written.
   */
  watched(piece: string, x: { role: MadeRole; v: number; node: string; device: string; position_ms: number; spans: Span[]; ended: boolean }): boolean {
    const key = `${piece}|${x.role}|${x.v}|${x.node}`;
    const had = this.watch.get(key);
    const t = this.iso(), nowMs = this.now();
    const endAt = had?.end_at ?? (x.ended ? t : null);
    const w: Watch = { role: x.role, v: x.v, node: x.node, device: x.device, position_ms: x.position_ms, spans: mergeSpans([...(had?.spans ?? []), ...x.spans]), at: t, written: had?.written ?? 0, end_at: endAt };
    this.watch.set(key, w);
    const firstEnd = x.ended && !had?.end_at;
    if (!firstEnd && w.written && nowMs - w.written < WATCHED_WRITE_MS) return false;
    const served: Record<string, number[]> = {};
    for (const [sha, s] of this.served.get(key) ?? []) served[sha] = [...s].sort((a, b) => a - b);
    // Over the device's budget: kept in memory, and written by a later call.
    try { this.write({ ev: "watched", piece, role: x.role, v: x.v, node: x.node, device: x.device, position_ms: x.position_ms, spans: w.spans, served, end_at: endAt, t }); }
    catch (err) { if (err instanceof TooManyWrites) return false; throw err; }
    w.written = nowMs;
    return true;
  }

  /** Where play opens (§ 5.7): the last place on any device in this version, or null. */
  position(piece: string, role: Role, v: number): { ms: number; device: string; at: string } | null {
    let best: Watch | null = null;
    for (const [k, w] of this.watch) if (k.startsWith(`${piece}|`) && w.role === role && w.v === v && (!best || w.at > best.at)) best = w;
    return best ? { ms: best.position_ms, device: best.device, at: best.at } : null;
  }

  /** A /media body streamed to its end: every fragment of `table` inside [start, end] is served to that device. */
  servedRange(piece: string, role: MadeRole, v: number, node: string, device: string, table: SegTable, start: number, end: number): void {
    this.tables.set(table.sha, table);
    const key = `${piece}|${role}|${v}|${node}`;
    const srv = this.served.get(key) ?? new Map<string, Set<number>>();
    const s = srv.get(table.sha) ?? new Set<number>();
    table.segs.forEach(([off, len], i) => { if (off >= start && off + len - 1 <= end) s.add(i); });
    srv.set(table.sha, s);
    this.served.set(key, srv);
    // Watching's own row carries these; a device that only fetched bytes and never sent /watched still counts.
    if (!this.watch.has(key)) this.watch.set(key, { role, v, node, device, position_ms: 0, spans: [], at: this.iso(), written: 0, end_at: null });
  }

  /** The time served whole to one device, across renditions, as one union of moments (F4). */
  private servedMs(key: string): { ms: number; end: boolean } {
    const spans: Span[] = [];
    let end = false;
    for (const [sha, idx] of this.served.get(key) ?? []) {
      const t = this.tables.get(sha);
      if (!t) continue;
      let at = 0;
      t.segs.forEach(([, , ms], i) => { if (idx.has(i)) spans.push([at, at + ms]); at += ms; });
      if (t.segs.length && idx.has(t.segs.length - 1)) end = true;
    }
    return { ms: spanTotal(mergeSpans(spans)), end };
  }

  /**
   * The view's `played` (the device that watched this version last: the smaller claim and serve are both shown,
   * the card uses the smaller) and `gate` (the last fragment was served to one of his devices).
   */
  playedOf(piece: string, role: Role, v: number): { played: { claimed_ms: number; served_ms: number; end_at: string | null; device: string } | null; end_served: boolean } {
    let best: [string, Watch] | null = null;
    let endServed = false;
    for (const [k, w] of this.watch) {
      if (!k.startsWith(`${piece}|`) || w.role !== role || w.v !== v) continue;
      if (this.servedMs(k).end) endServed = true;
      if (!best || w.at > best[1].at) best = [k, w];
    }
    if (!best) return { played: null, end_served: endServed };
    const [k, w] = best;
    const s = this.servedMs(k);
    return { played: { claimed_ms: Math.min(3_600_000, spanTotal(w.spans)), served_ms: Math.min(3_600_000, s.ms), end_at: w.end_at, device: w.device }, end_served: endServed };
  }

  // ── Seen and Later ────────────────────────────────────────────────────────────────────────────────────
  seen(piece: string, x: { v: number; what: "thumb" | "desc_end"; node: string; device: string }): void {
    if (this.seenBy.get(`${piece}|${x.v}|${x.node}`)?.has(x.what)) return;
    this.write({ ev: "seen", piece, v: x.v, what: x.what, node: x.node, device: x.device, t: this.iso() });
  }
  seenOf(piece: string, v: number, node: string): Array<"thumb" | "desc_end"> { return [...(this.seenBy.get(`${piece}|${v}|${node}`) ?? [])].sort(); }

  later(piece: string, ask: number, node: string, device: string): string {
    const had = this.laters.get(piece);
    if (had?.ask === ask) return had.t;
    const t = this.iso();
    this.write({ ev: "later", piece, ask, node, device, t });
    return t;
  }
  laterOf(piece: string): { ask: number; t: string } | null { return this.laters.get(piece) ?? null; }

  /** The bytes the log holds now (for its test). */
  bytes(): number { return this.size; }
}
