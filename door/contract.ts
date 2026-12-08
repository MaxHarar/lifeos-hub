/**
 * contract.ts: the version numbers and feature names the door serves in /health (native PLAN § 2.1, addition A1).
 *
 * The native app reads these to decide what it may use: it turns a feature on only when the door names it
 * (ISA ISC-164), and it treats a missing `api` as 0, "the 2026-12-06 door". The tests read the same constants,
 * so /health and the recorded contract (native/contract/shapes.json) cannot drift apart.
 */

/** The shape of the routes and stream events. 1 is the door that serves this file. */
export const API_VERSION = 1;

/**
 * The card kinds the door may send. Catalog 1 is the six kinds the feed has always had (door/feed.ts `KINDS`);
 * catalog 2 adds Sentinel's `question` (research THESIS.md § 5.4). A door with Sentinel's cards off can never
 * send a question, so it says catalog 1.
 */
export const CATALOG_VERSION = 2;

/**
 * A named ability. The app never infers one from a version number. `made` is the made-things routes (views,
 * media, playlists, the review routes); `made_post` is the post approval, named only once `hub-post` reports a
 * verified credential (MEDIA-DESIGN § 3.4). The door has no `hub-post` yet, so it never names `made_post`.
 */
export type Feature = "approval_input" | "focus" | "questions" | "made" | "made_post";

/**
 * What decides the features: whether approval cards are on, whether Sentinel's own cards are (HUB_SENTINEL_UI),
 * and whether hub-made answers on its socket. `made` and `madePost` are optional so a door that has never heard
 * of made things says exactly what it said before.
 */
export interface ContractFacts { approvals: boolean; sentinelUi: boolean; made?: boolean; madePost?: boolean }

/** The features this door offers, in a fixed order. */
export function features(f: ContractFacts): Feature[] {
  const out: Feature[] = [];
  // Every approval card carries the door's risk labels and, up to 6,000 characters, the canonical input its hash covers (A2).
  if (f.approvals) out.push("approval_input");
  // A run may name a task for the app to open (A10) and raise a question card (A11).
  if (f.sentinelUi) out.push("focus", "questions");
  // Made things: only while hub-made answers. Posting rides on made, never alone.
  if (f.made) out.push("made");
  if (f.made && f.madePost) out.push("made_post");
  return out;
}

export const catalogOf = (f: ContractFacts): number => (f.sentinelUi ? CATALOG_VERSION : 1);

/**
 * Names no door response may ever use, as a key or as a kind (native SECURITY.md S18). The approval card, the
 * lock screen, setup and enrollment, the network settings and the copy and link sheets are compiled code in the
 * app; nothing the door sends may describe them. `approval` is not reserved: it is a kind the door sends today.
 */
export const RESERVED_NAMES = [
  "approval_ui", "approval_card", "lock", "lock_screen", "setup", "enroll", "enrollment",
  "network", "network_settings", "sheet", "copy_sheet", "link_sheet",
  // The player and its controls are compiled code too (MEDIA-DESIGN § 3.4).
  "player", "player_ui", "media_ui",
] as const;

// ── Made things (MEDIA-DESIGN § 3; build step 2.1) ──────────────────────────────────────────────────────
//
// This half of the file is what the door sends about made things, and the one decoder every client runs on it.
// It imports nothing, so the web app can bundle it for the browser. The value lists below are the record's own
// (door/made-record.ts ROLES, ASKS, …) written out here; test/made-contract.test.ts holds each one equal to the
// record's, so they cannot drift.
//
// Decoding is an allow-list (F14): every object decodes against its declared keys, and any other key refuses
// the whole view. There is no deny-list of address words: a `thumbnail_url` is refused because it is not one of
// the keys, not because of what it says. Hashes whole-match 64 lowercase hex, UTF-8 length 64.

export const MADE_ROLES = ["script", "frames", "draft", "final", "thumb", "captions", "narration"] as const;
export type MadeRole = (typeof MADE_ROLES)[number];
export const MADE_PRESENTERS = ["document", "images", "video"] as const;
export type MadePresenter = (typeof MADE_PRESENTERS)[number];
export const MADE_ASKS = ["read", "look", "watch", "fix", "space"] as const;
export type MadeAsk = (typeof MADE_ASKS)[number];
export const MADE_VERBS = ["make_narration", "render_all_shots", "render_final", "post", "mark_ready"] as const;
export type MadeVerb = (typeof MADE_VERBS)[number];
export const MADE_STAGES = ["writing", "checking_facts", "narrating", "waiting_mac", "rendering", "assembling", "sending", "checking", "ready", "revising", "decided", "uploading", "processing", "scheduled", "public", "failed", "held", "dropped"] as const;
export type MadeStage = (typeof MADE_STAGES)[number];
export const MADE_FAIL_CODES = ["render_failed", "check_failed", "mac_space", "bundle_refused", "lint_refused", "upload_failed", "processing_failed", "locked_private", "card_too_long", "hub_space"] as const;
export type MadeFailCode = (typeof MADE_FAIL_CODES)[number];
export const MADE_MEDIA_KINDS = ["rendition", "poster", "frame", "thumb"] as const;
export const MADE_MIMES = ["video/mp4", "image/jpeg"] as const;
export const MADE_UNITS = ["shot", "mb", "check"] as const;
/** How an ask closed, as a view shows it: the record's closings and `later` (the card moved to the board). `approved` is never reused for a taste call (W3). */
export const MADE_CLOSINGS = ["sent_back", "decided", "post_approved", "retried", "resolved", "superseded", "dropped", "later"] as const;
export type MadeClosing = (typeof MADE_CLOSINGS)[number];
export const MADE_YT_STATES = ["uploading", "processing", "scheduled", "public", "failed", "locked_private"] as const;
export const MADE_OUTSIDE = ["web", "mail", "browser", "connector"] as const;
export const MADE_CHANGES = ["shot", "narration", "mix", "words", "thumb"] as const;
export const MADE_RECORD_STATES = ["done", "running", "waiting"] as const;

/** The only way a byte is named. Never an address. */
export interface MadeMedia {
  sha256: string;
  kind: (typeof MADE_MEDIA_KINDS)[number];
  mime: (typeof MADE_MIMES)[number];
  bytes: number;                      // 1 .. 2_000_000_000 (a JPEG at most 5_000_000)
  w?: number; h?: number;             // at most 1920 x 1080
  ms?: number;                        // renditions only, 1 .. 3_600_000
}
export interface MadeFrame extends MadeMedia { i: number; label: string; at_ms: number }
export interface MadeChange { from_ms: number; to_ms: number; what: (typeof MADE_CHANGES)[number]; shot?: number }
/** One version as the view shows it (§ 3.3 `Version`). */
export interface MadeVersion {
  role: MadeRole; v: number; pkg: number;
  presenter: MadePresenter; made_at: string;
  video?: { renditions: MadeMedia[]; ms: number };   // full rendition first
  poster?: MadeMedia;
  frames?: MadeFrame[];
  text?: { sha256: string; words: number };         // body from GET /made/<piece>/text/<sha>
  changed?: MadeChange[];
}
/** publish_at: the slot code computed for it; null until a slot is computed (the series planner is not built). */
export interface MadePackage { title: string; thumb: MadeMedia; description: string; tags: string[]; publish_at: string | null }
export interface MadeFact { n: number; claim: string; verdict: "supported" | "softened" | "cut"; host: string; year: string | null; quote: string; checkable: boolean }
export type MadeNoteAt = { ms: number } | { frame: number } | { para: number } | { field: "title" | "description" | "thumb" | "tags" } | null;
export interface MadeNote {
  n: number; role: MadeRole; v: number; at: MadeNoteAt;
  text: string; via: "voice" | "typed"; device: string; made: string;
  state: "open" | "sent" | "withdrawn";
  answer?: { text: string; now_ms?: number };
}
/** GET /made/<piece>, at most 256 KiB (§ 3.3). */
export interface MadeView {
  piece: string; title: string; series: string | null;
  stage: MadeStage; since: string;
  /** The open ask; null when nothing waits on him. A fix or space ask may name no version, and carries its code (the fix words need it). */
  ask: { id: number; ask: MadeAsk; role: MadeRole | null; v: number | null; verb: MadeVerb | null; code: MadeFailCode | null } | null;
  settled: { closing: MadeClosing; device: string; at: string } | null;
  newer: { role: MadeRole; v: number } | null;
  outside: Array<(typeof MADE_OUTSIDE)[number]>;
  current: MadeVersion | null;
  history: Array<{ role: MadeRole; v: number; at: string; line: string }>;
  notes: MadeNote[];
  facts: MadeFact[];
  package: MadePackage | null;
  published: { state: (typeof MADE_YT_STATES)[number]; publish_at: string | null; video_id: string | null } | null;
  record: Array<{ stage: MadeStage; at: string | null; state: (typeof MADE_RECORD_STATES)[number] }>;
  progress: { done: number; total: number; unit: (typeof MADE_UNITS)[number] } | null;
  eta_s: number | null;
  cost: { usd_api: number; mac_min: number } | null;
  position: { ms: number; device: string; at: string } | null;
  played: { claimed_ms: number; served_ms: number; end_at: string | null; device: string } | null;
  gate: { end_served: boolean } | null;
  can: { stop: boolean; drop: boolean; retry: boolean };
  tickets?: Record<string, string>;
}
/** One board row of GET /made/active (§ 6.1), at most 20. `words` comes from the door's stage table. */
export interface MadeActiveRow {
  piece: string; title: string; stage: MadeStage; words: string;
  done?: number; total?: number; unit?: (typeof MADE_UNITS)[number];
  since: string; due: string | null;
}
/** The `made` field of a feed item of kind `made` (§ 3.2). */
export interface MadeFeedItem {
  piece: string; ask: MadeAsk; role?: MadeRole; v?: number;
  facts: { ms?: number; count?: number; words?: number; facts?: number; replaces?: { v: number; notes: number; answered: number } };
  code?: MadeFailCode;
}

/** The most a piece view may weigh, and the most a text body may (§ 6.1). */
export const MADE_VIEW_MAX = 256 * 1024;
export const MADE_TEXT_MAX = 64 * 1024;
export const MADE_ACTIVE_MAX = 20;

/** A made object that is not exactly what this contract declares. The client refuses the item or the view. */
export class MadeRefused extends Error { constructor(why: string) { super(why); this.name = "MadeRefused"; } }
const refused = (why: string): never => { throw new MadeRefused(why); };

/**
 * Code points that draw nothing or change how the text around them draws: door/made-strict.ts MADE_HIDDEN,
 * written out here so this file imports nothing (the test holds the two equal).
 */
export const MADE_HIDDEN_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x0008], [0x000b, 0x001f], [0x007f, 0x009f], [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c],
  [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f],
  [0x2800, 0x2800], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfffb],
  [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0000, 0xe0fff],
];
const hidden = (s: string): boolean => { for (const ch of s) { const cp = ch.codePointAt(0)!; if (MADE_HIDDEN_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)) return true; } return false; };

type Obj = Record<string, unknown>;
const isPlain = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
/** The object, with exactly the required keys and at most the optional ones. */
function keyed(v: unknown, what: string, required: readonly string[], optional: readonly string[] = []): Obj {
  if (!isPlain(v)) return refused(`${what} is not an object`);
  for (const k of required) if (!Object.hasOwn(v, k)) refused(`${what} is missing ${k}`);
  for (const k of Object.keys(v)) if (!required.includes(k) && !optional.includes(k)) refused(`${what} holds an unknown key`);
  return v;
}
const list = (v: unknown, what: string, max: number): unknown[] => (Array.isArray(v) && v.length <= max ? v : refused(`${what} is not a list of at most ${max}`));
const whole = (v: unknown, lo: number, hi: number, what: string): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= lo && v <= hi ? v : refused(`${what} is not a whole number from ${lo} to ${hi}`));
const pick = <T extends string>(v: unknown, from: readonly T[], what: string): T => (typeof v === "string" && (from as readonly string[]).includes(v) ? (v as T) : refused(`${what} is not a known value`));
const flag = (v: unknown, what: string): boolean => (typeof v === "boolean" ? v : refused(`${what} is not true or false`));
/** Words: 1..max code points, well formed, no hidden character, one line unless `multiline`. Never markup: the client draws it as typed. */
function words(v: unknown, max: number, what: string, multiline = false): string {
  if (typeof v !== "string" || v.length === 0 || !v.isWellFormed()) return refused(`${what} is not text`);
  if (Array.from(v).length > max) refused(`${what} is longer than ${max} characters`);
  if (hidden(v)) refused(`${what} holds a hidden character`);
  if (!multiline && /[\n\r\t]/.test(v)) refused(`${what} must be one line`);
  return v;
}
const MADE_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const time = (v: unknown, what: string): string => (typeof v === "string" && MADE_ISO_RE.test(v) && !Number.isNaN(Date.parse(v)) ? v : refused(`${what} is not a UTC time`));
const orNull = <T>(v: unknown, read: (x: unknown) => T): T | null => (v === null ? null : read(v));
/** Whole-match and length (F14): exactly 64 lowercase hex characters, never a prefix of something longer. */
export const isMadeSha = (v: unknown): v is string => typeof v === "string" && v.length === 64 && /^[0-9a-f]{64}$/.test(v);
export const isMadePiece = (v: unknown): v is string => typeof v === "string" && v.length === 26 && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(v);
const hash = (v: unknown, what: string): string => (isMadeSha(v) ? v : refused(`${what} is not a sha256`));
const piece = (v: unknown, what: string): string => (isMadePiece(v) ? v : refused(`${what} is not a piece id`));

export function decodeMadeMedia(v: unknown, what = "media"): MadeMedia {
  const o0 = isPlain(v) ? v : refused(`${what} is not an object`);
  const kind = pick(o0.kind, MADE_MEDIA_KINDS, `${what}.kind`);
  const o = keyed(v, what, ["sha256", "kind", "mime", "bytes"], kind === "rendition" ? ["w", "h", "ms"] : ["w", "h"]);
  const mime = pick(o.mime, MADE_MIMES, `${what}.mime`);
  if ((kind === "rendition") !== (mime === "video/mp4")) refused(`${what}: a ${kind} cannot be ${mime}`);
  const m: MadeMedia = { sha256: hash(o.sha256, `${what}.sha256`), kind, mime, bytes: whole(o.bytes, 1, mime === "image/jpeg" ? 5_000_000 : 2_000_000_000, `${what}.bytes`) };
  if (o.w !== undefined) m.w = whole(o.w, 1, 1920, `${what}.w`);
  if (o.h !== undefined) m.h = whole(o.h, 1, 1080, `${what}.h`);
  if (o.ms !== undefined) m.ms = whole(o.ms, 1, 3_600_000, `${what}.ms`);
  return m;
}

function decodeVersion(v: unknown, what: string): MadeVersion {
  const o = keyed(v, what, ["role", "v", "pkg", "presenter", "made_at"], ["video", "poster", "frames", "text", "changed"]);
  const out: MadeVersion = { role: pick(o.role, MADE_ROLES, `${what}.role`), v: whole(o.v, 1, 99, `${what}.v`), pkg: whole(o.pkg, 0, 99, `${what}.pkg`), presenter: pick(o.presenter, MADE_PRESENTERS, `${what}.presenter`), made_at: time(o.made_at, `${what}.made_at`) };
  if (o.video !== undefined) {
    const x = keyed(o.video, `${what}.video`, ["renditions", "ms"]);
    const renditions = list(x.renditions, `${what}.video.renditions`, 2).map((m, k) => decodeMadeMedia(m, `${what}.video.renditions[${k}]`));
    if (!renditions.length || renditions.some((m) => m.kind !== "rendition")) refused(`${what}.video holds renditions only`);
    out.video = { renditions, ms: whole(x.ms, 1, 3_600_000, `${what}.video.ms`) };
  }
  if (o.poster !== undefined) { out.poster = decodeMadeMedia(o.poster, `${what}.poster`); if (out.poster.kind !== "poster") refused(`${what}.poster is not a poster`); }
  if (o.frames !== undefined) out.frames = list(o.frames, `${what}.frames`, 60).map((f, k) => {
    const x = keyed(f, `${what}.frames[${k}]`, ["sha256", "kind", "mime", "bytes", "i", "label", "at_ms"], ["w", "h"]);
    const { i, label, at_ms, ...rest } = x;
    const m = decodeMadeMedia(rest, `${what}.frames[${k}]`);
    if (m.kind !== "frame") refused(`${what}.frames[${k}] is not a frame`);
    return { ...m, i: whole(i, 1, 60, `${what}.frames[${k}].i`), label: words(label, 80, `${what}.frames[${k}].label`), at_ms: whole(at_ms, 0, 3_600_000, `${what}.frames[${k}].at_ms`) };
  });
  if (o.text !== undefined) { const x = keyed(o.text, `${what}.text`, ["sha256", "words"]); out.text = { sha256: hash(x.sha256, `${what}.text.sha256`), words: whole(x.words, 0, 1_000_000, `${what}.text.words`) }; }
  if (o.changed !== undefined) out.changed = list(o.changed, `${what}.changed`, 200).map((c, k) => {
    const x = keyed(c, `${what}.changed[${k}]`, ["from_ms", "to_ms", "what"], ["shot"]);
    const ch: MadeChange = { from_ms: whole(x.from_ms, 0, 3_600_000, `${what}.changed[${k}].from_ms`), to_ms: whole(x.to_ms, 0, 3_600_000, `${what}.changed[${k}].to_ms`), what: pick(x.what, MADE_CHANGES, `${what}.changed[${k}].what`) };
    if (x.shot !== undefined) ch.shot = whole(x.shot, 1, 999, `${what}.changed[${k}].shot`);
    return ch;
  });
  return out;
}

/**
 * Whether a string passes the contract's own rule for a note's words (1..max code points, well formed, no hidden
 * character, one line). The door holds a note to this before it saves it, so it never stores what a view refuses.
 */
export function isMadeWords(v: unknown, max: number): v is string {
  try { words(v, max, "words"); return true; } catch (err) { if (err instanceof MadeRefused) return false; throw err; }
}

/** One note, decoded against the allow-list, or MadeRefused. The door drops a stored note that fails this from a view. */
export const decodeMadeNote = (v: unknown): MadeNote => decodeNote(v, "note");

function decodeNote(v: unknown, what: string): MadeNote {
  const o = keyed(v, what, ["n", "role", "v", "at", "text", "via", "device", "made", "state"], ["answer"]);
  let at: MadeNoteAt = null;
  if (o.at !== null) {
    const a = isPlain(o.at) ? o.at : refused(`${what}.at is not an object`);
    const k = Object.keys(a);
    if (k.length !== 1) refused(`${what}.at names one place`);
    if (k[0] === "ms") at = { ms: whole(a.ms, 0, 3_600_000, `${what}.at.ms`) };
    else if (k[0] === "frame") at = { frame: whole(a.frame, 1, 60, `${what}.at.frame`) };
    else if (k[0] === "para") at = { para: whole(a.para, 1, 10_000, `${what}.at.para`) };
    else if (k[0] === "field") at = { field: pick(a.field, ["title", "description", "thumb", "tags"] as const, `${what}.at.field`) };
    else refused(`${what}.at holds an unknown key`);
  }
  const n: MadeNote = { n: whole(o.n, 1, 1_000_000, `${what}.n`), role: pick(o.role, MADE_ROLES, `${what}.role`), v: whole(o.v, 1, 99, `${what}.v`), at, text: words(o.text, 280, `${what}.text`), via: pick(o.via, ["voice", "typed"] as const, `${what}.via`), device: words(o.device, 40, `${what}.device`), made: time(o.made, `${what}.made`), state: pick(o.state, ["open", "sent", "withdrawn"] as const, `${what}.state`) };
  if (o.answer !== undefined) {
    const x = keyed(o.answer, `${what}.answer`, ["text"], ["now_ms"]);
    n.answer = { text: words(x.text, 140, `${what}.answer.text`), ...(x.now_ms !== undefined ? { now_ms: whole(x.now_ms, 0, 3_600_000, `${what}.answer.now_ms`) } : {}) };
  }
  return n;
}

function decodeFact(v: unknown, what: string): MadeFact {
  const o = keyed(v, what, ["n", "claim", "verdict", "host", "year", "quote", "checkable"]);
  const host = typeof o.host === "string" && o.host.length <= 253 && /^[a-z0-9.-]+$/.test(o.host) ? o.host : refused(`${what}.host is not a host name`);
  const year = orNull(o.year, (y) => (typeof y === "string" && /^\d{4}$/.test(y) ? y : refused(`${what}.year is not a year`)));
  return { n: whole(o.n, 1, 60, `${what}.n`), claim: words(o.claim, 280, `${what}.claim`), verdict: pick(o.verdict, ["supported", "softened", "cut"] as const, `${what}.verdict`), host, year, quote: words(o.quote, 280, `${what}.quote`), checkable: flag(o.checkable, `${what}.checkable`) };
}

/** A piece view, decoded against the allow-list, or MadeRefused. The door runs its own answer through this before sending it. */
export function decodeMadeView(raw: unknown): MadeView {
  const o = keyed(raw, "view", ["piece", "title", "series", "stage", "since", "ask", "settled", "newer", "outside", "current", "history", "notes", "facts", "package", "published", "record", "progress", "eta_s", "cost", "position", "played", "gate", "can"], ["tickets"]);
  const view: MadeView = {
    piece: piece(o.piece, "view.piece"),
    title: words(o.title, 80, "view.title"),
    series: orNull(o.series, (s) => (typeof s === "string" && /^[a-z0-9-]{1,40}$/.test(s) ? s : refused("view.series is not a slug"))),
    stage: pick(o.stage, MADE_STAGES, "view.stage"),
    since: time(o.since, "view.since"),
    ask: orNull(o.ask, (a) => { const x = keyed(a, "view.ask", ["id", "ask", "role", "v", "verb", "code"]); if ((x.role === null) !== (x.v === null)) refused("view.ask: role and v go together"); return { id: whole(x.id, 1, 1_000_000_000, "view.ask.id"), ask: pick(x.ask, MADE_ASKS, "view.ask.ask"), role: orNull(x.role, (r) => pick(r, MADE_ROLES, "view.ask.role")), v: orNull(x.v, (n) => whole(n, 1, 99, "view.ask.v")), verb: orNull(x.verb, (b) => pick(b, MADE_VERBS, "view.ask.verb")), code: orNull(x.code, (c) => pick(c, MADE_FAIL_CODES, "view.ask.code")) }; }),
    settled: orNull(o.settled, (s) => { const x = keyed(s, "view.settled", ["closing", "device", "at"]); return { closing: pick(x.closing, MADE_CLOSINGS, "view.settled.closing"), device: words(x.device, 40, "view.settled.device"), at: time(x.at, "view.settled.at") }; }),
    newer: orNull(o.newer, (n) => { const x = keyed(n, "view.newer", ["role", "v"]); return { role: pick(x.role, MADE_ROLES, "view.newer.role"), v: whole(x.v, 1, 99, "view.newer.v") }; }),
    outside: list(o.outside, "view.outside", 4).map((s, k) => pick(s, MADE_OUTSIDE, `view.outside[${k}]`)),
    current: orNull(o.current, (c) => decodeVersion(c, "view.current")),
    history: list(o.history, "view.history", 200).map((h, k) => { const x = keyed(h, `view.history[${k}]`, ["role", "v", "at", "line"]); return { role: pick(x.role, MADE_ROLES, `view.history[${k}].role`), v: whole(x.v, 1, 99, `view.history[${k}].v`), at: time(x.at, `view.history[${k}].at`), line: words(x.line, 140, `view.history[${k}].line`) }; }),
    notes: list(o.notes, "view.notes", 600).map((n, k) => decodeNote(n, `view.notes[${k}]`)),
    facts: list(o.facts, "view.facts", 60).map((f, k) => decodeFact(f, `view.facts[${k}]`)),
    package: orNull(o.package, (p) => {
      const x = keyed(p, "view.package", ["title", "thumb", "description", "tags", "publish_at"]);
      const thumb = decodeMadeMedia(x.thumb, "view.package.thumb");
      if (thumb.kind !== "thumb") refused("view.package.thumb is not a thumbnail");
      return { title: words(x.title, 100, "view.package.title"), thumb, description: words(x.description, 3000, "view.package.description", true), tags: list(x.tags, "view.package.tags", 15).map((t, k) => words(t, 30, `view.package.tags[${k}]`)), publish_at: orNull(x.publish_at, (t) => time(t, "view.package.publish_at")) };
    }),
    published: orNull(o.published, (p) => { const x = keyed(p, "view.published", ["state", "publish_at", "video_id"]); return { state: pick(x.state, MADE_YT_STATES, "view.published.state"), publish_at: orNull(x.publish_at, (t) => time(t, "view.published.publish_at")), video_id: orNull(x.video_id, (s) => (typeof s === "string" && /^[A-Za-z0-9_-]{11}$/.test(s) ? s : refused("view.published.video_id is not a YouTube id"))) }; }),
    record: list(o.record, "view.record", 200).map((r, k) => { const x = keyed(r, `view.record[${k}]`, ["stage", "at", "state"]); return { stage: pick(x.stage, MADE_STAGES, `view.record[${k}].stage`), at: orNull(x.at, (t) => time(t, `view.record[${k}].at`)), state: pick(x.state, MADE_RECORD_STATES, `view.record[${k}].state`) }; }),
    progress: orNull(o.progress, (p) => { const x = keyed(p, "view.progress", ["done", "total", "unit"]); const total = whole(x.total, 1, 1_000_000, "view.progress.total"); return { done: whole(x.done, 0, total, "view.progress.done"), total, unit: pick(x.unit, MADE_UNITS, "view.progress.unit") }; }),
    eta_s: orNull(o.eta_s, (e) => whole(e, 0, 7 * 86_400, "view.eta_s")),
    cost: orNull(o.cost, (c) => { const x = keyed(c, "view.cost", ["usd_api", "mac_min"]); const usd = typeof x.usd_api === "number" && Number.isFinite(x.usd_api) && x.usd_api >= 0 && x.usd_api <= 100_000 ? x.usd_api : refused("view.cost.usd_api is not dollars"); return { usd_api: usd, mac_min: whole(x.mac_min, 0, 10_000_000, "view.cost.mac_min") }; }),
    position: orNull(o.position, (p) => { const x = keyed(p, "view.position", ["ms", "device", "at"]); return { ms: whole(x.ms, 0, 3_600_000, "view.position.ms"), device: words(x.device, 40, "view.position.device"), at: time(x.at, "view.position.at") }; }),
    played: orNull(o.played, (p) => { const x = keyed(p, "view.played", ["claimed_ms", "served_ms", "end_at", "device"]); return { claimed_ms: whole(x.claimed_ms, 0, 3_600_000, "view.played.claimed_ms"), served_ms: whole(x.served_ms, 0, 3_600_000, "view.played.served_ms"), end_at: orNull(x.end_at, (t) => time(t, "view.played.end_at")), device: words(x.device, 40, "view.played.device") }; }),
    gate: orNull(o.gate, (g) => { const x = keyed(g, "view.gate", ["end_served"]); return { end_served: flag(x.end_served, "view.gate.end_served") }; }),
    can: (() => { const x = keyed(o.can, "view.can", ["stop", "drop", "retry"]); return { stop: flag(x.stop, "view.can.stop"), drop: flag(x.drop, "view.can.drop"), retry: flag(x.retry, "view.can.retry") }; })(),
  };
  if (o.tickets !== undefined) {
    const t = isPlain(o.tickets) ? o.tickets : refused("view.tickets is not an object");
    const out: Record<string, string> = {};
    for (const [k, x] of Object.entries(t)) out[hash(k, "view.tickets key")] = typeof x === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(x) ? x : refused("view.tickets holds a bad ticket");
    view.tickets = out;
  }
  // A hash the view names is the only hash a client may fetch: every one must be one the view itself shows.
  if (view.ask && view.current && (view.current.role !== view.ask.role || view.current.v !== view.ask.v)) refused("view.current is not the version asked about");
  return view;
}

/** The rows of GET /made/active, decoded, or MadeRefused. */
export function decodeMadeActive(raw: unknown): MadeActiveRow[] {
  return list(raw, "rows", MADE_ACTIVE_MAX).map((r, k) => {
    const x = keyed(r, `rows[${k}]`, ["piece", "title", "stage", "words", "since", "due"], ["done", "total", "unit"]);
    const row: MadeActiveRow = { piece: piece(x.piece, `rows[${k}].piece`), title: words(x.title, 80, `rows[${k}].title`), stage: pick(x.stage, MADE_STAGES, `rows[${k}].stage`), words: words(x.words, 160, `rows[${k}].words`), since: time(x.since, `rows[${k}].since`), due: orNull(x.due, (t) => time(t, `rows[${k}].due`)) };
    if ((x.done === undefined) !== (x.total === undefined) || (x.done === undefined) !== (x.unit === undefined)) refused(`rows[${k}]: done, total and unit go together`);
    if (x.total !== undefined) { row.total = whole(x.total, 1, 1_000_000, `rows[${k}].total`); row.done = whole(x.done, 0, row.total, `rows[${k}].done`); row.unit = pick(x.unit, MADE_UNITS, `rows[${k}].unit`); }
    return row;
  });
}

/** The `made` field of a feed item, decoded, or MadeRefused (the client then draws the unknown-kind line, ISC-218). */
export function decodeMadeFeedItem(raw: unknown): MadeFeedItem {
  const o = keyed(raw, "made", ["piece", "ask", "facts"], ["role", "v", "code"]);
  const item: MadeFeedItem = { piece: piece(o.piece, "made.piece"), ask: pick(o.ask, MADE_ASKS, "made.ask"), facts: {} };
  if ((o.role === undefined) !== (o.v === undefined)) refused("made: role and v go together");
  if (o.role !== undefined) { item.role = pick(o.role, MADE_ROLES, "made.role"); item.v = whole(o.v, 1, 99, "made.v"); }
  if (o.code !== undefined) { if (item.ask !== "fix" && item.ask !== "space") refused("made: only a fix or space card carries a code"); item.code = pick(o.code, MADE_FAIL_CODES, "made.code"); }
  const f = keyed(o.facts, "made.facts", [], ["ms", "count", "words", "facts", "replaces"]);
  if (f.ms !== undefined) item.facts.ms = whole(f.ms, 1, 3_600_000, "made.facts.ms");
  if (f.count !== undefined) item.facts.count = whole(f.count, 0, 1_000, "made.facts.count");
  if (f.words !== undefined) item.facts.words = whole(f.words, 0, 1_000_000, "made.facts.words");
  if (f.facts !== undefined) item.facts.facts = whole(f.facts, 0, 60, "made.facts.facts");
  if (f.replaces !== undefined) { const r = keyed(f.replaces, "made.facts.replaces", ["v", "notes", "answered"]); item.facts.replaces = { v: whole(r.v, 1, 99, "made.facts.replaces.v"), notes: whole(r.notes, 0, 600, "made.facts.replaces.notes"), answered: whole(r.answered, 0, 600, "made.facts.replaces.answered") }; }
  return item;
}

/** The route of a hash: a compiled template over a hash that passed `isMadeSha`, never a string from a made object (M1). */
export const madeMediaPath = (sha: string): string => (isMadeSha(sha) ? `/media/${sha}` : refused("not a sha256"));
export const madePlaylistPath = (sha: string): string => (isMadeSha(sha) ? `/hls/${sha}.m3u8` : refused("not a sha256"));
