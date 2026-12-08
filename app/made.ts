/**
 * made.ts (app): the rules of made things in the web app, without a browser (MEDIA-DESIGN § 4, § 5).
 *
 * A made thing is in the app only while it needs him: one folded line at the end of the feed, read from
 * GET /made/active, and a task the surface becomes when he opens a piece, read from GET /made/<piece>. Both
 * answers go through the contract's own allow-list decoders (door/contract.ts, which imports nothing and is
 * bundled here), so the app and the door refuse exactly the same things. This file adds what the app needs on
 * top: the media addresses, the player's plan, and every word the line and the task show. No browser API here,
 * so test/client.test.ts runs it directly.
 *
 * Two rules carry the feature's safety:
 * 1. An address is built only from a hash that whole-matches 64 lowercase hex, through a template compiled here
 *    (`hlsUrl`, `mediaUrl`). No other text from the door, the model or the web reaches a `src`.
 * 2. Every string from the door stays a string: app.ts puts it on screen with textContent only.
 */
import {
  decodeMadeActive, decodeMadeView, isMadePiece, isMadeSha, MadeRefused,
  type MadeActiveRow, type MadeClosing, type MadeFact, type MadeNote, type MadeNoteAt, type MadePackage, type MadeRole, type MadeStage, type MadeVerb, type MadeVersion, type MadeView,
} from "../door/contract";

export type { MadeActiveRow, MadeFact, MadeNote, MadeNoteAt, MadePackage, MadeView };
export { MadeRefused };

// ── Addresses: built here and nowhere else ──────────────────────────────────
export const isSha = isMadeSha;
export const isPiece = isMadePiece;
/** The multivariant playlist for a version whose full rendition is `sha`. Null for anything that is not a hash. */
export const hlsUrl = (sha: unknown): string | null => (isMadeSha(sha) ? `/hls/${sha}.m3u8` : null);
/** The bytes of one part (a poster, a thumbnail). Null for anything that is not a hash. */
export const mediaUrl = (sha: unknown): string | null => (isMadeSha(sha) ? `/media/${sha}` : null);
/** The piece view. Null for anything that is not a piece id. */
export const viewUrl = (piece: unknown): string | null => (isMadePiece(piece) ? `/made/${piece}` : null);
/** The paths only an opened piece may ask for: the feed and the line never do (M6). */
export const isMediaPath = (path: string): boolean => /^\/(media|hls)\//.test(path);

// ── Reading the door's answers ──────────────────────────────────────────────
/** The board rows: the door sends `{rows: [...]}`; the bare list is read too. Throws MadeRefused for anything else. */
export function asActive(v: unknown): MadeActiveRow[] {
  const raw = typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 1 && "rows" in v ? (v as { rows: unknown }).rows : v;
  return decodeMadeActive(raw);
}
/** The piece view, or MadeRefused: the app then shows `REFUSED_VIEW` instead of guessing (F14). */
export const asView = (v: unknown): MadeView => decodeMadeView(v);
export const REFUSED_VIEW = "This version of the app can't show this piece.";

/** ISC-164: the feature is on only when /health names it. A door that does not is today's door, and the app is unchanged. */
export function hasMade(health: unknown): boolean {
  return typeof health === "object" && health !== null && Array.isArray((health as { features?: unknown }).features) && (health as { features: unknown[] }).features.includes("made");
}

// ── The folded line at the end of the feed (§ 4.2, B2) ───────────────────────
/** Stages where a piece is being worked on: not waiting on him, not finished. */
const WORKING: readonly MadeStage[] = ["writing", "checking_facts", "narrating", "waiting_mac", "rendering", "assembling", "sending", "checking", "revising", "decided", "uploading", "processing"];
/** A row waits on him when its ask is open (stage ready) or he moved it to the board with Later (`due`). */
export const waitsOnHim = (r: Pick<MadeActiveRow, "stage" | "due">): boolean => r.stage === "ready" || r.due !== null;

/**
 * "1 in flight, 1 waiting on you". Null when nothing is in flight or waiting and nothing was published or
 * scheduled today, so the feed is unchanged on a hub that is making nothing. Words only: no title, no byte.
 */
export function activeLine(rows: MadeActiveRow[]): string | null {
  const waiting = rows.filter(waitsOnHim).length;
  const flying = rows.filter((r) => !waitsOnHim(r) && WORKING.includes(r.stage)).length;
  const other = rows.length - waiting - flying;
  const parts = [flying ? `${flying} in flight` : "", waiting ? `${waiting} waiting on you` : ""].filter(Boolean);
  if (!parts.length && other) parts.push(`${other} on the board today`);
  return parts.length ? parts.join(", ") : null;
}

/**
 * One board row as two lines: the door's words (which already carry the title and the count, door/made.ts
 * stageWords), then the title only when the words do not name it, and the count only when they do not carry it.
 */
export function rowLines(r: MadeActiveRow): { main: string; sub: string | null } {
  const counted = r.done !== undefined && r.total !== undefined;
  const count = counted ? `${r.unit === "shot" ? "shot " : ""}${r.done} of ${r.total}${r.unit === "mb" ? " MB" : r.unit === "check" ? " checks" : ""}` : "";
  const sub = [r.words.includes(r.title) ? "" : r.title, counted && !r.words.includes(`${r.done} of ${r.total}`) ? count : ""].filter(Boolean).join(" · ");
  return { main: r.words, sub: sub || null };
}

/** How often the rows are read while the feature is on. Opening the feed reads them at once. */
export const MADE_IDLE_MS = 15_000;
export const activeDue = (o: { force: boolean; lastAt: number; now: number }): boolean => o.force || o.now - o.lastAt >= MADE_IDLE_MS;

// ── The player (§ 5.2, § 5.5, § 5.7) ─────────────────────────────────────────
export const HLS_MIME = "application/vnd.apple.mpegurl";
export type PlayerPlan =
  | { kind: "video"; src: string; poster: string | null; ms: number; sha: string }
  | { kind: "none"; why: "no-ask" | "not-video" | "no-hls" };

/**
 * What the presenter area shows. The `src` is built from the full rendition's hash (the first rendition, § 3.3)
 * through `hlsUrl`, and the poster through `mediaUrl`: nothing else can become an address. A browser that cannot
 * play HLS itself gets words, never a library (B3): the way to watch is Safari, which can.
 */
export function playerPlan(v: Pick<MadeView, "current">, canHls: boolean): PlayerPlan {
  const c = v.current;
  if (!c) return { kind: "none", why: "no-ask" };
  if (c.presenter !== "video" || !c.video) return { kind: "none", why: "not-video" };
  if (!canHls) return { kind: "none", why: "no-hls" };
  const full = c.video.renditions[0];
  const src = hlsUrl(full?.sha256);
  if (!full || !src) return { kind: "none", why: "not-video" };
  return { kind: "video", src, poster: c.poster?.kind === "poster" ? mediaUrl(c.poster.sha256) : null, ms: c.video.ms, sha: full.sha256 };
}

export type PlayState = "idle" | "loading" | "playing" | "paused" | "ended" | "cannot" | "purged" | "offline";
/** The presenter's words: in place of a player, or under it while it cannot show the cut. */
export const PLAYER_WORDS = {
  "no-hls": "This browser can't play the hub's video. Open it in Safari on your iPhone or Mac.",
  "not-video": "This version of the app can't show this part yet.",
  loading: "Loading the cut…",
  cannot: "This cut can't play here. Open it on your iPhone or Mac.",
  purged: "This cut is no longer on the hub.",
} as const;
/** U10: "Lost the hub at 3:12. Playback resumes when it answers." */
export const offlineWords = (ms: number): string => `Lost the hub at ${clock(ms)}. Playback resumes when it answers.`;
/** The words under the player for a state; empty when the player says it all. */
export function playWords(s: PlayState, lastMs: number): string {
  if (s === "loading") return PLAYER_WORDS.loading;
  if (s === "cannot") return PLAYER_WORDS.cannot;
  if (s === "purged") return PLAYER_WORDS.purged;
  if (s === "offline") return offlineWords(lastMs);
  return "";
}
/** A film's bytes that answer 404 or 410 were removed by retention; anything else that fails is a film this browser cannot play. */
export const failedState = (status: number | null): PlayState => (status === null ? "offline" : status === 404 || status === 410 ? "purged" : "cannot");

/** Where play opens (§ 5.7): the last place on any device, unless that is within 2 seconds of the end. */
export function startAt(position: MadeView["position"], ms: number): { ms: number; from: string | null } {
  if (!position || position.ms <= 0 || position.ms >= ms - 2000) return { ms: 0, from: null };
  const dev = deviceWord(position.device);
  return { ms: position.ms, from: `From ${clock(position.ms)}${dev ? ` (${dev})` : ""}` };
}

// ── Words ───────────────────────────────────────────────────────────────────
/** m:ss, or h:mm:ss past an hour. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}
const ROLE_WORDS: Record<MadeRole, string> = { script: "Script", frames: "Frames", draft: "Draft cut", final: "Final", thumb: "Thumbnail", captions: "Captions", narration: "Narration" };
/** "Draft cut v1", "Final v2, package v2". */
export const versionName = (role: MadeRole, v: number, pkg = 1): string => `${ROLE_WORDS[role]} v${v}${pkg > 1 ? `, package v${pkg}` : ""}`;

const STAGE_WORDS: Record<MadeStage, string> = {
  writing: "Writing the script", checking_facts: "Checking the facts", narrating: "Making the narration", waiting_mac: "Waiting for the Mac",
  rendering: "Rendering", assembling: "Assembling", sending: "Sending to the hub", checking: "Checking", ready: "Waiting for you", revising: "Revising",
  decided: "Moving on", uploading: "Uploading", processing: "YouTube is processing it", scheduled: "Scheduled", public: "Published", failed: "Failed",
  held: "Held", dropped: "Dropped",
};
export const stageWords = (s: MadeStage): string => STAGE_WORDS[s];

/** The head's second line: "Draft cut v1 · 8:12", or the stage and its count when nothing is open. */
export function headLine(v: Pick<MadeView, "current" | "stage" | "progress">): string {
  if (v.current) return [versionName(v.current.role, v.current.v, v.current.pkg), v.current.video ? clock(v.current.video.ms) : null].filter(Boolean).join(" · ");
  const p = v.progress;
  return `${stageWords(v.stage)}${p ? ` · ${p.unit === "shot" ? "shot " : ""}${p.done} of ${p.total}${p.unit === "mb" ? " MB" : p.unit === "check" ? " checks" : ""}` : ""}`;
}

const DEVICE_WORDS: Record<string, string> = { iphone: "iPhone", ipad: "iPad", mac: "Mac", android: "Android", windows: "Windows PC", browser: "browser" };
/** A device id as a person would name it ("iPhone"), never the id itself. Empty when it names no device we know. */
export const deviceWord = (device: string): string => DEVICE_WORDS[device.toLowerCase().split("-")[0] ?? ""] ?? "";

const CLOSING_WORDS: Record<MadeClosing, string> = {
  sent_back: "Sent back", decided: "Decided", post_approved: "Posting approved", retried: "Tried again", resolved: "Resolved",
  superseded: "Replaced by a newer version", dropped: "Dropped", later: "Moved to the board",
};
/** U7: "Sent back on your iPhone at 6:41 PM." The clock time is app.ts's (passed in, so this stays pure). */
export function settledLine(s: NonNullable<MadeView["settled"]>, time: string): string {
  const dev = deviceWord(s.device);
  return `${CLOSING_WORDS[s.closing]}${dev ? (dev === "browser" ? " in your browser" : ` on your ${dev}`) : ""}${time ? ` at ${time}` : ""}.`;
}
/** U1: "Final v2 is ready", with Switch beside it. */
export const newerLine = (n: NonNullable<MadeView["newer"]>): string => `${versionName(n.role, n.v)} is ready`;

const FIELD_WORDS = { title: "Title", description: "Description", thumb: "Thumbnail", tags: "Tags" } as const;
/** A note's time column: "0:48", "Whole cut", "Frame 4", "Paragraph 6", "Thumbnail". */
export function noteWhere(at: MadeNoteAt): string {
  if (at === null) return "Whole cut";
  if ("ms" in at) return clock(at.ms);
  if ("frame" in at) return `Frame ${at.frame}`;
  if ("para" in at) return `Paragraph ${at.para}`;
  return FIELD_WORDS[at.field];
}
export const noteState = (s: MadeNote["state"]): string => (s === "open" ? "Saved" : s === "sent" ? "Sent" : "Withdrawn");
/** Sentinel's answer under a note, then where the moment is now (code mapped it, the model did not). */
export const answerLines = (a: NonNullable<MadeNote["answer"]>): string[] => [`Sentinel: ${a.text}`, ...(a.now_ms !== undefined ? [`Now at ${clock(a.now_ms)}`] : [])];

/** Notes by version, oldest first, with the open version's group last even when it has none yet. */
export function noteGroups(notes: MadeNote[], current: { role: MadeRole; v: number } | null): Array<{ head: string; current: boolean; notes: MadeNote[] }> {
  const key = (n: { role: MadeRole; v: number }) => `${n.role}:${n.v}`;
  const groups = new Map<string, { role: MadeRole; v: number; notes: MadeNote[] }>();
  for (const n of notes) { const k = key(n); if (!groups.has(k)) groups.set(k, { role: n.role, v: n.v, notes: [] }); groups.get(k)!.notes.push(n); }
  const cur = current ? key(current) : null;
  if (current && cur && !groups.has(cur)) groups.set(cur, { role: current.role, v: current.v, notes: [] });
  const ordered = [...groups.entries()].sort(([a], [b]) => (a === cur ? 1 : b === cur ? -1 : 0));
  return ordered.map(([k, g]) => ({ head: k === cur ? `Notes on v${g.v}` : `Your notes on ${versionName(g.role, g.v).toLowerCase()}`, current: k === cur, notes: g.notes }));
}
export const NO_NOTES = "None yet.";

const CHANGE_WORDS = { narration: "Narration changed", mix: "Mix changed", words: "Words changed", thumb: "Thumbnail changed" } as const;
/** "0:41 to 0:58 · Shot 2 changed"; a change with no moment (words, thumbnail) is the words alone. */
export function changeLine(c: NonNullable<MadeVersion["changed"]>[number]): string {
  const what = c.what === "shot" ? `Shot ${c.shot ?? "?"} changed` : CHANGE_WORDS[c.what];
  return c.what === "thumb" || c.what === "words" ? what : `${clock(c.from_ms)} to ${clock(c.to_ms)} · ${what}`;
}
export const changeSeeks = (c: NonNullable<MadeVersion["changed"]>[number]): boolean => c.what !== "thumb" && c.what !== "words";

/** "Facts · 14 claims · 1 softened". */
export function factsHead(facts: MadeFact[]): string {
  const soft = facts.filter((f) => f.verdict === "softened").length, cut = facts.filter((f) => f.verdict === "cut").length;
  return ["Facts", `${facts.length} ${facts.length === 1 ? "claim" : "claims"}`, soft ? `${soft} softened` : "", cut ? `${cut} cut` : ""].filter(Boolean).join(" · ");
}
/** A fact's source line: "Supported · ironman.com · 2015". The host is text, never a link (§ 3.3). */
export function factMeta(f: MadeFact): string {
  return [f.verdict === "supported" ? "Supported" : f.verdict === "softened" ? "Softened" : "Cut", f.host, f.year].filter(Boolean).join(" · ");
}
/** A7, once in the record: "Sentinel read outside content for this: web". */
export const outsideLine = (o: string[]): string | null => (o.length ? `Sentinel read outside content for this: ${o.join(", ")}` : null);
export const recordState = (s: "done" | "running" | "waiting"): string => (s === "done" ? "Done" : s === "running" ? "Running" : "Waiting");

const VERB_WORDS: Record<MadeVerb, string> = { make_narration: "Make Narration", render_all_shots: "Render All Shots", render_final: "Render Final", post: "Post…", mark_ready: "Mark Ready" };
export const verbWord = (v: MadeVerb): string => VERB_WORDS[v];

/** "Publishes Thu, Dec 10, 9:00 AM ET, the series slot. Private until then." Null until code has computed a slot. */
export function publishLine(at: string | null): string | null {
  if (!at) return null;
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  return `Publishes ${d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/New_York" })} ET, the series slot. Private until then.`;
}
/** "Description, 1,412 characters". */
export const descHead = (d: string): string => `Description, ${Array.from(d).length.toLocaleString("en-US")} characters`;

// ── His notes (§ 4.4, § 6.1; build step 3.1b) ───────────────────────────────
/** A note's address on the door; null unless the piece is a piece id. */
export const notesUrl = (piece: unknown): string | null => (isMadePiece(piece) ? `/made/${piece}/notes` : null);
/** Withdraw an open note, or make it about the whole cut; null unless both the piece and the number are well formed. */
export const noteActUrl = (piece: unknown, n: unknown, act: "withdraw" | "whole"): string | null =>
  isMadePiece(piece) && typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= 1_000_000 ? `/made/${piece}/notes/${n}/${act}` : null;
/** Where he is in a film, sent while it plays (§ 5.7); null unless the piece is a piece id. */
export const watchedUrl = (piece: unknown): string | null => (isMadePiece(piece) ? `/made/${piece}/watched` : null);

/** The most characters one note holds (M17), counted as the door counts them. */
export const NOTE_MAX = 280;
/** A typed note saves after this long without a keystroke (U5), and updates in place until he leaves the field. */
export const NOTE_AUTOSAVE_MS = 2000;
/** Where play is reported, while it plays. */
export const WATCHED_EVERY_MS = 10_000;

/**
 * Note mode (W2): the composer writes notes while an ask is open on a cut this app can show, and nothing has
 * settled it on another device. Otherwise the composer talks to Sentinel as everywhere.
 */
export const noteMode = (v: Pick<MadeView, "ask" | "current" | "settled"> | null): boolean =>
  v !== null && v.ask !== null && v.settled === null && v.current !== null && v.current.presenter === "video" && v.current.role === v.ask.role && v.current.v === v.ask.v;

/**
 * The note's target for a film (U3): the playhead while it plays or sits paused mid-film; the whole cut before the
 * first play and after the end.
 */
export function noteTarget(f: { played: boolean; ended: boolean; ms: number; length: number }): MadeNoteAt {
  if (!f.played || f.ended || f.length <= 0) return null;
  return { ms: Math.min(f.length, Math.max(0, Math.round(f.ms))) };
}

const FIELD_TARGET = { title: "the title", description: "the description", thumb: "the thumbnail", tags: "the tags" } as const;
/** The composer's placeholder in note mode: "Note at 3:12", "Note on the whole cut". */
export function notePlaceholder(at: MadeNoteAt): string {
  if (at === null) return "Note on the whole cut";
  if ("ms" in at) return `Note at ${clock(at.ms)}`;
  if ("frame" in at) return `Note on frame ${at.frame}`;
  if ("para" in at) return `Note on paragraph ${at.para}`;
  return `Note on ${FIELD_TARGET[at.field]}`;
}

/** The body of POST /notes, or null when the words cannot be a note (empty, or past 280 characters). */
export function noteBody(o: { role: MadeRole; v: number; at: MadeNoteAt; text: string; via: "voice" | "typed"; clientId: string }): { role: MadeRole; v: number; at: MadeNoteAt; text: string; via: "voice" | "typed"; client_id: string } | null {
  const text = o.text.replace(/\s+/g, " ").trim();
  if (!text || Array.from(text).length > NOTE_MAX) return null;
  return { role: o.role, v: o.v, at: o.at, text, via: o.via, client_id: o.clientId };
}

/** What the bar says when a note did not save. The words stay in the box, so nothing is lost. */
export function noteFailWords(status: number | null, code: string | null): string {
  if (status === null) return "Not saved: the hub can't be reached.";
  if (code === "too_many_notes") return "Not saved: a version holds at most 30 notes.";
  if (code === "bad_text") return "Not saved: a note is 1 to 280 characters.";
  if (code === "not_current" || code === "note_closed") return "Not saved: that version is no longer open.";
  if (code === "review_full") return "Not saved: the hub's notes are full.";
  return "Not saved. Try again.";
}

/** A note his own words can still change: open, and on the version asked about now. */
export const noteOpenHere = (n: Pick<MadeNote, "state" | "role" | "v">, cur: { role: MadeRole; v: number } | null): boolean =>
  n.state === "open" && cur !== null && n.role === cur.role && n.v === cur.v;
/** Only a note with a moment can be made about the whole cut. */
export const canWholeCut = (n: Pick<MadeNote, "state" | "at">): boolean => n.state === "open" && n.at !== null && "ms" in n.at;

export type Span = [number, number];
/** Spans merged into sorted, disjoint ones. */
export function mergeSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const [a, b] of spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}

/**
 * What he played, from the film's clock while it plays: a reading that follows the last within 1.5 seconds extends
 * the span, anything else (a seek, a stall) starts a new one. `take` hands over what was played since the last take,
 * held to the version's length and to the door's 200 spans.
 */
export class PlayedSpans {
  private open: Span | null = null;
  private done: Span[] = [];
  tick(ms: number): void {
    const t = Math.max(0, Math.round(ms));
    if (this.open && t >= this.open[1] && t - this.open[1] <= 1500) { this.open[1] = t; return; }
    this.close();
    this.open = [t, t];
  }
  close(): void {
    if (this.open && this.open[1] > this.open[0]) this.done.push(this.open);
    this.open = null;
  }
  take(length: number): Span[] {
    const out = [...this.done];
    if (this.open && this.open[1] > this.open[0]) { out.push([this.open[0], this.open[1]]); this.open = [this.open[1], this.open[1]]; }
    this.done = [];
    const len = Math.max(0, Math.round(length));
    return mergeSpans(out.map(([a, b]) => [Math.min(a, len), Math.min(b, len)] as Span)).slice(-200);
  }
}

/** The body of POST /watched: the version, where he is (inside the version), what he played. */
export const watchedBody = (v: number, ms: number, length: number, spans: Span[]): { v: number; position_ms: number; spans: Span[] } =>
  ({ v, position_ms: Math.min(Math.max(0, Math.round(length)), Math.max(0, Math.round(ms))), spans });
