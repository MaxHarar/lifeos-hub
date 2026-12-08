/**
 * made-record.ts: the record of made things (MEDIA-DESIGN § 2, § 3.1, § 7.2; build step 1.2).
 *
 * `records/made.jsonl` is one append-only line per event, written by `hub-made` alone. Everything the
 * apps are shown about a piece (its stage, its versions, the ask that is open, what is playable) is those
 * events folded by `step`, a pure function: the same lines always fold to the same index, whether they are
 * folded one at a time as they are written or all at once from the file (the test "fold equals replay").
 * `records/index.json` is that fold written whole after each append. It is a convenience and is never
 * trusted: opening the record always replays the log, and a stale or edited index is rewritten.
 *
 * The strict reader (`parseEvent`) decodes every line against an allow-list: a closed set of event kinds,
 * each with its declared keys and nothing else, every string capped, no hidden character, no `../`
 * anywhere. A line that fails is dropped and counted, never repaired. The writer runs every new event
 * through the same reader and the same fold before it touches the file, so it cannot write a line the
 * record would later refuse.
 *
 * One writer: the writer takes a lock beside the log (door/lock.ts), opens the log with O_NOFOLLOW, and
 * refuses a log another user can read. A second writer, in this process or another, is refused.
 *
 * The model writes words only (§ 2.5). Nothing here names a file path or an address: bytes are named by
 * sha256 alone, and the door turns a live hash into a route with a compiled template.
 *
 * The door reads this record only through `hub-made`'s socket (§ 7.2, M8). `doorRequest` is that socket's
 * whole behaviour as a pure function, so the record is tested without a socket; the socket itself is
 * specified in a private integration note.
 */
import { closeSync, constants, existsSync, fstatSync, fsyncSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { repairTail, writeWhole, type TailRepair } from "./jsonl";
import { takeLock } from "./lock";
import { checkRoot, isHidden, isSha, isUlid, no, own, Refused, strict, type Segments, type Sha, type Ulid } from "./made-strict";

// The strict reader's checks live in made-strict.ts (dependency-free, for hub-probe's copy). Every made file
// keeps importing them from here.
export { charLength, checkRoot, fileFault, hasHidden, isHidden, isSha, isUlid, MADE_HIDDEN, myGid, myUid, own, Refused, SETGID_DIR, SHA_RE, strict, ULID_RE, type FileWant, type Segments, type Sha, type Ulid } from "./made-strict";

// ── Shared types (§ 3.1). Later steps import these; nothing redefines them. ──────────────────────────────
export const ROLES = ["script", "frames", "draft", "final", "thumb", "captions", "narration"] as const;
export type Role = (typeof ROLES)[number];
export const PRESENTERS = ["document", "images", "video"] as const;
export type Presenter = (typeof PRESENTERS)[number];
export const ASKS = ["read", "look", "watch", "fix", "space"] as const;
export type Ask = (typeof ASKS)[number];
export const VERBS = ["make_narration", "render_all_shots", "render_final", "post", "mark_ready"] as const;
export type Verb = (typeof VERBS)[number];
export const STAGES = ["writing", "checking_facts", "narrating", "waiting_mac", "rendering", "assembling", "sending", "checking", "ready", "revising", "decided", "uploading", "processing", "scheduled", "public", "failed", "held", "dropped"] as const;
export type Stage = (typeof STAGES)[number];
export const FAIL_CODES = ["render_failed", "check_failed", "mac_space", "bundle_refused", "lint_refused", "upload_failed", "processing_failed", "locked_private", "card_too_long", "hub_space"] as const;
export type FailCode = (typeof FAIL_CODES)[number];
export const MEDIA_KINDS = ["rendition", "poster", "frame", "thumb"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];
export const MIMES = ["video/mp4", "image/jpeg"] as const;
export type Mime = (typeof MIMES)[number];

/** The only way a byte is named. Never an address. */
export interface Media { sha256: Sha; kind: MediaKind; mime: Mime; bytes: number; w?: number; h?: number; ms?: number }

/** Which presenter draws a role (§ 2.2). Roles with none are never drawn on their own. */
export const PRESENTER_OF: Readonly<Record<Role, Presenter | null>> = { script: "document", frames: "images", draft: "video", final: "video", thumb: null, captions: null, narration: null };
/** The ask that a role's version is put to him as (§ 2.1). */
export const ASK_OF: Readonly<Partial<Record<Role, Ask>>> = { script: "read", frames: "look", draft: "watch", final: "watch" };
/** The decision verb for each asked role (§ 4.4, § 4.5). A final's is `post`, or `mark_ready` while no credential exists (L0, § 8.4). */
export const VERB_OF: Readonly<Record<"script" | "frames" | "draft", Verb>> = { script: "make_narration", frames: "render_all_shots", draft: "render_final" };

// ── Record-only types ───────────────────────────────────────────────────────────────────────────────────
/** Stages a `stage` event may set. The rest follow from asks (ready, failed, held), settles (revising, decided), `youtube` and `drop`. */
export const WORK_STAGES = ["writing", "checking_facts", "narrating", "waiting_mac", "rendering", "assembling", "sending", "checking"] as const;
export type WorkStage = (typeof WORK_STAGES)[number];
/** Why a piece waits for the Mac (§ 4.5 "Waiting reasons"). */
export const WAIT_REASONS = ["asleep", "battery", "space"] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];
export const UNITS = ["shot", "mb", "check"] as const;
export type Unit = (typeof UNITS)[number];
/** Stages during which a heartbeat's counts mean something. */
const PROGRESS_STAGES: readonly Stage[] = ["rendering", "assembling", "sending", "checking", "uploading"];
export const YT_STATES = ["uploading", "processing", "scheduled", "public"] as const;
export type YtState = (typeof YT_STATES)[number];
/** Where a revision starts again (§ 6.5); "package" is words and thumb only (U4). */
export const FROM_STAGES = ["script", "narration", "frames", "render", "mix", "package"] as const;
export type FromStage = (typeof FROM_STAGES)[number];
export const CHANGES = ["shot", "narration", "mix", "words", "thumb"] as const;
/** How an ask closed. The first five are written; `superseded` and `dropped` follow from a later ask or a drop. */
export const WRITTEN_CLOSINGS = ["sent_back", "decided", "post_approved", "retried", "resolved"] as const;
export type WrittenClosing = (typeof WRITTEN_CLOSINGS)[number];
export type AskClosing = WrittenClosing | "superseded" | "dropped";
/** Fix codes that can follow a post approval: the upload's own failures. */
const AFTER_POST_CODES: readonly FailCode[] = ["upload_failed", "processing_failed", "locked_private"];
/** What may still happen to a piece once posting is approved: the upload's own cards, YouTube's states, its progress, retention and cost. */
const AFTER_POST: readonly string[] = ["ask", "settle", "youtube", "progress", "purge", "cost"];

/** A presented byte of a version: Media plus what its kind needs. */
export interface Part extends Media {
  i?: number;            // frame number (1..60) or thumbnail number (1..3)
  label?: string;        // a frame's label, Sentinel's words, text(80)
  at_ms?: number;        // a frame's moment in the cut
  segments?: Segments;   // renditions: the init range, then each fragment's [offset, length, ms], from hub-probe
  codecs?: string;       // renditions, for the playlist's CODECS
  bandwidth?: number;    // renditions, bits per second, for BANDWIDTH
}
export interface TextPart { sha256: Sha; bytes: number; words?: number; cues?: number }
export interface AudioPart { sha256: Sha; bytes: number; ms: number }
export interface Change { from_ms: number; to_ms: number; what: (typeof CHANGES)[number]; shot?: number }
export interface Package { pkg: number; title: string; description: string; tags: string[]; thumb: Sha; at: string }
export interface Fact { n: number; claim: string; verdict: "supported" | "softened" | "cut"; host: string; year: string | null; quote: string; checkable: boolean; source?: string }

/** One version of one role of a piece, as the fold keeps it. */
export interface Version {
  role: Role; v: number; made_at: string;
  /** Package version of a final (U4): 0 until its first package, then 1, 2, … */
  pkg: number;
  media: Part[];
  text: TextPart | null;
  audio: AudioPart | null;
  /** A final's (and optionally a draft's) burned-in cue text: the text hash of one of the piece's captions versions. */
  cues: Sha | null;
  changed: Change[];
  facts: Fact[] | null;
  package: Package | null;
}
export interface AskRecord { id: number; ask: Ask; role: Role | null; v: number | null; verb: Verb | null; code: FailCode | null; opened: string; closing: AskClosing | null; settled_at: string | null; device: string | null }
export interface Answer { ask: number; note: number; text: string; from_stage: FromStage; at: string }
export interface Beat { at: string; done: number }
export interface Piece {
  piece: Ulid; title: string; series: string | null; template: boolean; made_at: string;
  stage: Stage; since: string;
  reason: WaitReason | null;
  code: FailCode | null;
  versions: Version[];
  asks: AskRecord[];
  open: number | null;
  progress: { done: number; total: number; unit: Unit; at: string } | null;
  /** The last three heartbeats at the same total, for the time-left rule (§ 4.2). */
  beats: Beat[];
  timeline: Array<{ stage: Stage; at: string }>;
  answers: Answer[];
  posted: { v: number; pkg: number; approval: number; publish_at: string; at: string } | null;
  youtube: { state: YtState; video_id: string | null; at: string } | null;
  purged: Sha[];
  purged_at: string | null;
  dropped_at: string | null;
  cost: { usd_api: number; mac_min: number };
  /** Finals of this piece he sent back, for the ask plan. */
  finals_back: number;
}
/** Per series: what the ask plan (§ 2.4) needs. */
export interface SeriesState { pieces: number; passed: number; finals_back_row: number; draft_back: boolean }
export interface Index {
  format: 1;
  /** Lines read, refused lines included; the next event's `n` is lines + 1. */
  lines: number;
  refused: number;
  last_at: string | null;
  next_ask: number;
  pieces: Record<Ulid, Piece>;
  series: Record<string, SeriesState>;
}

type Base = { n: number; at: string; piece: Ulid };
export type Event =
  | (Base & { ev: "piece"; title: string; series: string | null; template: boolean; hidden?: number })
  | (Base & { ev: "stage"; stage: WorkStage; reason?: WaitReason })
  | (Base & { ev: "progress"; done: number; total: number; unit: Unit })
  | (Base & { ev: "version"; role: Role; v: number; media?: Part[]; text?: TextPart; audio?: AudioPart; cues?: Sha; changed?: Change[]; hidden?: number })
  | (Base & { ev: "facts"; v: number; facts: Fact[]; hidden?: number })
  | (Base & { ev: "package"; v: number; pkg: number; title: string; description: string; tags: string[]; thumb: Sha; hidden?: number })
  | (Base & { ev: "ask"; id: number; ask: Ask; role?: Role; v?: number; verb: Verb | null; code?: FailCode })
  | (Base & { ev: "settle"; id: number; closing: WrittenClosing; device: string; approval?: number; pkg?: number; publish_at?: string })
  | (Base & { ev: "revise"; id: number; from_stage: FromStage; answers: Array<{ note: number; text: string }>; hidden?: number })
  | (Base & { ev: "youtube"; state: YtState; video_id?: string })
  | (Base & { ev: "purge"; shas: Sha[] })
  | (Base & { ev: "drop"; device: string })
  | (Base & { ev: "cost"; usd_api: number; mac_min: number });
export type EventKind = Event["ev"];
export const EVENT_KINDS = ["piece", "stage", "progress", "version", "facts", "package", "ask", "settle", "revise", "youtube", "purge", "drop", "cost"] as const satisfies readonly EventKind[];
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An event as a caller hands it to the writer: the writer stamps `n` and `at`. */
export type NewEvent = DistributiveOmit<Event, "n" | "at">;

// ── Grammar and caps ────────────────────────────────────────────────────────────────────────────────────
export const SERIES_RE = /^[a-z0-9-]{1,40}$/;
export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CODECS_RE = /^[a-z0-9]{4}(?:\.[0-9A-Za-z]{1,8})*(?:,[a-z0-9]{4}(?:\.[0-9A-Za-z]{1,8})*){0,3}$/;
/** A line longer than this is refused whole: the longest real line is a final's version with two segment tables. */
export const LINE_MAX = 1 << 20;
export const CAP = { title: 80, label: 80, pkgTitle: 100, description: 3000, tag: 30, tags: 15, claim: 280, quote: 280, answer: 140, device: 40, url: 2048, frames: 60, facts: 60, segments: 3600, changed: 200, answers: 60, purge: 500, timeline: 200 } as const;
const BYTES_MAX = 2_000_000_000, JPEG_MAX = 5_000_000, MS_MAX = 3_600_000;

// ── Text ────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Words from Sentinel or from a page, made fit to keep: hidden characters removed and counted (THESIS § 5.2),
 * and on a one-line field newlines and tabs become spaces. It never shortens: an over-long text is refused
 * by the reader, so the caller has to choose what to cut.
 */
export function cleanText(s: string, multiline = false): { text: string; hidden: number } {
  let hidden = 0;
  const kept = Array.from(s.normalize("NFC")).filter((ch) => { if (isHidden(ch.codePointAt(0)!)) { hidden++; return false; } return true; }).join("");
  const text = multiline ? kept.replace(/\t/g, " ").trim() : kept.replace(/[\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  return { text, hidden };
}

// ── The strict reader ───────────────────────────────────────────────────────────────────────────────────
const { keys, obj, arr, int, oneOf, bool, sha, ulid, iso, text } = strict;

/** Every string anywhere in a value, keys too, must be well formed and hold no `../` (the record never names a path). */
export function walkStrings(v: unknown, depth = 0): void {
  if (depth > 8) no("nested too deep");
  const check = (s: string) => {
    if (!s.isWellFormed()) no("text is not well-formed Unicode");
    if (s.includes("../") || s.includes("..\\")) no("text holds ../");
  };
  if (typeof v === "string") check(v);
  else if (Array.isArray(v)) for (const x of v) walkStrings(x, depth + 1);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { check(k); walkStrings(x, depth + 1); }
}


function media(v: unknown, what: string): Part {
  const o = obj(v, what);
  const kind = oneOf(o.kind, MEDIA_KINDS, `${what}.kind`);
  const extra: Record<MediaKind, string[]> = { rendition: ["ms", "segments", "codecs", "bandwidth"], poster: [], frame: ["i", "label", "at_ms"], thumb: ["i"] };
  keys(o, ["sha256", "kind", "mime", "bytes", "w", "h", ...extra[kind]]);
  const mime = oneOf(o.mime, MIMES, `${what}.mime`);
  if ((kind === "rendition") !== (mime === "video/mp4")) no(`${what}: a ${kind} cannot be ${mime}`);
  const p: Part = { sha256: sha(o.sha256, `${what}.sha256`), kind, mime, bytes: int(o.bytes, 1, mime === "image/jpeg" ? JPEG_MAX : BYTES_MAX, `${what}.bytes`), w: int(o.w, 1, 1920, `${what}.w`), h: int(o.h, 1, 1080, `${what}.h`) };
  if (kind === "rendition") {
    p.ms = int(o.ms, 1, MS_MAX, `${what}.ms`);
    if (typeof o.codecs !== "string" || o.codecs.length > 64 || !CODECS_RE.test(o.codecs)) no(`${what}.codecs is not a codec list`);
    p.codecs = o.codecs as string;
    p.bandwidth = int(o.bandwidth, 1, 100_000_000, `${what}.bandwidth`);
    p.segments = segments(o.segments, p.bytes, p.ms, `${what}.segments`);
  } else if (kind === "frame") {
    p.i = int(o.i, 1, CAP.frames, `${what}.i`);
    p.label = text(o.label, CAP.label, `${what}.label`);
    p.at_ms = int(o.at_ms, 0, MS_MAX, `${what}.at_ms`);
  } else if (kind === "thumb") p.i = int(o.i, 1, 3, `${what}.i`);
  return p;
}

/** The init range, then each fragment's byte range and length in time, in order, inside the file, with no gap or overlap in time. */
function segments(v: unknown, bytes: number, ms: number, what: string): Segments {
  const o = obj(v, what);
  keys(o, ["init", "segs"]);
  const pair = arr(o.init, `${what}.init`, 2, 2);
  const init: [number, number] = [int(pair[0], 0, bytes - 1, `${what}.init offset`), int(pair[1], 1, bytes, `${what}.init length`)];
  let end = init[0] + init[1];
  if (end > bytes) no(`${what}.init runs past the file`);
  let total = 0;
  const segs = arr(o.segs, `${what}.segs`, CAP.segments, 1).map((s, k): [number, number, number] => {
    const t = arr(s, `${what}.segs[${k}]`, 3, 3);
    const off = int(t[0], 0, bytes - 1, `${what}.segs[${k}] offset`), len = int(t[1], 1, bytes, `${what}.segs[${k}] length`), dur = int(t[2], 1, 60_000, `${what}.segs[${k}] ms`);
    if (off < end) no(`${what}.segs[${k}] overlaps what comes before it`);
    if (off + len > bytes) no(`${what}.segs[${k}] runs past the file`);
    end = off + len; total += dur;
    return [off, len, dur];
  });
  // One closed GOP of slack (§ 5.1: 2-second GOPs): the table must account for the whole film.
  if (Math.abs(total - ms) > 2000) no(`${what} lasts ${total} ms, the rendition ${ms} ms`);
  return { init, segs };
}

function textPart(v: unknown, what: string, count: "words" | "cues"): TextPart {
  const o = obj(v, what);
  keys(o, ["sha256", "bytes", count]);
  return { sha256: sha(o.sha256, `${what}.sha256`), bytes: int(o.bytes, 1, 16_000_000, `${what}.bytes`), [count]: int(o[count], 1, 1_000_000, `${what}.${count}`) };
}

function fact(v: unknown, what: string): Fact {
  const o = obj(v, what);
  keys(o, ["n", "claim", "verdict", "host", "year", "quote", "checkable"], ["source"]);
  if (typeof o.host !== "string" || !HOST_RE.test(o.host)) no(`${what}.host is not a host name`);
  if (o.year !== null && (typeof o.year !== "string" || !/^\d{4}$/.test(o.year))) no(`${what}.year is not a year`);
  const f: Fact = { n: int(o.n, 1, CAP.facts, `${what}.n`), claim: text(o.claim, CAP.claim, `${what}.claim`), verdict: oneOf(o.verdict, ["supported", "softened", "cut"] as const, `${what}.verdict`), host: o.host as string, year: o.year as string | null, quote: text(o.quote, CAP.quote, `${what}.quote`), checkable: bool(o.checkable, `${what}.checkable`) };
  if (o.source !== undefined) {
    // The address the fact check fetched and found the quote in (§ 6.1, D3): https, no userinfo, in its normal form, on the fact's host.
    const s = typeof o.source === "string" && o.source.length <= CAP.url ? o.source : no(`${what}.source is not an address`);
    let u: URL;
    try { u = new URL(s); } catch { return no(`${what}.source is not an address`); }
    if (u.protocol !== "https:" || u.username || u.password || u.href !== s || u.hostname !== f.host) no(`${what}.source must be the plain https address on ${f.host}`);
    f.source = s;
  }
  return f;
}

/**
 * One line of the log, decoded against its kind's declared keys, or Refused. This is the only way a line
 * becomes an event, for the replay and for the writer alike.
 */
export function parseEvent(line: string): Event {
  if (line.length > LINE_MAX) no("line too long");
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return no("not JSON"); }
  const o = obj(raw, "event");
  walkStrings(o);
  const ev = oneOf(o.ev, EVENT_KINDS, "ev");
  const base = { n: int(o.n, 1, Number.MAX_SAFE_INTEGER, "n"), at: iso(o.at, "at"), piece: ulid(o.piece, "piece") };
  const hidden = () => (o.hidden === undefined ? {} : { hidden: int(o.hidden, 1, 100_000, "hidden") });
  const B = ["ev", "n", "at", "piece"];
  switch (ev) {
    case "piece": {
      keys(o, [...B, "title", "series", "template"], ["hidden"]);
      if (o.series !== null && (typeof o.series !== "string" || !SERIES_RE.test(o.series))) no("series is not a slug");
      return { ev, ...base, title: text(o.title, CAP.title, "title"), series: o.series as string | null, template: bool(o.template, "template"), ...hidden() };
    }
    case "stage": {
      keys(o, [...B, "stage"], ["reason"]);
      const stage = oneOf(o.stage, WORK_STAGES, "stage");
      if ((o.reason !== undefined) !== (stage === "waiting_mac")) no("a reason goes with waiting_mac, and only with it");
      return { ev, ...base, stage, ...(o.reason !== undefined ? { reason: oneOf(o.reason, WAIT_REASONS, "reason") } : {}) };
    }
    case "progress": {
      keys(o, [...B, "done", "total", "unit"]);
      const total = int(o.total, 1, 1_000_000, "total");
      return { ev, ...base, done: int(o.done, 0, total, "done"), total, unit: oneOf(o.unit, UNITS, "unit") };
    }
    case "version": {
      keys(o, [...B, "role", "v"], ["media", "text", "audio", "cues", "changed", "hidden"]);
      const out: Extract<Event, { ev: "version" }> = { ev, ...base, role: oneOf(o.role, ROLES, "role"), v: int(o.v, 1, 99, "v"), ...hidden() };
      if (o.media !== undefined) out.media = arr(o.media, "media", CAP.frames + 4, 1).map((m, k) => media(m, `media[${k}]`));
      if (o.text !== undefined) out.text = textPart(o.text, "text", out.role === "captions" ? "cues" : "words");
      if (o.audio !== undefined) { const a = obj(o.audio, "audio"); keys(a, ["sha256", "bytes", "ms"]); out.audio = { sha256: sha(a.sha256, "audio.sha256"), bytes: int(a.bytes, 1, BYTES_MAX, "audio.bytes"), ms: int(a.ms, 1, MS_MAX, "audio.ms") }; }
      if (o.cues !== undefined) out.cues = sha(o.cues, "cues");
      if (o.changed !== undefined) out.changed = arr(o.changed, "changed", CAP.changed).map((c, k) => {
        const x = obj(c, `changed[${k}]`);
        keys(x, ["from_ms", "to_ms", "what"], ["shot"]);
        const ch: Change = { from_ms: int(x.from_ms, 0, MS_MAX, `changed[${k}].from_ms`), to_ms: int(x.to_ms, 0, MS_MAX, `changed[${k}].to_ms`), what: oneOf(x.what, CHANGES, `changed[${k}].what`) };
        if (ch.to_ms < ch.from_ms) no(`changed[${k}] ends before it starts`);
        if (x.shot !== undefined) ch.shot = int(x.shot, 1, 999, `changed[${k}].shot`);
        return ch;
      });
      return out;
    }
    case "facts": {
      keys(o, [...B, "v", "facts"], ["hidden"]);
      return { ev, ...base, v: int(o.v, 1, 99, "v"), facts: arr(o.facts, "facts", CAP.facts).map((f, k) => fact(f, `facts[${k}]`)), ...hidden() };
    }
    case "package": {
      keys(o, [...B, "v", "pkg", "title", "description", "tags", "thumb"], ["hidden"]);
      return { ev, ...base, v: int(o.v, 1, 99, "v"), pkg: int(o.pkg, 1, 99, "pkg"), title: text(o.title, CAP.pkgTitle, "title"), description: text(o.description, CAP.description, "description", true), tags: arr(o.tags, "tags", CAP.tags).map((t, k) => text(t, CAP.tag, `tags[${k}]`)), thumb: sha(o.thumb, "thumb"), ...hidden() };
    }
    case "ask": {
      keys(o, [...B, "id", "ask", "verb"], ["role", "v", "code"]);
      const out: Extract<Event, { ev: "ask" }> = { ev, ...base, id: int(o.id, 1, 1_000_000_000, "id"), ask: oneOf(o.ask, ASKS, "ask"), verb: o.verb === null ? null : oneOf(o.verb, VERBS, "verb") };
      if ((o.role === undefined) !== (o.v === undefined)) no("role and v go together");
      if (o.role !== undefined) { out.role = oneOf(o.role, ROLES, "role"); out.v = int(o.v, 1, 99, "v"); }
      if (o.code !== undefined) out.code = oneOf(o.code, FAIL_CODES, "code");
      return out;
    }
    case "settle": {
      const closing = oneOf(o.closing, WRITTEN_CLOSINGS, "closing");
      const post = closing === "post_approved";
      keys(o, [...B, "id", "closing", "device", ...(post ? ["approval", "pkg", "publish_at"] : [])]);
      return { ev, ...base, id: int(o.id, 1, 1_000_000_000, "id"), closing, device: text(o.device, CAP.device, "device"), ...(post ? { approval: int(o.approval, 1, 1_000_000_000, "approval"), pkg: int(o.pkg, 1, 99, "pkg"), publish_at: iso(o.publish_at, "publish_at") } : {}) };
    }
    case "revise": {
      keys(o, [...B, "id", "from_stage", "answers"], ["hidden"]);
      const answers = arr(o.answers, "answers", CAP.answers).map((a, k) => { const x = obj(a, `answers[${k}]`); keys(x, ["note", "text"]); return { note: int(x.note, 1, 1_000_000, `answers[${k}].note`), text: text(x.text, CAP.answer, `answers[${k}].text`) }; });
      if (new Set(answers.map((a) => a.note)).size !== answers.length) no("a note is answered twice");
      return { ev, ...base, id: int(o.id, 1, 1_000_000_000, "id"), from_stage: oneOf(o.from_stage, FROM_STAGES, "from_stage"), answers, ...hidden() };
    }
    case "youtube": {
      keys(o, [...B, "state"], ["video_id"]);
      const state = oneOf(o.state, YT_STATES, "state");
      if ((o.video_id === undefined) !== (state === "uploading")) no("a video id comes with every state after uploading");
      if (o.video_id !== undefined && (typeof o.video_id !== "string" || !VIDEO_ID_RE.test(o.video_id))) no("video_id is not a YouTube id");
      return { ev, ...base, state, ...(o.video_id !== undefined ? { video_id: o.video_id as string } : {}) };
    }
    case "purge": {
      keys(o, [...B, "shas"]);
      const shas = arr(o.shas, "shas", CAP.purge, 1).map((s, k) => sha(s, `shas[${k}]`));
      if (new Set(shas).size !== shas.length) no("a hash is purged twice in one event");
      return { ev, ...base, shas };
    }
    case "drop":
      keys(o, [...B, "device"]);
      return { ev, ...base, device: text(o.device, CAP.device, "device") };
    case "cost": {
      keys(o, [...B, "usd_api", "mac_min"]);
      const usd = typeof o.usd_api === "number" && Number.isFinite(o.usd_api) && o.usd_api >= 0 && o.usd_api <= 1000 && Math.round(o.usd_api * 100) / 100 === o.usd_api ? o.usd_api : no("usd_api must be dollars and cents from 0 to 1000");
      return { ev, ...base, usd_api: usd, mac_min: int(o.mac_min, 0, 100_000, "mac_min") };
    }
  }
}

// ── The fold ────────────────────────────────────────────────────────────────────────────────────────────
export const emptyIndex = (): Index => ({ format: 1, lines: 0, refused: 0, last_at: null, next_ask: 1, pieces: {}, series: {} });

const latest = (p: Piece, role: Role): Version | undefined => { let out: Version | undefined; for (const x of p.versions) if (x.role === role && (!out || x.v > out.v)) out = x; return out; };
const versionOf = (p: Piece, role: Role, v: number) => p.versions.find((x) => x.role === role && x.v === v);
/** Every hash a version holds: its media, its text and its audio. */
export const shasOf = (x: Version): Sha[] => [...x.media.map((m) => m.sha256), ...(x.text ? [x.text.sha256] : []), ...(x.audio ? [x.audio.sha256] : [])];
const openAsk = (p: Piece): AskRecord | undefined => (p.open === null ? undefined : p.asks.find((a) => a.id === p.open));

/** The roles each version must and may carry (§ 2.2, § 5.1). */
function checkVersion(p: Piece, e: Extract<Event, { ev: "version" }>): void {
  const m = e.media ?? [];
  const kinds = m.map((x) => x.kind);
  const none = (what: string, v: unknown) => { if (v !== undefined) no(`a ${e.role} version carries no ${what}`); };
  if (new Set(m.map((x) => x.sha256)).size !== m.length) no("a hash appears twice in one version");
  switch (e.role) {
    case "script": if (!e.text) no("a script version needs its text"); none("media", e.media); none("audio", e.audio); none("cues", e.cues); none("changed", e.changed); break;
    case "captions": if (!e.text) no("a captions version needs its cue text"); none("media", e.media); none("audio", e.audio); none("cues", e.cues); none("changed", e.changed); break;
    case "narration": if (!e.audio) no("a narration version needs its audio"); none("media", e.media); none("text", e.text); none("cues", e.cues); none("changed", e.changed); break;
    case "thumb": no("thumbnails ride inside a final version, never alone"); break;
    case "frames": {
      none("text", e.text); none("audio", e.audio); none("cues", e.cues); none("changed", e.changed);
      if (!m.length || kinds.some((k) => k !== "frame")) no("a frames version holds frames only");
      if (new Set(m.map((x) => x.i)).size !== m.length) no("two frames share a number");
      break;
    }
    case "draft": case "final": {
      none("text", e.text); none("audio", e.audio);
      const want = e.role === "draft" ? ["rendition", "poster"] : ["rendition", "rendition", "poster"];
      if (kinds.slice(0, want.length).join() !== want.join() || kinds.slice(want.length).some((k) => k !== "thumb" || e.role === "draft")) no(`a ${e.role} version is ${e.role === "draft" ? "one rendition and a poster" : "the full rendition, the 540p rendition, a poster and its thumbnails"}`);
      const full = m[0]!;
      if (e.role === "draft" && full.h! > 720) no("a draft is at most 720p");
      if (e.role === "final") {
        // The 540p rendition is the hub's, made from the master (F9): shorter by no more than a GOP, and smaller.
        const low = m[1]!;
        if (low.h! > 540 || low.h! >= full.h!) no("the second rendition of a final is the 540p one");
        if (Math.abs(low.ms! - full.ms!) > 2000) no("the 540p rendition is not as long as the master");
        const thumbs = m.filter((x) => x.kind === "thumb");
        if (thumbs.length < 1 || thumbs.length > 3 || new Set(thumbs.map((x) => x.i)).size !== thumbs.length) no("a final carries one to three numbered thumbnails");
        if (!e.cues) no("a final names the cue text burned into it");
      }
      if (e.cues) {
        const cueText = p.versions.some((x) => x.role === "captions" && x.text?.sha256 === e.cues);
        if (!cueText) no("the cue text named is not one of this piece's captions");
      }
      for (const c of e.changed ?? []) if (c.to_ms > full.ms!) no("a changed range runs past the end of the cut");
      break;
    }
  }
}

/** Two finals in a row sent back bring the draft ask back for the series until a final passes with no send-back (§ 2.4). */
function seriesAfter(s: SeriesState | undefined, p: Piece, what: "piece" | "final_back" | "final_pass"): SeriesState {
  const x: SeriesState = s ? { ...s } : { pieces: 0, passed: 0, finals_back_row: 0, draft_back: false };
  if (what === "piece") x.pieces++;
  if (what === "final_back") { x.finals_back_row++; if (x.finals_back_row >= 2) x.draft_back = true; }
  if (what === "final_pass") { x.passed++; x.finals_back_row = 0; if (p.finals_back === 0) x.draft_back = false; }
  return x;
}

function setStage(p: Piece, stage: Stage, at: string): void {
  if (p.stage !== stage) {
    p.stage = stage; p.since = at;
    p.timeline = [...p.timeline, { stage, at }].slice(-CAP.timeline);
    p.progress = null; p.beats = [];
  }
  if (stage !== "waiting_mac") p.reason = null;
  if (stage !== "failed" && stage !== "held") p.code = null;
}

/**
 * The fold: the index after one more event, or Refused. Pure: it reads only its two arguments, never
 * changes either, and returns a new index that shares every piece it did not touch.
 */
export function step(ix: Index, e: Event): Index {
  if (e.n !== ix.lines + 1) no(`line ${e.n} arrived where line ${ix.lines + 1} was due`);
  if (ix.last_at !== null && e.at < ix.last_at) no("time went backwards");
  const next: Index = { ...ix, lines: ix.lines + 1, last_at: e.at };
  const had = own(ix.pieces, e.piece);
  if (e.ev === "piece") {
    if (had) no("that piece already exists");
    const p: Piece = { piece: e.piece, title: e.title, series: e.series, template: e.template, made_at: e.at, stage: "writing", since: e.at, reason: null, code: null, versions: [], asks: [], open: null, progress: null, beats: [], timeline: [{ stage: "writing", at: e.at }], answers: [], posted: null, youtube: null, purged: [], purged_at: null, dropped_at: null, cost: { usd_api: 0, mac_min: 0 }, finals_back: 0 };
    next.pieces = { ...ix.pieces, [e.piece]: p };
    if (e.series !== null) next.series = { ...ix.series, [e.series]: seriesAfter(own(ix.series, e.series), p, "piece") };
    return next;
  }
  if (!had) return no("no such piece");
  // A copy of the one piece this event touches; arrays inside it are replaced, never pushed into.
  const p: Piece = { ...had, cost: { ...had.cost } };
  const dropped = had.dropped_at !== null, posted = had.posted !== null;
  if (dropped && e.ev !== "purge") no("the piece was dropped");
  if (posted && !AFTER_POST.includes(e.ev)) no("the piece was approved for posting; it is text now");
  const touch = () => { next.pieces = { ...ix.pieces, [e.piece]: p }; return next; };

  switch (e.ev) {
    case "stage": {
      // While an ask is open the piece waits on him; it is answered or settled before the work moves on.
      if (openAsk(had)) no("an ask is open");
      setStage(p, e.stage, e.at);
      p.reason = e.reason ?? null;
      return touch();
    }
    case "progress": {
      if (!PROGRESS_STAGES.includes(had.stage)) no(`no progress is counted while ${had.stage}`);
      const prev = had.progress;
      const same = prev && prev.total === e.total && prev.unit === e.unit;
      if (same && e.done < prev.done) no("progress went backwards");
      p.progress = { done: e.done, total: e.total, unit: e.unit, at: e.at };
      p.beats = [...(same ? had.beats : []), { at: e.at, done: e.done }].slice(-3);
      return touch();
    }
    case "version": {
      const last = latest(had, e.role);
      if (e.v !== (last?.v ?? 0) + 1) no(`${e.role} v${e.v} is not the next version`);
      checkVersion(had, e);
      p.versions = [...had.versions, { role: e.role, v: e.v, made_at: e.at, pkg: 0, media: e.media ?? [], text: e.text ?? null, audio: e.audio ?? null, cues: e.cues ?? null, changed: e.changed ?? [], facts: null, package: null }];
      return touch();
    }
    case "facts": {
      const x = versionOf(had, "script", e.v) ?? no("no such script version");
      if (x.facts !== null) no("that script's facts are already recorded");
      for (let k = 0; k < e.facts.length; k++) if (e.facts[k]!.n !== k + 1) no("facts are numbered 1, 2, 3, … in order");
      p.versions = had.versions.map((y) => (y === x ? { ...y, facts: e.facts } : y));
      return touch();
    }
    case "package": {
      const x = versionOf(had, "final", e.v) ?? no("no such final version");
      if (e.pkg !== x.pkg + 1) no(`package ${e.pkg} is not the next package of final v${e.v}`);
      const a = openAsk(had);
      if (a && a.role === "final" && a.v === e.v) no("an ask is open on that final; its package cannot change under it");
      if (!x.media.some((m) => m.kind === "thumb" && m.sha256 === e.thumb)) no("the thumbnail is not one of that final's");
      p.versions = had.versions.map((y) => (y === x ? { ...y, pkg: e.pkg, package: { pkg: e.pkg, title: e.title, description: e.description, tags: e.tags, thumb: e.thumb, at: e.at } } : y));
      return touch();
    }
    case "ask": {
      if (e.id !== ix.next_ask) no(`ask ${e.id} is not the next ask id`);
      if (e.ask === "fix" || e.ask === "space") {
        if (e.verb !== null) no("a fix or space ask has no verb");
        if (!e.code) no("a fix or space ask names its code");
        if ((e.ask === "space") !== (e.code === "hub_space")) no("hub_space is the space ask's code, and only its");
        if (e.ask === "space" && e.role) no("a space ask names no version");
        if (posted && !AFTER_POST_CODES.includes(e.code!)) no("after the post approval only the upload's own failures open a card");
        if (!posted && AFTER_POST_CODES.includes(e.code!)) no("an upload failure comes after a post approval");
        if (e.role && !versionOf(had, e.role, e.v!)) no("no such version");
      } else {
        if (posted) no("the piece was approved for posting; nothing is asked of it again");
        if (e.code) no("only a fix or space ask carries a code");
        if (!e.role || ASK_OF[e.role] !== e.ask) no(`a ${e.ask} ask is not about ${e.role ?? "nothing"}`);
        const x = versionOf(had, e.role, e.v!) ?? no("no such version");
        if (latest(had, e.role) !== x) no("only the newest version of a role is asked about");
        if (shasOf(x).some((s) => had.purged.includes(s))) no("that version's bytes have left the hub");
        const want: readonly (Verb | null)[] = e.role === "final" ? ["post", "mark_ready"] : [VERB_OF[e.role as "script" | "frames" | "draft"]];
        if (!want.includes(e.verb)) no(`the verb for ${e.role} is ${want.join(" or ")}`);
        if (e.role === "final" && x.pkg < 1) no("a final is asked about only with its package");
        if (e.role === "script" && x.facts === null) no("a script is asked about only after its fact check");
      }
      const before = openAsk(had);
      p.asks = had.asks.map((a) => (a === before ? { ...a, closing: "superseded" as const, settled_at: e.at, device: null } : a));
      p.asks = [...p.asks, { id: e.id, ask: e.ask, role: e.role ?? null, v: e.v ?? null, verb: e.verb, code: e.code ?? null, opened: e.at, closing: null, settled_at: null, device: null }];
      p.open = e.id;
      setStage(p, e.ask === "fix" ? "failed" : e.ask === "space" ? "held" : "ready", e.at);
      p.code = e.code ?? null;
      next.next_ask = ix.next_ask + 1;
      return touch();
    }
    case "settle": {
      const a = openAsk(had);
      if (!a || a.id !== e.id) no("that ask is not open");
      const taste = a!.ask === "read" || a!.ask === "look" || a!.ask === "watch";
      let series: "final_back" | "final_pass" | null = null;
      switch (e.closing) {
        case "sent_back":
          if (!taste) no("only a read, look or watch ask is sent back");
          setStage(p, "revising", e.at);
          if (a!.role === "final") { p.finals_back = had.finals_back + 1; series = "final_back"; }
          break;
        case "decided":
          if (!taste) no("only a read, look or watch ask is decided");
          if (a!.verb === "post") no("a final with posting is decided only by its post approval");
          setStage(p, "decided", e.at);
          if (a!.role === "final") series = "final_pass";
          break;
        case "post_approved": {
          const repost = a!.ask === "fix" && a!.code === "upload_failed";
          if (!(a!.verb === "post" || repost)) no("only a final with posting, or its failed upload, is approved for posting");
          const v = repost ? had.posted!.v : a!.v!;
          const x = versionOf(had, "final", v)!;
          if (e.pkg !== x.pkg) no("the approval names another package than the one shown");
          if (e.publish_at! <= e.at) no("the publish time has passed");
          p.posted = { v, pkg: e.pkg!, approval: e.approval!, publish_at: e.publish_at!, at: e.at };
          p.youtube = null;
          setStage(p, "decided", e.at);
          if (!repost) series = "final_pass";
          break;
        }
        case "retried":
          if (a!.ask !== "fix" || a!.code === "upload_failed" || a!.code === "locked_private") no("only a fix ask that a retry can fix is retried");
          break;
        case "resolved":
          if (taste) no("a read, look or watch ask is answered, not resolved");
          break;
      }
      p.asks = had.asks.map((x) => (x === a ? { ...x, closing: e.closing, settled_at: e.at, device: e.device } : x));
      p.open = null;
      if (series && had.series !== null) next.series = { ...ix.series, [had.series]: seriesAfter(own(ix.series, had.series), p, series) };
      return touch();
    }
    case "revise": {
      const a = had.asks.find((x) => x.id === e.id);
      if (!a || a.closing !== "sent_back") no("that ask was not sent back");
      if (had.answers.some((x) => x.ask === e.id)) no("that send-back was already revised");
      if (e.from_stage === "package" && a!.role !== "final") no("a package revision answers a final");
      p.answers = [...had.answers, ...e.answers.map((x) => ({ ask: e.id, note: x.note, text: x.text, from_stage: e.from_stage, at: e.at }))];
      return touch();
    }
    case "youtube": {
      if (!posted) no("nothing was approved for posting");
      const rank = YT_STATES.indexOf(e.state), was = had.youtube ? YT_STATES.indexOf(had.youtube.state) : -1;
      if (rank <= was) no(`YouTube cannot go from ${had.youtube!.state} to ${e.state}`);
      if (had.youtube?.video_id && e.video_id !== had.youtube.video_id) no("the video id changed");
      p.youtube = { state: e.state, video_id: e.video_id ?? had.youtube?.video_id ?? null, at: e.at };
      setStage(p, e.state, e.at);
      return touch();
    }
    case "purge": {
      const mine = new Set(had.versions.flatMap((x) => [...x.media.map((m) => m.sha256), ...(x.audio ? [x.audio.sha256] : [])]));
      const texts = new Set(had.versions.flatMap((x) => (x.text ? [x.text.sha256] : [])));
      const cur = currentVersion(had);
      const showing = new Set(cur ? shasOf(cur) : []);
      for (const s of e.shas) {
        if (showing.has(s)) no("that hash is live under an open ask");
        if (texts.has(s) && !mine.has(s)) no("text is kept forever (§ 7.4)");
        if (!mine.has(s)) no("that hash is not this piece's");
        if (had.purged.includes(s)) no("that hash already left the hub");
      }
      p.purged = [...had.purged, ...e.shas];
      p.purged_at = e.at;
      // A segment table is only for serving bytes; once the bytes are gone it goes from the index too.
      const gone = new Set(e.shas);
      p.versions = had.versions.map((x) => (x.media.some((m) => gone.has(m.sha256) && m.segments) ? { ...x, media: x.media.map((m) => (gone.has(m.sha256) && m.segments ? (({ segments: _s, ...rest }) => rest)(m) : m)) } : x));
      return touch();
    }
    case "drop": {
      const a = openAsk(had);
      if (a) p.asks = had.asks.map((x) => (x === a ? { ...x, closing: "dropped" as const, settled_at: e.at, device: e.device } : x));
      p.open = null;
      p.dropped_at = e.at;
      setStage(p, "dropped", e.at);
      return touch();
    }
    case "cost": {
      p.cost = { usd_api: Math.round((had.cost.usd_api + e.usd_api) * 100) / 100, mac_min: had.cost.mac_min + e.mac_min };
      return touch();
    }
  }
  return no("unknown event");
}

/** Lines, replayed: each through the strict reader and the fold; a line either fails is skipped and counted. */
export function replay(lines: Iterable<string>, from: Index = emptyIndex()): Index {
  let ix = from;
  for (const line of lines) {
    if (!line.trim()) continue;
    try { ix = step(ix, parseEvent(line)); } catch (err) {
      if (!(err instanceof Refused)) throw err;
      ix = { ...ix, lines: ix.lines + 1, refused: ix.refused + 1 };
    }
  }
  return ix;
}

// ── Questions the door and hub-made ask of the index (pure) ─────────────────────────────────────────────
/** The ask plan (§ 2.4), as the roles to ask about, in order. A piece with no series is always a first piece. */
export function askPlan(ix: Index, piece: Ulid): Role[] {
  const p = own(ix.pieces, piece);
  if (!p) return [];
  const s = p.series === null ? undefined : own(ix.series, p.series);
  if (p.template || !s || !(s.passed > 0)) return ["script", "frames", "draft", "final"];
  return s.draft_back ? ["draft", "final"] : ["final"];
}

/** The version an open read, look or watch ask is on, if its bytes may still be shown (§ 2.3). */
export function currentVersion(p: Piece): Version | null {
  const a = openAsk(p);
  if (!a || !a.role || a.ask === "fix" || a.ask === "space" || p.posted || p.dropped_at) return null;
  const x = versionOf(p, a.role, a.v!);
  if (!x || shasOf(x).some((s) => p.purged.includes(s))) return null;
  return x;
}

/**
 * The media of a version that may be served while its ask is open: a final shows the one thumbnail its
 * package chose, never the other candidates.
 */
export function liveMediaOf(x: Version): Part[] {
  return x.media.filter((m) => m.kind !== "thumb" || (x.package !== null && m.sha256 === x.package.thumb));
}

/** Whether a hash may be served right now, and what it is (§ 6.2: the hash must be live in the record). */
export function live(ix: Index, s: Sha): { piece: Ulid; version: Version; part: Part } | null {
  if (!isSha(s)) return null;
  for (const p of Object.values(ix.pieces)) {
    const x = currentVersion(p);
    const part = x && liveMediaOf(x).find((m) => m.sha256 === s);
    if (x && part) return { piece: p.piece, version: x, part };
  }
  return null;
}

/** Time left in seconds from the last heartbeat: only when the last two rates agree within 50 percent, rounded to 5 minutes (§ 4.2). */
export function etaSeconds(p: Piece): number | null {
  if (!p.progress || p.beats.length < 3) return null;
  const [a, b, c] = p.beats as [Beat, Beat, Beat];
  const rate = (x: Beat, y: Beat) => { const dt = (Date.parse(y.at) - Date.parse(x.at)) / 1000; return dt > 0 ? (y.done - x.done) / dt : 0; };
  const r1 = rate(a, b), r2 = rate(b, c);
  if (r1 <= 0 || r2 <= 0 || Math.abs(r1 - r2) > 0.5 * Math.max(r1, r2)) return null;
  const left = p.progress.total - p.progress.done;
  if (left <= 0) return null;
  return Math.max(300, Math.round(left / ((r1 + r2) / 2) / 300) * 300);
}

/** A board row (§ 6.1 GET /made/active): the record's half. The door adds the stage words and the due time. */
export interface ActiveRow { piece: Ulid; title: string; stage: Stage; since: string; done?: number; total?: number; unit?: Unit }
/** Pieces on the board: none dropped; a public piece only from `dayStart` on (its day only, G4); at most 20, newest first. */
export function activeRows(ix: Index, dayStart: string): ActiveRow[] {
  return Object.values(ix.pieces)
    .filter((p) => p.stage !== "dropped" && (p.stage !== "public" || p.since >= dayStart))
    .sort((a, b) => (a.since < b.since ? 1 : a.since > b.since ? -1 : a.piece < b.piece ? 1 : -1))
    .slice(0, 20)
    .map((p) => ({ piece: p.piece, title: p.title, stage: p.stage, since: p.since, ...(p.progress ? { done: p.progress.done, total: p.progress.total, unit: p.progress.unit } : {}) }));
}

/** The record's half of a piece view (§ 3.3). Segment tables are left out: the door asks `live` for one hash's table. */
export interface RecordView {
  piece: Ulid; title: string; series: string | null; stage: Stage; since: string; reason: WaitReason | null; code: FailCode | null;
  ask: { id: number; ask: Ask; role: Role | null; v: number | null; verb: Verb | null; code: FailCode | null } | null;
  newer: { role: Role; v: number } | null;
  current: (Omit<Version, "media" | "facts"> & { media: Part[] }) | null;
  versions: Array<{ role: Role; v: number; pkg: number; made_at: string; ms?: number }>;
  asks: Array<Omit<AskRecord, "code">>;
  facts: Array<Omit<Fact, "source"> & { has_source: boolean }>;
  answers: Answer[];
  posted: Piece["posted"]; youtube: Piece["youtube"];
  timeline: Piece["timeline"];
  progress: Piece["progress"]; eta_s: number | null;
  cost: Piece["cost"];
  purged_at: string | null; dropped_at: string | null;
}
const noSegments = (m: Part): Part => { const { segments: _s, ...rest } = m; return rest; };
export function recordView(ix: Index, piece: Ulid): RecordView | null {
  const p = own(ix.pieces, piece);
  if (!p) return null;
  const a = openAsk(p);
  const x = currentVersion(p);
  const newest = a?.role ? latest(p, a.role) : undefined;
  const script = latest(p, "script");
  return {
    piece: p.piece, title: p.title, series: p.series, stage: p.stage, since: p.since, reason: p.reason, code: p.code,
    ask: a ? { id: a.id, ask: a.ask, role: a.role, v: a.v, verb: a.verb, code: a.code } : null,
    newer: a?.role && newest && newest.v > a.v! ? { role: a.role, v: newest.v } : null,
    current: x ? { role: x.role, v: x.v, made_at: x.made_at, pkg: x.pkg, text: x.text, audio: null, cues: x.cues, changed: x.changed, package: x.package, media: liveMediaOf(x).map(noSegments) } : null,
    // A video version's length (its full rendition's), so the door can hold a note's moment to it after the version is superseded (§ 6.1).
    versions: p.versions.filter((y) => PRESENTER_OF[y.role] !== null).slice(-200).map((y) => ({ role: y.role, v: y.v, pkg: y.pkg, made_at: y.made_at, ...(y.media[0]?.kind === "rendition" && y.media[0].ms !== undefined ? { ms: y.media[0].ms } : {}) })),
    asks: p.asks.slice(-200).map(({ code: _c, ...rest }) => rest),
    facts: (script?.facts ?? []).map(({ source, ...f }) => ({ ...f, has_source: source !== undefined })),
    answers: p.answers.slice(-600),
    posted: p.posted, youtube: p.youtube, timeline: p.timeline, progress: p.progress, eta_s: etaSeconds(p), cost: p.cost,
    purged_at: p.purged_at, dropped_at: p.dropped_at,
  };
}

/** The record's half of the post card's canonical input (§ 8.2). The door adds the channel, category, privacy, time and flags. */
export interface PostFacts { piece: Ulid; role: "final"; v: number; pkg: number; video_sha256: Sha; thumb_sha256: Sha; cues_sha256: Sha; title: string; description: string; tags: string[]; ms: number; bytes: number; w: number; h: number }
export function postFacts(ix: Index, piece: Ulid, v: number): PostFacts | string {
  const p = own(ix.pieces, piece);
  if (!p) return "not_found";
  const a = openAsk(p);
  const repost = a?.ask === "fix" && a.code === "upload_failed" && p.posted?.v === v;
  if (!repost && (!a || a.role !== "final" || a.v !== v || a.verb !== "post")) return "no_post_ask";
  const x = versionOf(p, "final", v);
  if (!x || !x.package || !x.cues) return "no_package";
  if (shasOf(x).some((s) => p.purged.includes(s))) return "purged";
  const full = x.media[0]!;
  return { piece, role: "final", v, pkg: x.pkg, video_sha256: full.sha256, thumb_sha256: x.package.thumb, cues_sha256: x.cues, title: x.package.title, description: x.package.description, tags: x.package.tags, ms: full.ms!, bytes: full.bytes, w: full.w!, h: full.h! };
}

/**
 * The door's typed requests (§ 7.2: active, view, live, text, post), answered from the index. This is the
 * whole of `/run/hub-made/door.sock`'s behaviour; the socket only carries one JSON request and one JSON
 * answer per line. Anything but a request of exactly these shapes is `bad_request`.
 */
export type DoorRequest =
  | { op: "active"; day_start: string }
  | { op: "view"; piece: Ulid }
  | { op: "live"; sha256: Sha }
  | { op: "text"; piece: Ulid; sha256: Sha }
  | { op: "post"; piece: Ulid; v: number };
export type DoorAnswer =
  | { ok: true; rows: ActiveRow[] }
  | { ok: true; view: RecordView }
  | { ok: true; live: { piece: Ulid; role: Role; v: number; part: Part; renditions: Part[] } }
  | { ok: true; text: { piece: Ulid; v: number; sha256: Sha; bytes: number } }
  | { ok: true; post: PostFacts }
  | { ok: false; error: "bad_request" | "not_found" | "not_live" | "not_script" | "refused"; why?: string };
export function parseDoorRequest(raw: unknown): DoorRequest | null {
  try {
    const o = obj(raw, "request");
    walkStrings(o);
    switch (oneOf(o.op, ["active", "view", "live", "text", "post"] as const, "op")) {
      case "active": keys(o, ["op", "day_start"]); return { op: "active", day_start: iso(o.day_start, "day_start") };
      case "view": keys(o, ["op", "piece"]); return { op: "view", piece: ulid(o.piece, "piece") };
      case "live": keys(o, ["op", "sha256"]); return { op: "live", sha256: sha(o.sha256, "sha256") };
      case "text": keys(o, ["op", "piece", "sha256"]); return { op: "text", piece: ulid(o.piece, "piece"), sha256: sha(o.sha256, "sha256") };
      case "post": keys(o, ["op", "piece", "v"]); return { op: "post", piece: ulid(o.piece, "piece"), v: int(o.v, 1, 99, "v") };
    }
  } catch (err) { if (err instanceof Refused) return null; throw err; }
  return null;
}
export function doorRequest(ix: Index, raw: unknown): DoorAnswer {
  const r = parseDoorRequest(raw);
  if (!r) return { ok: false, error: "bad_request" };
  switch (r.op) {
    case "active": return { ok: true, rows: activeRows(ix, r.day_start) };
    case "view": { const view = recordView(ix, r.piece); return view ? { ok: true, view } : { ok: false, error: "not_found" }; }
    case "live": {
      const hit = live(ix, r.sha256);
      if (!hit) return { ok: false, error: "not_live" };
      return { ok: true, live: { piece: hit.piece, role: hit.version.role, v: hit.version.v, part: hit.part, renditions: hit.version.media.filter((m) => m.kind === "rendition") } };
    }
    case "text": {
      // The text route serves only that piece's script (F16), any version of it: text is kept forever.
      const p = own(ix.pieces, r.piece);
      if (!p) return { ok: false, error: "not_found" };
      const x = p.versions.find((y) => y.role === "script" && y.text?.sha256 === r.sha256);
      return x ? { ok: true, text: { piece: p.piece, v: x.v, sha256: r.sha256, bytes: x.text!.bytes } } : { ok: false, error: "not_script" };
    }
    case "post": { const f = postFacts(ix, r.piece, r.v); return typeof f === "string" ? { ok: false, error: f === "not_found" ? "not_found" : "refused", why: f } : { ok: true, post: f }; }
  }
}

// ── Ids ─────────────────────────────────────────────────────────────────────────────────────────────────
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A ULID: 48 bits of milliseconds, then 80 random bits, in Crockford base 32. */
export function newUlid(ms: number, random: Uint8Array = crypto.getRandomValues(new Uint8Array(10))): Ulid {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms >= 2 ** 48) throw new Error("ulid: time out of range");
  if (random.length !== 10) throw new Error("ulid: needs 10 random bytes");
  let t = "", m = ms;
  for (let k = 0; k < 10; k++) { t = CROCKFORD[m % 32]! + t; m = Math.floor(m / 32); }
  let bits = 0n;
  for (const b of random) bits = (bits << 8n) | BigInt(b);
  let r = "";
  for (let k = 0; k < 16; k++) { r = CROCKFORD[Number(bits & 31n)]! + r; bits >>= 5n; }
  return t + r;
}

// ── The single writer ───────────────────────────────────────────────────────────────────────────────────
export interface OpenReport { tail: TailRepair; refused: number; index: "fresh" | "matched" | "rebuilt" }

/**
 * `records/made.jsonl` and its fold, held by the one writer. `open` replays the whole log (the index file is
 * never trusted), `append` writes one event only after the reader and the fold accept it, and the index file
 * follows each append.
 */
export class MadeRecord {
  private fd: number;
  private ix: Index;
  private closed = false;
  readonly report: OpenReport;
  private constructor(readonly dir: string, private readonly now: () => number, fd: number, ix: Index, report: OpenReport) {
    this.fd = fd; this.ix = ix; this.report = report;
  }
  static logPath = (dir: string) => join(dir, "made.jsonl");
  static indexPath = (dir: string) => join(dir, "index.json");
  static lockPath = (dir: string) => join(dir, "made.lock");

  static open(dir: string, opts: { now?: () => number } = {}): MadeRecord {
    if (!existsSync(dir)) throw new Error("made-record: the records folder does not exist");
    // A records folder that is a link, someone else's, or writable by others is never written through (M4).
    checkRoot(dir, "made-record: the records folder");
    const log = MadeRecord.logPath(dir);
    takeLock(MadeRecord.lockPath(dir));
    let fd = -1;
    try {
      // O_NOFOLLOW: a link put where the log should be is refused, not followed.
      fd = openSync(log, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error("made-record: the log is not a plain file");
      if ((st.mode & 0o077) !== 0) throw new Error("made-record: the log is readable by others; it must be 0600");
      const tail = repairTail(log);
      const ix = replay(readFileSync(log, "utf8").split("\n"));
      let index: OpenReport["index"] = "fresh";
      const ipath = MadeRecord.indexPath(dir);
      if (existsSync(ipath)) {
        let same = false;
        try { same = JSON.stringify(JSON.parse(readFileSync(ipath, "utf8"))) === JSON.stringify(ix); } catch { same = false; }
        index = same ? "matched" : "rebuilt";
      }
      if (index !== "matched") writeWhole(ipath, JSON.stringify(ix));
      return new MadeRecord(dir, opts.now ?? Date.now, fd, ix, { tail, refused: ix.refused, index });
    } catch (err) {
      if (fd >= 0) closeSync(fd);
      rmSync(MadeRecord.lockPath(dir), { force: true });
      throw err;
    }
  }

  get index(): Index { return this.ix; }

  /** Stamp, check, write, fold. The line is on disk (fsync) before the index changes; a refusal writes nothing. */
  append(e: NewEvent): Event {
    if (this.closed) throw new Error("made-record: closed");
    const t = Math.max(this.now(), this.ix.last_at ? Date.parse(this.ix.last_at) : 0);
    const line = JSON.stringify({ ...e, n: this.ix.lines + 1, at: new Date(t).toISOString() });
    const ev = parseEvent(line);
    const next = step(this.ix, ev);
    writeSync(this.fd, line + "\n");
    fsyncSync(this.fd);
    this.ix = next;
    writeWhole(MadeRecord.indexPath(this.dir), JSON.stringify(next));
    return ev;
  }

  /** Replay the file from disk and compare it with the fold held in memory ("fold equals replay"). */
  verify(): { ok: boolean; replayed: Index } {
    const replayed = replay(readFileSync(MadeRecord.logPath(this.dir), "utf8").split("\n"));
    return { ok: JSON.stringify(replayed) === JSON.stringify(this.ix), replayed };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
    rmSync(MadeRecord.lockPath(this.dir), { force: true });
  }
}
