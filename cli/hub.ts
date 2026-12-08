#!/usr/bin/env bun
/**
 * hub.ts: the Mac terminal's window onto the hub's one Sentinel thread.
 *
 *   bun hub.ts                  talk on the one thread: the last few turns, then a prompt
 *   bun hub.ts thread [--n 20]  print the last N turns and exit
 *   bun hub.ts ask "<text>"     one message, the reply streamed, then exit
 *   bun hub.ts status           the door's health line
 *
 * It speaks to the same door as the web app (../door/door.ts) with the same requests: GET /session for the
 * token, POST /ask with the token in x-hub-token and a fresh client id per message, POST /stop, GET /thread,
 * GET /feed, GET /health. It finds the door the way CUSTOMIZATIONS/TOOLS/VigilHubSink.ts does: HUB_URL when
 * set, and otherwise the hub's own address on the tailnet, read from `tailscale status` by its device name
 * (HUB_NAME, default "hub") on HUB_PORT (default 8787). The door answers only this Mac's tailnet login, so
 * there is no credential here: the session token is asked for on each run and never stored.
 *
 * Everything the thread sends is untrusted. Every character that could drive the terminal (escape sequences,
 * C0 and C1 controls, bidirectional overrides) is removed before printing, so a reply cannot move the cursor,
 * set the title or write to the clipboard (OSC 52). Nothing from the thread is ever evaluated.
 *
 * The terminal never approves anything. An approval or question card the door raises is shown as a notice
 * that says to settle it in the app, where approvals are passkey-only.
 *
 * EXIT: 0 done · 1 the hub could not be reached or refused, or the reply did not complete · 2 usage · 130 stopped by Ctrl-C (ask)
 */
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

/** The device string this terminal writes under. The app names its kind, "mac", as "Mac". */
export const DEVICE = "mac-terminal";
const TZ = "America/New_York";
const DEFAULT_PORT = "8787";
const DEFAULT_NAME = "hub";
/** How long a plain request may take before the hub is called unreachable. */
const REQUEST_MS = 10_000;

const envMs = (k: string, fallback: number): number => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

// ── Untrusted text ──────────────────────────────────────────────────────────

/**
 * Whole escape sequences: CSI, OSC (BEL or ST ended), DCS/SOS/PM/APC (ST ended), two-character ESC forms,
 * and their 8-bit C1 forms. Removed whole, so an OSC 52 payload is not printed as text either. A string
 * sequence left open loses its payload up to the next escape or the end, as a terminal would swallow it.
 */
const SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[ -/]*[0-~]|\x9b[0-?]*[ -/]*[@-~]|\x9d[^\x07\x9c\x1b]*[\x07\x9c]?|[\x90\x98\x9e\x9f][^\x9c\x1b]*\x9c?/g;
/** Every character left that a terminal acts on: C0 but tab and newline, DEL, C1, and the bidi controls. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f؜‎‏‪-‮⁦-⁩]/g;
/** A sequence cut off at the end of a chunk, whose rest may arrive in the next one. */
const PARTIAL = /^(?:\x1b|\x1b\[[0-?]*[ -/]*|\x1b\][^\x07\x1b]*|\x1b[PX^_][^\x1b]*|\x1b[ -/]+|\x9b[0-?]*[ -/]*|\x9d[^\x07\x9c]*|[\x90\x98\x9e\x9f][^\x9c]*)$/;
const INTRODUCER = /[\x1b\x90\x98\x9b\x9d\x9e\x9f]/g;
/** The most a held-back partial sequence may grow before it is let go (cleaned). */
const HOLD_LIMIT = 4096;

/** Text from the hub made safe to print: no sequence and no control character survives. */
export function clean(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(SEQUENCE, "").replace(CONTROL, "");
}

/**
 * A reply arriving in pieces, cleaned as it comes. A sequence split across two pieces is held until it is
 * whole, so its tail never prints as stray text. clean() runs on everything let out either way, so no
 * escape character ever reaches the terminal whatever the split.
 */
export class CleanStream {
  private held = "";
  push(chunk: string): string {
    const buf = this.held + chunk;
    let last = -1;
    for (const m of buf.matchAll(INTRODUCER)) last = m.index!;
    // A \r at the very end may be the first half of \r\n.
    if (last < 0 && buf.endsWith("\r")) { this.held = "\r"; return clean(buf.slice(0, -1)); }
    if (last >= 0 && buf.length - last < HOLD_LIMIT && PARTIAL.test(buf.slice(last))) {
      this.held = buf.slice(last);
      return clean(buf.slice(0, last));
    }
    this.held = "";
    return clean(buf);
  }
  flush(): string { const out = clean(this.held); this.held = ""; return out; }
}

// ── Where the door is ───────────────────────────────────────────────────────

export interface Tailnet {
  /** running: signed in and connected. Anything else is why this Mac is not on the tailnet. */
  state: string;
  running: boolean;
  /** The hub's device on the tailnet, when it is listed. */
  hub: { ip: string; online: boolean } | null;
}

/**
 * What `tailscale status --json` says about this Mac and the hub. Exported for its test.
 *
 * A device is the hub only by facts the tailnet's control plane assigns, never by the name a device gives
 * itself: `HostName` is self-reported, so any device on the tailnet (or shared into it) could call itself
 * "hub". The hub is the one peer whose full DNS name is exactly `<name>.<this tailnet's MagicDNS suffix>`,
 * that belongs to the same user as this Mac, that is not a node shared in from another tailnet, and whose
 * address is in the tailnet range 100.64.0.0/10. Two matches means none.
 */
export function parseTailnet(out: string, name: string): Tailnet {
  type Peer = { DNSName?: unknown; TailscaleIPs?: unknown; Online?: unknown; UserID?: unknown; ShareeNode?: unknown };
  let j: { BackendState?: unknown; MagicDNSSuffix?: unknown; Self?: { UserID?: unknown }; Peer?: Record<string, Peer> };
  try { j = JSON.parse(out); } catch { return { state: "unreadable", running: false, hub: null }; }
  if (!j || typeof j !== "object") return { state: "unreadable", running: false, hub: null };
  const state = typeof j.BackendState === "string" ? j.BackendState : "unknown";
  const suffix = typeof j.MagicDNSSuffix === "string" ? j.MagicDNSSuffix.toLowerCase().replace(/\.+$/, "") : "";
  const me = j.Self?.UserID;
  const found: NonNullable<Tailnet["hub"]>[] = [];
  if (suffix && (typeof me === "number" || typeof me === "string") && /^[a-z0-9-]{1,63}$/i.test(name)) {
    const want = `${name.toLowerCase()}.${suffix}`;
    for (const peer of Object.values(j.Peer ?? {})) {
      if (!peer || typeof peer !== "object") continue;
      const dns = typeof peer.DNSName === "string" ? peer.DNSName.toLowerCase().replace(/\.+$/, "") : "";
      if (dns !== want || peer.UserID !== me || peer.ShareeNode === true) continue;
      const ips = Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs.filter((x): x is string => typeof x === "string") : [];
      const ip = ips.find(inTailnetRange);
      if (ip) found.push({ ip, online: peer.Online === true });
    }
  }
  return { state, running: state === "Running", hub: found.length === 1 ? found[0]! : null };
}

/** True for a dotted IPv4 address inside 100.64.0.0/10, the range Tailscale assigns from. */
export function inTailnetRange(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [o1, o2, o3, o4] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return o1 === 100 && o2 >= 64 && o2 <= 127 && o3 <= 255 && o4 <= 255;
}

/** The tailnet as this Mac sees it, or null when the tailscale command is not there or did not answer. */
export function readTailnet(name = process.env.HUB_NAME || DEFAULT_NAME): Tailnet | null {
  const bin = process.env.HUB_TAILSCALE_BIN || "tailscale";
  const r = spawnSync(bin, ["status", "--json"], { encoding: "utf8", timeout: 5000 });
  if (r.error || typeof r.stdout !== "string" || !r.stdout.trim()) return null;
  return parseTailnet(r.stdout, name);
}

/** The door's base URL, or the one-line reason there is none. */
export function findDoor(env: Record<string, string | undefined> = process.env, tailnet: () => Tailnet | null = readTailnet): { base: string } | { problem: string } {
  if (env.HUB_URL) {
    let u: URL;
    try { u = new URL(env.HUB_URL); } catch { return { problem: "HUB_URL is not a URL" }; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return { problem: "HUB_URL must be an http or https address" };
    return { base: env.HUB_URL.replace(/\/+$/, "") };
  }
  const port = env.HUB_PORT || DEFAULT_PORT;
  if (!/^\d{1,5}$/.test(port)) return { problem: "HUB_PORT is not a port number" };
  const t = tailnet();
  if (!t) return { problem: "not on the tailnet: the tailscale command is not available on this Mac (or set HUB_URL)" };
  if (!t.running) return { problem: `not on the tailnet: Tailscale on this Mac is ${t.state === "unreadable" ? "not answering" : t.state}; start it and sign in` };
  if (!t.hub) return { problem: `not on the tailnet: no single device of yours is named ${env.HUB_NAME || DEFAULT_NAME} on this tailnet (or set HUB_URL)` };
  return { base: `http://${t.hub.ip}:${port}` };
}

// ── Why a request failed, in one line ───────────────────────────────────────

/** A request that did not get an answer it could use. `line` is what the person reads. */
export class HubFailure extends Error {
  constructor(readonly line: string, readonly status = 0, readonly code = "") { super(line); }
}

const TAILNET_V4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/;
const onTailnet = (host: string) => TAILNET_V4.test(host) || host.startsWith("fd7a:115c:a1e0:") || host.endsWith(".ts.net");

/** A network error, read for its kind. Bun names refused connections and failed sockets in `code`. */
export function errorKind(e: unknown): "timeout" | "refused" | "other" {
  const err = e as { name?: unknown; code?: unknown; message?: unknown };
  if (err?.name === "TimeoutError" || err?.code === 23 || err?.code === "ETIMEDOUT") return "timeout";
  if (typeof err?.code === "string" && /Refused|FailedToOpenSocket|ECONNREFUSED|ECONNRESET|ConnectionClosed|EHOSTUNREACH|ENETUNREACH/i.test(err.code)) return "refused";
  return "other";
}

/** The one line for a request that never got an HTTP answer. */
export function unreachableLine(kind: "timeout" | "refused" | "other", base: string, tailnet: () => Tailnet | null = readTailnet): string {
  const u = new URL(base);
  const host = u.hostname.replace(/^\[|\]$/g, ""), at = u.host;
  if (onTailnet(host)) {
    const t = tailnet();
    if (t && !t.running) return `not on the tailnet: Tailscale on this Mac is ${t.state}; start it and sign in`;
    if (t?.hub && t.hub.ip === host && !t.hub.online) return "hub unreachable: the hub is offline on the tailnet";
    if (kind === "refused" && t?.hub?.online) return `door down: the hub is on the tailnet but nothing answers at ${at}`;
  }
  if (kind === "timeout") return `hub unreachable: no answer from ${at} within ${Math.round(REQUEST_MS / 1000)} seconds`;
  if (kind === "refused") return `door down: nothing answers at ${at}`;
  return `hub unreachable: ${at} could not be reached`;
}

/** The one line for an HTTP answer that refuses or fails. */
export function refusalLine(status: number, code: string, message: string, base: string): string {
  const said = message ? `: ${clean(message).slice(0, 200)}` : "";
  if (status === 403 && code === "not_principal") return "refused: the hub answers only the principal's tailnet login, and this Mac's is not it";
  if (status === 403 && code === "token_missing") return "refused: the hub did not accept the session token";
  if (status === 421) return `refused: the door does not answer to ${new URL(base).host}; set HUB_URL to an address it allows`;
  if (status === 503 && code === "identity_unavailable") return "door busy: it could not confirm who is calling just now; try again in a moment";
  if (status === 429) return `not sent${said || ": the hub's queue is full"}`;
  if (status >= 500) return `door error: HTTP ${status}${said}`;
  return `refused: HTTP ${status}${code ? ` ${clean(code)}` : ""}${said}`;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const isStr = (v: unknown): v is string => typeof v === "string";

function errorOf(v: unknown): { code: string; message: string } {
  if (isObj(v)) {
    if (isObj(v.error)) return { code: isStr(v.error.code) ? v.error.code : "", message: isStr(v.error.message) ? v.error.message : "" };
    if (isStr(v.error)) return { code: v.error, message: "" };
  }
  return { code: "", message: "" };
}

// ── What the hub sends ──────────────────────────────────────────────────────

export interface Row { id: number; ts: string; role: "user" | "assistant" | "system"; device: string; turn: number; text: string; status?: string; code?: string; client_id?: string }

/** One thread row, or null when the hub sent something that is not one. */
export function asRow(v: unknown): Row | null {
  if (!isObj(v) || !isInt(v.id) || !isStr(v.ts) || !isInt(v.turn) || !isStr(v.text)) return null;
  if (v.role !== "user" && v.role !== "assistant" && v.role !== "system") return null;
  const row: Row = { id: v.id, ts: v.ts, role: v.role, device: isStr(v.device) ? v.device : "unknown", turn: v.turn, text: v.text };
  if (isStr(v.status)) row.status = v.status;
  if (isStr(v.code)) row.code = v.code;
  if (isStr(v.client_id)) row.client_id = v.client_id;
  return row;
}
function asRows(v: unknown): Row[] {
  if (!isObj(v) || !Array.isArray(v.rows)) throw new HubFailure("door error: its thread answer has no rows");
  return v.rows.map(asRow).filter((r): r is Row => r !== null).sort((a, b) => a.id - b.id);
}

export interface Health { status: string; commit: string; last_message_at: string | null; features: string[]; busy: boolean | null; queued: number | null }
export function asHealth(v: unknown): Health {
  if (!isObj(v) || !isStr(v.status)) throw new HubFailure("door error: its health answer could not be read");
  return {
    status: v.status, commit: isStr(v.commit) ? v.commit : "unknown",
    last_message_at: isStr(v.last_message_at) ? v.last_message_at : null,
    features: Array.isArray(v.features) ? v.features.filter(isStr) : [],
    busy: typeof v.busy === "boolean" ? v.busy : null, queued: isInt(v.queued) ? v.queued : null,
  };
}

/** The cards that wait for him in the app: approvals and Sentinel's questions. */
export function waitingCards(v: unknown): { approvals: number; questions: number } {
  const out = { approvals: 0, questions: 0 };
  if (!isObj(v) || !Array.isArray(v.items)) return out;
  for (const i of v.items) {
    if (!isObj(i)) continue;
    if (i.kind === "approval") out.approvals++;
    else if (i.kind === "question") out.questions++;
  }
  return out;
}

export function cardsNotice(c: { approvals: number; questions: number }): string | null {
  const parts: string[] = [];
  if (c.approvals) parts.push(`${c.approvals} approval${c.approvals === 1 ? "" : "s"}`);
  if (c.questions) parts.push(`${c.questions} question${c.questions === 1 ? "" : "s"}`);
  if (!parts.length) return null;
  return `${parts.join(" and ")} waiting in the app. Settle ${c.approvals + c.questions === 1 ? "it" : "them"} there; the terminal never approves anything.`;
}

export type StreamEvent =
  | { type: "accepted"; id: number; turn: number }
  | { type: "duplicate"; id: number; turn: number }
  | { type: "queued"; ahead: number }
  | { type: "delta"; text: string }
  | { type: "boundary" }
  | { type: "activity"; tool: string }
  | { type: "approval" }
  | { type: "approval_closed"; outcome: string }
  | { type: "tick" }
  | { type: "done"; reply_id: number | null }
  | { type: "error"; code: string; message: string };

/** One NDJSON line to an event. Unknown types and malformed lines are null and change nothing. */
export function parseEvent(line: string): StreamEvent | null {
  let v: unknown;
  try { v = JSON.parse(line); } catch { return null; }
  if (!isObj(v) || !isStr(v.type)) return null;
  switch (v.type) {
    case "accepted": return isInt(v.id) && isInt(v.turn) ? { type: "accepted", id: v.id, turn: v.turn } : null;
    case "duplicate": return isInt(v.id) && isInt(v.turn) ? { type: "duplicate", id: v.id, turn: v.turn } : null;
    case "queued": return { type: "queued", ahead: isInt(v.ahead) && v.ahead >= 0 ? v.ahead : 0 };
    case "delta": return isStr(v.text) ? { type: "delta", text: v.text } : null;
    case "boundary": return { type: "boundary" };
    case "activity": return isStr(v.tool) ? { type: "activity", tool: v.tool } : null;
    case "approval": return { type: "approval" };
    case "approval_closed": return { type: "approval_closed", outcome: isStr(v.outcome) ? v.outcome : "closed" };
    case "tick": return { type: "tick" };
    case "done": return { type: "done", reply_id: isInt(v.reply_id) ? v.reply_id : null };
    case "error": return { type: "error", code: isStr(v.code) ? v.code : "error", message: isStr(v.message) ? v.message : "The run failed." };
    default: return null;
  }
}

/** A row that ends a turn: the reply, or the door's record of why there is none. An approval row does not. */
export const endsTurn = (r: Row, turn: number): boolean =>
  r.turn === turn && (r.role === "assistant" || (r.role === "system" && (r.status === "error" || r.status === "interrupted" || r.status === "stopped")));

// ── Talking to the door ─────────────────────────────────────────────────────

export class Door {
  private token = "";
  constructor(readonly base: string, private readonly tailnet: () => Tailnet | null = readTailnet) {}

  /**
   * One request. A network failure or a refusal becomes a HubFailure carrying its one-line reason.
   * The time limit covers the wait for the answer to begin; a streamed body may then take as long as the run.
   */
  async call(path: string, init: RequestInit = {}, timeoutMs = REQUEST_MS): Promise<Response> {
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), timeoutMs);
    let res: Response;
    try { res = await fetch(`${this.base}${path}`, { ...init, signal: init.signal ? AbortSignal.any([init.signal, limit.signal]) : limit.signal }); }
    catch (e) {
      if (init.signal?.aborted) throw e;
      throw new HubFailure(unreachableLine(limit.signal.aborted ? "timeout" : errorKind(e), this.base, this.tailnet));
    } finally { clearTimeout(timer); }
    if (res.ok) return res;
    const err = errorOf(await res.json().catch(() => null));
    throw new HubFailure(refusalLine(res.status, err.code, err.message, this.base), res.status, err.code);
  }
  /** A small JSON answer, read whole within the request's time limit. */
  async json(path: string): Promise<unknown> {
    const res = await this.call(path);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const LATE = Symbol("late");
    const late = new Promise<typeof LATE>((r) => { timer = setTimeout(() => r(LATE), REQUEST_MS); });
    try {
      const text = await Promise.race([res.text(), late]);
      if (text === LATE) { void res.body?.cancel().catch(() => {}); throw new HubFailure(unreachableLine("timeout", this.base, this.tailnet)); }
      return JSON.parse(text) as unknown;
    } catch (e) {
      if (e instanceof HubFailure) throw e;
      throw new HubFailure(`door error: its answer to ${path.split("?")[0]} could not be read`);
    } finally { clearTimeout(timer); }
  }
  async session(): Promise<string> {
    if (this.token) return this.token;
    const v = await this.json("/session");
    const t = isObj(v) ? v.token : undefined;
    if (!isStr(t) || !t) throw new HubFailure("door error: it gave no session token");
    this.token = t;
    return t;
  }
  /** A state-changing request. A token the door no longer knows (it restarted) is fetched again, once. */
  async post(path: string, body: unknown, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Response> {
    const send = async () => this.call(path, { method: "POST", headers: { "content-type": "application/json", "x-hub-token": await this.session() }, body: JSON.stringify(body), signal: opts.signal }, opts.timeoutMs ?? REQUEST_MS);
    try { return await send(); }
    catch (e) {
      if (!(e instanceof HubFailure) || e.code !== "token_missing") throw e;
      this.token = "";
      return send();
    }
  }
  health = async (): Promise<Health> => asHealth(await this.json("/health"));
  cards = async () => waitingCards(await this.json("/feed"));
  tail = async (n: number): Promise<Row[]> => asRows(await this.json(`/thread?tail=${n}`));
  before = async (id: number, n: number): Promise<Row[]> => asRows(await this.json(`/thread?before=${id}&limit=${n}`));
  since = async (id: number): Promise<Row[]> => asRows(await this.json(`/thread?since=${id}`));
  async stop(): Promise<boolean> {
    const v: unknown = await (await this.post("/stop", { device: DEVICE })).json().catch(() => null);
    return isObj(v) && v.stopped === true;
  }
}

// ── Printing the thread ─────────────────────────────────────────────────────

const KINDS: Record<string, string> = { iphone: "iPhone", ipad: "iPad", mac: "Mac", windows: "Windows PC", android: "Android phone", browser: "browser", phone: "phone" };

/** A stored device string as a person would say it. Never the internal id. */
export function deviceLabel(device: string): string {
  const d = device.toLowerCase();
  if (d === DEVICE) return "Mac terminal";
  if (d === "hub") return "hub";
  if (d === "vigil") return "Mac monitoring";
  return KINDS[d.split("-")[0] ?? ""] ?? "another device";
}

const EASTERN = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
/** "Mon, Dec 7, 9:42 PM ET", built from parts so no locale's joining words change it. */
export function easternTime(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "unknown time";
  const p = Object.fromEntries(EASTERN.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.weekday}, ${p.month} ${p.day}, ${p.hour}:${p.minute} ${p.dayPeriod} ET`;
}

const firstLine = (s: string) => (s.split("\n").find((l) => l.trim()) ?? "").trim();

/** One row as printed: a header line (who, on what, when) and its text, cleaned. */
export function formatRow(r: Row): string {
  const who = r.role === "user" ? "You" : r.role === "assistant" ? "Sentinel" : r.device.toLowerCase() === "vigil" ? "Alert" : "Hub";
  const head = `${who} · ${deviceLabel(r.device)} · ${easternTime(r.ts)}`;
  const text = clean(r.text);
  let body: string;
  switch (r.status) {
    case "approval": body = `Asked for approval: ${firstLine(text)} (settle it in the app)`; break;
    case "approved": body = `Approved on the ${deviceLabel(r.device)}.`; break;
    case "denied": body = `Denied on the ${deviceLabel(r.device)}. It was not done.`; break;
    case "expired": body = "Not answered in time, so it was not done."; break;
    case "stopped": body = `Stopped from the ${deviceLabel(r.device)}.`; break;
    case "error": body = `Failed: ${text}`; break;
    default: body = text;
  }
  return `${head}\n${body.replace(/\s+$/, "")}`;
}

/** The rows of the last `n` turns, oldest first. A row outside any turn (an alert, a brief) counts as one. */
export function lastTurns(rows: Row[], n: number): Row[] {
  const keyOf = (r: Row) => (r.turn > 0 ? `t${r.turn}` : `r${r.id}`);
  const keep = new Set<string>();
  for (let i = rows.length - 1; i >= 0 && keep.size < n; i--) keep.add(keyOf(rows[i]!));
  // A turn whose first rows fell off the page still prints what is there; a key seen only later is not added.
  return rows.filter((r) => keep.has(keyOf(r)));
}

/** The last `n` turns, reading back a page at a time until there are enough or the thread begins. */
async function readTurns(door: Door, n: number): Promise<Row[]> {
  let rows = await door.tail(Math.min(500, n * 4));
  for (let pages = 0; pages < 5 && rows.length; pages++) {
    const groups = new Set(rows.map((r) => (r.turn > 0 ? `t${r.turn}` : `r${r.id}`)));
    if (groups.size > n) break;
    const older = await door.before(rows[0]!.id, 200);
    if (!older.length) break;
    rows = [...older, ...rows];
  }
  return lastTurns(rows, n);
}

// ── One message and its reply ───────────────────────────────────────────────

/** Where a conversation's words go: the reply text, and notices on their own lines. */
export interface Out { reply: (text: string) => void; notice: (text: string) => void }

export interface Outcome { ok: boolean; code: string; message: string; replyId: number | null; recovered: boolean }

export function newClientId(): string {
  const tail = crypto.getRandomValues(new Uint8Array(9));
  return `t${Date.now().toString(36)}-${[...tail].map((b) => (b % 36).toString(36)).join("")}`;
}

const TOOL_WORDS: Record<string, string> = { Bash: "running a command", Read: "reading a file", Edit: "editing a file", Write: "editing a file", MultiEdit: "editing a file", WebSearch: "searching the web", WebFetch: "reading a page" };

/**
 * Send one message and write its reply as it arrives. A stream that drops after the door took the message
 * is not lost: the reply is read from /thread when it lands. A send that dropped before the door confirmed
 * it is sent once more under the same client id, which the door stores once (ISC-100).
 */
export async function converse(door: Door, text: string, out: Out, opts: { signal?: AbortSignal; clientId?: string } = {}): Promise<Outcome> {
  const clientId = opts.clientId ?? newClientId();
  const signal = opts.signal ?? new AbortController().signal;
  const silenceMs = envMs("HUB_SILENCE_MS", 45_000);
  const stream = new CleanStream();
  let shown = "";
  const write = (s: string) => { if (s) { shown += s; out.reply(s); } };
  /** The message the door took: its row id and turn. Set from inside the event handler, so held in an object. */
  const took: { at: { id: number; turn: number } | null } = { at: null };
  const aborted = new Promise<"aborted">((r) => { if (signal.aborted) r("aborted"); else signal.addEventListener("abort", () => r("aborted"), { once: true }); });
  let lastTool = "";
  const result = (ok: boolean, code: string, message: string, replyId: number | null = null, recovered = false): Outcome => {
    write(stream.flush());
    return { ok, code, message, replyId, recovered };
  };

  for (let attempt = 0; attempt < 2 && !took.at; attempt++) {
    let res: Response;
    try { res = await door.post("/ask", { text, device: DEVICE, client_id: clientId }, { signal, timeoutMs: REQUEST_MS * 3 }); }
    // The time limit covers only the wait for the stream to begin; the stream's own silence is watched below.
    catch (e) {
      if (signal.aborted) return result(false, "stopped", "Stopped before the hub took the message.");
      if (e instanceof HubFailure && e.status === 0 && attempt === 0) { await Bun.sleep(1000); continue; }
      return result(false, "not_sent", e instanceof HubFailure ? e.line : String(e));
    }
    if (!res.body) return result(false, "not_sent", "door error: it sent no reply stream");
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let ended: Outcome | null = null;
    const onLine = (line: string): Outcome | null => {
      const ev = parseEvent(line);
      if (!ev) return null;
      switch (ev.type) {
        case "accepted": case "duplicate":
          took.at = { id: ev.id, turn: ev.turn };
          return null;
        case "queued": out.notice(ev.ahead > 0 ? `Waiting behind ${ev.ahead} message${ev.ahead === 1 ? "" : "s"} on the hub.` : "Up next on the hub."); return null;
        case "delta": write(stream.push(ev.text)); return null;
        case "boundary": write(stream.flush()); if (shown && !shown.endsWith("\n\n")) write(shown.endsWith("\n") ? "\n" : "\n\n"); return null;
        case "activity": {
          const words = TOOL_WORDS[ev.tool] ?? "working";
          if (words !== lastTool) out.notice(`Sentinel is ${words}.`);
          lastTool = words;
          return null;
        }
        case "approval": out.notice("Sentinel is asking for approval. Approve or deny it in the app; the terminal never approves anything."); return null;
        case "approval_closed": out.notice(`The approval card closed: ${clean(ev.outcome)}.`); return null;
        case "tick": return null;
        case "done": return result(true, "done", "", ev.reply_id);
        // The door's own stop message names the device by its stored id; the terminal says it plainly.
        case "error": return ev.code === "stopped" ? result(false, "stopped", "The run was stopped from another device.") : result(false, clean(ev.code), clean(ev.message));
      }
    };
    try {
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const silent = new Promise<"silent">((r) => { timer = setTimeout(() => r("silent"), silenceMs); });
        const step = await Promise.race([reader.read(), silent, aborted]);
        clearTimeout(timer);
        if (step === "silent" || step === "aborted") { void reader.cancel().catch(() => {}); break; }
        if (step.done) break;
        buf += dec.decode(step.value, { stream: true });
        let nl: number;
        while (!ended && (nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          if (line.trim()) ended = onLine(line);
        }
        if (ended) { void reader.cancel().catch(() => {}); break; }
      }
      if (!ended && buf.trim()) ended = onLine(buf);
    } catch { /* the connection dropped; what the door took is decided below */ }
    if (ended) return ended;
    if (signal.aborted) return stopRun(door, out, result);
    if (!took.at && attempt === 0) out.notice("The connection dropped before the hub confirmed the message. Sending it again; it will not be doubled.");
  }
  if (!took.at) return result(false, "unconfirmed", "The hub did not confirm the message. It may not have been sent.");
  // A sequence held back when the stream dropped is dropped with it: the stored reply supplies everything after what was shown.
  stream.flush();
  return recover(door, took.at, out, signal, write, () => shown, result);
}

async function stopRun(door: Door, out: Out, result: (ok: boolean, code: string, message: string) => Outcome): Promise<Outcome> {
  try { out.notice((await door.stop()) ? "Stopped." : "Nothing was running to stop."); }
  catch (e) { out.notice(`Could not stop the run: ${e instanceof HubFailure ? e.line : String(e)}`); }
  return result(false, "stopped", "Stopped from the terminal.");
}

/** The stream is gone but the door has the message: wait for the turn's ending row and show what was not shown. */
async function recover(door: Door, at: { id: number; turn: number }, out: Out, signal: AbortSignal, write: (s: string) => void, shown: () => string, result: (ok: boolean, code: string, message: string, replyId?: number | null, recovered?: boolean) => Outcome): Promise<Outcome> {
  out.notice("The reply stream dropped. Reading the reply from the thread when it lands.");
  const pollMs = envMs("HUB_POLL_MS", 1500);
  const deadline = Date.now() + envMs("HUB_RECOVER_MS", 40 * 60_000);
  let idle = 0, misses = 0;
  const aborted = new Promise<void>((r) => { if (signal.aborted) r(); else signal.addEventListener("abort", () => r(), { once: true }); });
  while (Date.now() < deadline) {
    if (signal.aborted) return stopRun(door, out, result);
    try {
      const end = (await door.since(at.id - 1)).find((r) => endsTurn(r, at.turn));
      if (end) {
        if (end.role !== "assistant") return result(false, end.code ? clean(end.code) : end.status ?? "error", clean(end.text), end.id, true);
        write(remainder(shown(), clean(end.text)));
        return result(true, "done", "", end.id, true);
      }
      misses = 0;
      // A door that is idle and still has no ending row for this turn will not write one.
      idle = (await door.health()).busy === false ? idle + 1 : 0;
      if (idle >= 3) return result(false, "lost", "The hub is idle and has no reply for this message. Ask again.");
    } catch (e) {
      if (++misses >= 5) return result(false, "unreachable", e instanceof HubFailure ? e.line : String(e));
    }
    await Promise.race([Bun.sleep(pollMs), aborted]);
  }
  return result(false, "timeout", "No reply landed in the thread in time. It may still arrive: run `hub.ts thread`.");
}

/** What is left to print of the stored reply after the part already shown. */
export function remainder(shown: string, full: string): string {
  if (!shown) return full;
  if (full.startsWith(shown)) return full.slice(shown.length);
  return `\n[the reply as stored]\n${full}`;
}

// ── Commands ────────────────────────────────────────────────────────────────

/**
 * Writes the reply to stdout and notices to stderr. When both go to the same screen a notice starts on a line
 * of its own; when stdout is piped it carries the reply's words and nothing else.
 */
function terminalOut(): Out & { endLine: () => void } {
  let col = 0;
  const shared = Boolean(process.stdout.isTTY && process.stderr.isTTY);
  const endLine = () => { if (col) { process.stdout.write("\n"); col = 0; } };
  return {
    reply: (t) => { process.stdout.write(t); const nl = t.lastIndexOf("\n"); col = nl < 0 ? col + t.length : t.length - nl - 1; },
    notice: (t) => { if (shared) endLine(); process.stderr.write(`[${t}]\n`); },
    endLine,
  };
}

function connect(): Door {
  const found = findDoor();
  if ("problem" in found) throw new HubFailure(found.problem);
  return new Door(found.base);
}

async function cmdStatus(): Promise<number> {
  const h = await connect().health();
  const parts = [
    `hub ${clean(h.status)}`, `commit ${clean(h.commit).slice(0, 12)}`,
    `last message ${h.last_message_at ? easternTime(h.last_message_at) : "none yet"}`,
    `features: ${h.features.length ? h.features.map(clean).join(", ") : "none"}`,
    h.busy === null ? "" : h.busy ? `busy${h.queued ? `, ${h.queued} queued` : ""}` : "idle",
  ].filter(Boolean);
  process.stdout.write(`${parts.join(" · ")}\n`);
  return 0;
}

async function printCards(door: Door, out: Out): Promise<void> {
  try { const n = cardsNotice(await door.cards()); if (n) out.notice(n); } catch { /* the notice is a courtesy; the thread is what was asked for */ }
}

async function cmdThread(n: number): Promise<number> {
  const door = connect();
  const rows = await readTurns(door, n);
  process.stdout.write(rows.length ? `${rows.map(formatRow).join("\n\n")}\n` : "The thread is empty.\n");
  await printCards(door, terminalOut());
  return 0;
}

async function cmdAsk(text: string): Promise<number> {
  const door = connect();
  const out = terminalOut();
  const ac = new AbortController();
  const onInt = () => ac.abort();
  process.on("SIGINT", onInt);
  const r = await converse(door, text, out, { signal: ac.signal });
  process.off("SIGINT", onInt);
  out.endLine();
  // A stop made here was already reported as it happened.
  if (!r.ok && !ac.signal.aborted) process.stderr.write(`${r.message || r.code}\n`);
  if (r.ok) await printCards(door, out);
  return r.ok ? 0 : r.code === "stopped" ? 130 : 1;
}

async function cmdChat(history: number): Promise<number> {
  const door = connect();
  const out = terminalOut();
  const rows = await readTurns(door, history);
  if (rows.length) process.stdout.write(`${rows.map(formatRow).join("\n\n")}\n\n`);
  else process.stdout.write("The thread is empty. Say something.\n\n");
  await printCards(door, out);
  const tty = Boolean(process.stdin.isTTY);
  if (tty) process.stdout.write("Type a message and press Enter. Ctrl-C stops a reply; Ctrl-D or /quit leaves.\n");

  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: tty, prompt: "> " });
  const lines: string[] = [];
  let closed = false, wake: (() => void) | null = null;
  let current: AbortController | null = null;
  const nudge = () => { const w = wake; wake = null; w?.(); };
  rl.on("line", (l) => { lines.push(l); nudge(); });
  rl.on("close", () => { closed = true; nudge(); });
  const onInt = () => {
    if (current) { current.abort(); return; }
    out.notice("Ctrl-D or /quit leaves.");
    if (tty) rl.prompt();
  };
  rl.on("SIGINT", onInt);
  process.on("SIGINT", onInt);

  try {
    for (;;) {
      if (!lines.length) {
        if (closed) break;
        if (tty) rl.prompt();
        await new Promise<void>((r) => { wake = r; });
        continue;
      }
      const text = lines.shift()!.trim();
      if (!text) continue;
      if (text === "/quit" || text === "/exit") break;
      const mine = new AbortController();
      current = mine;
      process.stdout.write("\nSentinel\n");
      const r = await converse(door, text, out, { signal: mine.signal });
      current = null;
      out.endLine();
      // A stop made here was already reported as it happened.
      if (!r.ok && !mine.signal.aborted) out.notice(r.message || r.code);
      process.stdout.write("\n");
      await printCards(door, out);
    }
  } finally {
    process.off("SIGINT", onInt);
    rl.close();
  }
  return 0;
}

const USAGE = `Usage:
  hub.ts                     talk on the hub's one thread (Ctrl-C stops a reply, Ctrl-D or /quit leaves)
  hub.ts thread [--n 20]     print the last N turns
  hub.ts ask "<text>"        send one message and stream the reply
  hub.ts status              the door's health line

The door is HUB_URL when set, else the device named HUB_NAME (default hub) on the tailnet, port HUB_PORT (default 8787).`;

/** --n N (or -n N, --n=N), 1 to 200. Null when absent; a string when it is wrong. */
export function turnsArg(args: string[], fallback: number): number | string {
  let v: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--n" || a === "-n") v = args[++i];
    else if (a.startsWith("--n=")) v = a.slice(4);
    else return `unknown argument: ${a}`;
  }
  if (v === undefined) return fallback;
  if (!/^\d{1,3}$/.test(v) || Number(v) < 1 || Number(v) > 200) return "--n must be a number from 1 to 200";
  return Number(v);
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === undefined || cmd === "chat") {
      const n = turnsArg(rest, 4);
      if (typeof n === "string") { process.stderr.write(`${n}\n${USAGE}\n`); return 2; }
      return await cmdChat(n);
    }
    if (cmd === "thread") {
      const n = turnsArg(rest, 20);
      if (typeof n === "string") { process.stderr.write(`${n}\n${USAGE}\n`); return 2; }
      return await cmdThread(n);
    }
    if (cmd === "ask") {
      const text = rest.join(" ").trim();
      if (!text) { process.stderr.write(`ask needs the message text\n${USAGE}\n`); return 2; }
      return await cmdAsk(text);
    }
    if (cmd === "status") return rest.length ? (process.stderr.write(`${USAGE}\n`), 2) : await cmdStatus();
    if (cmd === "help" || cmd === "--help" || cmd === "-h") { process.stdout.write(`${USAGE}\n`); return 0; }
    process.stderr.write(`unknown command: ${clean(cmd)}\n${USAGE}\n`);
    return 2;
  } catch (e) {
    process.stderr.write(`${e instanceof HubFailure ? e.line : `hub.ts failed: ${(e as Error).message}`}\n`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
