/**
 * logic.ts: every decision the app makes that does not need a browser.
 *
 * app.ts owns the elements and the network; this module owns the rules: how a stream event changes the
 * reply being written, when a card may settle, when Approve may be pressed, what a device is called, what
 * the app says when something goes wrong. It touches no browser API, so test/client.test.ts runs it
 * directly. Everything the hub sends passes through a shape check here before app.ts trusts it.
 */

// ── What the hub sends ──────────────────────────────────────────────────────

export type Role = "user" | "assistant" | "system";
export type RowStatus = "interrupted" | "error" | "approval" | "approved" | "denied" | "expired" | "stopped";

export interface Row {
  id: number;
  ts: string;
  role: Role;
  device: string;
  turn: number;
  text: string;
  status?: RowStatus;
  code?: string;
  client_id?: string;
}

export interface Approval {
  id: number;
  tool: string;
  detail: string;
  hash: string;
  expires: string;
  /** Counted by the hub. Absent on an older hub, when the app counts them itself. */
  lines?: number;
  chars?: number;
  /** The hub's risk labels, in its own words (native PLAN A2). Absent on an older hub. No label never means safe. */
  risk?: string[];
}

export type ItemKind = "reply" | "interrupted" | "error" | "approval" | "brief" | "alert";

export interface Item {
  id: number;
  ts: string;
  kind: ItemKind | string;
  turn: number;
  row_id: number;
  title: string;
  approval?: Approval;
}

export interface FeedState {
  items: Item[];
  last_finished: { row_id: number; ts: string; title: string } | null;
}

export interface Health {
  voice: boolean;
  /** A run is in progress on the hub, from any device. Absent on an older hub. */
  busy: boolean | null;
  queued: number | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const ROLES: readonly string[] = ["user", "assistant", "system"];
const STATUSES: readonly string[] = ["interrupted", "error", "approval", "approved", "denied", "expired", "stopped"];

/** One thread row, or null when the hub sent something that is not one. */
export function asRow(v: unknown): Row | null {
  if (!isObj(v) || !isInt(v.id) || !isStr(v.ts) || !isStr(v.role) || !ROLES.includes(v.role) || !isInt(v.turn) || !isStr(v.text)) return null;
  const row: Row = { id: v.id, ts: v.ts, role: v.role as Role, device: isStr(v.device) ? v.device : "unknown", turn: v.turn, text: v.text };
  if (isStr(v.status) && STATUSES.includes(v.status)) row.status = v.status as RowStatus;
  if (isStr(v.code)) row.code = v.code;
  if (isStr(v.client_id)) row.client_id = v.client_id;
  return row;
}

/** The rows of a /thread answer, oldest first. A malformed row is dropped, never trusted. */
export function asRows(v: unknown): Row[] {
  if (!isObj(v) || !Array.isArray(v.rows)) throw new Error("The hub's thread answer has no rows.");
  return v.rows.map(asRow).filter((r): r is Row => r !== null).sort((a, b) => a.id - b.id);
}

function asApproval(v: unknown): Approval | null {
  if (!isObj(v) || !isInt(v.id) || !isStr(v.tool) || !isStr(v.detail) || !isStr(v.hash) || !isStr(v.expires)) return null;
  const a: Approval = { id: v.id, tool: v.tool, detail: v.detail, hash: v.hash, expires: v.expires };
  if (isInt(v.lines) && v.lines >= 0) a.lines = v.lines;
  if (isInt(v.chars) && v.chars >= 0) a.chars = v.chars;
  // At most 16 labels of at most 80 characters, or none at all: a malformed list is dropped, never shown in part.
  if (Array.isArray(v.risk) && v.risk.length <= 16 && v.risk.every((r) => isStr(r) && r.length > 0 && r.length <= 80)) a.risk = [...(v.risk as string[])];
  return a;
}

/** The labels a card shows above its counts. The app adds none of its own. */
export const riskLabels = (a: Approval): string[] => a.risk ?? [];

/** How a thread row is drawn. */
export type RowStyle = "user" | "assistant" | "alert" | "event";
/** The device the door writes the Mac's alerts under. */
export const ALERT_DEVICE = "vigil";
/**
 * Every row from the alert device is an alert line, whatever its role: until native PLAN A12 the door stored
 * alerts as assistant rows, and an alert must never be drawn or announced as Sentinel's reply (ISC-217).
 * The same rule as the native app's RowStyle.
 */
export function rowStyle(r: Row): RowStyle {
  if (r.device.toLowerCase() === ALERT_DEVICE) return "alert";
  if (r.role === "user") return "user";
  if (r.role === "assistant") return "assistant";
  return "event";
}

/** A /feed answer. An approval item whose approval object is malformed is dropped: a card with no exact action is never shown. */
export function asFeed(v: unknown): FeedState {
  if (!isObj(v) || !Array.isArray(v.items)) throw new Error("The hub's feed answer has no items.");
  const items: Item[] = [];
  for (const raw of v.items) {
    if (!isObj(raw) || !isInt(raw.id) || !isStr(raw.ts) || !isStr(raw.kind) || !isInt(raw.turn) || !isInt(raw.row_id) || !isStr(raw.title)) continue;
    const item: Item = { id: raw.id, ts: raw.ts, kind: raw.kind, turn: raw.turn, row_id: raw.row_id, title: raw.title };
    if (raw.kind === "approval") {
      const a = asApproval(raw.approval);
      if (!a) continue;
      item.approval = a;
    }
    items.push(item);
  }
  const lf = v.last_finished;
  const last = isObj(lf) && isInt(lf.row_id) && isStr(lf.ts) && isStr(lf.title) ? { row_id: lf.row_id, ts: lf.ts, title: lf.title } : null;
  return { items, last_finished: last };
}

export function asHealth(v: unknown): Health {
  if (!isObj(v)) throw new Error("The hub's health answer is not an object.");
  return {
    voice: v.voice === true,
    busy: typeof v.busy === "boolean" ? v.busy : null,
    queued: isInt(v.queued) && v.queued >= 0 ? v.queued : null,
  };
}

/** What a failed request said about itself, read defensively: `{"error":{"code","message"}}` or `{"error":"code"}`. */
export function errorOf(v: unknown): { code: string; message: string } {
  if (isObj(v)) {
    if (isObj(v.error)) return { code: isStr(v.error.code) ? v.error.code : "", message: isStr(v.error.message) ? v.error.message : "" };
    if (isStr(v.error)) return { code: v.error, message: "" };
  }
  return { code: "", message: "" };
}

// ── The /ask stream ─────────────────────────────────────────────────────────

export type StreamEvent =
  | { type: "accepted"; id: number; turn: number; client_id: string | null }
  | { type: "duplicate"; id: number; turn: number }
  | { type: "delta"; text: string }
  | { type: "boundary" }
  | { type: "approval" }
  | { type: "approval_closed" }
  | { type: "queued"; ahead: number }
  | { type: "activity"; tool: string }
  | { type: "tick" }
  | { type: "done"; reply_id: number | null; turn: number | null }
  | { type: "error"; code: string; message: string; reply_id: number | null };

/** One NDJSON line to an event. Unknown types and malformed lines are null: they change nothing on screen. */
export function parseEvent(line: string): StreamEvent | null {
  let v: unknown;
  try { v = JSON.parse(line); } catch { return null; }
  if (!isObj(v) || !isStr(v.type)) return null;
  switch (v.type) {
    case "accepted": return isInt(v.id) && isInt(v.turn) ? { type: "accepted", id: v.id, turn: v.turn, client_id: isStr(v.client_id) ? v.client_id : null } : null;
    case "duplicate": return isInt(v.id) && isInt(v.turn) ? { type: "duplicate", id: v.id, turn: v.turn } : null;
    case "delta": return isStr(v.text) ? { type: "delta", text: v.text } : null;
    case "boundary": return { type: "boundary" };
    case "approval": return { type: "approval" };
    case "approval_closed": return { type: "approval_closed" };
    case "queued": return { type: "queued", ahead: isInt(v.ahead) && v.ahead >= 0 ? v.ahead : 0 };
    case "activity": return isStr(v.tool) ? { type: "activity", tool: v.tool } : null;
    case "tick": return { type: "tick" };
    case "done": return { type: "done", reply_id: isInt(v.reply_id) ? v.reply_id : null, turn: isInt(v.turn) ? v.turn : null };
    case "error": return { type: "error", code: isStr(v.code) ? v.code : "error", message: isStr(v.message) ? v.message : "The run failed.", reply_id: isInt(v.reply_id) ? v.reply_id : null };
    default: return null;
  }
}

/**
 * The reply being written, as the stream has described it so far.
 * sending: the message has not been accepted yet. detached: the stream is gone but the hub is still working.
 */
export type Phase = "sending" | "queued" | "thinking" | "working" | "writing" | "detached" | "done" | "failed";

export interface Live {
  phase: Phase;
  text: string;
  ahead: number;
  tool: string | null;
  turn: number | null;
  rowId: number | null;
  replyId: number | null;
  error: { code: string; message: string } | null;
}

export const freshLive = (): Live => ({ phase: "sending", text: "", ahead: 0, tool: null, turn: null, rowId: null, replyId: null, error: null });

/** How one event changes the reply being written. Pure: the caller keeps the result. */
export function step(live: Live, ev: StreamEvent): Live {
  const terminal = live.phase === "done" || live.phase === "failed";
  switch (ev.type) {
    case "accepted": return { ...live, turn: ev.turn, rowId: ev.id, phase: live.phase === "sending" ? "thinking" : live.phase };
    case "duplicate": return { ...live, turn: ev.turn, rowId: ev.id, phase: "detached" };
    case "queued": return terminal ? live : { ...live, phase: "queued", ahead: ev.ahead };
    case "activity": return terminal ? live : { ...live, phase: "working", tool: ev.tool };
    case "delta": return terminal ? live : { ...live, phase: "writing", tool: null, text: live.text + ev.text };
    // A new message of the same reply: everything shown stays, and the next one starts after a blank line.
    case "boundary": return terminal || !live.text || live.text.endsWith("\n\n") ? live : { ...live, text: live.text.replace(/\n?$/, "\n\n") };
    case "done": return { ...live, phase: "done", replyId: ev.reply_id };
    case "error": return { ...live, phase: "failed", error: { code: ev.code, message: ev.message }, replyId: ev.reply_id };
    default: return live; // tick, approval, approval_closed: liveness and side effects only
  }
}

/** The stored reply joins the streamed messages with a blank line; the bubble must end up with the same words. */
export const streamedText = (live: Live): string => live.text.replace(/\s+$/, "");

/** A row that ends the turn the live bubble is showing. An approval row for that turn does not (ISC-95). */
export function endsTurn(row: Row, turn: number | null): boolean {
  if (turn === null || row.turn !== turn) return false;
  if (row.role === "assistant") return true;
  return row.role === "system" && (row.status === "error" || row.status === "interrupted");
}

const TOOL_WORDS: Record<string, string> = {
  Bash: "Running a command",
  Read: "Reading a file",
  Edit: "Editing a file",
  MultiEdit: "Editing a file",
  Write: "Editing a file",
  NotebookEdit: "Editing a file",
  WebSearch: "Searching the web",
  WebFetch: "Reading a page",
};

/** A tool's name as a person would say it; null for a tool with no plain name. */
export const toolWords = (tool: string | null): string | null => (tool ? TOOL_WORDS[tool] ?? null : null);

/** The words shown on the live bubble (ISC-102). Empty while text is arriving: the text itself says it. */
export function liveStatus(live: Live): string {
  switch (live.phase) {
    case "sending": return "Sending";
    case "queued": return live.ahead > 0 ? `Waiting behind ${live.ahead}` : "Up next";
    case "thinking": return "Thinking";
    case "working": { const w = toolWords(live.tool); return w ? `Working: ${w}` : "Working"; }
    case "writing": return "";
    case "detached": return "Still working on the hub";
    case "done": return "";
    case "failed": return live.error?.code === "stopped" ? "Stopped" : "Failed";
  }
}

/** A stream that has said nothing for this long (ticks count) is treated as dead and the app resyncs. */
export const STREAM_SILENCE_MS = 20_000;
export const streamDead = (lastEventAt: number, now: number): boolean => now - lastEventAt > STREAM_SILENCE_MS;

/** A fresh id for one message: [A-Za-z0-9_-], at most 64 characters, unique enough for one person. */
export function newClientId(now: number, random: () => number): string {
  let tail = "";
  while (tail.length < 12) tail += Math.floor(random() * 36).toString(36);
  return `c${now.toString(36)}-${tail}`.slice(0, 64);
}
export const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

// ── The composer ────────────────────────────────────────────────────────────

/** What the one control beside the box is. Send is never offered on an empty box (ISC-106). */
export type Slot = "stop" | "send" | "talk" | "send-off";
export function slotFor(o: { text: string; running: boolean; voice: boolean }): Slot {
  if (o.running) return "stop";
  if (o.text.trim()) return "send";
  return o.voice ? "talk" : "send-off";
}

/** Hold-to-talk release. Shorter than this is a tap, not speech. */
export const TAP_MS = 350;
export const MIN_SPEECH_BYTES = 1200;
export type Release = "hint" | "nothing" | "transcribe";
/** ISC-97: before the microphone is ready nothing was recorded, so nothing is sent; a short tap explains the gesture. */
export function onRelease(o: { ready: boolean; heldMs: number; bytes: number }): Release {
  if (o.heldMs < TAP_MS) return "hint";
  if (!o.ready) return "nothing";
  return o.bytes < MIN_SPEECH_BYTES ? "hint" : "transcribe";
}

/** The listening timer, m:ss. */
export function clockOf(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// ── What the app says (ISC-96, ISC-101) ─────────────────────────────────────

export const RECONNECTING = "Reconnecting…";
export type Failure = "offline" | "unconfirmed" | "refused" | "identity" | "server";

/** The poll lost the hub. It never says a message will go later: nothing is sent without his tap. */
export const offlineNotice = (boxHasText: boolean): string =>
  boxHasText ? "Can't reach the hub. Your message is still in the box, not sent." : RECONNECTING;

/** A send that did not go through. The words are always still in the box. */
export function sendFailedNotice(kind: Failure, detail = ""): string {
  switch (kind) {
    case "offline": return "Not sent: the hub can't be reached. Your message is still in the box.";
    case "unconfirmed": return "The connection dropped before the hub confirmed your message. It's still in the box; sending it again won't double it.";
    case "refused": return "The hub refused this device. Open the app from a device signed in to your Tailscale account.";
    case "identity": return "The hub couldn't confirm it's you just now. Try again in a moment.";
    case "server": return detail ? `Not sent: ${detail}` : "Not sent: the hub didn't accept it. Your message is still in the box.";
  }
}

/** The background read of the hub failed. Same rule: nothing here promises a later send. */
export function connNotice(kind: Failure, boxHasText: boolean, detail = ""): string {
  if (kind === "offline" || kind === "unconfirmed") return offlineNotice(boxHasText);
  if (kind === "server") return detail ? `The hub had a problem: ${detail}` : "The hub had a problem. Trying again.";
  return sendFailedNotice(kind);
}

/** What an HTTP answer means for the person: 503 identity_unavailable is "try again", never "refused" (ISC-101). */
export function failureOf(status: number, code: string): Failure {
  if (status === 503 && code === "identity_unavailable") return "identity";
  if (status === 403 || status === 421) return "refused";
  return "server";
}

// ── Devices (ISC-103) ───────────────────────────────────────────────────────

const DEVICE_NAMES: Record<string, string> = {
  iphone: "iPhone",
  ipad: "iPad",
  mac: "Mac",
  windows: "Windows PC",
  android: "Android phone",
  browser: "Browser",
};

/** The kind part of a device id this app makes ("iphone-k3x9"). */
export function deviceKind(ua: string): string {
  if (/iPhone/.test(ua)) return "iphone";
  if (/iPad/.test(ua)) return "ipad";
  if (/Android/.test(ua)) return "android";
  if (/Macintosh/.test(ua)) return "mac";
  if (/Windows/.test(ua)) return "windows";
  return "browser";
}

/** A stored device string as a person would name it, or null when it names no device we know. */
export function deviceName(device: string): string | null {
  const kind = device.toLowerCase().split("-")[0] ?? "";
  return DEVICE_NAMES[kind] ?? null;
}

/** "on your iPhone", "in your browser", "on another device". Never the internal id. */
export function onDevice(device: string): string {
  if (device === "hub") return "on the hub";
  const name = deviceName(device);
  if (!name) return "on another device";
  return name === "Browser" ? "in your browser" : `on your ${name}`;
}

/** The one-line event shown for a system row (approval history, failures, interruptions). */
export function eventText(row: Row): string {
  switch (row.status) {
    case "approved": return `You approved this ${onDevice(row.device)}.`;
    case "denied": return `You denied this ${onDevice(row.device)}. It was not done.`;
    case "expired": return "Not answered in time, so it was not done.";
    case "approval": return `Asked to ${actionSummary(row.text)}`;
    // The hub's own text for these names the device by its stored id, so the words are made here instead.
    case "stopped": return `You stopped this ${onDevice(row.device)}.`;
    default: return row.text;
  }
}

/** The first line of an action, as a short clause: "Run this command:" becomes "run this command". */
export function actionSummary(detail: string): string {
  const first = (detail.split("\n").find((l) => l.trim()) ?? "act").trim().replace(/[:.]\s*$/, "");
  const lower = first.charAt(0).toLowerCase() + first.slice(1);
  return lower.length > 80 ? `${lower.slice(0, 79).trimEnd()}…` : lower;
}

// ── Time ────────────────────────────────────────────────────────────────────

const startOfDay = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const DAY_MS = 86_400_000;

/** Whole calendar days from ts back to now (0 today, 1 yesterday). */
export function daysAgo(ts: string, now: Date): number {
  return Math.round((startOfDay(now) - startOfDay(new Date(ts))) / DAY_MS);
}

export const clockTime = (ts: string): string => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

export function dayLabel(ts: string, now: Date): string {
  const n = daysAgo(ts, now);
  if (n <= 0) return "Today";
  if (n === 1) return "Yesterday";
  const d = new Date(ts);
  if (n < 7) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], d.getFullYear() === now.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** Messages within this gap share one time. */
export const GROUP_MS = 5 * 60_000;

/**
 * The separator to draw before a row, or null when it groups with the one before.
 * A new day reads "Today · 2:25 PM"; a gap of five minutes or more reads "2:25 PM".
 */
export function separator(prevTs: string | null, ts: string, now: Date): { day: boolean; label: string } | null {
  if (prevTs === null || startOfDay(new Date(prevTs)) !== startOfDay(new Date(ts))) return { day: true, label: `${dayLabel(ts, now)} · ${clockTime(ts)}` };
  if (new Date(ts).getTime() - new Date(prevTs).getTime() >= GROUP_MS) return { day: false, label: clockTime(ts) };
  return null;
}

/** A card's age: "just now", "4 min ago", "2 h ago", "Yesterday", then the date. */
export function relTime(ts: string, now: Date): string {
  const mins = Math.floor((now.getTime() - new Date(ts).getTime()) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 24 * 60 && daysAgo(ts, now) === 0) return `${Math.floor(mins / 60)} h ago`;
  return dayLabel(ts, now);
}

// ── The feed ────────────────────────────────────────────────────────────────

/** ISC-107: waiting approvals first, oldest first so they are answered in the order they were asked; then everything else, newest first. */
export function orderFeed(items: Item[]): Item[] {
  const approvals = items.filter((i) => i.kind === "approval" && i.approval).sort((a, b) => a.id - b.id);
  const rest = items.filter((i) => i.kind !== "approval").sort((a, b) => b.id - a.id);
  return [...approvals, ...rest];
}

/** A kind label only for the exceptions; an ordinary reply needs none. */
export function kindLabel(kind: string): string | null {
  if (kind === "error") return "Failed";
  if (kind === "interrupted") return "Interrupted";
  if (kind === "approval") return "Approval";
  if (kind === "brief") return "Today";
  if (kind === "alert") return "Alert";
  return null;
}

/** "1 approval waiting", "3 approvals waiting". */
export const approvalsWaiting = (n: number): string => `${n} approval${n === 1 ? "" : "s"} waiting`;

/** What can be painted from the device's own copy at first paint (ISC-104). Approvals never are: a stale one could be answered. */
export function cacheable(state: FeedState): FeedState {
  return { items: state.items.filter((i) => i.kind !== "approval"), last_finished: state.last_finished };
}

/** ISC-94: a reply's card settles once 60% of the reply, or of the viewport when the reply is taller, has been on screen. */
export const SETTLE_SHARE = 0.6;
export function shouldSettle(visiblePx: number, heightPx: number, viewportPx: number): boolean {
  if (heightPx <= 0 || viewportPx <= 0) return false;
  return visiblePx + 0.5 >= Math.min(heightPx, viewportPx) * SETTLE_SHARE;
}

/** How long Undo stays offered after a dismiss; the settle call waits this long. */
export const UNDO_MS = 4000;

// ── Approval cards (ISC-80, ISC-83, ISC-98) ─────────────────────────────────

/** The card's size line. The hub's own counts win; an older hub's card is counted here. */
export function approvalSize(a: Approval): { lines: number; chars: number; label: string } {
  const lines = a.lines ?? a.detail.split("\n").length;
  const chars = a.chars ?? [...a.detail].length;
  return { lines, chars, label: `${lines} line${lines === 1 ? "" : "s"} · ${chars.toLocaleString("en-US")} character${chars === 1 ? "" : "s"}` };
}

/** The end of a scroller is on screen. Two pixels of slack for sub-pixel layout. */
export const atEnd = (scrollTop: number, clientHeight: number, scrollHeight: number): boolean => scrollHeight - scrollTop - clientHeight <= 2;

/** Buttons on a card that just appeared or moved do nothing for this long. */
export const INERT_MS = 1500;
export const armed = (now: number, since: number): boolean => now - since >= INERT_MS;

/** Approve may be pressed only when the whole action has been on screen and the card has held still. */
export const canApprove = (o: { endSeen: boolean; now: number; since: number }): boolean => o.endSeen && armed(o.now, o.since);

/** The countdown on a waiting approval, repainted every second from the app's own timer. */
export function countdown(expires: string, now: number): string {
  const s = Math.max(0, Math.round((new Date(expires).getTime() - now) / 1000));
  return s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} left` : "Closing";
}

/** The words a button's accessible name carries after its verb, so a screen reader hears which card it belongs to. */
export function subject(text: string, max = 60): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat || "this card";
}

// ── The thread ──────────────────────────────────────────────────────────────

/** Rows from an earlier page that are truly earlier than what is on screen, oldest first. */
export function olderRows(rows: Row[], firstShownId: number): Row[] {
  return rows.filter((r) => r.id < firstShownId).sort((a, b) => a.id - b.id);
}

/** Close enough to the end that new text should keep the view at the end. */
export const nearBottom = (scrollTop: number, clientHeight: number, scrollHeight: number): boolean => scrollHeight - scrollTop - clientHeight < 120;

/** The turn a run on the hub is answering, when one is running and its answer has not arrived: the last user row with no ending row. */
export function openTurn(rows: Row[]): number | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.role === "user") return rows.some((x) => endsTurn(x, r.turn)) ? null : r.turn;
  }
  return null;
}
