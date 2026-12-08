/**
 * app.ts: the phone and browser client of the hub.
 *
 * One surface with states. The feed is what opens: only what needs Max, each a typed card, approvals first.
 * The conversation is one tap or one held button away, and is what the surface becomes when he opens a
 * card or says something. At 1100 px and wider both sit side by side. The app owns nothing: the hub holds
 * the thread and the feed, so every device shows the same thing, and a reply finished while the app was
 * closed is waiting as a card.
 *
 * Rules that can be decided without a browser live in logic.ts and are tested there. Reply text is shown
 * through markdown.ts, which builds elements and never hands text to the browser as markup. Built to
 * app.js by deploy/build-app.ts.
 */
import { plain, toDom } from "./markdown";
import * as L from "./logic";
import type { Approval, FeedState, Item, Row } from "./logic";
import * as T from "./training";
import * as M from "./made";

// ── Small things ────────────────────────────────────────────────────────────

/** localStorage is a convenience: every read and write may fail, and the app works without it. */
const store = {
  get(k: string): string | null { try { return localStorage.getItem(k); } catch { return null; } },
  set(k: string, v: string): void { try { localStorage.setItem(k, v); } catch { /* private mode or full: the app works without it */ } },
  del(k: string): void { try { localStorage.removeItem(k); } catch { /* as above */ } },
};
const KEY = { device: "hub.device", draft: "hub.draft", speak: "hub.speak", feed: "hub.feed" } as const;

const $ = <T extends HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`The page is missing #${id}.`);
  return e as T;
};
const root = document.documentElement;
const appEl = $<HTMLElement>("app"), markEl = document.getElementById("mark") as unknown as SVGSVGElement, statusEl = $<HTMLElement>("status");
const backBtn = $<HTMLButtonElement>("back"), backCount = $<HTMLElement>("back-count"), viewBtn = $<HTMLButtonElement>("view"), speakBtn = $<HTMLButtonElement>("speak");
const feedPane = $<HTMLElement>("feed-pane"), feedHead = $<HTMLElement>("feed-head"), feedEl = $<HTMLElement>("feed");
const threadEl = $<HTMLElement>("thread"), olderEl = $<HTMLElement>("older"), rowsEl = $<HTMLElement>("rows"), liveArea = $<HTMLElement>("live-area"), pill = $<HTMLButtonElement>("pill");
const waitingLine = $<HTMLButtonElement>("waiting-line"), noticeEl = $<HTMLElement>("notice"), hintEl = $<HTMLElement>("hint");
const form = $<HTMLFormElement>("composer"), box = $<HTMLTextAreaElement>("message"), listening = $<HTMLElement>("listening"), listeningText = $<HTMLElement>("listening-text");
const talkBtn = $<HTMLButtonElement>("talk"), sendBtn = $<HTMLButtonElement>("send"), stopBtn = $<HTMLButtonElement>("stop");
const toast = $<HTMLElement>("toast"), toastText = $<HTMLElement>("toast-text"), toastUndo = $<HTMLButtonElement>("toast-undo"), announcer = $<HTMLElement>("announce");

const wideQuery = matchMedia("(min-width: 1100px)");
const calmQuery = matchMedia("(prefers-reduced-motion: reduce)");
const wide = (): boolean => wideQuery.matches;
const calm = (): boolean => calmQuery.matches;

/** Fire and forget: a failed background read is reported by the next poll, never as an unhandled rejection. */
const quietly = (p: Promise<unknown>): void => { p.catch(() => {}); };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
function button(cls: string, text: string, label?: string): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  if (label) b.setAttribute("aria-label", label);
  return b;
}

const SVG_NS = "http://www.w3.org/2000/svg";
/** Icon strokes, drawn with createElementNS. Filled shapes are marked with a leading "F". */
const ICONS: Record<string, string[]> = {
  mic: ["M12 3.5a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0v-5a3 3 0 0 0-3-3z", "M5.5 11a6.5 6.5 0 0 0 13 0", "M12 17.5V21"],
  send: ["M12 19V5.5", "M6 11.5l6-6 6 6"],
  stop: ["FM7.5 6.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z"],
  back: ["M14.5 5.5L8 12l6.5 6.5"],
  close: ["M7 7l10 10", "M17 7L7 17"],
  speakerOn: ["M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4z", "M15.5 9.5a3.5 3.5 0 0 1 0 5", "M18 7a7 7 0 0 1 0 10"],
  speakerOff: ["M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4z", "M16 9.5l5 5", "M21 9.5l-5 5"],
  down: ["M12 5v14", "M6 13l6 6 6-6"],
};
function icon(name: keyof typeof ICONS): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "icon");
  for (const raw of ICONS[name]!) {
    const filled = raw.startsWith("F");
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", filled ? raw.slice(1) : raw);
    p.setAttribute("fill", filled ? "currentColor" : "none");
    if (!filled) { p.setAttribute("stroke", "currentColor"); p.setAttribute("stroke-width", "2"); p.setAttribute("stroke-linecap", "round"); p.setAttribute("stroke-linejoin", "round"); }
    svg.append(p);
  }
  return svg;
}

/** The one polite region: a finished reply is heard once, from here (ISC-108). */
function announce(text: string): void {
  announcer.textContent = "";
  // A fresh text node in a later task is what makes every screen reader read it, even when it repeats.
  setTimeout(() => { announcer.textContent = text.length > 2000 ? `${text.slice(0, 1999)}…` : text; }, 60);
}

/** Leave with a 150 ms fade, or at once when he asked for less motion. */
function leave(node: Element, then?: () => void): void {
  if (calm()) { node.remove(); then?.(); return; }
  node.classList.add("leaving");
  setTimeout(() => { node.remove(); then?.(); }, 160);
}

// ── This device ─────────────────────────────────────────────────────────────

function deviceId(): string {
  const saved = store.get(KEY.device);
  if (saved && L.CLIENT_ID.test(saved)) return saved;
  const id = `${L.deviceKind(navigator.userAgent)}-${Math.random().toString(36).slice(2, 6)}`;
  store.set(KEY.device, id);
  return id;
}
const DEVICE = deviceId();

// ── Talking to the hub ──────────────────────────────────────────────────────

class HubError extends Error {
  constructor(readonly kind: L.Failure, message = "", readonly status = 0, readonly code = "") { super(message || kind); }
}
let token = "";

async function call(path: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try { res = await fetch(path, { ...init, cache: "no-store" }); } catch { throw new HubError("offline"); }
  if (res.ok) return res;
  const err = L.errorOf(await res.json().catch(() => null));
  throw new HubError(L.failureOf(res.status, err.code), err.message, res.status, err.code);
}
async function getJson(path: string): Promise<unknown> {
  const res = await call(path);
  try { return await res.json(); } catch { throw new HubError("server", "The hub's answer could not be read."); }
}
async function ensureToken(): Promise<void> {
  if (token) return;
  const v = await getJson("/session");
  const t = typeof v === "object" && v !== null ? (v as { token?: unknown }).token : undefined;
  if (typeof t !== "string" || !t) throw new HubError("server", "The hub gave no session token.");
  token = t;
}
const jsonInit = (body: unknown, keepalive = false): RequestInit => ({
  method: "POST", keepalive,
  headers: { "content-type": "application/json", "x-hub-token": token },
  body: JSON.stringify(body),
});
/** A state-changing request. A token the hub no longer knows (it restarted) is fetched again, once. */
async function post(path: string, body: unknown, keepalive = false): Promise<Response> {
  await ensureToken();
  try { return await call(path, jsonInit(body, keepalive)); }
  catch (e) {
    if (!(e instanceof HubError) || e.code !== "token_missing") throw e;
    token = "";
    await ensureToken();
    return call(path, jsonInit(body, keepalive));
  }
}

// ── What the app says ───────────────────────────────────────────────────────

type NoticeFrom = "send" | "conn" | "voice" | "action";
let noticeFrom: NoticeFrom | null = null;
let noticeTimer = 0;
function showNotice(text: string | null, from: NoticeFrom = "action"): void {
  clearTimeout(noticeTimer);
  noticeEl.hidden = text === null;
  noticeEl.textContent = text ?? "";
  noticeFrom = text === null ? null : from;
  // A word about one action fades; a message stuck in the box, or a lost hub, stays until it is resolved.
  if (text !== null && (from === "action" || from === "voice")) noticeTimer = window.setTimeout(() => showNotice(null), 8000);
}
const clearNotice = (from: NoticeFrom): void => { if (noticeFrom === from) showNotice(null); };

let hintTimer = 0;
const HOLD_HINT = "Hold to talk, release to send";
function showHint(text: string): void {
  clearTimeout(hintTimer);
  hintEl.textContent = text; hintEl.hidden = false;
  hintTimer = window.setTimeout(() => { hintEl.hidden = true; }, 2600);
}

type Conn = "connecting" | "ok" | "down";
let conn: Conn = "connecting";
let remoteBusy = false;
type VoiceState = "idle" | "listening" | "transcribing";
let voiceState: VoiceState = "idle";
let speaking: { id: number; url: string } | null = null;

/** ISC-102: what is happening, in words, in the header at every width. Empty when nothing is. */
function headerStatus(): string {
  if (conn === "down") return "Offline";
  if (conn === "connecting") return "Connecting";
  if (voiceState === "listening") return "Listening";
  if (voiceState === "transcribing") return "Transcribing";
  if (speaking) return "Speaking";
  const own = [...ctxs].reverse().find((c) => c.bubble && !terminal(c));
  if (own) return L.liveStatus(own.live) || "Writing";
  if (remote) return "Working";
  return "";
}
function paintStatus(): void {
  const words = headerStatus();
  statusEl.textContent = words;
  statusEl.hidden = !words;
  const busy = voiceState !== "idle" || Boolean(speaking) || running();
  markEl.setAttribute("data-state", conn === "ok" ? (busy ? "busy" : "ok") : conn);
}

// ── Layout: one surface, and side by side when there is room ────────────────

/** The feed, the conversation, or a task (Training, F10; a made piece, F13), which the surface becomes when he opens it. */
type View = "feed" | "thread" | "training" | "made";
let view: View = "feed";
let feedCount = 0;
const isTask = (): boolean => view === "training" || view === "made";

function paintView(): void {
  appEl.dataset.view = view;
  appEl.dataset.wide = wide() ? "1" : "0";
  // Narrow: back from the conversation or a task to the feed. Wide: the feed is always beside, so back only
  // returns a task's pane to the conversation.
  backBtn.hidden = view === "feed" || (wide() && view === "thread");
  viewBtn.hidden = wide() || view !== "feed";
  backCount.hidden = feedCount === 0 || (wide() && isTask());
  backCount.textContent = String(feedCount);
  backBtn.setAttribute("aria-label", wide() && isTask() ? "Back to the conversation" : feedCount ? `Back to the feed, ${feedCount} waiting` : "Back to the feed");
  paintWaitingLine();
  paintNoteMode();
}
function enter(pane: HTMLElement): void {
  if (calm()) return;
  pane.classList.remove("entering");
  void pane.offsetWidth; // restart the animation
  pane.classList.add("entering");
}
/** Show the conversation, at one row when a card was opened, otherwise at the end. */
function showThread(rowId?: number): void {
  const changed = view !== "thread";
  leftMade();
  view = "thread"; paintView();
  if (changed && !wide()) enter($("thread-pane"));
  const target = rowId !== undefined ? rowNodes.get(rowId) : undefined;
  if (target) {
    target.scrollIntoView({ block: "center" });
    target.classList.add("opened");
    setTimeout(() => target.classList.remove("opened"), 2400);
  } else if (rowId === undefined) toBottom();
}
function showFeed(): void {
  const changed = view !== "feed";
  leftMade();
  view = "feed"; paintView();
  if (changed && !wide()) enter(feedPane);
  rearm();
  quietly(syncFeed());
  quietly(syncMade(true));
}
/** Open the Training task: from its board line in the feed, or from the morning card. */
function showTraining(): void {
  const changed = view !== "training";
  leftMade();
  view = "training"; paintView();
  if (changed) { enter(trainingPane); trainingPane.scrollTop = 0; }
  renderTraining();
  quietly(syncTraining(true));
}
backBtn.prepend(icon("back"));
viewBtn.addEventListener("click", () => showThread());
backBtn.addEventListener("click", () => (view === "made" ? leaveMade() : view === "training" && wide() ? showThread() : showFeed()));
wideQuery.addEventListener("change", () => { paintView(); rearm(); reobserve(); });

/** The keyboard on a phone shrinks the visual viewport, not the layout one; the shell follows the visual one. */
function measure(): void {
  const vv = window.visualViewport;
  const stick = atBottom();
  root.style.setProperty("--app-h", `${Math.round(vv ? vv.height : window.innerHeight)}px`);
  root.style.setProperty("--vv-top", `${Math.round(vv ? vv.offsetTop : 0)}px`);
  if (stick) toBottom();
}
window.visualViewport?.addEventListener("resize", measure);
window.visualViewport?.addEventListener("scroll", measure);
window.addEventListener("resize", measure);

// ── The conversation ────────────────────────────────────────────────────────

const rowData = new Map<number, Row>();
const rowNodes = new Map<number, HTMLElement>();
const sepNodes = new Map<number, HTMLElement>();
let rowList: Row[] = []; // shown rows, oldest first
const endedTurns = new Set<number>();
let lastId = 0;
let reachedStart = false;
let loadingOlder = false;
let threadLoaded = false;
let threadEmpty: HTMLElement | null = null;

const atBottom = (): boolean => L.nearBottom(threadEl.scrollTop, threadEl.clientHeight, threadEl.scrollHeight);
const toBottom = (): void => { threadEl.scrollTop = threadEl.scrollHeight; };

function separatorNode(sep: { day: boolean; label: string }, ts: string): HTMLElement {
  const s = el("div", sep.day ? "sep day" : "sep", sep.label);
  s.dataset.ts = ts;
  s.dataset.day = sep.day ? "1" : "0";
  return s;
}
function timeNode(ts: string): HTMLTimeElement {
  const t = el("time", "", L.clockTime(ts));
  t.dateTime = ts;
  return t;
}

function rowNode(r: Row): HTMLElement {
  const style = L.rowStyle(r);
  if (style === "alert") {
    // The Mac's monitoring, in the door's words: an alert line, never Sentinel's bubble, whatever the stored role (A12).
    const node = el("div", "event alert");
    node.append(el("span", "event-kind", "Alert"), el("span", "event-text", r.text), timeNode(r.ts));
    node.dataset.row = String(r.id);
    return node;
  }
  if (style === "user") {
    const node = el("div", "row user");
    node.append(el("div", "bubble plain", r.text));
    if (r.device !== DEVICE) node.append(el("div", "meta", L.deviceName(r.device) ?? "Another device"));
    node.dataset.row = String(r.id);
    return node;
  }
  if (style === "assistant") {
    const node = el("div", "row assistant");
    const b = el("div", "bubble md");
    b.append(toDom(document, r.text.trim()));
    node.append(b);
    node.dataset.row = String(r.id);
    return node;
  }
  // Approval history, failures and interruptions are quiet event lines with a time, not bubbles.
  const kind = r.status ?? "note";
  let node: HTMLElement;
  if (r.status === "approval") {
    const d = el("details", `event ${kind}`);
    const sum = el("summary");
    sum.append(el("span", "event-text", L.eventText(r)), timeNode(r.ts));
    d.append(sum, el("pre", "event-detail", r.text));
    node = d;
  } else {
    node = el("div", `event ${kind}`);
    node.append(el("span", "event-text", L.eventText(r)), timeNode(r.ts));
  }
  node.dataset.row = String(r.id);
  return node;
}

/** Rows newer than anything shown, oldest first. */
function appendRows(rows: Row[]): void {
  const stick = atBottom();
  let newReply: Row | null = null, newAlert: Row | null = null;
  for (const r of rows) {
    if (rowData.has(r.id)) continue;
    const prev = rowList[rowList.length - 1] ?? null;
    const sep = L.separator(prev?.ts ?? null, r.ts, new Date());
    if (sep) { const s = separatorNode(sep, r.ts); sepNodes.set(r.id, s); rowsEl.append(s); }
    const node = rowNode(r);
    rowsEl.append(node);
    remember(r, node);
    rowList.push(r);
    lastId = Math.max(lastId, r.id);
    if (r.role === "user") adoptUserRow(r);
    if (threadLoaded) {
      // Only Sentinel's own replies are announced as Sentinel; an alert is announced as what it is (A12).
      const style = L.rowStyle(r);
      if (style === "assistant") newReply = r;
      else if (style === "alert") newAlert = r;
    }
  }
  paintThreadEmpty();
  reconcileLive();
  if (newReply) {
    announce(`Sentinel: ${plain(newReply.text)}`);
    if (!stick) pill.hidden = false;
  } else if (newAlert) {
    announce(newAlert.text);
    if (!stick) pill.hidden = false;
  }
  if (stick) toBottom();
}

/** Rows from before anything shown, oldest first, keeping what is on screen where it was. */
function prependRows(rows: Row[]): void {
  if (!rows.length) return;
  const fromEnd = threadEl.scrollHeight - threadEl.scrollTop;
  const frag = document.createDocumentFragment();
  let prev: Row | null = null;
  for (const r of rows) {
    if (rowData.has(r.id)) continue;
    const sep = L.separator(prev?.ts ?? null, r.ts, new Date());
    if (sep) { const s = separatorNode(sep, r.ts); sepNodes.set(r.id, s); frag.append(s); }
    const node = rowNode(r);
    frag.append(node);
    remember(r, node);
    prev = r;
  }
  if (!prev) return;
  // The row that used to be first was grouped against nothing; it is grouped against its new neighbour now.
  const oldFirst = rowList[0];
  if (oldFirst) {
    sepNodes.get(oldFirst.id)?.remove();
    sepNodes.delete(oldFirst.id);
    const sep = L.separator(prev.ts, oldFirst.ts, new Date());
    if (sep) { const s = separatorNode(sep, oldFirst.ts); sepNodes.set(oldFirst.id, s); frag.append(s); }
  }
  rowsEl.prepend(frag);
  rowList = [...rows.filter((r) => !rowList.some((x) => x.id === r.id)), ...rowList].sort((a, b) => a.id - b.id);
  threadEl.scrollTop = threadEl.scrollHeight - fromEnd;
}

function remember(r: Row, node: HTMLElement): void {
  rowData.set(r.id, r);
  rowNodes.set(r.id, node);
  if (L.endsTurn(r, r.turn)) endedTurns.add(r.turn);
  if (watched.has(r.id)) settleWatch.observe(node);
  if (speaking?.id === r.id) paintSpeaking();
}

function paintOlder(): void {
  olderEl.textContent = loadingOlder ? "Loading earlier messages" : reachedStart && rowList.length ? "Start of the conversation" : "";
}
async function loadOlder(): Promise<void> {
  const first = rowList[0];
  if (loadingOlder || reachedStart || !threadLoaded || !first) return;
  loadingOlder = true; paintOlder();
  try {
    const rows = L.olderRows(L.asRows(await getJson(`/thread?before=${first.id}&limit=100`)), first.id);
    if (rows.length < 100) reachedStart = true;
    prependRows(rows);
  } catch { /* the next scroll to the top tries again */ }
  finally { loadingOlder = false; paintOlder(); }
}
new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) void loadOlder(); }, { root: threadEl, rootMargin: "240px 0px 0px 0px" }).observe(olderEl);

/** Open a card whose row may be older than what is loaded: load back a few pages to find it. */
async function revealRow(rowId: number): Promise<boolean> {
  for (let i = 0; i < 5 && !rowNodes.has(rowId) && !reachedStart; i++) await loadOlder();
  return rowNodes.has(rowId);
}

const EXAMPLES = ["What should I focus on today?", "Help me plan this week.", "What do you know about my goals?"];
/** The first-run state: one sentence on what this is, and prompts that fill the box (they never send). */
function firstRun(): HTMLElement {
  const wrap = el("div", "first-run");
  wrap.append(el("p", "first-line", "One conversation with Sentinel, kept on your hub and the same on every device."));
  const list = el("div", "examples");
  for (const ex of EXAMPLES) {
    const b = button("example", ex);
    b.addEventListener("click", () => { box.value = ex; store.set(KEY.draft, ex); grow(); paintAll(); box.focus(); });
    list.append(b);
  }
  wrap.append(list);
  return wrap;
}
function paintThreadEmpty(): void {
  const empty = threadLoaded && rowList.length === 0 && ctxs.length === 0;
  if (empty && !threadEmpty) { threadEmpty = firstRun(); threadEmpty.classList.add("thread-empty"); rowsEl.append(threadEmpty); }
  if (!empty && threadEmpty) { threadEmpty.remove(); threadEmpty = null; }
}

threadEl.addEventListener("scroll", () => { if (atBottom()) pill.hidden = true; }, { passive: true });
pill.prepend(icon("down"));
pill.addEventListener("click", () => { pill.hidden = true; threadEl.scrollTo({ top: threadEl.scrollHeight, behavior: calm() ? "auto" : "smooth" }); });

// ── Replies being written ───────────────────────────────────────────────────

/** One message sent from this device and the reply it is waiting for. */
interface Ctx {
  clientId: string;
  text: string;
  wrap: HTMLElement;
  pending: HTMLElement | null;
  bubble: HTMLElement | null;
  live: L.Live;
  accepted: boolean;
  reader: ReadableStreamDefaultReader<Uint8Array> | null;
  lastEventAt: number;
  idleChecks: number;
  frame: number;
}
const ctxs: Ctx[] = [];
/** A run started on another device, shown so this one knows the hub is busy and on what. */
let remote: { turn: number; node: HTMLElement } | null = null;
let lastFailed: { text: string; clientId: string } | null = null;

const terminal = (c: Ctx): boolean => c.live.phase === "done" || c.live.phase === "failed";
/** A run is in progress: one of ours that has not ended, or one on the hub from another device. */
const running = (): boolean => ctxs.some((c) => c.bubble !== null && !terminal(c)) || remoteBusy;

function liveBubble(): HTMLElement {
  const node = el("div", "row assistant live");
  const b = el("div", "bubble md");
  const body = el("div", "md-body");
  const status = el("div", "live-status");
  status.append(el("span", "dots"), el("span", "live-words"));
  b.append(body, status);
  node.append(b);
  return node;
}
function paintLiveNode(node: HTMLElement, live: L.Live): void {
  const body = node.querySelector<HTMLElement>(".md-body"), words = node.querySelector<HTMLElement>(".live-words");
  if (!body || !words) return;
  const text = L.streamedText(live);
  body.replaceChildren(toDom(document, text));
  const status = L.liveStatus(live);
  words.textContent = status;
  node.classList.toggle("has-text", Boolean(text));
  node.classList.toggle("quiet-status", !status);
}
/** At most one repaint a frame however fast the text arrives, and the view stays at the end only if it was there. */
function paintLive(c: Ctx): void {
  if (c.frame) return;
  c.frame = requestAnimationFrame(() => {
    c.frame = 0;
    if (!c.bubble) return;
    const stick = atBottom();
    paintLiveNode(c.bubble, c.live);
    if (stick) toBottom();
    else if (c.live.phase === "writing") pill.hidden = false;
    paintAll();
  });
}

function makeCtx(text: string, clientId: string): Ctx {
  const wrap = el("div", "turn-live");
  const pending = el("div", "row user pending");
  pending.append(el("div", "bubble plain", text), el("div", "meta", "Sending"));
  // The typing bubble appears the moment he sends (ISC-102).
  const bubble = liveBubble();
  wrap.append(pending, bubble);
  liveArea.append(wrap);
  const c: Ctx = { clientId, text, wrap, pending, bubble, live: L.freshLive(), accepted: false, reader: null, lastEventAt: Date.now(), idleChecks: 0, frame: 0 };
  ctxs.push(c);
  paintLiveNode(bubble, c.live);
  paintThreadEmpty();
  toBottom();
  return c;
}
function dropCtx(c: Ctx): void {
  c.wrap.remove();
  const i = ctxs.indexOf(c);
  if (i >= 0) ctxs.splice(i, 1);
  paintThreadEmpty();
}

/** His message is in the log: only now does the box let go of the words (ISC-96). */
function onAccepted(c: Ctx): void {
  if (!c.accepted) {
    c.accepted = true;
    const v = box.value;
    if (v.trim() === c.text) box.value = "";
    else if (v.startsWith(c.text)) box.value = v.slice(c.text.length).trimStart();
    if (box.value) store.set(KEY.draft, box.value); else store.del(KEY.draft);
    grow();
    if (lastFailed?.clientId === c.clientId) lastFailed = null;
    clearNotice("send");
  }
  c.pending?.querySelector(".meta")?.remove();
}

/** A user row arrived: the pending bubble it answers is matched by client id, never by text. */
function adoptUserRow(r: Row): void {
  const c = ctxs.find((x) => (r.client_id !== undefined && x.clientId === r.client_id) || (x.live.rowId === r.id));
  if (c) {
    onAccepted(c);
    if (c.live.turn === null) c.live = { ...c.live, turn: r.turn, rowId: r.id };
    c.pending?.remove();
    c.pending = null;
  }
  // A send that looked lost reached the hub after all.
  if (lastFailed && r.client_id === lastFailed.clientId) {
    if (box.value.trim() === lastFailed.text) { box.value = ""; store.del(KEY.draft); grow(); }
    lastFailed = null;
    clearNotice("send");
  }
}

/** ISC-95: a live bubble leaves only when its turn's assistant, error or interrupted row is on screen. */
function reconcileLive(): void {
  for (const c of [...ctxs]) {
    if (c.live.turn === null || !endedTurns.has(c.live.turn)) continue;
    if (c.pending) continue; // the user row is not here yet; keep the pair together
    dropCtx(c);
  }
  if (remote && endedTurns.has(remote.turn)) { remote.node.remove(); remote = null; }
  paintAll();
}

function noteRemote(health: L.Health): void {
  remoteBusy = health.busy === true;
  const ours = new Set(ctxs.map((c) => c.live.turn));
  const open = L.openTurn(rowList);
  if (remoteBusy && open !== null && !ours.has(open) && remote?.turn !== open) {
    remote?.node.remove();
    const node = liveBubble();
    paintLiveNode(node, { ...L.freshLive(), phase: "working" });
    liveArea.append(node);
    remote = { turn: open, node };
    if (atBottom()) toBottom();
  }
  if (!remoteBusy && remote) { remote.node.remove(); remote = null; }
  // A reply we stopped watching whose run the hub says is over: show what we have and stop calling it live.
  if (health.busy === false) for (const c of ctxs) if (c.live.phase === "detached" && ++c.idleChecks >= 2) finalize(c, { ...c.live, phase: "done" });
}

/** The stream ended and no row has replaced the bubble: keep the words, drop the live parts. */
function finalize(c: Ctx, live: L.Live): void {
  c.live = live;
  if (!c.bubble) return;
  if (live.phase === "failed") {
    const line = el("div", "event error");
    line.append(el("span", "event-text", live.error?.code === "stopped" ? "Stopped." : live.error?.message ?? "The run failed."));
    c.bubble.replaceWith(line);
    c.bubble = null;
  } else if (!L.streamedText(live)) {
    c.bubble.remove();
    c.bubble = null;
  } else {
    paintLiveNode(c.bubble, live);
    c.bubble.classList.remove("live");
  }
  if (!c.pending && !c.bubble) dropCtx(c);
  paintAll();
}

async function send(text: string): Promise<void> {
  const clientId = lastFailed && lastFailed.text === text ? lastFailed.clientId : L.newClientId(Date.now(), Math.random);
  clearNotice("send");
  showThread();
  const c = makeCtx(text, clientId);
  paintAll();
  let res: Response;
  try {
    res = await post("/ask", { text, device: DEVICE, client_id: clientId });
    if (!res.body) throw new HubError("server", "The hub sent no reply stream.");
  } catch (e) {
    const err = e instanceof HubError ? e : new HubError("offline");
    failSend(c, err.kind, err.message);
    return;
  }
  await readStream(c, res.body.getReader());
}

function failSend(c: Ctx, kind: L.Failure, detail = ""): void {
  dropCtx(c);
  lastFailed = { text: c.text, clientId: c.clientId };
  if (kind === "offline") conn = "down";
  showNotice(L.sendFailedNotice(kind, detail), "send");
  paintAll();
}

async function readStream(c: Ctx, reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  c.reader = reader;
  c.lastEventAt = Date.now();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      c.lastEventAt = Date.now();
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) onEvent(c, line);
      }
    }
    if (buf.trim()) onEvent(c, buf);
  } catch { /* the connection dropped or the app let go of it on resume; afterStream decides */ }
  c.reader = null;
  await afterStream(c);
}

function onEvent(c: Ctx, line: string): void {
  const ev = L.parseEvent(line);
  if (!ev) return;
  conn = "ok";
  c.live = L.step(c.live, ev);
  if (ev.type === "accepted" || ev.type === "duplicate") { onAccepted(c); quietly(syncThread()); }
  // Show or clear the card at once, not on the next beat.
  if (ev.type === "approval" || ev.type === "approval_closed") { quietly(syncFeed()); quietly(syncThread()); }
  paintLive(c);
}

async function afterStream(c: Ctx): Promise<void> {
  if (!terminal(c) && c.live.phase !== "detached") c.live = { ...c.live, phase: c.accepted ? "detached" : c.live.phase };
  await syncAll();
  if (!c.accepted) {
    // The stream ended before the hub confirmed the message, and the thread does not hold it either.
    failSend(c, "unconfirmed");
    return;
  }
  if (c.live.phase === "done" && c.live.replyId !== null) void speakReply(c.live.replyId);
  if (ctxs.includes(c) && c.bubble && terminal(c)) finalize(c, c.live);
  if (ctxs.includes(c)) paintLive(c);
  paintAll();
}

/** Let go of every open stream; the hub keeps working and the poll shows the result. */
function detachAll(): void {
  for (const c of ctxs) if (c.reader) void c.reader.cancel().catch(() => {});
}
setInterval(() => {
  const now = Date.now();
  for (const c of ctxs) if (c.reader && L.streamDead(c.lastEventAt, now)) void c.reader.cancel().catch(() => {});
}, 5000);

// ── Stop ────────────────────────────────────────────────────────────────────

stopBtn.append(icon("stop"));
stopBtn.addEventListener("click", async () => {
  stopBtn.disabled = true;
  try {
    const res = await post("/stop", { device: DEVICE });
    const v: unknown = await res.json().catch(() => null);
    const stopped = typeof v === "object" && v !== null && (v as { stopped?: unknown }).stopped === true;
    if (!stopped) showNotice("Nothing was running to stop.");
  } catch (e) {
    const err = e instanceof HubError ? e : new HubError("offline");
    showNotice(err.status === 404 ? "Stop isn't available on this hub yet." : err.kind === "offline" ? "Couldn't reach the hub to stop the run." : `Couldn't stop it: ${err.message}`);
  } finally {
    stopBtn.disabled = false;
    void syncAll();
  }
});

// ── The feed ────────────────────────────────────────────────────────────────
// Each kind of card has a fixed label and fixed controls, written here. The hub sends a kind and words;
// nothing it sends can add a control.

let feed: FeedState | null = null;
let feedFresh = false;
const cardNodes = new Map<number, HTMLElement>();
const dismissing = new Map<number, number>(); // card id → timer before the settle call
const settling = new Set<number>();
const approvalHost = el("div", "approval-host");
const cardList = el("ul", "cards");
cardList.setAttribute("aria-label", "Needs you");
const quiet = el("div", "quiet");

async function settle(id: number, action: "open" | "dismiss", keepalive = false): Promise<void> {
  try { await post("/feed/settle", { id, action, device: DEVICE }, keepalive); } catch { /* the next sync shows the truth */ }
}

/** ISC-94: a card settles once enough of its row has been on screen in the conversation. */
const watched = new Map<number, number>(); // row id → card id
const settleWatch = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const rowId = Number((e.target as HTMLElement).dataset.row);
    const cardId = watched.get(rowId);
    if (cardId === undefined || !threadOnScreen()) continue;
    const viewport = e.rootBounds?.height ?? threadEl.clientHeight;
    if (!L.shouldSettle(e.intersectionRect.height, e.boundingClientRect.height, viewport)) continue;
    watched.delete(rowId);
    settleWatch.unobserve(e.target);
    settling.add(cardId);
    renderFeed();
    quietly(settle(cardId, "open").then(syncFeed).finally(() => settling.delete(cardId)));
  }
}, { root: threadEl, threshold: Array.from({ length: 21 }, (_, i) => i / 20) });
const threadOnScreen = (): boolean => !document.hidden && !isTask() && (wide() || view === "thread");
/** Visibility changed without the rows moving: ask the observer to look again. */
function reobserve(): void {
  for (const rowId of watched.keys()) {
    const node = rowNodes.get(rowId);
    if (node) { settleWatch.unobserve(node); settleWatch.observe(node); }
  }
}

function subjectOf(item: Item): string { return L.subject(item.approval ? item.approval.detail : plain(item.title)); }

const CARD_KINDS: readonly string[] = ["reply", "interrupted", "error", "alert"];
function cardFor(item: Item): HTMLElement {
  // The class comes from the app's own list; a kind the app does not know is drawn as a plain note.
  const li = el("li", `card ${CARD_KINDS.includes(item.kind) ? item.kind : "note"}`);
  li.dataset.id = String(item.id);
  const what = subjectOf(item);
  const open = button("card-open", "", `Open: ${what}`);
  const top = el("span", "card-top");
  const label = L.kindLabel(item.kind);
  if (label) top.append(el("span", "card-kind", label));
  const when = el("span", "card-when", L.relTime(item.ts, new Date()));
  when.dataset.ts = item.ts;
  top.append(when);
  open.append(top, el("span", "card-text", plain(item.title) || "(no text)"));
  open.addEventListener("click", () => void openItem(item));
  const x = button("card-dismiss", "", `Dismiss: ${what}`);
  x.append(icon("close"));
  x.addEventListener("click", () => dismiss(item));
  li.append(open, x);
  return li;
}

async function openItem(item: Item): Promise<void> {
  // The morning card opens Training, where the numbers behind its call live. A door with no training log opens the thread.
  if (item.kind === "brief" && training) {
    showTraining();
    await settle(item.id, "open");
    quietly(syncFeed());
    return;
  }
  showThread(item.row_id);
  if (rowNodes.has(item.row_id)) return;
  if (await revealRow(item.row_id)) { showThread(item.row_id); return; }
  // The row is beyond what can be loaded: opening it is all that can be done.
  await settle(item.id, "open");
  quietly(syncFeed());
}

let undoTarget: number | null = null;
/** Undo is client-side: the settle call waits out the undo window. */
function dismiss(item: Item): void {
  if (dismissing.has(item.id)) return;
  if (withdrawing) void commitWithdraw();
  dismissing.set(item.id, window.setTimeout(() => void commitDismiss(item.id), L.UNDO_MS));
  undoTarget = item.id;
  const node = cardNodes.get(item.id);
  cardNodes.delete(item.id);
  if (node) leave(node);
  renderFeed();
  toastText.textContent = "Dismissed";
  toast.hidden = false;
  announce("Dismissed. Undo is available for 4 seconds.");
}
async function commitDismiss(id: number): Promise<void> {
  const t = dismissing.get(id);
  if (t === undefined) return;
  clearTimeout(t);
  if (undoTarget === id) { toast.hidden = true; undoTarget = null; }
  await settle(id, "dismiss", true);
  // Held out of the list until the hub's own feed has been read again, so the card never flickers back.
  try { await syncFeed(); } catch { /* the next poll reads it */ }
  dismissing.delete(id);
  renderFeed();
}
toastUndo.addEventListener("click", () => {
  const id = undoTarget;
  if (id === null) return;
  clearTimeout(dismissing.get(id));
  dismissing.delete(id);
  undoTarget = null;
  toast.hidden = true;
  renderFeed();
});

function renderFeed(): void {
  if (!feed) return;
  if (feedEl.querySelector(".skeleton")) { feedEl.replaceChildren(approvalHost, setupHost, cardList, quiet, boardHost); feedEl.append(madeHost); }
  const visible = L.orderFeed(feed.items).filter((i) => !dismissing.has(i.id) && !settling.has(i.id));
  const approvals = feedFresh ? visible.filter((i) => i.kind === "approval" && i.approval) : [];
  const others = visible.filter((i) => i.kind !== "approval");
  feedCount = approvals.length + others.length;
  renderApproval(approvals);

  // Keyed: a card that stays keeps its node; one that left fades out.
  const keep = new Set(others.map((i) => i.id));
  for (const [id, node] of cardNodes) if (!keep.has(id)) { cardNodes.delete(id); leave(node); }
  for (const item of others) {
    let node = cardNodes.get(item.id);
    if (!node) { node = cardFor(item); cardNodes.set(item.id, node); }
    cardList.append(node); // appending an attached node moves it, so this also orders them
  }
  cardList.hidden = others.length === 0;

  // Watch each card's row, so seeing it in the conversation settles the card.
  const want = new Map(others.map((i) => [i.row_id, i.id] as const));
  for (const [rowId] of watched) if (!want.has(rowId)) { const n = rowNodes.get(rowId); if (n) settleWatch.unobserve(n); watched.delete(rowId); }
  for (const [rowId, cardId] of want) if (!watched.has(rowId)) { watched.set(rowId, cardId); const n = rowNodes.get(rowId); if (n) settleWatch.observe(n); }

  const setup = presence.required && !presence.enrolled;
  feedHead.hidden = feedCount === 0 && !setup;
  renderQuiet(feedCount === 0 && !setup);
  paintView();
}

function renderQuiet(show: boolean): void {
  quiet.hidden = !show;
  if (!show || !feed) return;
  const last = feed.last_finished;
  const sig = `${last?.row_id ?? 0}:${threadLoaded && rowList.length === 0}`;
  if (quiet.dataset.sig === sig) return;
  quiet.dataset.sig = sig;
  quiet.replaceChildren(el("p", "all-clear", "Nothing needs you."));
  if (last) {
    const b = button("last", "");
    b.setAttribute("aria-label", `Open the last reply: ${L.subject(plain(last.title))}`);
    const head = el("span", "last-label", "Last finished · ");
    const when = el("span", "card-when", L.relTime(last.ts, new Date()));
    when.dataset.ts = last.ts;
    head.append(when);
    b.append(head, el("span", "last-title", plain(last.title) || "(no text)"));
    b.addEventListener("click", () => showThread(last.row_id));
    quiet.append(b);
  } else {
    const fr = firstRun();
    fr.classList.add("feed-first-run");
    quiet.append(fr);
  }
}

/** First paint is never blank (ISC-104): the last feed this device saw, or the placeholder in the page. */
function paintCachedFeed(): void {
  const raw = store.get(KEY.feed);
  if (!raw) return;
  try { feed = L.cacheable(L.asFeed(JSON.parse(raw))); feedFresh = false; renderFeed(); } catch { store.del(KEY.feed); }
}

async function syncFeed(): Promise<void> {
  const next = L.asFeed(await getJson("/feed"));
  feed = next; feedFresh = true;
  store.set(KEY.feed, JSON.stringify(L.cacheable(next)));
  renderFeed();
}

// ── Training (F10) ──────────────────────────────────────────────────────────
// Not a tab: a board line at the end of the feed and the morning card both open it, and it is the task the
// surface becomes, as the conversation is. The door's view is read through training.ts; every string from
// it reaches the page by textContent (ISC-123). While it is open it is read on the 3-second beat, so a mark
// or a log entry from another device shows within one beat (ISC-119); otherwise once a minute, for the board line.

const trainingPane = $<HTMLElement>("training-pane"), trainingEl = $<HTMLElement>("training");
let training: T.TrainingVM | null = null;
/**
 * The door's last read of /training said it has no training log (503, or 404): no board line, the card opens the
 * thread. Not a latch: the read is tried again on its next minute, and any answer that is a day clears it.
 */
let trainingOff = false;
let trainingAt = 0;
let trainingSig = "";
let logKind: T.LogKind | null = null;
const boardHost = el("div", "board-host");
const tHead = el("header", "t-head"), tToday = el("section", "t-sec"), tNight = el("section", "t-sec"), tGarmin = el("section", "t-sec"), tWeek = el("section", "t-sec"), tLog = el("section", "t-sec");
const tAge = el("p", "t-age");
const tKinds = el("div", "t-kinds"), tForm = el("form", "t-form"), tFields = el("div", "t-fields"), tSubmit = el("button", "act primary t-submit", "Log");
const tEntries = el("ul", "t-list t-entries");
tKinds.setAttribute("role", "group"); tKinds.setAttribute("aria-label", "What to log");
tSubmit.type = "submit"; tForm.noValidate = true;
tForm.append(tFields, tSubmit);

/** A section's heading, tied to the section for screen readers. */
function heading(sec: HTMLElement, id: string, words: string): HTMLElement {
  const h = el("h3", "t-h", words);
  h.id = `t-${id}`;
  sec.setAttribute("aria-labelledby", h.id);
  return h;
}
/** Label and value rows, units always shown. */
function kvList(rows: Array<[string, string]>): HTMLElement {
  const dl = el("dl", "t-list t-kv-list");
  for (const [k, v] of rows) { const row = el("div", "t-kv"); row.append(el("dt", "", k), el("dd", "", v)); dl.append(row); }
  return dl;
}

async function syncTraining(force = false): Promise<void> {
  if (!T.trainingDue({ force, open: view === "training", lastAt: trainingAt, now: Date.now() })) return;
  trainingAt = Date.now();
  try { applyTraining(await getJson("/training")); }
  catch (e) {
    // A door without the training log answers 503 (or 404 before it had one): hide Training until a read answers
    // with a day (applyTraining clears the flag). The signature is cleared too, so that answer repaints even when
    // it is the same day as before. Anything else: keep what is shown; a lost hub is said once, by the connection notice.
    if (e instanceof HubError && (e.status === 503 || e.status === 404)) { trainingOff = true; training = null; trainingSig = ""; renderBoard(); renderTraining(); }
  }
}
/** The door's day view, from a read or from the answer to a change. Repainted only when something in it changed. */
function applyTraining(raw: unknown): void {
  let next: T.TrainingVM;
  try { next = T.asTraining(raw); } catch { return; }
  training = next;
  trainingOff = false;
  const age = T.ageLine(next);
  tAge.textContent = age.text; tAge.classList.toggle("stale", age.stale);
  const sig = JSON.stringify({ ...next, health_age_s: null, garmin_age_s: null });
  if (sig === trainingSig) return;
  trainingSig = sig;
  renderBoard();
  renderTraining();
}

/** The board line at the end of the feed: one tap from the feed to Training (ISC-117). */
function renderBoard(): void {
  if (!training) { boardHost.replaceChildren(); return; }
  const b = T.boardLine(training);
  const btn = button("last board", "");
  btn.setAttribute("aria-label", `Open Training: ${b.text}`);
  btn.append(el("span", "last-label", b.head), el("span", "last-title", b.text));
  btn.addEventListener("click", showTraining);
  boardHost.replaceChildren(btn);
}

function renderTraining(): void {
  if (trainingEl.childElementCount === 0) trainingEl.append(tHead, tToday, tNight, tGarmin, tWeek, tLog);
  const vm = training;
  for (const s of [tToday, tNight, tGarmin, tWeek, tLog]) s.hidden = !vm;
  if (!vm) {
    tHead.replaceChildren(el("h2", "t-title", "Training"), el("p", "t-sub", trainingOff ? "The training log is not set up on this hub." : "Reading the hub…"));
    return;
  }
  // Keep focus where it was across a repaint: the same control, or the first one of the same session.
  const active = document.activeElement instanceof HTMLElement && trainingEl.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = active?.dataset.tkey ?? null, focusSession = active?.closest<HTMLElement>("[data-tsession]")?.dataset.tsession ?? null;

  tHead.replaceChildren(el("h2", "t-title", "Training"), el("p", "t-sub", [T.dayText(vm.date), T.weekHead(vm.week), T.raceText(vm.race)].filter(Boolean).join(" · ")));

  // Today: the call, then the sessions with their marks.
  const call = T.callLines(vm.call), today: HTMLElement[] = [heading(tToday, "today", "Today"), el("p", `t-call ${vm.call.call}`, call.head)];
  if (call.why) today.push(el("p", "t-why", call.why));
  if (call.rule) today.push(el("p", "t-rule", call.rule));
  if (vm.sessions.length === 0) today.push(el("p", "t-empty", "No plan for today."));
  else {
    const ul = el("ul", "t-list t-sessions");
    for (const s of vm.sessions) {
      const li = el("li", `t-session ${s.state}`), line = T.sessionLine(s), main = el("div", "t-main");
      li.dataset.tsession = s.source;
      main.append(el("span", "t-name", line.title));
      const words = T.stateWords(s);
      if (words) main.append(el("span", "t-state", words));
      if (s.note) main.append(el("span", "t-note", s.note));
      const acts = T.sessionActs(s);
      if (acts.length) {
        const row = el("div", "t-acts");
        for (const a of acts) {
          const b = button("act t-act", a.label, `${a.label}: ${s.title}`);
          b.dataset.tkey = `${s.source}:${a.label}`;
          b.addEventListener("click", () => void ("remove" in a ? undoMark(s, a.remove, b) : markSession(s, a.mark, b)));
          row.append(b);
        }
        main.append(row);
      }
      li.append(el("span", "t-time", line.time), main);
      ul.append(li);
    }
    today.push(ul);
  }
  tToday.replaceChildren(...today);

  // Last night and what Garmin recorded today, with how old the data is (ISC-117, 121, 124).
  const night = T.nightRows(vm.last_night);
  if (!night && vm.done.length === 0) {
    tNight.replaceChildren(heading(tNight, "garmin", "Garmin"), el("p", "t-empty", "No Garmin data yet today."), tAge);
    tGarmin.hidden = true;
  } else {
    tNight.replaceChildren(heading(tNight, "night", "Last night"), night ? kvList(night) : el("p", "t-empty", "No sleep or HRV reading for last night."));
    const done = vm.done.map((a) => { const l = T.activityLine(a); return [l.name, l.value] as [string, string]; });
    tGarmin.replaceChildren(heading(tGarmin, "done", "Garmin today"), done.length ? kvList(done) : el("p", "t-empty", "Nothing recorded yet today."), tAge);
  }

  // The week, planned against done (ISC-118).
  const table = el("table", "t-table"), thead = el("thead"), hr = el("tr"), tbody = el("tbody");
  hr.append(el("th", "", "This week"), el("th", "", "Planned"), el("th", "", "Done"));
  for (const th of hr.children) th.setAttribute("scope", "col");
  thead.append(hr);
  for (const r of T.weekRows(vm.week)) { const tr = el("tr"), th = el("th", "", r.label); th.setAttribute("scope", "row"); tr.append(th, el("td", "", r.planned), el("td", "", r.done)); tbody.append(tr); }
  table.append(thead, tbody);
  const weekHead = T.weekHead(vm.week);
  tWeek.replaceChildren(heading(tWeek, "week", "Week"), ...(weekHead ? [el("p", "t-rule", weekHead)] : []), table);

  // The hand log, and what he logged today with a way to take it back (ISC-119, 120). Works with no plan (ISC-124).
  if (logKind === null) { const next = vm.sessions.find((s) => s.state === "planned")?.sport; logKind = next === "swim" || next === "bike" || next === "run" || next === "lift" ? next : "swim"; }
  if (tKinds.childElementCount === 0) paintLogForm();
  tEntries.replaceChildren(...vm.logged.map((e) => {
    const li = el("li", "t-entry"), x = button("t-remove", "Remove", `Remove: ${T.entryLine(e)}`);
    x.dataset.tkey = `entry:${e.id}`;
    x.addEventListener("click", () => void removeEntry(e.id, x));
    li.append(el("span", "t-entry-text", T.entryLine(e)), x);
    return li;
  }));
  tEntries.hidden = vm.logged.length === 0;
  if (!tLog.contains(tForm)) tLog.replaceChildren(heading(tLog, "log", "Log"), tKinds, tForm, tEntries);

  const back = focusKey ? trainingEl.querySelector<HTMLElement>(`[data-tkey="${CSS.escape(focusKey)}"]`) : null;
  const near = !back && focusSession ? trainingEl.querySelector<HTMLElement>(`[data-tsession="${CSS.escape(focusSession)}"] button`) : null;
  (back ?? near)?.focus({ preventScroll: true });
}

/** The kind buttons and the fields for the chosen kind. What he has typed is kept until it is logged. */
function paintLogForm(): void {
  const kind = logKind ?? "swim";
  tKinds.replaceChildren(...T.LOG_KINDS.map((k) => {
    const b = button("t-kind", k.label);
    b.setAttribute("aria-pressed", String(k.kind === kind));
    b.addEventListener("click", () => { if (logKind !== k.kind) { logKind = k.kind; paintLogForm(); } });
    return b;
  }));
  tFields.replaceChildren(...T.logFields(kind).map((f) => {
    const label = el("label", `t-field${f.numeric ? "" : " wide"}`), box = el("span", "t-box"), input = el("input");
    input.name = f.name; input.autocomplete = "off"; input.enterKeyHint = "done";
    if (f.numeric) { input.type = "text"; input.inputMode = f.name === "reps" || f.name === "sets" ? "numeric" : "decimal"; }
    else { input.type = "text"; input.maxLength = 40; input.autocapitalize = "words"; }
    box.append(input);
    if (f.unit) box.append(el("span", "t-unit", f.unit));
    label.append(el("span", "t-label", f.label), box);
    return label;
  }));
  tSubmit.textContent = `Log ${T.LOG_KINDS.find((k) => k.kind === kind)!.label.toLowerCase()}`;
}
tForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const kind = logKind ?? "swim", raw: Record<string, string> = {};
  for (const input of tFields.querySelectorAll("input")) raw[input.name] = input.value;
  const checked = T.logBody(kind, raw);
  if (!checked.ok) { showNotice(checked.why); return; }
  tSubmit.disabled = true;
  void (async () => {
    try {
      const res = await post("/training/log", { ...checked.body, device: DEVICE });
      applyTraining(await res.json());
      for (const input of tFields.querySelectorAll("input")) input.value = "";
      clearNotice("action");
      const last = training?.logged.at(-1);
      const said = last ? `Logged: ${T.entryLine(last)}` : "Logged.";
      showHint(said); announce(said);
    } catch (err) {
      const e2 = err instanceof HubError ? err : new HubError("offline");
      showNotice(e2.kind === "offline" ? "Couldn't reach the hub. Nothing was logged." : `Not logged: ${e2.message || "the hub refused it."}`);
    } finally { tSubmit.disabled = false; }
  })();
});

async function markSession(s: T.TSession, mark: "done" | "skipped", b: HTMLButtonElement): Promise<void> {
  b.disabled = true;
  try {
    const res = await post("/training/session", { source: s.source, rev: s.rev, op: "mark", mark, device: DEVICE });
    applyTraining(await res.json());
    announce(mark === "done" ? `Done: ${s.title}` : `Skipped: ${s.title}`);
  } catch (err) {
    const e = err instanceof HubError ? err : new HubError("offline");
    // Two devices never overwrite each other: a change made against an old copy is refused, and the new copy is shown.
    showNotice(e.status === 409 ? "Changed on another device. Here it is as it now stands." : e.kind === "offline" ? "Couldn't reach the hub. Nothing was marked." : `Not marked: ${e.message || "the hub refused it."}`);
    quietly(syncTraining(true));
  } finally { b.disabled = false; }
}

/** Undo: the event that set the mark is removed (at the session's rev), so the log keeps the mark and its removal and nothing else. */
async function undoMark(s: T.TSession, id: number, b: HTMLButtonElement): Promise<void> {
  b.disabled = true;
  try {
    const res = await post("/training/remove", T.undoBody(s, id, training?.date ?? s.day, DEVICE));
    applyTraining(await res.json());
    announce(`Undone: ${s.title}`);
  } catch (err) {
    const e = err instanceof HubError ? err : new HubError("offline");
    showNotice(e.status === 409 ? "Changed on another device. Here it is as it now stands." : e.kind === "offline" ? "Couldn't reach the hub. Nothing was undone." : `Not undone: ${e.message || "the hub refused it."}`);
    quietly(syncTraining(true));
  } finally { b.disabled = false; }
}

async function removeEntry(id: number, b: HTMLButtonElement): Promise<void> {
  b.disabled = true;
  try {
    const res = await post("/training/remove", { id, date: training?.date, device: DEVICE });
    applyTraining(await res.json());
    announce("Removed. The log keeps a record of it.");
  } catch (err) {
    const e = err instanceof HubError ? err : new HubError("offline");
    showNotice(e.kind === "offline" ? "Couldn't reach the hub. Nothing was removed." : `Not removed: ${e.message || "the hub refused it."}`);
    quietly(syncTraining(true));
  } finally { b.disabled = false; }
}

// ── Made things (F13, MEDIA-DESIGN § 4, § 5) ────────────────────────────────
// Not a tab: one folded line at the end of the feed, read from GET /made/active, lists what is in flight; a row
// opens that piece as a task, as Training opens. The task has its own history entry, so the back button and the
// browser's back both leave it the one way. Only an opened piece asks for /media or /hls; the feed and the line
// never do. Every string from the door reaches the page by textContent, and every address is built in made.ts
// from a checked hash.

/** /health named the feature (ISC-164). Off: no request to /made is ever made, and the app is today's app. */
let madeOn = false;
/** The board rows, or null when the door has none to give (off, 503 or 404). */
let madeRows: M.MadeActiveRow[] | null = null;
let madeAt = 0;
let madeSig = "";
let madeListOpen = false;
const madeHost = el("div", "made-host");

async function syncMade(force = false): Promise<void> {
  if (!madeOn) { if (madeRows) { madeRows = null; renderMadeLine(); } return; }
  if (view === "made" && openPiece && Date.now() - viewAt >= VIEW_EVERY_MS) quietly(loadView());
  if (!M.activeDue({ force, lastAt: madeAt, now: Date.now() })) return;
  madeAt = Date.now();
  try { madeRows = M.asActive(await getJson("/made/active")); }
  catch (e) {
    // A door without made things (503, or 404 before the route existed) hides the line; an answer that is not a
    // list hides it too. A lost hub keeps what was shown: the connection notice says that once.
    if (e instanceof HubError && e.kind === "offline") return;
    madeRows = null;
  }
  renderMadeLine();
}

/** The folded line, and the rows it lists in place when tapped (B2). Repainted only when its words changed. */
function renderMadeLine(): void {
  const line = madeRows ? M.activeLine(madeRows) : null;
  const sig = JSON.stringify([line, madeListOpen, madeRows?.map((r) => [r.piece, M.rowLines(r)])]);
  if (sig === madeSig) return;
  madeSig = sig;
  if (!line || !madeRows) { madeHost.replaceChildren(); return; }
  const focused = document.activeElement instanceof HTMLElement && madeHost.contains(document.activeElement) ? document.activeElement.dataset.mkey ?? null : null;
  const btn = button("last made-line", "");
  btn.dataset.mkey = "line";
  btn.setAttribute("aria-expanded", String(madeListOpen));
  btn.setAttribute("aria-label", `${line}. ${madeListOpen ? "Hide" : "Show"} the list`);
  btn.append(el("span", "last-label", "In the works"), el("span", "last-title", line));
  btn.addEventListener("click", () => { madeListOpen = !madeListOpen; renderMadeLine(); });
  const nodes: HTMLElement[] = [btn];
  if (madeListOpen) {
    const ul = el("ul", "t-list made-rows");
    for (const r of madeRows) {
      const lines = M.rowLines(r), li = el("li"), open = button("made-row", "");
      open.dataset.mkey = `row:${r.piece}`;
      open.setAttribute("aria-label", `Open: ${lines.main}${lines.sub ? `, ${lines.sub}` : ""}`);
      const when = r.since ? L.clockTime(r.since) : "";
      const main = el("span", "made-row-main");
      main.append(el("span", "made-row-words", lines.main));
      if (lines.sub) main.append(el("span", "made-row-sub", lines.sub));
      open.append(main, el("span", "made-row-when", when === "Invalid Date" ? "" : when));
      if (M.waitsOnHim(r)) open.classList.add("due");
      open.addEventListener("click", () => openMade(r.piece));
      li.append(open);
      ul.append(li);
    }
    nodes.push(ul);
  }
  madeHost.replaceChildren(...nodes);
  if (focused) madeHost.querySelector<HTMLElement>(`[data-mkey="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

// The task ------------------------------------------------------------------
const madePane = $<HTMLElement>("made-pane"), madeEl = $<HTMLElement>("made");
const VIEW_EVERY_MS = 10_000;
let openPiece: string | null = null;
let madeView: M.MadeView | null = null;
let viewAt = 0;
let viewSig = "";
/** Why the open piece cannot be shown, in words; null while it can. */
let viewProblem: string | null = null;
const mHead = el("header", "t-head m-head"), mLines = el("div", "m-lines"), mStage = el("div", "m-stage"), mBody = el("div", "m-body");
const canHls = (): boolean => document.createElement("video").canPlayType(M.HLS_MIME) !== "";
const HUB_STATE = "made";
const madeState = (): { hub?: unknown; piece?: unknown } | null => (typeof history.state === "object" ? history.state : null);

/** Open a piece as the task. A new open pushes one history entry; opening another piece from the task replaces it. */
function openMade(piece: string, push = true): void {
  if (!M.isPiece(piece)) return;
  if (push) {
    const st = { hub: HUB_STATE, piece };
    if (view === "made" && madeState()?.hub === HUB_STATE) history.replaceState(st, ""); else history.pushState(st, "");
  }
  const changed = view !== "made" || openPiece !== piece;
  if (openPiece !== piece) { teardownPlayer(); madeView = null; viewProblem = null; viewSig = ""; }
  openPiece = piece;
  view = "made"; paintView();
  if (changed) { enter(madePane); madePane.scrollTop = 0; }
  renderMade();
  quietly(loadView());
}

/** Back from the task: through history when the task made an entry, so the browser's back and the button agree. */
function leaveMade(): void {
  if (madeState()?.hub === HUB_STATE) history.back();
  else closeMade();
}
function closeMade(): void {
  if (view !== "made") return;
  if (wide()) showThread(); else showFeed();
}
/** Any other way off the task (a card, Training, the conversation): stop the film and drop the task's history entry. */
function leftMade(): void {
  if (view !== "made") return;
  teardownPlayer();
  openPiece = null; madeView = null; viewProblem = null; viewSig = "";
  if (madeState()?.hub === HUB_STATE) history.back();
}
window.addEventListener("popstate", (e) => {
  const st = typeof e.state === "object" && e.state !== null ? (e.state as { hub?: unknown; piece?: unknown }) : null;
  if (st?.hub === HUB_STATE && M.isPiece(st.piece)) { if (view !== "made" || openPiece !== st.piece) openMade(st.piece, false); return; }
  closeMade();
});

async function loadView(): Promise<void> {
  const piece = openPiece, path = M.viewUrl(piece);
  if (!piece || !path) return;
  viewAt = Date.now();
  try {
    const next = M.asView(await getJson(path));
    if (openPiece !== piece) return;
    if (next.piece !== piece) throw new M.MadeRefused("the view names another piece");
    // The 10-second re-read repaints only when something in the view changed, so focus and the film stay put.
    const sig = JSON.stringify(next);
    if (sig === viewSig && !viewProblem) return;
    viewSig = sig;
    madeView = next; viewProblem = null;
  } catch (e) {
    if (openPiece !== piece) return;
    if (e instanceof M.MadeRefused) viewProblem = M.REFUSED_VIEW;
    else if (e instanceof HubError && e.status === 404) viewProblem = "This piece is no longer on the hub.";
    else if (e instanceof HubError && e.status === 503) viewProblem = "Made things are not set up on this hub.";
    else if (!madeView) viewProblem = "Couldn't reach the hub. Try again when it answers.";
    else return; // a lost hub keeps what is shown
  }
  renderMade();
}

function renderMade(): void {
  if (madeEl.childElementCount === 0) madeEl.append(mHead, mLines, mStage, mBody);
  const v = madeView;
  if (!v) {
    teardownPlayer();
    mHead.replaceChildren(el("h2", "t-title", viewProblem ? "Can't show this" : "Opening…"), el("p", "t-sub", viewProblem ?? "Reading the hub…"));
    mLines.replaceChildren(); mStage.replaceChildren(); mBody.replaceChildren();
    return;
  }
  // Head: the title as Sentinel wrote it, then the version and its length, or the stage.
  const head: HTMLElement[] = [el("h2", "t-title", v.title), el("p", "t-sub", M.headLine(v))];
  const plan = M.playerPlan(v, canHls());
  if (plan.kind === "video") { const s = M.startAt(v.position, plan.ms); if (s.from) head.push(el("p", "t-rule m-from", s.from)); }
  mHead.replaceChildren(...head);

  // The two conditional lines: a newer version (U1, with Switch) and a decision made on another device (U7).
  const lines: HTMLElement[] = [];
  if (v.newer) {
    const row = el("p", "m-line m-newer"), sw = button("act m-switch", "Switch", `Switch to ${M.newerLine(v.newer)}`);
    sw.addEventListener("click", () => { teardownPlayer(); viewSig = ""; quietly(loadView()); });
    row.append(el("span", "", `${M.newerLine(v.newer)} · `), sw);
    lines.push(row);
  }
  if (v.settled) lines.push(el("p", "m-line m-settled", M.settledLine(v.settled, v.settled.at ? L.clockTime(v.settled.at) : "")));
  mLines.replaceChildren(...lines);

  renderStage(plan);

  // Under the presenter, in the text column: notes, what changed, the package, facts, the record.
  const secs: HTMLElement[] = [];
  const cur = v.current ? { role: v.current.role, v: v.current.v } : v.ask?.role && v.ask.v !== null ? { role: v.ask.role, v: v.ask.v } : null;
  for (const g of M.noteGroups(v.notes, cur)) {
    const sec = el("section", "t-sec m-notes");
    const h = el("h3", "t-h", g.head);
    sec.append(h);
    if (!g.notes.length) sec.append(el("p", "t-empty", M.NO_NOTES));
    else {
      const ul = el("ul", "t-list");
      for (const n of g.notes) if (!(withdrawing && withdrawing.piece === v.piece && withdrawing.n === n.n)) ul.append(noteRow(n, plan.kind === "video", M.noteOpenHere(n, cur)));
      sec.append(ul);
    }
    secs.push(sec);
  }
  if (v.current?.changed?.length) {
    const sec = el("section", "t-sec"), ul = el("ul", "t-list");
    sec.append(el("h3", "t-h", "What changed"));
    for (const c of v.current.changed) {
      const li = el("li", "m-row");
      if (plan.kind === "video" && M.changeSeeks(c)) {
        const b = button("m-seek", M.changeLine(c), `Play from ${M.clock(c.from_ms)}: ${M.changeLine(c)}`);
        b.addEventListener("click", () => seekTo(c.from_ms));
        li.append(b);
      } else li.append(el("span", "m-row-text", M.changeLine(c)));
      ul.append(li);
    }
    sec.append(ul);
    secs.push(sec);
  }
  if (v.package) secs.push(packageSection(v.package));
  if (v.facts.length) {
    const sec = el("section", "t-sec"), ul = el("ul", "t-list");
    sec.append(el("h3", "t-h", M.factsHead(v.facts)));
    for (const f of v.facts) {
      const li = el("li", "m-fact");
      li.append(el("span", "m-fact-n", String(f.n)), el("span", "m-fact-claim", f.claim), el("span", `m-fact-meta ${f.verdict}`, M.factMeta(f)));
      ul.append(li);
    }
    sec.append(ul);
    secs.push(sec);
  }
  const record = el("section", "t-sec");
  record.append(el("h3", "t-h", "Record"));
  const outside = M.outsideLine(v.outside);
  if (outside) record.append(el("p", "t-rule", outside));
  if (v.record.length || v.history.length) {
    const ul = el("ul", "t-list");
    for (const r of v.record) { const li = el("li", "t-kv"); li.append(el("span", "m-kv-k", r.at ? L.clockTime(r.at) : ""), el("span", "m-kv-v", `${M.stageWords(r.stage)} · ${M.recordState(r.state)}`)); ul.append(li); }
    for (const h of v.history) { const li = el("li", "t-kv"); li.append(el("span", "m-kv-k", h.at ? L.clockTime(h.at) : ""), el("span", "m-kv-v", h.line)); ul.append(li); }
    record.append(ul);
  } else record.append(el("p", "t-empty", M.stageWords(v.stage)));
  secs.push(record);
  mBody.replaceChildren(...secs);
  paintNoteMode();
}

/**
 * One note: its moment (a control that seeks when the film is here), his words, and its state; Sentinel's answer
 * under it. An open note on the version asked about now has Withdraw, and its context menu holds Make Whole-Cut Note.
 */
function noteRow(n: M.MadeNote, canSeek: boolean, mine = false): HTMLElement {
  const li = el("li", `m-note ${n.state}`), where = M.noteWhere(n.at);
  const at = n.at;
  if (canSeek && at && "ms" in at) {
    const b = button("m-when", where, `Play from ${where}`);
    b.addEventListener("click", () => seekTo(Math.max(0, at.ms - 2000)));
    li.append(b);
  } else li.append(el("span", "m-when", where));
  const main = el("div", "m-note-main");
  main.append(el("span", "m-note-text", n.text), el("span", "m-note-state", M.noteState(n.state)));
  if (n.answer) for (const line of M.answerLines(n.answer)) main.append(el("span", "m-answer", line));
  li.append(main);
  if (mine) {
    li.classList.add("mine");
    li.dataset.mkey = `note:${n.n}`;
    const x = button("m-withdraw", "", `Withdraw note: ${n.text}`);
    x.append(icon("close"));
    x.addEventListener("click", () => withdrawNote(n.n));
    li.append(x);
    if (M.canWholeCut(n)) {
      // The context menu (right click, long press, the menu key) offers the one other change: no time.
      li.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        if (li.querySelector(".m-wholecut")) return;
        const w = button("act m-wholecut", "Make Whole-Cut Note");
        w.addEventListener("click", () => void wholeCut(n.n));
        main.append(w);
        w.focus({ preventScroll: true });
      });
    }
  }
  return li;
}

// His notes (§ 4.4, § 6.1) ---------------------------------------------------
// While an ask is open on a cut, the ordinary composer writes notes: focusing it pauses the film and pins the
// moment, Return saves, and a 2-second pause in typing saves too, the same note updated in place (client_id)
// until he leaves the field. A note starts no turn. Nothing he typed is ever lost to a failed save: the words stay.
interface NoteDraft { clientId: string; at: M.MadeNoteAt; via: "voice" | "typed"; saved: string; timer: number }
let noteDraft: NoteDraft | null = null;
/** The conversation's draft, kept aside while the box writes notes. */
let stashedDraft: string | null = null;
let noteChain: Promise<void> = Promise.resolve();
const MESSAGE_PLACEHOLDER = box.placeholder, SEND_LABEL = sendBtn.getAttribute("aria-label") ?? "Send";
const NOTE_HINT = "Hold to say a note, release to save it.";
const inNoteMode = (): boolean => view === "made" && M.noteMode(madeView);

/** Where a note made now would go: the pinned moment while a note is being written, else the film's (U3). */
function noteTargetNow(): M.MadeNoteAt {
  if (noteDraft) return noteDraft.at;
  const p = film;
  if (!p) return null;
  return M.noteTarget({ played: p.played, ended: p.video.ended || p.state === "ended", ms: p.away ? p.lastMs : p.video.currentTime * 1000, length: p.length });
}
/** The bar follows the view: note mode while an ask is open on a cut, the conversation otherwise. */
function paintNoteMode(): void {
  const on = inNoteMode();
  if (on && stashedDraft === null) {
    stashedDraft = box.value;
    box.value = "";
    grow();
  } else if (!on && stashedDraft !== null) {
    if (noteDraft && box.value.trim()) void saveNote(true);
    noteDraft = null;
    box.value = stashedDraft;
    stashedDraft = null;
    grow();
  }
  form.classList.toggle("note-mode", on);
  const ph = on ? M.notePlaceholder(noteTargetNow()) : MESSAGE_PLACEHOLDER;
  if (box.placeholder !== ph) box.placeholder = ph;
  const label = on ? "Save Note" : SEND_LABEL;
  if (sendBtn.getAttribute("aria-label") !== label) sendBtn.setAttribute("aria-label", label);
  talkBtn.setAttribute("aria-label", on ? "Hold to say a note" : "Hold to talk");
  paintSlot();
}
/** Pin the moment and pause: the note is about what is on screen now. */
function pinNote(via: "voice" | "typed"): void {
  if (!inNoteMode()) return;
  if (!noteDraft) noteDraft = { clientId: L.newClientId(Date.now(), Math.random), at: noteTargetNow(), via, saved: "", timer: 0 };
  else noteDraft.via = via;
  if (film && !film.video.paused) film.video.pause();
  paintNoteMode();
}
/** Save the note being written. `done`: he pressed Return or left the field, so the next words start a new note. */
function saveNote(done: boolean): Promise<void> {
  const d = noteDraft, v = madeView, url = M.notesUrl(openPiece);
  if (!d || !v?.current || !url) return noteChain;
  clearTimeout(d.timer);
  const text = box.value;
  if (done) noteDraft = null;
  const body = M.noteBody({ role: v.current.role, v: v.current.v, at: d.at, text, via: d.via, clientId: d.clientId });
  if (!body) {
    if (text.trim()) { noteDraft = d; showNotice(`A note is at most ${M.NOTE_MAX} characters.`, "send"); }
    return noteChain;
  }
  if (body.text === d.saved && !done) return noteChain;
  noteChain = noteChain.then(async () => {
    try {
      await post(url, body);
      d.saved = body.text;
      clearNotice("send");
      if (done && inNoteMode() && box.value === text) { box.value = ""; grow(); paintNoteMode(); }
      if (done) announce(`Note saved at ${M.noteWhere(d.at)}.`);
      if (openPiece === v.piece) await loadView();
    } catch (e) {
      const err = e instanceof HubError ? e : new HubError("offline");
      showNotice(M.noteFailWords(err.kind === "offline" ? null : err.status, err.code || null), "send");
      // The words stay, and the next save updates the same note.
      if (done && !noteDraft && inNoteMode()) noteDraft = d;
    }
  });
  return noteChain;
}
box.addEventListener("focus", () => { if (inNoteMode()) pinNote("typed"); });
box.addEventListener("blur", () => { if (inNoteMode() && noteDraft && box.value.trim()) void saveNote(true); });

/** Withdraw, with Undo for 4 seconds (§ 4.4): nothing reaches the door until the window ends or the page hides. */
let withdrawing: { piece: string; n: number; timer: number } | null = null;
function withdrawNote(n: number): void {
  if (!openPiece) return;
  if (withdrawing) void commitWithdraw();
  if (undoTarget !== null) void commitDismiss(undoTarget);
  withdrawing = { piece: openPiece, n, timer: window.setTimeout(() => void commitWithdraw(), L.UNDO_MS) };
  toastText.textContent = "Note withdrawn";
  toast.hidden = false;
  announce("Note withdrawn. Undo is available for 4 seconds.");
  renderMade();
}
async function commitWithdraw(): Promise<void> {
  const w = withdrawing;
  if (!w) return;
  clearTimeout(w.timer);
  withdrawing = null;
  if (undoTarget === null) toast.hidden = true;
  const url = M.noteActUrl(w.piece, w.n, "withdraw");
  if (!url) return;
  try { await post(url, {}, true); }
  catch { showNotice("Not withdrawn: the hub can't be reached.", "action"); }
  if (openPiece === w.piece) { viewSig = ""; await loadView(); }
}
toastUndo.addEventListener("click", () => {
  if (!withdrawing) return;
  clearTimeout(withdrawing.timer);
  withdrawing = null;
  toast.hidden = true;
  renderMade();
});
async function wholeCut(n: number): Promise<void> {
  const url = M.noteActUrl(openPiece, n, "whole");
  if (!url) return;
  try { await post(url, {}); announce("Note is now about the whole cut."); }
  catch { showNotice("Not changed: the hub can't be reached.", "action"); }
  viewSig = "";
  await loadView();
}

/** Where he is, sent while the film plays and when it stops (§ 5.7): the resume point on every device. */
function reportWatched(keepalive = false): void {
  const p = film, v = madeView, url = M.watchedUrl(openPiece);
  if (!p || !v?.current || !url || !p.played) return;
  const ms = p.away ? p.lastMs : Math.round(p.video.currentTime * 1000);
  const spans = p.spans.take(p.length);
  if (ms === p.sentMs && !spans.length) return;
  p.sentMs = ms;
  void post(url, M.watchedBody(p.v, ms, p.length, spans), keepalive).catch(() => {});
}
setInterval(() => { if (view === "made" && film && !film.video.paused && !document.hidden) reportWatched(); }, M.WATCHED_EVERY_MS);

/** What gets published (finals with posting only): the slot, the title, the one thumbnail, every line of the description, the tags. */
function packageSection(p: M.MadePackage): HTMLElement {
  const sec = el("section", "t-sec m-package");
  sec.append(el("h3", "t-h", "What gets published"));
  const when = M.publishLine(p.publish_at);
  if (when) sec.append(el("p", "t-rule", when));
  sec.append(el("p", "m-field", "Title"), el("p", "m-pkg-title", p.title), el("p", "m-field", "Thumbnail"));
  const src = M.mediaUrl(p.thumb.sha256);
  if (src) {
    const img = el("img", "m-thumb");
    img.alt = `Thumbnail for ${p.title}`;
    img.decoding = "async"; img.loading = "lazy";
    img.src = src;
    sec.append(img);
  }
  sec.append(el("p", "m-field", M.descHead(p.description)), el("p", "m-desc", p.description));
  if (p.tags.length) sec.append(el("p", "t-rule", `Tags: ${p.tags.join(", ")}`));
  return sec;
}

// The film (§ 5.2, § 5.5) --------------------------------------------------
interface Player { sha: string; src: string; video: HTMLVideoElement; state: M.PlayState; lastMs: number; startMs: number; started: boolean; away: boolean; words: HTMLElement; played: boolean; spans: M.PlayedSpans; length: number; v: number; sentMs: number }
let film: Player | null = null;

/** The presenter area: the system film for a video, or words. The `<video>` is kept across repaints of the same cut. */
function renderStage(plan: M.PlayerPlan): void {
  if (plan.kind !== "video") {
    teardownPlayer();
    const words = plan.why === "no-ask" ? null : M.PLAYER_WORDS[plan.why];
    mStage.replaceChildren(...(words ? [el("p", "t-empty m-noplay", words)] : []));
    return;
  }
  if (film?.sha === plan.sha && mStage.contains(film.video)) return;
  teardownPlayer();
  const v = document.createElement("video");
  v.className = "m-video";
  // The system's own controls; nothing leaves the window (§ 4.7, § 5.2). preload none: no byte is fetched until play.
  v.controls = true; v.playsInline = true; v.preload = "none";
  v.setAttribute("playsinline", ""); v.setAttribute("disablepictureinpicture", ""); v.setAttribute("disableremoteplayback", ""); v.setAttribute("x-webkit-airplay", "deny");
  (v as HTMLVideoElement & { disablePictureInPicture: boolean }).disablePictureInPicture = true;
  v.disableRemotePlayback = true;
  if (plan.poster) v.poster = plan.poster;
  const start = M.startAt(madeView?.position ?? null, plan.ms);
  const words = el("p", "m-play-words");
  words.hidden = true;
  const p: Player = { sha: plan.sha, src: plan.src, video: v, state: "idle", lastMs: start.ms, startMs: start.ms, started: false, away: false, words, played: false, spans: new M.PlayedSpans(), length: plan.ms, v: madeView?.current?.v ?? 1, sentMs: -1 };
  film = p;
  const set = (s: M.PlayState): void => { if (film !== p) return; p.state = s; v.dataset.state = s; paintPlayWords(p); };
  v.addEventListener("loadedmetadata", () => { if (p.startMs > 0 && !p.started) { v.currentTime = p.startMs / 1000; } p.started = true; });
  v.addEventListener("play", () => { if (document.hidden) { v.pause(); return; } set("loading"); });
  v.addEventListener("waiting", () => set("loading"));
  v.addEventListener("playing", () => { p.played = true; set("playing"); paintNoteMode(); });
  v.addEventListener("pause", () => { if (p.state !== "cannot" && p.state !== "purged" && p.state !== "offline") set(v.ended ? "ended" : "paused"); if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "none"; if (film === p) { p.spans.close(); reportWatched(); paintNoteMode(); } });
  v.addEventListener("ended", () => { set("ended"); announce("End played."); });
  v.addEventListener("seeking", () => p.spans.close());
  v.addEventListener("seeked", () => { if (film === p) paintNoteMode(); });
  v.addEventListener("timeupdate", () => {
    if (p.away) return;
    p.lastMs = Math.round(v.currentTime * 1000);
    if (!v.paused && !v.seeking) p.spans.tick(p.lastMs);
    if (film === p && !noteDraft && inNoteMode()) { const ph = M.notePlaceholder(noteTargetNow()); if (box.placeholder !== ph) box.placeholder = ph; }
  });
  v.addEventListener("error", () => { if (!p.away && v.getAttribute("src")) void whyNoPlay(p, set); });
  // B4: picture in picture is closed the moment anything opens it.
  v.addEventListener("enterpictureinpicture", () => { v.pause(); void document.exitPictureInPicture?.().catch(() => {}); });
  v.addEventListener("webkitpresentationmodechanged", () => {
    const w = v as HTMLVideoElement & { webkitPresentationMode?: string; webkitSetPresentationMode?: (m: string) => void };
    if (w.webkitPresentationMode === "picture-in-picture") { v.pause(); w.webkitSetPresentationMode?.("inline"); }
  });
  if ("mediaSession" in navigator) {
    // B5: nothing about the hub on the lock screen, and nothing plays from it while the app is hidden.
    navigator.mediaSession.metadata = null;
    try { navigator.mediaSession.setActionHandler("play", () => { if (!document.hidden) void v.play(); }); } catch { /* a browser without this action */ }
  }
  v.src = plan.src;
  mStage.replaceChildren(v, words);
}

function paintPlayWords(p: Player): void {
  const w = M.playWords(p.state, p.lastMs);
  p.words.textContent = w;
  p.words.hidden = !w;
  p.words.classList.toggle("bad", p.state === "cannot" || p.state === "purged" || p.state === "offline");
}

/** A film that will not play: removed from the hub (its bytes answer 404), the hub lost, or this browser cannot. */
async function whyNoPlay(p: Player, set: (s: M.PlayState) => void): Promise<void> {
  const head = M.mediaUrl(p.sha);
  if (!head) { set("cannot"); return; }
  try {
    const res = await fetch(head, { method: "HEAD", cache: "no-store" });
    set(M.failedState(res.status));
  } catch { set("offline"); }
}

function seekTo(ms: number): void {
  if (!film) return;
  const v = film.video;
  if (film.away) playerBack();
  v.currentTime = ms / 1000;
  void v.play().catch(() => {});
}

/** The page is going away or hiding: pause, and take the source away so nothing can play outside the window (§ 5.5). */
function playerAway(): void {
  const p = film;
  if (!p || p.away) return;
  p.lastMs = Math.round(p.video.currentTime * 1000) || p.lastMs;
  p.spans.close();
  reportWatched(true);
  p.away = true;
  p.video.pause();
  p.video.removeAttribute("src");
  p.video.load();
}
/** Back on screen: the source returns, paused at the same moment. Nothing plays until he plays it. */
function playerBack(): void {
  const p = film;
  if (!p || !p.away || document.hidden) return;
  p.away = false;
  p.startMs = p.lastMs; p.started = false;
  p.video.src = p.src;
}
function teardownPlayer(): void {
  const p = film;
  if (!p) return;
  if (!p.away) { p.spans.close(); reportWatched(true); }
  film = null;
  p.video.pause();
  p.video.removeAttribute("src");
  p.video.load();
  p.video.remove();
  if ("mediaSession" in navigator) { try { navigator.mediaSession.setActionHandler("play", null); } catch { /* as above */ } navigator.mediaSession.playbackState = "none"; }
}

// ── Approvals ───────────────────────────────────────────────────────────────
// The words on the card are the exact action the hub is holding, never summarized, never reordered. The two
// buttons are fixed. An answer quotes the card's hash back, so the hub can tell it answers this action.

let shownApproval: { id: number; hash: string; card: HTMLElement; yes: HTMLButtonElement; no: HTMLButtonElement; gate: HTMLElement; count: HTMLElement; item: Item } | null = null;
let armedSince = 0;
let armTimer = 0;
const endSeen = new Set<number>();
const endWatch = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting || !shownApproval || document.hidden) continue;
    endSeen.add(shownApproval.id);
    paintApprovalButtons();
  }
}, { threshold: 0 });
/** The card just appeared or moved: its buttons hold still for 1.5 s before they act. */
function rearm(): void {
  if (!shownApproval) return;
  armedSince = performance.now();
  clearTimeout(armTimer);
  armTimer = window.setTimeout(paintApprovalButtons, L.INERT_MS + 20);
  paintApprovalButtons();
}
/** A change of size around the card is a move under his finger. */
const moveWatch = new ResizeObserver(() => rearm());
moveWatch.observe(feedPane);

function paintApprovalButtons(): void {
  const s = shownApproval;
  if (!s) return;
  const now = performance.now();
  const ready = L.armed(now, armedSince);
  const seen = endSeen.has(s.id);
  s.yes.disabled = !seen;
  for (const b of [s.yes, s.no]) { b.classList.toggle("arming", !ready); b.setAttribute("aria-disabled", String(!ready || (b === s.yes && !seen))); }
  // The line keeps its space when it goes, so the buttons below it never move.
  s.gate.classList.toggle("met", seen);
}

function renderApproval(list: Item[]): void {
  const first = list[0];
  if (!first?.approval) {
    if (shownApproval) { endWatch.disconnect(); moveWatch.unobserve(shownApproval.card); shownApproval = null; }
    approvalHost.replaceChildren();
    return;
  }
  const a = first.approval;
  if (shownApproval && shownApproval.id === a.id && shownApproval.hash === a.hash) {
    shownApproval.count.textContent = list.length > 1 ? `1 of ${list.length}` : "";
    return;
  }
  endWatch.disconnect();
  if (shownApproval) moveWatch.unobserve(shownApproval.card);
  const what = L.subject(a.detail);
  const card = el("section", "card approval");
  card.setAttribute("aria-label", "Approval needed");
  const head = el("div", "approval-head");
  const count = el("span", "approval-count", list.length > 1 ? `1 of ${list.length}` : "");
  const left = el("span", "countdown", L.countdown(a.expires, Date.now()));
  left.dataset.expires = a.expires;
  head.append(el("span", "card-kind", "Approval needed"), count, left);
  const size = L.approvalSize(a);
  const detail = el("pre", "approval-detail");
  detail.tabIndex = 0;
  detail.setAttribute("aria-label", `The exact action, ${size.label}`);
  detail.append(document.createTextNode(a.detail));
  const end = el("span", "end-mark");
  end.setAttribute("aria-hidden", "true");
  detail.append(end);
  detail.addEventListener("scroll", () => {
    if (L.atEnd(detail.scrollTop, detail.clientHeight, detail.scrollHeight) && endWatchVisible(end)) { endSeen.add(a.id); paintApprovalButtons(); }
  }, { passive: true });
  const gate = el("p", "approval-gate", "Scroll to the end of the action to approve.");
  const acts = el("div", "card-acts");
  const yes = button("act primary", "Approve", `Approve: ${what}`);
  const no = button("act", "Deny", `Deny: ${what}`);
  yes.addEventListener("click", () => { if (L.canApprove({ endSeen: endSeen.has(a.id), now: performance.now(), since: armedSince })) void decide(a, "approved"); });
  no.addEventListener("click", () => { if (L.armed(performance.now(), armedSince)) void decide(a, "denied"); });
  acts.append(yes, no);
  card.append(head, el("p", "approval-size", size.label), detail, gate, acts);
  approvalHost.replaceChildren(card);
  shownApproval = { id: a.id, hash: a.hash, card, yes, no, gate, count, item: first };
  endWatch.observe(end);
  moveWatch.observe(card);
  rearm();
}
const endWatchVisible = (end: Element): boolean => {
  const r = end.getBoundingClientRect();
  return r.bottom > 0 && r.top < (window.visualViewport?.height ?? window.innerHeight) && r.width > 0;
};

// ── Passkey: proof that he is at the device, asked for on every approval (ISC-110) ──
// The hub says whether it asks for one and whether this account has one. Saying no never needs it.
let presence = { required: false, enrolled: false };
const canPasskey = (): boolean => window.isSecureContext && "PublicKeyCredential" in window && Boolean(navigator.credentials);
const toB64u = (b: ArrayBuffer): string => { let s = ""; for (const x of new Uint8Array(b)) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const fromB64u = (s: string): Uint8Array => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const setupHost = el("div", "setup-host");
type KeyRef = { type: "public-key"; id: string };

async function syncPresence(): Promise<void> {
  const v = await getJson("/passkey").catch(() => null);
  if (typeof v !== "object" || v === null) return;
  const p = v as { required?: unknown; enrolled?: unknown };
  presence = { required: p.required === true, enrolled: p.enrolled === true };
  renderSetup();
}
function renderSetup(): void {
  const show = presence.required && !presence.enrolled;
  if (!show) { setupHost.replaceChildren(); return; }
  if (setupHost.firstChild) return;
  const card = el("section", "card setup");
  card.setAttribute("aria-label", "Set up approvals");
  const go = button("act primary", "Set up passkey", "Set up a passkey for approvals");
  const code = el("input", "setup-code");
  code.type = "text"; code.inputMode = "numeric"; code.autocomplete = "one-time-code"; code.maxLength = 6; code.placeholder = "6-digit code";
  code.setAttribute("aria-label", "Setup code from your Mac");
  go.addEventListener("click", () => void enrollPasskey(go, code));
  card.append(el("span", "card-kind", "Set up approvals"),
    el("p", "setup-text", canPasskey() ? "Sentinel can only act on your yes once this device has a passkey. Each approval will ask for Face ID, Touch ID or your passcode. Setup needs the code your Mac prints." : "Open the app at its https address to set up a passkey for approvals."));
  if (canPasskey()) { const acts = el("div", "card-acts"); acts.append(code, go); card.append(acts); }
  setupHost.replaceChildren(card);
}
async function enrollPasskey(go: HTMLButtonElement, codeBox: HTMLInputElement): Promise<void> {
  const code = codeBox.value.trim();
  if (!/^\d{6}$/.test(code)) { showNotice("Enter the 6-digit code your Mac printed (bun deploy/passkey.ts open).", "action"); codeBox.focus(); return; }
  go.disabled = true;
  try {
    const o = await (await post("/passkey/register/options", { device: DEVICE, code })).json() as { challenge: string; rp: { id: string; name: string }; user: { id: string; name: string; displayName: string }; pubKeyCredParams: PublicKeyCredentialParameters[]; timeout: number; attestation: AttestationConveyancePreference; authenticatorSelection: AuthenticatorSelectionCriteria; excludeCredentials: KeyRef[] };
    const made = await navigator.credentials.create({ publicKey: { ...o, challenge: fromB64u(o.challenge), user: { ...o.user, id: fromB64u(o.user.id) }, excludeCredentials: o.excludeCredentials.map((c) => ({ type: c.type, id: fromB64u(c.id) })) } }) as PublicKeyCredential | null;
    if (!made) throw new Error("no passkey");
    const r = made.response as AuthenticatorAttestationResponse;
    await post("/passkey/register", { clientDataJSON: toB64u(r.clientDataJSON), attestationObject: toB64u(r.attestationObject), device: DEVICE });
    announce("Passkey added.");
    await syncPresence();
  } catch (e) {
    const closed = e instanceof HubError && e.code === "enroll_closed", wrong = e instanceof HubError && e.code === "bad_code";
    showNotice(wrong ? "That code is not right. Check the code your Mac printed." : closed ? "Passkey setup is closed. On your Mac run bun deploy/passkey.ts open, then enter the code it prints." : e instanceof HubError ? `The passkey was not added: ${e.message || e.status}` : "The passkey was not added. Nothing changed.", "action");
  } finally { go.disabled = false; }
}
/** The signature for one card, made after the device has checked it is him. Null when he backed out. */
async function proveHere(a: Approval): Promise<unknown | null> {
  const o = await (await post("/approve/challenge", { id: a.id, hash: a.hash })).json() as { challenge: string; rpId: string; timeout: number; allowCredentials: KeyRef[] };
  let got: PublicKeyCredential | null;
  try { got = await navigator.credentials.get({ publicKey: { challenge: fromB64u(o.challenge), rpId: o.rpId, timeout: o.timeout, userVerification: "required", allowCredentials: o.allowCredentials.map((c) => ({ type: c.type, id: fromB64u(c.id) })) } }) as PublicKeyCredential | null; }
  catch { return null; }
  if (!got) return null;
  const r = got.response as AuthenticatorAssertionResponse;
  return { id: got.id, clientDataJSON: toB64u(r.clientDataJSON), authenticatorData: toB64u(r.authenticatorData), signature: toB64u(r.signature) };
}

async function decide(a: Approval, decision: "approved" | "denied"): Promise<void> {
  const s = shownApproval;
  const release = (): void => { if (s) { s.card.classList.remove("deciding"); s.no.disabled = false; paintApprovalButtons(); } };
  if (s) { s.yes.disabled = true; s.no.disabled = true; s.card.classList.add("deciding"); }
  let assertion: unknown;
  if (decision === "approved" && presence.required) {
    if (!presence.enrolled || !canPasskey()) { release(); showNotice(presence.enrolled ? "Approving needs your passkey. Open the app at its https address on a device that has it." : "Approving needs a passkey. Set one up from the feed first.", "action"); return; }
    try { assertion = await proveHere(a); }
    catch (e) { release(); const err = e instanceof HubError ? e : new HubError("offline"); showNotice(err.kind === "offline" ? "Couldn't reach the hub. Nothing was decided." : `That did not go through: ${err.message || err.status}`); void syncAll(); return; }
    if (!assertion) { release(); showNotice("The passkey check was cancelled. Nothing was approved.", "action"); return; }
  }
  try {
    await post("/approve", { id: a.id, decision, hash: a.hash, device: DEVICE, assertion });
    announce(decision === "approved" ? "Approved." : "Denied.");
  } catch (e) {
    const err = e instanceof HubError ? e : new HubError("offline");
    showNotice(err.kind === "offline" ? "Couldn't reach the hub. Nothing was decided." : `That did not go through: ${err.message || err.status}`);
    if (s) { s.card.classList.remove("deciding"); s.no.disabled = false; paintApprovalButtons(); }
  }
  void syncAll();
}

/** ISC-98: the countdown repaints every second from the app's own timer, whatever the network is doing. */
setInterval(() => {
  for (const t of approvalHost.querySelectorAll<HTMLElement>("[data-expires]")) t.textContent = L.countdown(t.dataset.expires!, Date.now());
}, 1000);

function paintWaitingLine(): void {
  const n = feedFresh && feed ? feed.items.filter((i) => i.kind === "approval" && i.approval && !dismissing.has(i.id)).length : 0;
  waitingLine.hidden = n === 0 || wide() || view === "feed";
  waitingLine.textContent = L.approvalsWaiting(n);
}
waitingLine.addEventListener("click", () => {
  showFeed();
  shownApproval?.card.scrollIntoView({ block: "start" });
  shownApproval?.card.querySelector<HTMLElement>(".approval-detail")?.focus({ preventScroll: true });
  rearm();
});

// ── The composer ────────────────────────────────────────────────────────────

let talkAvailable = false;
function grow(): void {
  box.style.height = "auto";
  const cap = (window.visualViewport?.height ?? window.innerHeight) * 0.4;
  box.style.height = `${Math.min(box.scrollHeight, cap)}px`;
}
function paintSlot(): void {
  const recording = voiceState !== "idle";
  const slot = recording ? "talk" : L.slotFor({ text: box.value, running: running() && !inNoteMode(), voice: talkAvailable });
  talkBtn.hidden = slot !== "talk";
  sendBtn.hidden = slot !== "send" && slot !== "send-off";
  sendBtn.disabled = slot === "send-off";
  stopBtn.hidden = slot !== "stop";
  form.classList.toggle("recording", recording);
  listening.hidden = !recording;
  box.setAttribute("aria-hidden", String(recording));
}
function paintAll(): void { paintStatus(); paintSlot(); }

sendBtn.append(icon("send"));
form.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = box.value.trim();
  if (!text) return;
  if (inNoteMode()) { if (!noteDraft) pinNote("typed"); void saveNote(true); return; }
  unlockAudio();
  void send(text);
});
box.addEventListener("input", () => {
  if (inNoteMode()) {
    // A note is not the conversation's draft, and it saves itself after a 2-second pause (U5).
    if (!noteDraft && box.value.trim()) pinNote("typed");
    if (noteDraft) { clearTimeout(noteDraft.timer); noteDraft.timer = window.setTimeout(() => void saveNote(false), M.NOTE_AUTOSAVE_MS); }
  } else if (box.value) store.set(KEY.draft, box.value); else store.del(KEY.draft);
  grow(); paintAll();
});
// Enter sends, on a hardware keyboard and from a phone keyboard's Send key alike; Shift+Enter is a new line.
box.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });
box.addEventListener("blur", () => setTimeout(measure, 80));

// ── Voice: hold to talk, and replies spoken aloud ───────────────────────────
// Recording happens on the device; the words are worked out on the hub. Speaking plays the hub's audio of
// a reply that is already in the thread.

let speakOn = store.get(KEY.speak) === "1";
const player = new Audio();
player.preload = "auto";
let unlocked = false;
let silentUrl: string | null = null;
interface Press { at: number; released: boolean; heldMs: number; cancelled: boolean }
let press: Press | null = null;
let rec: { recorder: MediaRecorder; chunks: Blob[]; mime: string; press: Press; started: number } | null = null;
let mic: MediaStream | null = null;
let micAsk: Promise<MediaStream> | null = null;
let listenTimer = 0;

type SessionKind = "auto" | "playback";
function audioSession(type: SessionKind): void {
  const s = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  if (s) { try { s.type = type; } catch { /* an older engine without that type */ } }
}

/** A tenth of a second of silence as WAV. A blob, because the page may not load data: media. */
function silence(): Blob {
  const n = 800, buf = new ArrayBuffer(44 + n), v = new DataView(buf), w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); v.setUint32(4, 36 + n, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, "data"); v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return new Blob([buf], { type: "audio/wav" });
}
/** Phones only let a page play sound a tap started. One silent play inside the tap keeps the one player usable for a reply that arrives later. */
function unlockAudio(): void {
  if (!speakOn || unlocked) return;
  audioSession("playback");
  silentUrl ??= URL.createObjectURL(silence());
  player.src = silentUrl;
  void player.play().then(() => { unlocked = true; }).catch(() => {});
}

function paintSpeak(): void {
  speakBtn.setAttribute("aria-pressed", String(speakOn));
  speakBtn.title = speakOn ? "Speaking replies: on" : "Speaking replies: off";
  speakBtn.replaceChildren(icon(speakOn ? "speakerOn" : "speakerOff"));
}
speakBtn.addEventListener("click", () => {
  speakOn = !speakOn;
  store.set(KEY.speak, speakOn ? "1" : "0");
  paintSpeak();
  if (speakOn) unlockAudio(); else stopSpeaking();
});

function paintSpeaking(): void {
  for (const chip of rowsEl.querySelectorAll(".speaking-chip")) chip.remove();
  for (const n of rowsEl.querySelectorAll(".row.speaking")) n.classList.remove("speaking");
  if (!speaking) { paintAll(); return; }
  const node = rowNodes.get(speaking.id);
  if (node) {
    node.classList.add("speaking");
    const chip = button("speaking-chip", "", "Stop speaking");
    chip.append(el("span", "eq"), el("span", "", "Speaking · tap to stop"));
    chip.addEventListener("click", stopSpeaking);
    node.append(chip);
  }
  paintAll();
}
function stopSpeaking(): void {
  if (!speaking) return;
  player.pause();
  URL.revokeObjectURL(speaking.url);
  speaking = null;
  paintSpeaking();
}
player.addEventListener("ended", stopSpeaking);
player.addEventListener("error", () => { if (speaking) { stopSpeaking(); showNotice("Couldn't play the spoken reply. The text is above.", "voice"); } });

async function speakReply(id: number): Promise<void> {
  if (!speakOn) return;
  releaseMic(); // the microphone is off while a reply is spoken
  audioSession("playback");
  try {
    const res = await post("/voice/speak", { id });
    const type = res.headers.get("content-type") ?? "";
    if (!type.startsWith("audio/")) throw new HubError("server", "The hub did not send audio.");
    const url = URL.createObjectURL(await res.blob());
    stopSpeaking();
    speaking = { id, url };
    player.src = url;
    paintSpeaking();
    await player.play();
  } catch (e) {
    stopSpeaking();
    showNotice(e instanceof HubError && e.message && e.kind === "server" ? `Couldn't speak that reply: ${e.message}` : "Couldn't play the spoken reply. The text is above.", "voice");
  }
}

const micLive = (): boolean => mic !== null && mic.getAudioTracks().some((t) => t.readyState === "live");
/** One microphone stream for the session, asked for once; it is let go only while a reply is spoken or the app is hidden. */
function getMic(): Promise<MediaStream> {
  if (micLive()) return Promise.resolve(mic!);
  micAsk ??= navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => { mic = s; return s; }).finally(() => { micAsk = null; });
  return micAsk;
}
function releaseMic(): void { mic?.getTracks().forEach((t) => t.stop()); mic = null; }

function paintListening(): void {
  listeningText.textContent = voiceState === "transcribing" ? "Transcribing…" : `Listening ${L.clockOf(rec ? performance.now() - rec.started : 0)} · release to send`;
}

async function pressStart(): Promise<void> {
  if (press || voiceState === "transcribing") return;
  unlockAudio();
  stopSpeaking();
  audioSession("auto");
  const p: Press = { at: performance.now(), released: false, heldMs: 0, cancelled: false };
  press = p;
  if (inNoteMode()) pinNote("voice");
  talkBtn.classList.add("held");
  let stream: MediaStream;
  try { stream = await getMic(); }
  catch {
    if (press === p) press = null;
    talkBtn.classList.remove("held");
    showNotice("The microphone isn't available. Allow it for this page in your browser settings.", "voice");
    return;
  }
  // Released before the microphone was ready: nothing was recorded, and nothing will be (ISC-97).
  if (p.released || p.cancelled) return;
  const mime = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"].find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
  let recorder: MediaRecorder;
  try { recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined); }
  catch { press = null; talkBtn.classList.remove("held"); showNotice("This browser can't record here.", "voice"); return; }
  const r = { recorder, chunks: [] as Blob[], mime: recorder.mimeType || mime || "audio/webm", press: p, started: performance.now() };
  recorder.ondataavailable = (e) => { if (e.data.size) r.chunks.push(e.data); };
  recorder.onstop = () => void finishRecording(r);
  rec = r;
  recorder.start();
  voiceState = "listening";
  paintListening();
  listenTimer = window.setInterval(paintListening, 250);
  paintAll();
}

function pressEnd(cancel = false): void {
  const p = press;
  if (!p || p.released) return;
  p.released = true;
  p.cancelled = cancel;
  p.heldMs = performance.now() - p.at;
  press = null;
  talkBtn.classList.remove("held");
  if (rec && rec.press === p) { rec.recorder.stop(); return; }
  // The microphone was not ready, so there is nothing to send. A short tap still learns how the button works.
  if (!cancel && L.onRelease({ ready: false, heldMs: p.heldMs, bytes: 0 }) === "hint") showHint(inNoteMode() ? NOTE_HINT : HOLD_HINT);
}

async function finishRecording(r: NonNullable<typeof rec>): Promise<void> {
  rec = null;
  clearInterval(listenTimer);
  const blob = new Blob(r.chunks, { type: r.mime });
  const decision = r.press.cancelled ? "nothing" : L.onRelease({ ready: true, heldMs: r.press.heldMs, bytes: blob.size });
  if (decision !== "transcribe") {
    voiceState = "idle"; paintAll();
    if (decision === "hint") showHint(inNoteMode() ? NOTE_HINT : HOLD_HINT);
    if (noteDraft && !box.value.trim()) noteDraft = null;
    return;
  }
  voiceState = "transcribing"; paintListening(); paintAll();
  try {
    await ensureToken();
    const res = await call("/voice/transcribe", { method: "POST", headers: { "content-type": r.mime.split(";")[0]!, "x-hub-token": token }, body: blob });
    const v: unknown = await res.json().catch(() => null);
    const heard = typeof v === "object" && v !== null && typeof (v as { text?: unknown }).text === "string" ? (v as { text: string }).text.trim() : "";
    voiceState = "idle"; paintAll();
    if (!heard) { showNotice("I didn't catch any words. Hold the button while you speak.", "voice"); return; }
    // What was heard goes in the box first, so a mishearing is visible in the conversation it starts.
    box.value = box.value.trim() ? `${box.value.trim()} ${heard}` : heard;
    grow();
    form.requestSubmit();
  } catch (e) {
    voiceState = "idle"; paintAll();
    const err = e instanceof HubError ? e : new HubError("offline");
    showNotice(err.kind === "offline" ? "Couldn't reach the hub to hear that. Try again." : `Couldn't hear that: ${err.message || err.status}`, "voice");
  }
}

talkBtn.append(icon("mic"));
talkBtn.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  try { talkBtn.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone */ }
  void pressStart();
});
for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) talkBtn.addEventListener(ev, () => pressEnd());
talkBtn.addEventListener("keydown", (e) => { if ((e.key === " " || e.key === "Enter") && !e.repeat) { e.preventDefault(); void pressStart(); } });
talkBtn.addEventListener("keyup", (e) => { if (e.key === " " || e.key === "Enter") pressEnd(); });
talkBtn.addEventListener("contextmenu", (e) => e.preventDefault());

// ── Keeping in step with the hub ────────────────────────────────────────────

let threadQueue: Promise<void> = Promise.resolve();
/** One thread read at a time, so two callers never append the same rows twice. */
function syncThread(): Promise<void> {
  const run = async () => {
    if (!threadLoaded) {
      const rows = L.asRows(await getJson("/thread?tail=200"));
      reachedStart = rows.length < 200 || rows[0]?.id === 1;
      appendRows(rows); // before threadLoaded: what was already said is not announced again
      threadLoaded = true;
      paintThreadEmpty();
      paintOlder();
      toBottom();
      renderFeed();
      return;
    }
    appendRows(L.asRows(await getJson(`/thread?since=${lastId}`)));
  };
  const next = threadQueue.then(run, run);
  threadQueue = next.catch(() => {});
  return next;
}

async function syncHealth(): Promise<void> {
  const raw = await getJson("/health");
  const h = L.asHealth(raw);
  // ISC-164: made things only when the door names them; their read never fails the beat (it swallows its own errors).
  madeOn = M.hasMade(raw);
  quietly(syncMade());
  const canRecord = window.isSecureContext && Boolean(navigator.mediaDevices) && "MediaRecorder" in window;
  talkAvailable = h.voice && canRecord;
  speakBtn.hidden = !h.voice;
  noteRemote(h);
}

let syncing: Promise<void> | null = null;
async function syncAll(): Promise<void> {
  if (syncing) return syncing;
  syncing = (async () => {
    try {
      await ensureToken();
      // Training never fails the beat: a door without it, or a slow read of it, leaves the rest of the app as it is.
      // Made things ride the same beat from syncHealth, once /health has said whether the door has them.
      await Promise.all([syncThread(), syncFeed(), syncHealth(), syncPresence(), syncTraining()]);
      conn = "ok";
      clearNotice("conn");
    } catch (e) {
      const err = e instanceof HubError ? e : new HubError("offline");
      conn = "down";
      if (noticeFrom !== "send") showNotice(L.connNotice(err.kind, Boolean(box.value.trim()), err.message), "conn");
    } finally {
      paintAll();
      syncing = null;
    }
  })();
  return syncing;
}

/** Back from the background: let go of streams the phone may have frozen, then read the truth from the hub. */
let resumeTimer = 0;
function resume(): void {
  detachAll();
  clearTimeout(resumeTimer);
  resumeTimer = window.setTimeout(() => { measure(); reobserve(); rearm(); void syncAll(); }, 300);
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { resume(); playerBack(); return; }
  playerAway();
  for (const id of [...dismissing.keys()]) void commitDismiss(id);
  if (withdrawing) void commitWithdraw();
  pressEnd(true);
  releaseMic();
});
window.addEventListener("pageshow", (e) => { if (e.persisted) { resume(); playerBack(); } });
// § 5.5: leaving the page takes the film's source away, so nothing keeps playing outside the window.
window.addEventListener("pagehide", playerAway);

/** Relative times and day labels move on by themselves. */
setInterval(() => {
  const now = new Date();
  for (const t of document.querySelectorAll<HTMLElement>(".card-when[data-ts]")) t.textContent = L.relTime(t.dataset.ts!, now);
  for (const s of rowsEl.querySelectorAll<HTMLElement>(".sep.day[data-ts]")) s.textContent = `${L.dayLabel(s.dataset.ts!, now)} · ${L.clockTime(s.dataset.ts!)}`;
}, 60_000);

// ── Start ───────────────────────────────────────────────────────────────────

box.value = store.get(KEY.draft) ?? "";
measure();
grow();
paintSpeak();
paintCachedFeed();
paintView();
paintAll();
void syncAll().then(() => toBottom());
// ISC-98: the feed is read on this beat even while this device waits on its own turn.
setInterval(() => { if (!document.hidden) void syncAll(); }, 3000);
