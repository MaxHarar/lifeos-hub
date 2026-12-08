/**
 * made.ts: the door's half of made things (MEDIA-DESIGN § 6.1, § 6.2; build steps 2.2 and 2.3).
 *
 * The door reads the record only through hub-made's socket (M8): `madeAsk` sends one request line and reads one
 * answer line of at most 512 KiB, within 2 s. Each answer goes through a strict reader that keeps only the keys
 * this file names and checks each value; anything it cannot read, and any failure to reach hub-made at all, is
 * 503 `made_unavailable` to the app. A view the door builds is run through the contract's own allow-list decoder
 * (contract.ts `decodeMadeView`) before it is sent, so the door cannot send what a client would refuse.
 *
 *   GET        /made/active                 board rows, at most 20, with the door's stage words
 *   GET        /made/<piece>                the piece view, at most 256 KiB
 *   GET        /made/<piece>/text/<sha>     {text} of that piece's script, at most 64 KiB (F16)
 *   GET, HEAD  /media/<sha>                 the bytes of a live hash: 200, 206, 404, 416 (§ 6.2)
 *   GET, HEAD  /hls/<sha>.m3u8              the multivariant playlist of the version whose full rendition is <sha>
 *   GET, HEAD  /hls/<sha>/media.m3u8        one rendition's media playlist, byte ranges of /media/<sha>
 *
 * Bytes are named by hash alone: the file path is built from the hash (made-ingest.ts `objectPath`), only for a
 * hash hub-made says is live right now, and opened only if it is a plain file of the size the record holds: no
 * link in its place or on the way to it, opened with O_NOFOLLOW and its size read from the open descriptor.
 *
 * A /media body is served so a client that reads nothing costs the door almost nothing (§ 6.2, M27). Under Bun
 * 1.3.6 a ReadableStream body gets no backpressure from the socket: Bun pulls the whole range into memory and
 * calls the stream done while the client has nothing (measured; SECFIX-MADE.md). So a body is never a JS stream
 * on a socket. A range of at most MEDIA_BODY_MAX bytes is read whole and sent as one buffer: the socket holds the
 * rest until the client takes it, the request stays open until it has, and a hang-up aborts the request's signal.
 * An open-ended range past that size is answered with its first MEDIA_BODY_MAX bytes (a shorter 206 the client
 * continues from). Anything else past that size (a closed range, a suffix, no Range) is the file's own slice,
 * which Bun sends from the file under the socket's backpressure; it is never counted as served, because a
 * hang-up during it is not reported. A stream slot is held until the request really ends (serveDoor's lifetime
 * probe, `watchMadeRequest`), and bytes count as served (F4) only when a buffered range ended with no abort.
 * Playlists are built here from the record's numbers, never stored and never taken from the Mac. Nothing here
 * logs a hash, a piece id or a query string: the log carries event names only (M29).
 */
import { createHash } from "node:crypto";
import { constants as FS, lstatSync } from "node:fs";
import { open as openFile, type FileHandle, lstat } from "node:fs/promises";
import { join } from "node:path";
import { decodeMadeActive, decodeMadeNote, decodeMadeView, MADE_TEXT_MAX, MADE_VIEW_MAX, MadeRefused, type MadeActiveRow, type MadeClosing, type MadeFact, type MadeMedia, type MadeNote, type MadeNoteAt, type MadeVersion, type MadeView } from "./contract";
import { objectPath, parseRange } from "./made-ingest";
import { ASKS, FAIL_CODES, MEDIA_KINDS, MIMES, PRESENTER_OF, Refused, ROLES, STAGES, strict, UNITS, VERBS, WRITTEN_CLOSINGS, type DoorRequest, type Part, type Role, type Stage } from "./made-record";
import { deviceName, IllFormed, noteText, ReviewFull, ReviewLog, SPANS_MAX, SUPERSEDED_GRACE_MS, TooManyWrites, type ReviewLimits, type Span } from "./made-review";

// ── The socket client ───────────────────────────────────────────────────────────────────────────────────
/** The longest answer line the door reads: a view is at most 256 KiB, so twice that is room and a bound. */
export const ANSWER_MAX = 512 * 1024;
export const ASK_TIMEOUT_MS = 2000;

/** After its answer, an ask waits at most this long for its connection to close (hub-made counts it open till then). */
const ASK_CLOSE_GRACE_MS = 100;

/**
 * One request to hub-made, one answer line back, parsed as JSON; null on any failure (no socket, refused, slow,
 * too long, not JSON). Never throws. It resolves once its connection has closed (or ASK_CLOSE_GRACE_MS after the
 * answer), so a caller that counts its open asks never has more connections open than it counts.
 */
export function madeAsk(socket: string, req: DoorRequest, timeoutMs = ASK_TIMEOUT_MS): Promise<unknown> {
  return new Promise((resolve) => {
    const parts: Uint8Array[] = [];
    let size = 0, settled = false, answered = false, answer: unknown = null;
    let conn: { end(): void } | null = null;
    let grace: ReturnType<typeof setTimeout> | null = null;
    const finish = (v: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      try { conn?.end(); } catch { /* already closed */ }
      resolve(v);
    };
    /** The answer is in: close, and resolve when the close is seen. */
    const got = (v: unknown) => {
      if (answered || settled) return;
      answered = true;
      answer = v;
      try { conn?.end(); } catch { /* already closed */ }
      grace = setTimeout(() => finish(answer), ASK_CLOSE_GRACE_MS);
    };
    const closed = () => finish(answered ? answer : null);
    const timer = setTimeout(() => finish(answered ? answer : null), timeoutMs);
    Bun.connect({
      unix: socket,
      socket: {
        open(s) { conn = s; const line = JSON.stringify(req) + "\n"; if (s.write(line) !== Buffer.byteLength(line)) finish(null); },
        data(_s, chunk) {
          if (answered) return;
          const nl = chunk.indexOf(0x0a);
          const take = nl < 0 ? chunk : chunk.subarray(0, nl);
          size += take.length;
          if (size > ANSWER_MAX) { finish(null); return; }
          parts.push(new Uint8Array(take));
          if (nl < 0) return;
          const all = new Uint8Array(size);
          let at = 0;
          for (const p of parts) { all.set(p, at); at += p.length; }
          try { got(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(all))); } catch { finish(null); }
        },
        close() { closed(); },
        end() { closed(); },
        error() { closed(); },
        connectError() { finish(null); },
      },
    }).then((s) => { conn = s; if (settled) s.end(); }, () => finish(null));
  });
}

// ── Strict readers of hub-made's answers: only the keys named here survive ─────────────────────────────
const { obj, arr, int, oneOf, sha, ulid, iso, text, bool } = strict;
const no = (why: string): never => { throw new Refused(why); };
const nullable = <T>(v: unknown, read: (x: unknown) => T): T | null => (v === null || v === undefined ? null : read(v));
const CODECS_RE = /^[a-z0-9]{4}(?:\.[0-9A-Za-z]{1,8})*(?:,[a-z0-9]{4}(?:\.[0-9A-Za-z]{1,8})*){0,3}$/;

function readPart(v: unknown, what: string): Part {
  const o = obj(v, what);
  const kind = oneOf(o.kind, MEDIA_KINDS, `${what}.kind`), mime = oneOf(o.mime, MIMES, `${what}.mime`);
  if ((kind === "rendition") !== (mime === "video/mp4")) no(`${what}: kind and mime disagree`);
  const p: Part = { sha256: sha(o.sha256, `${what}.sha256`), kind, mime, bytes: int(o.bytes, 1, 2_000_000_000, `${what}.bytes`) };
  if (o.w !== undefined) p.w = int(o.w, 1, 1920, `${what}.w`);
  if (o.h !== undefined) p.h = int(o.h, 1, 1080, `${what}.h`);
  if (o.ms !== undefined) p.ms = int(o.ms, 1, 3_600_000, `${what}.ms`);
  if (o.i !== undefined) p.i = int(o.i, 1, 60, `${what}.i`);
  if (o.label !== undefined) p.label = text(o.label, 80, `${what}.label`);
  if (o.at_ms !== undefined) p.at_ms = int(o.at_ms, 0, 3_600_000, `${what}.at_ms`);
  if (o.codecs !== undefined) p.codecs = typeof o.codecs === "string" && o.codecs.length <= 64 && CODECS_RE.test(o.codecs) ? o.codecs : no(`${what}.codecs`);
  if (o.bandwidth !== undefined) p.bandwidth = int(o.bandwidth, 1, 100_000_000, `${what}.bandwidth`);
  if (o.segments !== undefined) {
    const s = obj(o.segments, `${what}.segments`);
    const init = arr(s.init, `${what}.segments.init`, 2, 2);
    const segs = arr(s.segs, `${what}.segments.segs`, 3600, 1).map((t, k) => {
      const x = arr(t, `${what}.segs[${k}]`, 3, 3);
      return [int(x[0], 0, p.bytes - 1, "offset"), int(x[1], 1, p.bytes, "length"), int(x[2], 1, 60_000, "ms")] as [number, number, number];
    });
    const i0 = int(init[0], 0, p.bytes - 1, "init offset"), i1 = int(init[1], 1, p.bytes, "init length");
    // Every range inside the file: a playlist line can never point past the bytes the record holds.
    for (const [off, len] of [[i0, i1], ...segs.map(([a, b]) => [a, b])] as Array<[number, number]>) if (off + len > p.bytes) no(`${what}.segments run past the file`);
    p.segments = { init: [i0, i1], segs };
  }
  return p;
}

/** The record's half of a view, as the door reads it (made-record.ts `RecordView`; only these keys). */
interface ReadView {
  piece: string; title: string; series: string | null; stage: Stage; since: string;
  ask: { id: number; ask: (typeof ASKS)[number]; role: Role | null; v: number | null; verb: (typeof VERBS)[number] | null; code: (typeof FAIL_CODES)[number] | null } | null;
  newer: { role: Role; v: number } | null;
  current: { role: Role; v: number; made_at: string; pkg: number; text: { sha256: string; words: number } | null; changed: MadeVersion["changed"]; package: { title: string; description: string; tags: string[]; thumb: string } | null; media: Part[] } | null;
  asks: Array<{ id: number; role: Role | null; v: number | null; closing: string | null; settled_at: string | null; device: string | null }>;
  /** Every version's role, number and (for a video) length: a note on a just-superseded version is held to it. */
  versions: Array<{ role: Role; v: number; ms: number | null }>;
  facts: MadeFact[];
  posted: { publish_at: string } | null;
  youtube: { state: "uploading" | "processing" | "scheduled" | "public"; video_id: string | null } | null;
  timeline: Array<{ stage: Stage; at: string }>;
  progress: { done: number; total: number; unit: (typeof UNITS)[number] } | null;
  eta_s: number | null;
  cost: { usd_api: number; mac_min: number };
}

function readView(v: unknown): ReadView {
  const o = obj(v, "view");
  const role = (x: unknown, w: string) => oneOf(x, ROLES, w);
  const c = nullable(o.current, (x) => {
    const y = obj(x, "current");
    return {
      role: role(y.role, "current.role"), v: int(y.v, 1, 99, "current.v"), made_at: iso(y.made_at, "current.made_at"), pkg: int(y.pkg, 0, 99, "current.pkg"),
      text: nullable(y.text, (t) => { const z = obj(t, "current.text"); return { sha256: sha(z.sha256, "current.text.sha256"), words: z.words === undefined ? 0 : int(z.words, 0, 1_000_000, "current.text.words") }; }),
      changed: arr(y.changed ?? [], "current.changed", 200).map((ch, k) => { const z = obj(ch, `changed[${k}]`); return { from_ms: int(z.from_ms, 0, 3_600_000, "from_ms"), to_ms: int(z.to_ms, 0, 3_600_000, "to_ms"), what: oneOf(z.what, ["shot", "narration", "mix", "words", "thumb"] as const, "what"), ...(z.shot !== undefined ? { shot: int(z.shot, 1, 999, "shot") } : {}) }; }),
      package: nullable(y.package, (p) => { const z = obj(p, "package"); return { title: text(z.title, 100, "package.title"), description: text(z.description, 3000, "package.description", true), tags: arr(z.tags, "package.tags", 15).map((t, k) => text(t, 30, `tags[${k}]`)), thumb: sha(z.thumb, "package.thumb") }; }),
      media: arr(y.media, "current.media", 64).map((m, k) => readPart(m, `current.media[${k}]`)),
    };
  });
  return {
    piece: ulid(o.piece, "piece"), title: text(o.title, 80, "title"),
    series: nullable(o.series, (s) => (typeof s === "string" && /^[a-z0-9-]{1,40}$/.test(s) ? s : no("series"))),
    stage: oneOf(o.stage, STAGES, "stage"), since: iso(o.since, "since"),
    ask: nullable(o.ask, (a) => { const x = obj(a, "ask"); return { id: int(x.id, 1, 1_000_000_000, "ask.id"), ask: oneOf(x.ask, ASKS, "ask.ask"), role: nullable(x.role, (r) => role(r, "ask.role")), v: nullable(x.v, (n) => int(n, 1, 99, "ask.v")), verb: nullable(x.verb, (b) => oneOf(b, VERBS, "ask.verb")), code: nullable(x.code, (f) => oneOf(f, FAIL_CODES, "ask.code")) }; }),
    newer: nullable(o.newer, (n) => { const x = obj(n, "newer"); return { role: role(x.role, "newer.role"), v: int(x.v, 1, 99, "newer.v") }; }),
    current: c,
    asks: arr(o.asks, "asks", 200).map((a, k) => { const x = obj(a, `asks[${k}]`); return { id: int(x.id, 1, 1_000_000_000, "id"), role: nullable(x.role, (r) => role(r, "role")), v: nullable(x.v, (n) => int(n, 1, 99, "v")), closing: nullable(x.closing, (s) => oneOf(s, [...WRITTEN_CLOSINGS, "superseded", "dropped"] as const, "closing")), settled_at: nullable(x.settled_at, (t) => iso(t, "settled_at")), device: nullable(x.device, (d) => text(d, 40, "device")) }; }),
    versions: arr(o.versions, "versions", 200).map((x, k) => { const y = obj(x, `versions[${k}]`); return { role: role(y.role, "versions.role"), v: int(y.v, 1, 99, "versions.v"), ms: y.ms === undefined ? null : int(y.ms, 1, 3_600_000, "versions.ms") }; }),
    facts: arr(o.facts, "facts", 60).map((f, k) => { const x = obj(f, `facts[${k}]`); return { n: int(x.n, 1, 60, "n"), claim: text(x.claim, 280, "claim"), verdict: oneOf(x.verdict, ["supported", "softened", "cut"] as const, "verdict"), host: typeof x.host === "string" && /^[a-z0-9.-]{1,253}$/.test(x.host) ? x.host : no("host"), year: nullable(x.year, (y) => (typeof y === "string" && /^\d{4}$/.test(y) ? y : no("year"))), quote: text(x.quote, 280, "quote"), checkable: bool(x.checkable, "checkable") }; }),
    posted: nullable(o.posted, (p) => ({ publish_at: iso(obj(p, "posted").publish_at, "posted.publish_at") })),
    youtube: nullable(o.youtube, (y) => { const x = obj(y, "youtube"); return { state: oneOf(x.state, ["uploading", "processing", "scheduled", "public"] as const, "youtube.state"), video_id: nullable(x.video_id, (s) => (typeof s === "string" && /^[A-Za-z0-9_-]{11}$/.test(s) ? s : no("video_id"))) }; }),
    timeline: arr(o.timeline, "timeline", 200).map((t, k) => { const x = obj(t, `timeline[${k}]`); return { stage: oneOf(x.stage, STAGES, "stage"), at: iso(x.at, "at") }; }),
    progress: nullable(o.progress, (p) => { const x = obj(p, "progress"); const total = int(x.total, 1, 1_000_000, "total"); return { done: int(x.done, 0, total, "done"), total, unit: oneOf(x.unit, UNITS, "unit") }; }),
    eta_s: nullable(o.eta_s, (e) => int(e, 0, 7 * 86_400, "eta_s")),
    cost: (() => { const x = obj(o.cost, "cost"); return { usd_api: typeof x.usd_api === "number" && Number.isFinite(x.usd_api) && x.usd_api >= 0 ? x.usd_api : no("usd_api"), mac_min: int(x.mac_min, 0, 10_000_000, "mac_min") }; })(),
  };
}

/** Reads `{ok: true, <key>: …}` with exactly the key the op answers, or the error word; anything else is Refused. */
function answerOf<T>(raw: unknown, key: string, read: (v: unknown) => T): { ok: true; value: T } | { ok: false; error: string } {
  const o = obj(raw, "answer");
  if (o.ok === false) return { ok: false, error: oneOf(o.error, ["bad_request", "not_found", "not_live", "not_script", "refused"] as const, "error") };
  if (o.ok !== true || !Object.hasOwn(o, key)) return no("the answer is not the op's");
  return { ok: true, value: read(o[key]) };
}

// ── Words (§ 4.5's board stage words) ───────────────────────────────────────────────────────────────────
/** The board row's words for a stage, from the one table. Counts come only from the record's numbers. */
export function stageWords(row: { title: string; stage: Stage; done?: number; total?: number; unit?: string }): string {
  const t = row.title;
  const n = row.total !== undefined ? ` · ${row.unit === "shot" ? "shot " : ""}${row.done} of ${row.total}${row.unit === "mb" ? " MB" : ""}` : "";
  switch (row.stage) {
    case "writing": return `Writing the script for ${t}`;
    case "checking_facts": return `Checking the facts for ${t}`;
    case "narrating": return `Making the narration for ${t}`;
    case "waiting_mac": return `Waiting for the Mac: ${t}`;
    case "rendering": return `Rendering ${t}${n}`;
    case "assembling": return `Assembling ${t}`;
    case "sending": return `Sending ${t} to the hub${n}`;
    case "checking": return `Checking ${t}${n}`;
    case "ready": return `Waiting for you: ${t}`;
    case "revising": return `Revising ${t}`;
    case "decided": return `Decided: ${t}`;
    case "uploading": return `Uploading ${t}${n}`;
    case "processing": return `YouTube is processing ${t}`;
    case "scheduled": return `Publishes: ${t}`;
    case "public": return `Published: ${t}`;
    case "failed": return `Failed: ${t}`;
    case "held": return `Held: ${t}`;
    case "dropped": return `Dropped: ${t}`;
  }
}
const ROLE_NAME: Record<Role, string> = { script: "Script", frames: "Test frames", draft: "Draft cut", final: "Final", thumb: "Thumbnail", captions: "Captions", narration: "Narration" };
const CLOSING_WORDS: Record<string, string> = { sent_back: "Sent back", decided: "Decided", post_approved: "Posting approved", retried: "Tried again", resolved: "Resolved", superseded: "Replaced by a newer version", dropped: "Dropped", later: "Moved to the board" };

/** The UTC instant of midnight, today, in `tz`: the board shows a published piece on its day only (G4). */
export function dayStart(now: Date, tz: string): string {
  const parts = (d: Date) => Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(d).filter((p) => p.type !== "literal").map((p) => [p.type, Number(p.value)]));
  const p = parts(now);
  const wall = Date.UTC(p.year!, p.month! - 1, p.day!);
  // Midnight's offset can differ from now's on a change of clocks: settle it in two steps.
  let guess = wall;
  for (let k = 0; k < 2; k++) { const q = parts(new Date(guess)); guess = wall - (Date.UTC(q.year!, q.month! - 1, q.day!, q.hour!, q.minute!, q.second!) - guess); }
  return new Date(guess).toISOString();
}

// ── The view (§ 3.3) ────────────────────────────────────────────────────────────────────────────────────
const RUNNING_STAGES: readonly Stage[] = ["waiting_mac", "rendering", "assembling", "sending", "checking"];
const asMedia = (p: Part): MadeMedia => ({ sha256: p.sha256, kind: p.kind, mime: p.mime, bytes: p.bytes, ...(p.w !== undefined ? { w: p.w } : {}), ...(p.h !== undefined ? { h: p.h } : {}), ...(p.kind === "rendition" && p.ms !== undefined ? { ms: p.ms } : {}) });

/** The review log's half of a view: his notes, where play opens, what was played and served, the server's gate. */
export interface ReviewHalf { notes: MadeNote[]; position: MadeView["position"]; played: MadeView["played"]; gate: MadeView["gate"] }

/** The door's view of a piece: the record's half, and the review log's half when there is one. */
export function buildView(r: ReadView, rev?: ReviewHalf): MadeView {
  const x = r.current;
  let current: MadeVersion | null = null;
  if (x) {
    const presenter = PRESENTER_OF[x.role] ?? no("a role with no presenter is never current");
    const renditions = x.media.filter((m) => m.kind === "rendition");
    const poster = x.media.find((m) => m.kind === "poster");
    const frames = x.media.filter((m) => m.kind === "frame");
    current = { role: x.role, v: x.v, pkg: x.pkg, presenter, made_at: x.made_at };
    if (renditions.length) current.video = { renditions: renditions.map(asMedia), ms: renditions[0]!.ms ?? no("a rendition has no length") };
    if (poster) current.poster = asMedia(poster);
    if (frames.length) current.frames = frames.map((m) => ({ ...asMedia(m), i: m.i ?? no("a frame has no number"), label: m.label ?? no("a frame has no label"), at_ms: m.at_ms ?? 0 }));
    if (x.text) current.text = { sha256: x.text.sha256, words: x.text.words };
    if (x.changed?.length) current.changed = x.changed;
  }
  const thumb = x?.package ? x.media.find((m) => m.kind === "thumb" && m.sha256 === x.package!.thumb) : undefined;
  const settledAsk = r.ask ? undefined : [...r.asks].reverse().find((a) => a.closing && a.settled_at && a.device);
  const last = r.timeline.length - 1;
  const terminal = r.stage === "public" || r.stage === "dropped";
  return {
    piece: r.piece, title: r.title, series: r.series, stage: r.stage, since: r.since,
    ask: r.ask,
    settled: settledAsk ? { closing: settledAsk.closing as MadeClosing, device: settledAsk.device!, at: settledAsk.settled_at! } : null,
    newer: r.newer, outside: [], current,
    history: r.asks.filter((a) => a.closing && a.settled_at && a.role && a.v).slice(-200).map((a) => ({ role: a.role!, v: a.v!, at: a.settled_at!, line: `${ROLE_NAME[a.role!]} v${a.v}: ${CLOSING_WORDS[a.closing!]}${a.device ? ` on ${a.device}` : ""}.`.slice(0, 140) })),
    notes: rev?.notes ?? [], facts: r.facts,
    package: x?.package && thumb ? { title: x.package.title, thumb: asMedia(thumb), description: x.package.description, tags: x.package.tags, publish_at: r.posted?.publish_at ?? null } : null,
    published: r.youtube ? { state: r.youtube.state, publish_at: r.posted?.publish_at ?? null, video_id: r.youtube.video_id } : null,
    record: r.timeline.map((t, k) => ({ stage: t.stage, at: t.at, state: k < last || terminal ? "done" : "running" })),
    progress: r.progress, eta_s: r.eta_s, cost: r.cost,
    position: rev?.position ?? null, played: rev?.played ?? null, gate: rev?.gate ?? null,
    can: { stop: RUNNING_STAGES.includes(r.stage), drop: r.stage !== "dropped" && r.posted === null, retry: r.ask?.ask === "fix" && r.ask.code !== "upload_failed" && r.ask.code !== "locked_private" },
  };
}

// ── Playlists (§ 5.2) ───────────────────────────────────────────────────────────────────────────────────
/** The multivariant playlist for a version: each rendition with its bandwidth, size and codecs from the record. */
export function multivariant(renditions: readonly Part[]): string {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS"];
  for (const r of renditions) {
    if (!r.bandwidth || !r.w || !r.h || !r.codecs || !/^[0-9a-f]{64}$/.test(r.sha256)) no("a rendition lacks what a playlist needs");
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${r.bandwidth},RESOLUTION=${r.w}x${r.h},CODECS="${r.codecs}"`, `${r.sha256}/media.m3u8`);
  }
  return lines.join("\n") + "\n";
}
/** One rendition's media playlist: its init range, then each fragment as a byte range of /media/<sha>. */
export function mediaPlaylist(r: Part): string {
  const seg = r.segments ?? no("a rendition with no segment table cannot be played");
  if (!/^[0-9a-f]{64}$/.test(r.sha256)) no("not a sha256");
  const uri = `/media/${r.sha256}`;
  const target = Math.max(1, Math.ceil(Math.max(...seg.segs.map((s) => s[2])) / 1000));
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", `#EXT-X-TARGETDURATION:${target}`, "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-INDEPENDENT-SEGMENTS", `#EXT-X-MAP:URI="${uri}",BYTERANGE="${seg.init[1]}@${seg.init[0]}"`];
  for (const [off, len, ms] of seg.segs) lines.push(`#EXTINF:${(ms / 1000).toFixed(3)},`, `#EXT-X-BYTERANGE:${len}@${off}`, uri);
  lines.push("#EXT-X-ENDLIST");
  return lines.join("\n") + "\n";
}

// ── The routes ──────────────────────────────────────────────────────────────────────────────────────────
/** Every response that carries made bytes or text: no sniffing, no caching, no framing, no script (§ 6.2, M27). */
export const MEDIA_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "cross-origin-resource-policy": "same-origin",
  "content-security-policy": "default-src 'none'; sandbox",
  "x-frame-options": "DENY",
};
export const PLAYLIST_TYPE = "application/vnd.apple.mpegurl";
/** At most this many /media bodies stream at once to one device (§ 6.2), and to all devices together. */
export const STREAMS_PER_NODE = 2;
export const STREAMS_TOTAL = 8;
/** The most bytes of one /media body read into memory; at most STREAMS_TOTAL of these are held at once. */
export const MEDIA_BODY_MAX = 8 * 1024 * 1024;
/** How often an open /media request is asked whether it has ended. */
export const LIFETIME_POLL_MS = 50;
/** At most this many asks to hub-made are open at once; hub-made closes a ninth connection (made-main.ts), and one just closed may still count there for a moment. */
export const ASKS_OPEN_MAX = 4;
/** At most this many asks wait for one of those; past it an ask fails as hub-made being away would. */
export const ASKS_WAITING_MAX = 64;

/**
 * serveDoor's word on whether a request is still open: true until its response has been sent in full, or its
 * connection has closed. A request with none (the door called in-process, no socket) is read by its caller.
 */
const lifetimes = new WeakMap<Request, () => boolean>();
export function watchMadeRequest(req: Request, open: () => boolean): void { lifetimes.set(req, open); }
/** The idle limit, in seconds, on a made request's connection; the door's own server keeps 0 for its event stream. */
export const MADE_IDLE_S = 30;
/** Bytes handed per pull of a /media body read in-process (no socket). */
export const MEDIA_CHUNK = 256 * 1024;

const RE = {
  active: /^\/made\/active$/,
  view: /^\/made\/([0-7][0-9A-HJKMNP-TV-Z]{25})$/,
  text: /^\/made\/([0-7][0-9A-HJKMNP-TV-Z]{25})\/text\/([0-9a-f]{64})$/,
  media: /^\/media\/([0-9a-f]{64})$/,
  multi: /^\/hls\/([0-9a-f]{64})\.m3u8$/,
  playlist: /^\/hls\/([0-9a-f]{64})\/media\.m3u8$/,
  // His half (§ 6.1, step 2.4): POST only.
  notes: /^\/made\/([0-7][0-9A-HJKMNP-TV-Z]{25})\/notes$/,
  note: /^\/made\/([0-7][0-9A-HJKMNP-TV-Z]{25})\/notes\/([1-9][0-9]{0,6})\/(withdraw|whole)$/,
  act: /^\/made\/([0-7][0-9A-HJKMNP-TV-Z]{25})\/(watched|seen|later)$/,
};
const isPostPath = (p: string) => RE.notes.test(p) || RE.note.test(p) || RE.act.test(p);
/** Whether a path is one of made's: the door hands all of these here, and answers 503 for them when hub-made is absent. */
export const isMadePath = (p: string): boolean => p === "/made" || p.startsWith("/made/") || p.startsWith("/media/") || p.startsWith("/hls/");

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const refuse = (status: number, code: string, message: string, headers: Record<string, string> = {}) => json({ error: { code, message } }, status, headers);
export const madeUnavailable = () => json({ error: { code: "made_unavailable", message: "Made things are not available right now." } }, 503, { "retry-after": "5" });

/** The most a POST body to the review routes may weigh: 200 spans and their brackets fit many times over. */
export const REVIEW_BODY_MAX = 32 * 1024;
/** A note's text before cleaning is refused past four times its cap: nothing longer can clean down to 280. */
const NOTE_RAW_MAX = 280;
/** A position this close to a version's end is the end having played. */
const END_SLACK_MS = 1000;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OUT_OF_RANGE = Symbol("out of range");

/** The JSON body of a review POST, at most REVIEW_BODY_MAX bytes, or the response that refuses it. */
async function readJsonBody(req: Request): Promise<unknown> {
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return refuse(415, "json_only", "Send JSON.");
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > REVIEW_BODY_MAX) return refuse(413, "too_large", "The request is too large.");
  const parts: Uint8Array[] = [];
  let total = 0;
  if (req.body) {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > REVIEW_BODY_MAX) { await reader.cancel().catch(() => {}); return refuse(413, "too_large", "The request is too large."); }
      parts.push(value);
    }
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const x of parts) { all.set(x, at); at += x.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(all)); } catch { return refuse(400, "bad_json", "The body is not JSON."); }
}

/**
 * The version a note or a position may land on (§ 6.1): the one asked about now, or one whose ask was superseded
 * under 30 minutes ago (U1). With its length when it is a video. Null: neither.
 */
function landable(r: ReadView, role: Role, v: number, nowMs: number): { ms: number | null; frames: number | null; pkg: boolean } | null {
  const c = r.current;
  if (r.ask && c && c.role === role && c.v === v) {
    const full = c.media.find((x) => x.kind === "rendition");
    const frames = c.media.filter((x) => x.kind === "frame").length;
    return { ms: full?.ms ?? null, frames: frames || null, pkg: c.package !== null };
  }
  const gone = r.asks.find((x) => x.role === role && x.v === v && x.closing === "superseded" && x.settled_at !== null && nowMs - Date.parse(x.settled_at) < SUPERSEDED_GRACE_MS);
  if (!gone) return null;
  return { ms: r.versions.find((x) => x.role === role && x.v === v)?.ms ?? null, frames: null, pkg: false };
}

/** A note's place, held to what the version is: a moment inside a video, a frame, a paragraph, a field of a package, or the whole. */
function readAt(raw: unknown, role: Role, land: { ms: number | null; frames: number | null; pkg: boolean }): MadeNoteAt | typeof OUT_OF_RANGE {
  if (raw === null) return null;
  const o = obj(raw, "at");
  const k = Object.keys(o);
  if (k.length !== 1) return no("at names one place");
  const presenter = PRESENTER_OF[role];
  const n = o[k[0]!];
  switch (k[0]) {
    case "ms": { if (presenter !== "video" || land.ms === null) return no("a moment is only in a video"); const ms = int(n, 0, 3_600_000, "at.ms"); return ms > land.ms ? OUT_OF_RANGE : { ms }; }
    case "frame": { if (presenter !== "images") return no("a frame is only in frames"); const f = int(n, 1, 60, "at.frame"); return land.frames !== null && f > land.frames ? OUT_OF_RANGE : { frame: f }; }
    case "para": { if (presenter !== "document") return no("a paragraph is only in a script"); return { para: int(n, 1, 10_000, "at.para") }; }
    case "field": { if (role !== "final" || !land.pkg) return no("a field is only in a final's package"); return { field: oneOf(n, ["title", "description", "thumb", "tags"] as const, "at.field") }; }
    default: return no("at holds an unknown key");
  }
}

export interface MadeConfig {
  /** hub-made's door socket. */
  socket: string;
  /**
   * The door's review log (§ 7.2): his notes, where he is in a film, his claims for the Post… gate, Later. In the
   * door's own state folder; without it the POST routes answer 503 made_unavailable and views carry no notes.
   */
  reviewFile?: string;
  /** The review log's cap in bytes (default 50 MB); tests set a small one. */
  reviewCapBytes?: number;
  /** How often the review log is written (made-review.ts); tests set small ones. */
  reviewLimits?: ReviewLimits;
  /** The media tree; objects live under objects/. */
  mediaRoot: string;
  /** His time zone, for the board's day. */
  tz?: string;
  timeoutMs?: number;
  streamsPerNode?: number;
  streamsTotal?: number;
  /** Event names only: never a hash, a piece id or a query string. */
  log?: (line: string) => void;
  now?: () => Date;
}

export function madeDoor(cfg: MadeConfig) {
  const objects = join(cfg.mediaRoot, "objects");
  const tz = cfg.tz ?? "America/New_York";
  const log = cfg.log ?? (() => {});
  const now = cfg.now ?? (() => new Date());
  const perNode = cfg.streamsPerNode ?? STREAMS_PER_NODE;
  const total = cfg.streamsTotal ?? STREAMS_TOTAL;
  const streams = new Map<string, number>();
  let streaming = 0;
  /** Open /media requests on a socket, each asked every LIFETIME_POLL_MS (and whenever a device is at its limit) whether it has ended. */
  const watched = new Set<{ open: () => boolean; closedAt: number | null; release: () => void; finish: (delivered: boolean) => void }>();
  let poll: ReturnType<typeof setInterval> | null = null;
  /** Ended requests give their slot back at once; whether they count as served is decided a tick later. */
  const sweep = () => {
    for (const w of watched) {
      if (w.closedAt !== null || w.open()) continue;
      w.closedAt = Date.now();
      w.release();
    }
  };
  const tick = () => {
    for (const w of watched) {
      if (w.closedAt === null) continue;
      // Seen ended a tick ago: an abort the same close raised has been seen by now, so no abort means delivered.
      watched.delete(w);
      w.finish(true);
    }
    sweep();
    if (!watched.size && poll) { clearInterval(poll); poll = null; }
  };
  /** Asks to hub-made open now, and the ones waiting their turn. */
  let asking = 0;
  const askQueue: Array<() => void> = [];
  let review: ReviewLog | null = null;
  let reviewSaid = false;
  /** The review log, opened on first use; null when there is none or it will not open (said once in the log). */
  const reviewLog = (): ReviewLog | null => {
    if (review || !cfg.reviewFile) return review;
    try { review = ReviewLog.open(cfg.reviewFile, { now: () => now().getTime(), capBytes: cfg.reviewCapBytes, log, limits: cfg.reviewLimits }); }
    catch { if (!reviewSaid) { reviewSaid = true; log("made: the review log would not open"); } }
    return review;
  };

  /** hub-made is there when its socket is: the feature is named, and the routes are tried, only then. */
  const available = (): boolean => { try { return lstatSync(cfg.socket, { throwIfNoEntry: false })?.isSocket() ?? false; } catch { return false; } };

  /** Ask, then read the answer strictly. null: hub-made could not be reached or answered in a shape the door does not read. */
  async function ask<T>(req: DoorRequest, key: string, read: (v: unknown) => T): Promise<{ ok: true; value: T } | { ok: false; error: string } | null> {
    // Never more connections to hub-made than it keeps open: the rest wait their turn, a bounded few.
    if (asking >= ASKS_OPEN_MAX) {
      if (askQueue.length >= ASKS_WAITING_MAX) { log("made: too many asks waiting for hub-made"); return null; }
      await new Promise<void>((go) => askQueue.push(go));
    }
    asking++;
    let raw: unknown;
    try {
      const t0 = Date.now();
      raw = await madeAsk(cfg.socket, req, cfg.timeoutMs);
      // Shut at once without an answer: hub-made was still counting a connection that had just closed. Once more.
      if (raw === null && Date.now() - t0 < 200) { await Bun.sleep(20); raw = await madeAsk(cfg.socket, req, cfg.timeoutMs); }
    } finally { asking--; askQueue.shift()?.(); }
    if (raw === null) { log("made: hub-made did not answer"); return null; }
    try { return answerOf(raw, key, read); }
    catch (err) { if (!(err instanceof Refused)) throw err; log("made: hub-made answered in a shape the door does not read"); return null; }
  }

  /** A live hash's part and its version's renditions, or the response that refuses it. */
  async function liveOf(s: string): Promise<{ piece: string; role: Role; v: number; part: Part; renditions: Part[] } | Response> {
    const a = await ask({ op: "live", sha256: s }, "live", (v) => { const o = obj(v, "live"); return { piece: ulid(o.piece, "piece"), role: oneOf(o.role, ROLES, "role"), v: int(o.v, 1, 99, "v"), part: readPart(o.part, "part"), renditions: arr(o.renditions, "renditions", 2, 1).map((m, k) => readPart(m, `renditions[${k}]`)) }; });
    if (a === null) return madeUnavailable();
    if (!a.ok) return a.error === "not_live" ? refuse(404, "not_live", "That is not playable now.") : madeUnavailable();
    if (a.value.part.sha256 !== s) { log("made: hub-made answered for another hash"); return madeUnavailable(); }
    return a.value;
  }

  /**
   * The object for a hash, opened only as a plain file of exactly the size the record holds: the folders on the way
   * are real folders, the file is opened with O_NOFOLLOW, and type and size are read from the open descriptor, so a
   * link put there after a check is never followed. Null, said in the log, for anything else.
   */
  async function openObject(s: string, bytes: number): Promise<{ path: string; fh: FileHandle } | null> {
    const path = objectPath(objects, s);
    const missing = () => { log("made: an object is missing or not the size the record holds"); return null; };
    for (const dir of [join(objects, "sha256"), join(objects, "sha256", s.slice(0, 2))]) {
      const d = lstatSync(dir, { throwIfNoEntry: false });
      if (!d || !d.isDirectory()) return missing();
    }
    let fh: FileHandle;
    try { fh = await openFile(path, FS.O_RDONLY | FS.O_NOFOLLOW); } catch { return missing(); }
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size !== bytes) { await fh.close(); return missing(); }
    } catch { await fh.close().catch(() => {}); return missing(); }
    return { path, fh };
  }

  /** Read exactly n bytes at an offset from an open object; Refused if the file came up short. */
  async function readBytes(fh: FileHandle, at: number, n: number): Promise<Uint8Array> {
    const buf = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const { bytesRead } = await fh.read(buf, got, n - got, at + got);
      if (bytesRead === 0) no("an object came up short");
      got += bytesRead;
    }
    return buf;
  }

  /**
   * Take a stream slot for a device, or null when it or the door is at its limit. The release runs once. At the
   * limit, requests that have ended since the last tick give theirs back first, so a client that opens its next
   * request the moment the last one ends (a browser's player does) is not refused for a slot nobody holds.
   */
  function takeSlot(node: string): (() => void) | null {
    const full = () => (streams.get(node) ?? 0) >= perNode || streaming >= total;
    if (full()) sweep();
    if (full()) return null;
    streams.set(node, (streams.get(node) ?? 0) + 1);
    streaming++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      streaming--;
      const n = (streams.get(node) ?? 1) - 1;
      if (n > 0) streams.set(node, n); else streams.delete(node);
    };
  }

  /**
   * One /media answer. onServed: called once, with the range a body carried, only when that body was a buffered
   * range and its request ended with no abort (F4's count); never for a file slice, never for a hang-up.
   */
  async function media(req: Request, s: string, part: Part, node: string, onServed?: (start: number, end: number) => void): Promise<Response> {
    const file = await openObject(s, part.bytes);
    if (!file) return refuse(404, "not_live", "That is not playable now.");
    let fh: FileHandle | null = file.fh;
    const close = () => { const f = fh; fh = null; f?.close().catch(() => {}); };
    try {
      const size = part.bytes;
      // One Range grammar; a second range, bytes=-0, or a start past the end is 416. If-Range is ignored.
      const header = req.headers.get("range");
      const range = parseRange(header ?? undefined, size);
      const base = { ...MEDIA_HEADERS, "accept-ranges": "bytes", "content-type": part.mime };
      if (!range) return new Response(null, { status: 416, headers: { ...base, "content-range": `bytes */${size}` } });
      const asked = range.end - range.start + 1;
      // An open-ended range past the buffer is answered with its first MEDIA_BODY_MAX bytes: a 206 the client goes on from.
      const openEnded = header !== null && /^bytes=\d+-$/.test(header);
      const n = asked > MEDIA_BODY_MAX && openEnded ? MEDIA_BODY_MAX : asked;
      const last = range.start + n - 1;
      const buffered = n <= MEDIA_BODY_MAX;
      const headers: Record<string, string> = { ...base, "content-length": String(n), ...(range.partial ? { "content-range": `bytes ${range.start}-${last}/${size}` } : {}) };
      const status = range.partial ? 206 : 200;
      if (req.method === "HEAD") return new Response(null, { status, headers });
      const release = takeSlot(node);
      if (!release) return refuse(429, "too_many_streams", `At most ${perNode} videos stream to one device at a time.`);
      let done = false;
      const finish = (delivered: boolean) => {
        if (done) return;
        done = true;
        release();
        close();
        if (!delivered || !buffered) return;
        try { onServed?.(range.start, last); } catch { log("made: the served count could not be kept"); }
      };
      let body: Uint8Array | Blob;
      // A body of at most MEDIA_BODY_MAX (every HLS segment in practice) is read from the one descriptor that was opened
      // and checked. A longer one must be the file's own slice by path, because Bun 1.3.6 paces only that (a slice of the
      // descriptor, or of /dev/fd/N, fails or is read whole: measured 2026-12-08). So the path is checked again first: it
      // must still be a plain file, not a link, and the very file the descriptor holds (same device and inode). What is
      // left is the instant between that check and Bun's own open, inside a tree only hub-made can write.
      try {
        if (buffered) body = await readBytes(file.fh, range.start, n);
        else {
          const [held, named] = await Promise.all([file.fh.stat({ bigint: true }), lstat(file.path, { bigint: true })]);
          if (!named.isFile() || named.dev !== held.dev || named.ino !== held.ino || named.size !== held.size) throw new Refused("the object changed under the door");
          body = Bun.file(file.path).slice(range.start, last + 1);
        }
      }
      catch (err) { release(); close(); if (!(err instanceof Refused)) throw err; log("made: an object came up short"); return refuse(404, "not_live", "That is not playable now."); }
      if (buffered) close();
      const open = lifetimes.get(req);
      if (open) {
        // On a socket: the slot is held, and the bytes counted, by the request's own end. A hang-up aborts it first.
        req.signal.addEventListener("abort", () => finish(false), { once: true });
        if (req.signal.aborted) finish(false);
        else { watched.add({ open, closedAt: null, release, finish }); poll ??= setInterval(tick, LIFETIME_POLL_MS); }
        return new Response(body, { status, headers });
      }
      // In-process (no socket): the caller reads the body, so the slot is held until it has read it all or cancelled.
      const source = body instanceof Blob ? body.stream().getReader() : null;
      let at = 0;
      const chunks = new ReadableStream<Uint8Array>({
        async pull(c) {
          if (source) { const r = await source.read(); if (r.done) { finish(true); c.close(); } else c.enqueue(r.value); return; }
          const buf = body as Uint8Array;
          if (at >= buf.length) { finish(true); c.close(); return; }
          c.enqueue(buf.subarray(at, Math.min(buf.length, at + MEDIA_CHUNK)));
          at += MEDIA_CHUNK;
        },
        cancel() { finish(false); source?.cancel().catch(() => {}); },
      }, { highWaterMark: 0 });
      return new Response(chunks, { status, headers });
    } finally { close(); }
  }

  /** postGuard: the door's own origin and session-token check, which every POST here passes before anything else. */
  async function handle(req: Request, url: URL, who: { node: string | null }, remoteIp: string, postGuard: (req: Request) => Response | null = () => refuse(403, "token_missing", "The session token is missing or wrong.")): Promise<Response> {
    if (!available()) return madeUnavailable();
    const p = url.pathname;
    const get = req.method === "GET", head = req.method === "HEAD";
    let m: RegExpExecArray | null;

    if ((m = RE.media.exec(p))) {
      if (!get && !head) return refuse(405, "method", "GET or HEAD only.");
      const hit = await liveOf(m[1]!);
      if (hit instanceof Response) return hit;
      const node = who.node ?? remoteIp, segs = hit.part.kind === "rendition" ? hit.part.segments?.segs : undefined;
      return media(req, m[1]!, hit.part, node, segs ? (a, b) => reviewLog()?.servedRange(hit.piece, hit.role, hit.v, node, deviceName(who.node), { sha: hit.part.sha256, segs }, a, b) : undefined);
    }
    if ((m = RE.multi.exec(p)) || (m = RE.playlist.exec(p))) {
      if (!get && !head) return refuse(405, "method", "GET or HEAD only.");
      const multi = RE.multi.test(p);
      const hit = await liveOf(m[1]!);
      if (hit instanceof Response) return hit;
      if (hit.part.kind !== "rendition" || (multi && hit.renditions[0]?.sha256 !== m[1])) return refuse(404, "not_live", "That is not playable now.");
      let body: string;
      try { body = multi ? multivariant(hit.renditions) : mediaPlaylist(hit.part); }
      catch (err) { if (!(err instanceof Refused)) throw err; log("made: a rendition cannot be made into a playlist"); return refuse(404, "not_live", "That is not playable now."); }
      const headers = { ...MEDIA_HEADERS, "content-type": PLAYLIST_TYPE, "content-length": String(Buffer.byteLength(body)) };
      return new Response(head ? null : body, { headers });
    }
    if (req.method === "POST" && isPostPath(p)) return postGuard(req) ?? post(req, p, who, remoteIp);
    if (isPostPath(p)) return refuse(405, "method", "POST only.");
    if (!get) return isMadePathKnown(p) ? refuse(405, "method", "GET only.") : refuse(404, "no_such_route", "No such route.");

    if (RE.active.test(p)) {
      const a = await ask({ op: "active", day_start: dayStart(now(), tz) }, "rows", (v) => arr(v, "rows", 20).map((r, k) => {
        const x = obj(r, `rows[${k}]`);
        const total = x.total === undefined ? undefined : int(x.total, 1, 1_000_000, "total");
        return { piece: ulid(x.piece, "piece"), title: text(x.title, 80, "title"), stage: oneOf(x.stage, STAGES, "stage"), since: iso(x.since, "since"), ...(total !== undefined ? { done: int(x.done, 0, total, "done"), total, unit: oneOf(x.unit, UNITS, "unit") } : {}) };
      }));
      if (a === null || !a.ok) return madeUnavailable();
      const rows: MadeActiveRow[] = [];
      for (const r of a.value) rows.push({ ...r, words: stageWords(r), due: await dueOf(r.piece, r.stage) });
      try { return json({ rows: decodeMadeActive(rows) }); }
      catch (err) { if (!(err instanceof MadeRefused)) throw err; log("made: the board rows failed the contract"); return madeUnavailable(); }
    }
    if ((m = RE.view.exec(p))) {
      const a = await ask({ op: "view", piece: m[1]! }, "view", readView);
      if (a === null) return madeUnavailable();
      if (!a.ok) return a.error === "not_found" ? refuse(404, "not_found", "No such piece.") : madeUnavailable();
      if (a.value.piece !== m[1]) { log("made: hub-made answered for another piece"); return madeUnavailable(); }
      let view: MadeView;
      try { view = decodeMadeView(buildView(a.value, reviewHalf(a.value))); }
      catch (err) { if (!(err instanceof MadeRefused) && !(err instanceof Refused)) throw err; log("made: a view failed the contract"); return madeUnavailable(); }
      const body = JSON.stringify(view);
      if (Buffer.byteLength(body) > MADE_VIEW_MAX) { log("made: a view is over 256 KiB"); return refuse(507, "view_too_large", "That piece is too large to show."); }
      return new Response(body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if ((m = RE.text.exec(p))) {
      const a = await ask({ op: "text", piece: m[1]!, sha256: m[2]! }, "text", (v) => { const o = obj(v, "text"); return { piece: ulid(o.piece, "piece"), sha256: sha(o.sha256, "sha256"), bytes: int(o.bytes, 1, 16_000_000, "bytes") }; });
      if (a === null) return madeUnavailable();
      if (!a.ok) return a.error === "not_found" || a.error === "not_script" ? refuse(404, "not_script", "That is not this piece's script.") : madeUnavailable();
      if (a.value.piece !== m[1] || a.value.sha256 !== m[2]) { log("made: hub-made answered for another text"); return madeUnavailable(); }
      if (a.value.bytes > MADE_TEXT_MAX) return refuse(413, "text_too_long", "That script is over 64 KiB.");
      const file = await openObject(m[2]!, a.value.bytes);
      if (!file) return refuse(404, "not_script", "That is not this piece's script.");
      let bytes: Uint8Array;
      try { bytes = await readBytes(file.fh, 0, a.value.bytes); }
      catch (err) { if (!(err instanceof Refused)) throw err; log("made: an object came up short"); return refuse(404, "not_script", "That is not this piece's script."); }
      finally { await file.fh.close().catch(() => {}); }
      // The bytes are the hash, or nothing is said: a swapped file never reaches him as his script.
      if (createHash("sha256").update(bytes).digest("hex") !== m[2]) { log("made: a text object does not match its hash"); return refuse(404, "not_script", "That is not this piece's script."); }
      let body: string;
      try { body = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { log("made: a text object is not UTF-8"); return refuse(404, "not_script", "That is not this piece's script."); }
      return json({ text: body }, 200, { ...MEDIA_HEADERS, "content-type": "application/json" });
    }
    return refuse(404, "no_such_route", "No such route.");
  }
  const isMadePathKnown = (p: string) => RE.active.test(p) || RE.view.test(p) || RE.text.test(p);

  /** The review log's half of a piece's view: every note, and for the version open now, where play opens, what played, the gate. */
  function reviewHalf(r: ReadView): ReviewHalf | undefined {
    const rv = reviewLog();
    if (!rv) return undefined;
    const c = r.current;
    const video = c ? c.media.some((m) => m.kind === "rendition") : false;
    const pl = c && video ? rv.playedOf(r.piece, c.role, c.v) : null;
    // A stored note the contract refuses is left out of the view, never the whole view (said in the log, with the count).
    let dropped = 0;
    const notes = rv.notesOf(r.piece).filter((n) => { try { decodeMadeNote(n); return true; } catch (err) { if (!(err instanceof MadeRefused)) throw err; dropped++; return false; } });
    if (dropped) log(`made: ${dropped} stored notes failed the contract and were left out of a view`);
    return { notes, position: c && video ? rv.position(r.piece, c.role, c.v) : null, played: pl?.played ?? null, gate: pl ? { end_served: pl.end_served } : null };
  }

  /** A board row's due time: when he moved its open ask to the board with Later, and that ask is still the open one. */
  async function dueOf(piece: string, stage: Stage): Promise<string | null> {
    const later = reviewLog()?.laterOf(piece);
    if (!later || stage !== "ready") return null;
    const a = await ask({ op: "view", piece }, "view", readView);
    return a && a.ok && a.value.piece === piece && a.value.ask?.id === later.ask ? later.t : null;
  }

  // ── His half: notes, withdraw, whole, watched, seen, later (§ 6.1, build step 2.4) ─────────────────────
  async function post(req: Request, p: string, who: { node: string | null }, remoteIp: string): Promise<Response> {
    const rv = reviewLog();
    if (!rv) return madeUnavailable();
    const body = await readJsonBody(req);
    if (body instanceof Response) return body;
    const piece = (RE.notes.exec(p) ?? RE.note.exec(p) ?? RE.act.exec(p))![1]!;
    const a = await ask({ op: "view", piece }, "view", readView);
    if (a === null) return madeUnavailable();
    if (!a.ok) return a.error === "not_found" ? refuse(404, "not_found", "No such piece.") : madeUnavailable();
    if (a.value.piece !== piece) { log("made: hub-made answered for another piece"); return madeUnavailable(); }
    const r = a.value;
    // The device is the door's own name for the caller, never a word from the body.
    const node = who.node ?? remoteIp, device = deviceName(who.node);
    const nowMs = now().getTime();
    try {
      if (RE.notes.test(p)) {
        const o = obj(body, "note");
        strict.keys(o, ["role", "v", "at", "text", "via", "client_id"]);
        const role = oneOf(o.role, ROLES, "role"), v = int(o.v, 1, 99, "v");
        const via = oneOf(o.via, ["voice", "typed"] as const, "via");
        const clientId = typeof o.client_id === "string" && CLIENT_ID_RE.test(o.client_id) ? o.client_id : no("client_id");
        if (typeof o.text !== "string" || o.text.length > 4 * NOTE_RAW_MAX) return refuse(400, "bad_text", "A note is 1 to 280 characters of text.");
        const words = noteText(o.text);
        if (!words) return refuse(400, "bad_text", "A note is 1 to 280 characters of text.");
        const land = landable(r, role, v, nowMs);
        if (!land) return refuse(409, "not_current", "That version is not the one open now.");
        const at = readAt(o.at, role, land);
        if (at === OUT_OF_RANGE) return refuse(400, "out_of_range", "That moment is not inside this version.");
        const res = rv.upsertNote(piece, { role, v, at, text: words.text, hidden: words.hidden, via, client_id: clientId, node, device });
        if (!res.ok) return res.code === "too_many_notes" ? refuse(409, "too_many_notes", "A version holds at most 30 notes.") : refuse(409, res.code, res.code === "note_closed" ? "That note is no longer open." : "That client_id belongs to another note.");
        log(res.created ? "made: a note was saved" : "made: a note was updated");
        return json(res.note, res.created ? 201 : 200);
      }
      const nm = RE.note.exec(p);
      if (nm) {
        strict.keys(obj(body, "body"), []);
        const res = rv.closeNote(piece, Number(nm[2]), nm[3] as "withdraw" | "whole", node, device);
        if (!res.ok) return res.code === "no_such_note" ? refuse(404, "no_such_note", "No such note on this piece.") : refuse(409, "note_closed", "That note is no longer open.");
        log(nm[3] === "withdraw" ? "made: a note was withdrawn" : "made: a note was made whole-cut");
        return json(res.note);
      }
      const act = RE.act.exec(p)![2] as "watched" | "seen" | "later";
      if (act === "later") {
        strict.keys(obj(body, "body"), []);
        if (!r.ask) return refuse(409, "no_ask", "Nothing on this piece is waiting for you.");
        const due = rv.later(piece, r.ask.id, node, device);
        log("made: an ask was moved to the board");
        return json({ due });
      }
      if (act === "seen") {
        const o = obj(body, "seen");
        strict.keys(o, ["v", "what"]);
        const v = int(o.v, 1, 99, "v"), what = oneOf(o.what, ["thumb", "desc_end"] as const, "what");
        const c = r.current;
        if (!r.ask || !c || c.v !== v || c.role !== "final" || !c.package) return refuse(409, "not_current", "That is not a final open now with something to publish.");
        rv.seen(piece, { v, what, node, device });
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }
      // watched: {v, position_ms, spans}, folded in memory, written at most once a minute per version per device.
      const o = obj(body, "watched");
      strict.keys(o, ["v", "position_ms", "spans"]);
      const v = int(o.v, 1, 99, "v");
      const role = r.current && r.current.v === v && PRESENTER_OF[r.current.role] === "video" ? r.current.role
        : [...r.asks].reverse().find((x) => x.v === v && x.role !== null && PRESENTER_OF[x.role] === "video" && x.closing === "superseded")?.role ?? null;
      const land = role ? landable(r, role, v, nowMs) : null;
      if (!role || !land || land.ms === null) return refuse(409, "not_current", "That version is not the one open now.");
      const len = land.ms;
      const position = int(o.position_ms, 0, len, "position_ms");
      const spans = arr(o.spans, "spans", SPANS_MAX).map((x, k) => { const y = arr(x, `spans[${k}]`, 2, 2); const s0 = int(y[0], 0, len, "span start"), s1 = int(y[1], s0, len, "span end"); return [s0, s1] as Span; });
      rv.watched(piece, { role, v, node, device, position_ms: position, spans, ended: position >= len - END_SLACK_MS });
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    } catch (err) {
      if (err instanceof ReviewFull) return refuse(507, "review_full", "The hub's review log is full. Nothing was saved.");
      if (err instanceof TooManyWrites) return refuse(429, "too_many_writes", "This device is saving too often. Nothing was saved; try again in a few seconds.", { "retry-after": "5" });
      if (err instanceof IllFormed) return refuse(400, "bad_text", "That text is not well-formed.");
      if (err instanceof Refused) return refuse(400, "bad_request", "That body is not one this route reads.");
      throw err;
    }
  }

  /** Write the review log's waiting rows: the door calls this when it closes. */
  const close = () => { review?.flush(); };

  return { handle, available, close, streams: () => new Map(streams) };
}

export type MadeDoor = ReturnType<typeof madeDoor>;
