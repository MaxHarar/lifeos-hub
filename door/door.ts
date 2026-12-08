#!/usr/bin/env bun
/**
 * door.ts: the one door into the hub for every client that is not a terminal.
 *
 * It follows the shape of Lockbox's `da.ask` (LIFEOS/DOCUMENTATION/Lockbox/LockboxSystem.md) with one
 * caller: the principal, identified by tailnet login. State of record: ../ISA.md.
 *
 *   GET  /health            status, deployed commit, last message time, busy, queued, and the contract:
 *                           api, catalog, features, now (contract.ts)
 *   GET  /session           the session token a client must send on every state-changing request
 *   POST /ask               {text, device, client_id?, answer?} -> NDJSON stream:
 *                             accepted, queued?, (delta | boundary | activity | approval | approval_closed | tick)*, done | error
 *                           or one line {type: duplicate} when that client id is already stored.
 *                           answer: {question, value?} answers one of Sentinel's questions (sentinel-ui.ts), only
 *                           while Sentinel's cards are on
 *   POST /stop              {device} -> {stopped}: ends the run in progress
 *   GET  /thread            ?since=<id> | ?tail=N | ?before=<id>&limit=N, the same for every device
 *   GET  /feed              what needs him, and the last finished reply; held (Sentinel's cards the caps kept back
 *                           in the last hour) only while Sentinel's cards are on
 *   POST /alert             {key, title, text?, severity, source?} -> {opened, reason?}: the Mac's monitoring puts one card in the feed
 *   GET  /                  the web app, when one is deployed
 *
 * Three checks stand between a request and a model run, each independent of the others:
 *   1. Host: the request names the hub by an allowed name (stops DNS rebinding, ISC-49).
 *   2. Identity: the caller is another tailnet node whose login is the principal's (ISC-20, ISC-21).
 *      A request from the hub itself is never the principal, whatever its login: anything running on
 *      the hub, the model's own shell included, could otherwise speak as him (ISC-61). When the lookup
 *      itself fails the answer is 503, try again, never 403 (ISC-101).
 *   3. Token and Origin: a state-changing request carries the session token in a custom header and, when
 *      a browser sent it, an allowed Origin. A page on another site can send neither (ISC-48).
 */
import { spawn } from "node:child_process";
import { chmodSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync, statfsSync } from "node:fs";
import { userInfo } from "node:os";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Thread, type Row } from "./thread";
import { elevenLabs, speakable, VoiceError, type Voice } from "./voice";
import { ACTIONS, excerpt, Feed, type Action } from "./feed";
import { Alerts, alertText, checkAlert } from "./alerts";
import { Approvals, canonical, statFacts, type Decision, type Reply, type Verify } from "./approvals";
import { autoRule, lookAt } from "./autoapprove";
import { readKeys } from "./keys";
import { Passkeys } from "./passkey";
import { briefText, checkEntry, checkFetchedAt, checkHealthDay, compactDay, DAY_RE, HEALTH_KEEP_DAYS, liveSessions, localDay, localHour, mergeHealth, morningCall, morningRules, readHealth, readPlan, seasonView, TrainingLog, trainingView, type HealthDay, type NewEntry } from "./training";
import { checkCommand, decide, foldSessions, type Session } from "./training-sessions";
import { settingsProblem } from "./settings";
import { API_VERSION, catalogOf, features as featuresOf } from "./contract";
import { choiceRecordText, choiceText, questionRowText, SentinelUi, wellFormed, wordsModelText, type Focus, type ToolReply } from "./sentinel-ui";
import { isMadePath, madeDoor, madeUnavailable, MADE_IDLE_S, watchMadeRequest, type MadeConfig } from "./made";
import { MADE_MEDIA_DEFAULT, MADE_SOCKET_DEFAULT } from "./made-main";

/** Who a tailnet caller is: the login it signed in with, and the name of the device it called from. */
export interface Identity { login: string; node: string | null }
/** The identity lookup itself failed: nobody can say who is calling, so the caller is asked to try again. */
export class IdentityUnavailable extends Error {}
/** Resolves to the caller's identity (a bare login is accepted), null for a caller who is nobody, or throws IdentityUnavailable. */
export type Identify = (remoteIp: string, req: Request) => Promise<string | Identity | null>;

export interface RunResult {
  ok: boolean; text: string; code?: string; message?: string;
  /** How the child ended, and the end of what it wrote to stderr, for the per-turn log line. */
  exit?: number | null; stderrTail?: string;
}
export interface RunInput {
  text: string; sessionId: string; resume: boolean;
  onDelta: (t: string) => void;
  /** A new message of the same reply begins; the client puts a blank line between the two. */
  onBoundary: () => void;
  /** The model started a tool call (ISC-89). */
  onActivity: (tool: string) => void;
  /** A tool call as it appeared in the run's own output. Approval requests are checked against these (ISC-86). */
  onToolUse: (id: string, name: string, input: unknown) => void;
  /** Aborted when he presses Stop. A runner ends its process group; the door does not wait for it. */
  signal: AbortSignal;
  /** Present when approvals are on. A scripted runner calls it where the real run's approval tool would. */
  requestApproval?: (tool: string, input: unknown, toolUseId: string) => Promise<Reply>;
  /** The turn this run answers. */
  turn?: number;
  /** Present when Sentinel's cards are on. A scripted runner calls it where the real run's `sentinel` tool server would. */
  sentinelTool?: (tool: string, input: unknown) => ToolReply;
}
export type Runner = (input: RunInput) => Promise<RunResult>;

export interface DoorConfig {
  stateDir: string;
  principalLogin: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  identify: Identify;
  run: Runner;
  /** True for an address that belongs to the hub itself. Such a caller may read /health and nothing else. */
  isLocal?: (ip: string) => boolean;
  commit?: string;
  /** Folder holding the built web app. When unset the door serves no pages. */
  appDir?: string;
  /** Seconds since the hub's memory copy was last updated from the Mac, or null when that cannot be read. */
  memoryAge?: () => Promise<number | null>;
  /** Hearing and speaking. When unset the voice routes answer that voice is not set up. */
  voice?: Voice;
  /**
   * Approval cards. When unset, every action that needs permission is refused outright.
   * windowMs is how long a card waits for him. tool, when given, is where the door writes each run's
   * approval-tool configuration (the socket and that run's secret) for Claude Code to load. workDir is
   * where a relative path in a write is looked up, to say whether it overwrites a file.
   */
  approvals?: { windowMs: number; tool?: { configPath: string; bun: string; script: string; mode?: number; flags?: string[] }; workDir?: string; socketDir?: string; socketMode?: number;
    /** True: an action that only looks runs without a card (autoapprove.ts). It needs workDir, the run's scratch folder. */
    auto?: boolean;
    /** Folders the run's account can read and cannot write. With the scratch folder they are all an auto-approved action may look at. */
    autoReadDirs?: string[] };
  /**
   * Sentinel's own cards: `focus` and `question` (native PLAN A10, A11). When unset, runs get no `sentinel`
   * tools, /health names neither ability, an answer to a question is refused, and every route and shape is
   * as it was. tool, when given, is where the door writes each run's tool-server configuration; with
   * approvals on it must be the approvals' own file, which then names both servers.
   */
  sentinel?: { tool?: { configPath: string; bun: string; script: string; mode?: number; flags?: string[] }; socketDir?: string; socketMode?: number };
  /**
   * Proof that he himself is at the device (ISC-110). When set, an approval is accepted only with a passkey
   * signature made for that card. rpId is the name the door is opened under, which the passkey is tied to.
   * Unset only on a door that cannot offer passkeys: the plain-http test door and scripted tests.
   */
  passkey?: { rpId: string };
  /**
   * The training log (F10). planDir holds the plan-*.json files from the memory copy (week files named by their
   * Monday and the season file, in the shape the Mac writes), read and never written; healthFile is where
   * the Garmin readings the Mac pushes are kept; tz is his time zone; briefHour is when the morning card may appear.
   */
  training?: { planDir?: string; healthFile: string; tz?: string; briefHour?: number };
  /**
   * Made things (MEDIA-DESIGN § 6.1): hub-made's door socket and the media tree. The `made` feature is named,
   * and /made, /media and /hls are served, only while that socket is there; otherwise they answer 503
   * made_unavailable and nothing else about the door changes.
   */
  made?: MadeConfig;
  /** How often a live stream says it is still alive. Default 15 s. */
  tickMs?: number;
  /** After Stop, how long the next turn waits for the stopped run's processes to end. Default 5 s. */
  stopGraceMs?: number;
  /** How long an approval request waits for its tool call to appear in the run's output. Default 2 s. */
  seenWaitMs?: number;
  /** Where the one line per turn goes. Default stderr. */
  log?: (line: string) => void;
}

/** The most recorded speech one request may carry: about ten minutes of phone audio. */
export const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
/** The most a JSON request may carry. A message is at most 20,000 characters. */
export const MAX_JSON_BYTES = 256 * 1024;
/** The server's own ceiling on any request body, above every route's own limit. */
export const MAX_BODY_BYTES = 13 * 1024 * 1024;
/** Turns that may wait behind the one running. One more is refused with 429. */
export const QUEUE_LIMIT = 3;
/** The most rows one /thread page returns. */
export const PAGE_LIMIT = 500;
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Past this age the model is told its picture of the Mac may be behind (ISC-56). */
export const STALE_AFTER_S = 2 * 3600;
export function staleNote(ageS: number | null): string | null {
  if (ageS === null) return "[Hub note, not from Max: the age of your memory copy could not be read. Say so if you rely on it.]";
  if (ageS <= STALE_AFTER_S) return null;
  const h = ageS / 3600;
  const age = h < 48 ? `${Math.round(h)} hours` : `${Math.round(h / 24)} days`;
  return `[Hub note, not from Max: your copy of his memory was last updated from his Mac ${age} ago. Anything he did in a terminal since then is not in it. Say so in a few words if you rely on it.]`;
}

/** The approval window when none is configured, in seconds. */
export const DEFAULT_WINDOW_S = 600;
/** A run that may stop for several approvals needs room; one that cannot act does not. The tool call outlives its card. */
export function runLimits(windowMs: number, approvalsOn: boolean): { runMs: number; toolMs?: number } {
  if (!approvalsOn) return { runMs: 10 * 60_000 };
  return { runMs: Math.max(30 * 60_000, 4 * windowMs), toolMs: windowMs + 60_000 };
}

/** Anything in a log line that looks like a credential. */
export function redact(s: string): string {
  return s.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]").replace(/[A-Za-z0-9+/_=-]{32,}/g, "[redacted]");
}
/** One line per turn: which turn, how long, how it ended, and the end of the child's stderr. Never the message. */
export function turnLogLine(t: { turn: number; ms: number; code: string; exit?: number | null; stderrTail?: string }): string {
  return `[door] turn=${t.turn} ms=${Math.round(t.ms)} result=${t.code} exit=${t.exit ?? "none"} stderr=${JSON.stringify(redact((t.stderrTail ?? "").trim()))}`;
}

/** The only files the door will ever serve, by exact path. Nothing is resolved from the request. */
const APP_FILES: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
  "/icon-192.png": ["icon-192.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
};
const PAGE_HEADERS = {
  "content-security-policy": "default-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "permissions-policy": "microphone=(self), camera=(), geolocation=()",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-cache",
};
const NDJSON = { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const refuse = (status: number, code: string, message: string) => json({ error: { code, message } }, status);
export const isLoopback = (ip: string) => ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
const deviceOf = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 64) : "unknown");

class TooLarge extends Error {}
/** Read a body, stopping as soon as it passes `max` bytes, whether or not it declared its length. */
async function readBody(req: Request, max: number): Promise<Uint8Array> {
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > max) throw new TooLarge();
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); throw new TooLarge(); }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}
/** The JSON body of a request, or the response that refuses it. */
async function readJson<T>(req: Request): Promise<T | Response> {
  let bytes: Uint8Array;
  try { bytes = await readBody(req, MAX_JSON_BYTES); } catch (e) { if (e instanceof TooLarge) return refuse(413, "too_large", "The request is too large."); throw e; }
  try { return JSON.parse(new TextDecoder().decode(bytes)) as T; } catch { return refuse(400, "bad_json", "The body is not JSON."); }
}

/**
 * The tool calls one run has made, as its own output showed them. An approval request is honoured only
 * for a call recorded here with the same tool and exactly the same input (ISC-86). The output and the
 * approval request arrive on different channels, so a request waits briefly for its call to show up.
 */
function sightings(waitMs: number): { record: (id: string, name: string, input: unknown) => void; verify: Verify } {
  const calls = new Map<string, { name: string; key: string }>();
  const waiters = new Map<string, Array<() => void>>();
  return {
    record: (id, name, input) => {
      if (typeof id !== "string" || typeof name !== "string") return;
      calls.set(id, { name, key: canonical(input) });
      const w = waiters.get(id);
      waiters.delete(id);
      w?.forEach((f) => f());
    },
    verify: async (id, tool, input) => {
      if (!calls.has(id)) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, waitMs);
          waiters.set(id, [...(waiters.get(id) ?? []), () => { clearTimeout(t); resolve(); }]);
        });
      }
      const c = calls.get(id);
      return c !== undefined && c.name === tool && c.key === canonical(input);
    },
  };
}

interface Active { turn: number; ac: AbortController; stoppedBy: { device: string; node: string | null } | null }

export function createDoor(cfg: DoorConfig) {
  const thread = new Thread(cfg.stateDir);
  const feed = new Feed(cfg.stateDir);
  const log = cfg.log ?? ((line: string) => console.error(line));
  const tickMs = cfg.tickMs ?? 15_000, stopGraceMs = cfg.stopGraceMs ?? 5000, seenWaitMs = cfg.seenWaitMs ?? 2000;
  // A turn that died with the door needs him: he decides whether to ask again. One card per such turn, ever.
  for (const r of thread.since(0)) {
    if (r.status !== "interrupted" || feed.hasRow(r.id)) continue;
    const asked = thread.get(r.turn);
    feed.open("interrupted", r.turn, r.id, asked?.role === "user" ? `Interrupted before I finished: ${asked.text}` : r.text);
  }
  const isLocal = cfg.isLocal ?? isLoopback;
  /** The stream of the turn in flight, so an approval request reaches the device that is watching. */
  let tell: (obj: unknown) => void = () => {};
  const training = cfg.training ? { log: new TrainingLog(cfg.stateDir), tz: cfg.training.tz ?? "America/New_York", briefHour: cfg.training.briefHour ?? 5, planDir: cfg.training.planDir, healthFile: cfg.training.healthFile } : null;
  const alerts = new Alerts(cfg.stateDir);
  const briefFile = join(cfg.stateDir, "brief-day");
  /** The morning card: once a day, after the brief hour, from the plan and last night's numbers. No model is asked. */
  function tickBrief(now: Date = new Date()): boolean {
    if (!training) return false;
    const day = localDay(now, training.tz);
    if (localHour(now, training.tz) < training.briefHour) return false;
    let last = ""; try { last = readFileSync(briefFile, "utf8").trim(); } catch { /* no brief yet */ }
    if (last === day) return false;
    // The day's sessions as he left them: moved ones on their new day, skipped ones left out.
    const whole = readPlan(training.planDir), health = readHealth(training.healthFile);
    const plan = liveSessions(whole, training.log).filter((s) => s.day === day && s.mark !== "skipped");
    // With neither a plan nor a reading there is nothing to say, and a card would be noise.
    if (!plan.length && !health?.days.some((d) => d.day === day)) return false;
    writeFileSync(briefFile, day, { mode: 0o600 });
    // The plan's own rules (D4 for HRV), the week so far and the race, from the same view the Training screen reads.
    const rules = morningRules(whole), v = trainingView(day, whole, health, training.log, now, day);
    const extra = { ease_means: rules.ease_means, race: v.race, week: v.week.sessions.length ? { planned_h: v.week.planned.hours.total, done_h: v.week.actual.hours.total } : null };
    const row = thread.append({ role: "assistant", device: "hub", turn: 0, text: briefText(day, plan, morningCall(day, health, rules), extra) });
    feed.open("brief", 0, row.id, row.text);
    return true;
  }
  const briefTimer = training ? setInterval(() => { try { tickBrief(); } catch (e) { log(`brief failed: ${(e as Error).message}`); } }, 60_000) : null;
  briefTimer?.unref?.();
  const passkeys = cfg.passkey ? new Passkeys(cfg.stateDir, { rpId: cfg.passkey.rpId, origins: cfg.allowedOrigins }) : null;
  // His half of made things (notes, positions, Later) lives in the door's own review log, in its state folder (§ 7.2).
  /** Every route that changes something or spends something passes the same two checks first: the page's origin and the session token. */
  const postGuard = (req: Request): Response | null => {
    const origin = req.headers.get("origin");
    if (origin !== null && !cfg.allowedOrigins.includes(origin)) return refuse(403, "origin_not_allowed", "That page may not talk to this door.");
    if (req.headers.get("x-hub-token") !== thread.state.token) return refuse(403, "token_missing", "The session token is missing or wrong.");
    return null;
  };
  const made = cfg.made ? madeDoor({ tz: training?.tz, log, reviewFile: join(cfg.stateDir, "review.jsonl"), ...cfg.made }) : null;
  const approvals = cfg.approvals
    ? new Approvals(cfg.stateDir, {
        windowMs: cfg.approvals.windowMs,
        socketDir: cfg.approvals.socketDir,
        socketMode: cfg.approvals.socketMode,
        stat: cfg.approvals.workDir ? statFacts(cfg.approvals.workDir) : undefined,
        auto: cfg.approvals.auto && cfg.approvals.workDir && foldersApart([cfg.approvals.workDir], cfg.approvals.autoReadDirs ?? []) ? ((dirs, repos) => (tool: string, input: unknown) => autoRule(tool, input, { scratchDirs: dirs, readDirs: repos, lstat: lookAt }))([cfg.approvals.workDir], cfg.approvals.autoReadDirs ?? []) : undefined,
        onOpen: (p) => {
          // The card is in the thread and in the feed before anyone is asked: the record comes first.
          const row = thread.append({ role: "system", device: "hub", turn: p.turn, text: p.detail, status: "approval" });
          feed.open("approval", p.turn, row.id, p.detail, { id: p.id, tool: p.tool, detail: p.detail, hash: p.hash, expires: p.expires, lines: p.lines, chars: p.chars, risk: p.risk, ...(p.inputText !== undefined ? { input: p.inputText } : {}) });
          tell({ type: "approval", id: p.id, turn: p.turn });
        },
        onClose: (p, outcome, device, node) => {
          const said = outcome === "approved" ? `Approved from ${device}.` : outcome === "denied" ? `Denied from ${device}. It was not done.` : "Not answered in time. It was not done.";
          thread.append({ role: "system", device, turn: p.turn, text: said, status: outcome, ...(node ? { node } : {}) });
          const card = feed.list().find((i) => i.approval?.id === p.id);
          if (card) feed.settle(card.id, outcome, device);
          tell({ type: "approval_closed", id: p.id, outcome });
        },
      })
    : null;
  // An approval card left open by a door that died can never be answered: the run that asked is gone.
  for (const stale of feed.list().filter((i) => i.kind === "approval")) feed.settle(stale.id, "expired", "hub");
  if (approvals && cfg.approvals?.tool) approvals.listen();
  if (cfg.approvals?.tool && cfg.sentinel?.tool && cfg.approvals.tool.configPath !== cfg.sentinel.tool.configPath) throw new Error("approvals and Sentinel's cards must share one tool-server configuration file");
  /** A question past its time can no longer be answered. It leaves the feed the first time anyone looks. */
  const expireQuestions = (now = Date.now()) => {
    for (const i of feed.list()) if (i.kind === "question" && (!i.question || !(Date.parse(i.question.expires) > now))) feed.settle(i.id, "expired", "hub");
  };
  const sentinel = cfg.sentinel
    ? new SentinelUi(cfg.stateDir, {
        socketDir: cfg.sentinel.socketDir,
        socketMode: cfg.sentinel.socketMode,
        cardOpen: (id) => { expireQuestions(); return feed.get(id) !== undefined; },
        rowExists: (id) => thread.get(id) !== undefined,
        raise: (turn, q, outside) => {
          // The question is in the thread before it is in the feed, as Sentinel's words, quoted as Sentinel's.
          const row = thread.append({ role: "system", device: "hub", turn, text: questionRowText(q) });
          // The title is cut to a card's length here, whole characters only, so a cut never splits a pair.
          const item = feed.open("question", turn, row.id, wellFormed(excerpt(q.prompt)), undefined, { origin: "sentinel", outside, question: q });
          if (!item) throw new Error("the question's card could not be opened");
          return item.id;
        },
      })
    : null;
  if (sentinel && cfg.sentinel?.tool) sentinel.listen();
  /** The focus a run named, if its target is still there as the reply is written: a row always is; a card may have been settled since. */
  const liveFocus = (f: Focus | undefined): Focus | undefined => (f && (f.target === "row" ? thread.get(f.id) !== undefined : feed.get(f.id) !== undefined) ? f : undefined);
  // With Sentinel's cards off, a question left open can never be answered: the door refuses every answer.
  if (!sentinel) for (const q of feed.list().filter((i) => i.kind === "question")) feed.settle(q.id, "expired", "hub");
  /** One writer: turns run strictly one after another, in the order their messages arrived (ISC-23). */
  let queue: Promise<void> = Promise.resolve();
  let spawns = 0;
  /** Turns accepted and not yet finished, the running one included. */
  let pending = 0;
  let active: Active | null = null;

  /** Whether the caller is the principal: their device name when they are, or the response that refuses them. */
  async function principal(remoteIp: string, req: Request): Promise<{ node: string | null } | Response> {
    let raw: string | Identity | null;
    try { raw = await cfg.identify(remoteIp, req); }
    catch { return json({ error: "identity_unavailable" }, 503, { "retry-after": "2" }); }
    const id = raw === null ? null : typeof raw === "string" ? { login: raw, node: null } : raw;
    if (!id || id.login !== cfg.principalLogin) return refuse(403, "not_principal", "Only the principal's own tailnet identity is answered.");
    return { node: id.node };
  }

  async function handle(req: Request, remoteIp: string): Promise<Response> {
    const url = new URL(req.url);
    const host = (req.headers.get("host") ?? "").toLowerCase();
    if (!cfg.allowedHosts.includes(host)) return refuse(421, "host_not_allowed", "This door does not answer to that name.");

    const local = isLocal(remoteIp);
    if (req.method === "GET" && url.pathname === "/health") {
      if (local) return health();
      const who = await principal(remoteIp, req);
      return who instanceof Response ? who : health();
    }
    if (local) return refuse(403, "local_caller", "The hub itself may not speak as the principal.");
    const who = await principal(remoteIp, req);
    if (who instanceof Response) return who;
    // Made things: only after the host and identity checks; without hub-made, every one of these paths is 503.
    if (isMadePath(url.pathname)) return made ? made.handle(req, url, who, remoteIp, postGuard) : madeUnavailable();

    if (req.method === "GET" && url.pathname === "/session") return json({ token: thread.state.token, thread_id: thread.state.thread_id });
    if (req.method === "GET" && url.pathname === "/thread") return threadPage(url.searchParams);
    if (req.method === "GET" && url.pathname === "/feed") {
      if (sentinel) expireQuestions();
      const done = thread.lastAssistant;
      // held: Sentinel's cards the caps kept from him in the last hour (A11), only on a door that has them.
      return json({ items: feed.list(), last_finished: done ? { row_id: done.id, ts: done.ts, title: excerpt(done.text) } : null, ...(sentinel ? { held: sentinel.held() } : {}) });
    }

    if (req.method === "GET" && url.pathname === "/training") {
      if (!training) return refuse(503, "training_off", "The training log is not set up on this door.");
      const today = localDay(new Date(), training.tz), asked = url.searchParams.get("date") ?? "";
      return json(trainingView(DAY_RE.test(asked) ? asked : today, readPlan(training.planDir), readHealth(training.healthFile), training.log, new Date(), today));
    }
    if (req.method === "GET" && url.pathname === "/training/season") {
      // One row per plan week and one per block, planned against done, and the race countdown.
      if (!training) return refuse(503, "training_off", "The training log is not set up on this door.");
      return json(seasonView(readPlan(training.planDir), readHealth(training.healthFile), training.log, localDay(new Date(), training.tz)));
    }
    if (req.method === "GET" && url.pathname === "/passkey") return json({ required: Boolean(passkeys), enrolled: (passkeys?.count() ?? 0) > 0, enroll_open: passkeys?.enrollOpen() ?? false, rp_id: passkeys?.rpId ?? null });

    if (req.method === "POST") { const refused = postGuard(req); if (refused) return refused; }
    const type = (req.headers.get("content-type") ?? "").toLowerCase();

    if (req.method === "POST" && url.pathname === "/voice/transcribe") {
      if (!cfg.voice) return refuse(503, "voice_not_set_up", "Voice is not set up on the hub.");
      if (!type.startsWith("audio/")) return refuse(415, "audio_only", "Send recorded audio.");
      let audio: Uint8Array;
      try { audio = await readBody(req, MAX_AUDIO_BYTES); } catch (e) { if (e instanceof TooLarge) return refuse(413, "audio_too_long", "That recording is too long."); throw e; }
      if (audio.length === 0) return refuse(400, "audio_empty", "The recording is empty.");
      try { return json({ text: await cfg.voice.transcribe(audio, type.split(";")[0]!) }); }
      catch (e) { return voiceFailure(e); }
    }

    if (req.method === "POST" && !type.startsWith("application/json")) return refuse(415, "json_only", "Send JSON.");

    if (req.method === "POST" && url.pathname === "/voice/speak") {
      if (!cfg.voice) return refuse(503, "voice_not_set_up", "Voice is not set up on the hub.");
      const body = await readJson<{ id?: unknown }>(req);
      if (body instanceof Response) return body;
      // Only a reply that is already in the thread can be spoken. The door is never a general speech service.
      const row = typeof body?.id === "number" ? thread.get(body.id) : undefined;
      if (!row || row.role !== "assistant") return refuse(404, "no_such_reply", "There is no reply with that id.");
      const text = speakable(row.text);
      if (!text) return refuse(422, "nothing_to_say", "That reply has nothing to say aloud.");
      try {
        const audio = await cfg.voice.speak(text);
        return new Response(audio.body, { headers: { "content-type": audio.type, "cache-control": "no-store" } });
      } catch (e) { return voiceFailure(e); }
    }

    if (req.method === "POST" && url.pathname === "/feed/settle") {
      const body = await readJson<{ id?: unknown; action?: unknown; device?: unknown }>(req);
      if (body instanceof Response) return body;
      const device = deviceOf(body?.device);
      // The action must be one the door defines. Nothing a card's text says can widen what a card may do.
      if (typeof body?.id !== "number" || !(ACTIONS as readonly unknown[]).includes(body.action)) return refuse(400, "bad_settle", "Send a card id and an action of open or dismiss.");
      // An approval card is answered with Approve or Deny, never waved away: the run behind it is waiting.
      if (feed.get(body.id)?.kind === "approval") return refuse(409, "decide_it", "Approve or deny that card.");
      if (!feed.settle(body.id, body.action as Action, device)) return refuse(404, "no_such_card", "That card is not in the feed.");
      return json({ items: feed.list() });
    }

    if (req.method === "POST" && url.pathname === "/alert") {
      // The Mac's monitoring sends what it decided he should be told. It supplies words only: the row and the
      // card are the door's, cut to size, once per key in 72 hours and under a daily cap (alerts.ts).
      const body = await readJson<{ key?: unknown; title?: unknown; text?: unknown; severity?: unknown; source?: unknown }>(req);
      if (body instanceof Response) return body;
      const c = checkAlert(body ?? {});
      if (!c.ok) return refuse(400, "bad_alert", c.why);
      const now = new Date(), no = alerts.refusal(c.alert.key, now, c.alert.severity);
      if (no) return json({ opened: false, reason: no });
      // A system row: the door's words about what the Mac decided, never Sentinel's reply (native PLAN A12).
      const row = thread.append({ role: "system", device: "vigil", turn: 0, text: alertText(c.alert) });
      alerts.record(c.alert.key, now, c.alert.severity);
      const item = feed.open("alert", 0, row.id, c.alert.title);
      return json({ opened: Boolean(item), id: item?.id ?? null });
    }

    if (req.method === "POST" && url.pathname.startsWith("/training/")) {
      if (!training) return refuse(503, "training_off", "The training log is not set up on this door.");
      const today = localDay(new Date(), training.tz);
      const show = (date: string) => json(trainingView(date, readPlan(training.planDir), readHealth(training.healthFile), training.log, new Date(), today));
      // A change made against a stale rev: 409 with the session as it now stands, so the device can show it and try again.
      const conflict = (session: Session, message: string) => json({ error: { code: "conflict", message }, session }, 409);
      if (url.pathname === "/training/log") {
        const body = await readJson<NewEntry & { device?: unknown }>(req);
        if (body instanceof Response) return body;
        const c = checkEntry(body ?? {}, today);
        if (!c.ok) return refuse(400, "bad_entry", c.why);
        const e = training.log.add(c.entry, deviceOf(body?.device));
        return show(e.date);
      }
      if (url.pathname === "/training/remove") {
        const body = await readJson<{ id?: unknown; date?: unknown; device?: unknown }>(req);
        if (body instanceof Response) return body;
        if (typeof body?.id !== "number") return refuse(404, "no_such_entry", "That entry is not in the log.");
        // An event on a session (a set, a mark, a note) is removed against the session's rev, like any other change to it.
        const ev = training.log.event(body.id);
        let at: string | null = null;
        if (ev && !ev.removed) {
          const s = foldSessions(readPlan(training.planDir).sessions, training.log.sessionEvents()).get(ev.source);
          if (s && (body as { rev?: unknown }).rev !== s.rev) return conflict(s, "Changed on another device. Here is the session as it now stands.");
          at = s?.day ?? null;
        }
        if (!training.log.remove(body.id, deviceOf(body.device))) return refuse(404, "no_such_entry", "That entry is not in the log.");
        return show(typeof body.date === "string" && DAY_RE.test(body.date) ? body.date : at ?? today);
      }
      if (url.pathname === "/training/session") {
        // One command per call against one session: mark, note, link, move, set, or add a session. The plan file is never written.
        const body = await readJson<Record<string, unknown>>(req);
        if (body instanceof Response) return body;
        const c = checkCommand(body ?? {});
        if (!c.ok) return refuse(400, "bad_command", c.why);
        const d = decide(foldSessions(readPlan(training.planDir).sessions, training.log.sessionEvents()), c);
        if (!d.ok) return d.code === "conflict" ? conflict(d.session, d.why) : refuse(d.code === "not_found" ? 404 : 400, d.code === "not_found" ? "no_such_session" : "bad_command", d.why);
        if (d.write) training.log.addEvent(d.write.source, d.write.cmd, deviceOf(body?.device));
        return show(d.day);
      }
      if (url.pathname === "/training/health") {
        // The Mac sends Garmin's days, already cut to training readings (compact: true, HubTrainingPush.ts) or raw.
        // Each is cut again here (ISC-122): a compacted day is checked field by field as one, a raw day is compacted.
        const body = await readJson<{ days?: unknown; compact?: unknown; fetched_at?: unknown }>(req);
        if (body instanceof Response) return body;
        if (!Array.isArray(body?.days) || body.days.length > HEALTH_KEEP_DAYS) return refuse(400, "bad_health", "Send a list of days.");
        const compact = body.compact === true;
        const days = body.days.flatMap((d): HealthDay[] => {
          const c = compact ? checkHealthDay(d) : compactDay(typeof (d as { day?: unknown })?.day === "string" ? (d as { day: string }).day : "", d);
          return c ? [c] : [];
        });
        // Merged by day into what is stored, so a push of the last two weeks keeps the season before them.
        const kept = mergeHealth(readHealth(training.healthFile)?.days ?? [], days);
        // When the Mac last fetched from Garmin, as this push says (one timestamp). Each push replaces it: a push
        // without one, or with one that is not a time, leaves it unknown rather than keeping an older claim.
        const now = new Date(), fetched = checkFetchedAt(body.fetched_at, now.getTime());
        const tmp = `${training.healthFile}.tmp`;
        writeFileSync(tmp, JSON.stringify({ pushed_at: now.toISOString(), ...(fetched ? { fetched_at: fetched } : {}), days: kept }), { mode: 0o600 });
        renameSync(tmp, training.healthFile);
        return json({ days: days.length, kept: kept.length });
      }
      return refuse(404, "not_found", "No such route.");
    }

    if (req.method === "POST" && url.pathname === "/passkey/register/options") {
      if (!passkeys) return refuse(503, "passkeys_off", "Passkeys are not set up on this door.");
      const body = await readJson<{ code?: unknown }>(req);
      if (body instanceof Response) return body;
      const wasOpen = passkeys.enrollOpen();
      const o = passkeys.registerOptions(body?.code);
      if (o === "bad_code") { log(`passkey setup: wrong code from ${who.node ?? "unknown node"}`); return refuse(403, o, "That code is not right."); }
      // Wrong codes shutting the window is something he should see, not find out by being told "closed".
      if (wasOpen && o === "enroll_closed") {
        log(`passkey setup shut after wrong codes; last from ${who.node ?? "unknown node"}`);
        try { thread.append({ role: "system", device: "hub", turn: 0, text: `Passkey setup was shut after too many wrong codes. The last came from ${who.node ?? "an unnamed device"}. If that was not you, tell Sentinel from the terminal.`, ...(who.node ? { node: who.node } : {}) }); } catch { /* the window is shut either way */ }
      }
      return typeof o === "string" ? refuse(403, o, "Adding a passkey is closed. Open it from your Mac, then try again.") : json(o);
    }
    if (req.method === "POST" && url.pathname === "/passkey/register") {
      if (!passkeys) return refuse(503, "passkeys_off", "Passkeys are not set up on this door.");
      const body = await readJson<{ clientDataJSON?: unknown; attestationObject?: unknown; device?: unknown }>(req);
      if (body instanceof Response) return body;
      const r = passkeys.register(body ?? {}, deviceOf(body?.device));
      if (r === "known") return json({ enrolled: true });
      if (r !== "ok") return refuse(403, r, r === "enroll_closed" ? "Adding a passkey is closed. Open it from your Mac, then try again." : "That passkey could not be added.");
      // A new key changes who can say yes, so it is written into the conversation where he will see it.
      const n = passkeys.count();
      log(`passkey added from ${deviceOf(body?.device)} (${who.node ?? "unknown node"}); ${n} on the hub`);
      try { thread.append({ role: "system", device: "hub", turn: 0, text: `A passkey for approvals was added from ${who.node ?? deviceOf(body?.device)}. ${n === 1 ? "It is the only one." : `There are now ${n}.`} If that was not you, tell Sentinel from the terminal.`, ...(who.node ? { node: who.node } : {}) }); } catch { /* the key is kept either way; the log line above still says so */ }
      return json({ enrolled: true });
    }
    if (req.method === "POST" && url.pathname === "/approve/challenge") {
      if (!approvals) return refuse(503, "approvals_off", "Approvals are not set up on the hub.");
      if (!passkeys) return refuse(503, "passkeys_off", "Passkeys are not set up on this door.");
      const body = await readJson<{ id?: unknown; hash?: unknown }>(req);
      if (body instanceof Response) return body;
      if (typeof body?.id !== "number" || typeof body.hash !== "string") return refuse(400, "bad_request", "Send a card id and the card's hash.");
      const waiting = approvals.pending().find((p) => p.id === body.id);
      if (!waiting) return refuse(404, "no_such_approval", "That approval is no longer waiting.");
      if (waiting.hash !== body.hash) return refuse(409, "action_changed", "That is not the action this card showed. Nothing was approved.");
      const o = passkeys.approveOptions(body.id, body.hash);
      return o ? json(o) : refuse(409, "passkey_not_set_up", "No passkey has been added yet, so nothing can be approved.");
    }

    if (req.method === "POST" && url.pathname === "/approve") {
      if (!approvals) return refuse(503, "approvals_off", "Approvals are not set up on the hub.");
      const body = await readJson<{ id?: unknown; decision?: unknown; hash?: unknown; device?: unknown; assertion?: { id?: unknown; clientDataJSON?: unknown; authenticatorData?: unknown; signature?: unknown } }>(req);
      if (body instanceof Response) return body;
      if (typeof body?.id !== "number" || (body.decision !== "approved" && body.decision !== "denied") || typeof body.hash !== "string") return refuse(400, "bad_decision", "Send a card id, a decision of approved or denied, and the card's hash.");
      // Saying no needs no proof. Saying yes needs him, at the device, for this card (ISC-110).
      if (passkeys && body.decision === "approved") {
        const proof = await passkeys.verifyApproval(body.id, body.hash, body.assertion);
        if (proof !== "ok") { log(`approval ${body.id} refused: ${proof}`); return refuse(403, "presence_required", "Approving needs your passkey. Nothing was approved."); }
      }
      const result = approvals.decide(body.id, body.decision as Decision, body.hash, deviceOf(body.device), who.node);
      if (result === "gone") return refuse(404, "no_such_approval", "That approval is no longer waiting.");
      if (result === "mismatch") return refuse(409, "action_changed", "That is not the action this card showed. Nothing was approved.");
      return json({ id: body.id, decision: body.decision });
    }

    if (req.method === "POST" && url.pathname === "/stop") {
      const body = await readJson<{ device?: unknown }>(req);
      if (body instanceof Response) return body;
      const run = active;
      if (!run || run.ac.signal.aborted) return json({ stopped: false });
      const device = deviceOf(body?.device);
      run.stoppedBy = { device, node: who.node };
      // His open cards for this run close as denied, from his device, before the run is ended (ISC-87).
      approvals?.stopRun(device, who.node);
      run.ac.abort();
      return json({ stopped: true });
    }

    if (req.method === "POST" && url.pathname === "/ask") {
      const body = await readJson<{ text?: unknown; device?: unknown; client_id?: unknown; answer?: unknown }>(req);
      if (body instanceof Response) return body;
      if (body?.answer !== undefined && body.answer !== null) return answer(body, who.node);
      const text = typeof body?.text === "string" ? body.text.trim() : "";
      if (!text) return refuse(400, "empty", "There is no message.");
      if (text.length > 20000) return refuse(413, "too_long", "The message is over 20,000 characters.");
      const clientId = body.client_id;
      if (clientId !== undefined && (typeof clientId !== "string" || !CLIENT_ID.test(clientId))) return refuse(400, "bad_client_id", "client_id must be 1 to 64 letters, digits, - or _.");
      // A message sent twice is stored once and answered once (ISC-100).
      const seen = clientId ? thread.byClient(clientId) : undefined;
      if (seen) return new Response(JSON.stringify({ type: "duplicate", id: seen.id, turn: seen.turn }) + "\n", { headers: NDJSON });
      if (pending - 1 >= QUEUE_LIMIT) return refuse(429, "queue_full", `${QUEUE_LIMIT} messages are already waiting. Send this when one has been answered.`);
      return ask(text, deviceOf(body.device), clientId);
    }
    if (req.method === "GET" && cfg.appDir && APP_FILES[url.pathname]) {
      const [name, ctype] = APP_FILES[url.pathname]!;
      const file = Bun.file(join(cfg.appDir, name));
      if (await file.exists()) return new Response(file, { headers: { ...PAGE_HEADERS, "content-type": ctype } });
    }
    return refuse(404, "no_such_route", "No such route.");
  }

  /** ?since=<id> (rows after it), ?tail=N (the last N), or ?before=<id>&limit=N (the N before it). N is at most 500. */
  function threadPage(q: URLSearchParams): Response {
    const int = (k: string): number | null => { const v = q.get(k); return v !== null && /^\d{1,15}$/.test(v) ? Number(v) : null; };
    let rows: Row[];
    if (q.has("tail")) {
      const n = int("tail");
      if (n === null || n < 1) return refuse(400, "bad_tail", "tail must be a number of rows.");
      rows = thread.tail(Math.min(n, PAGE_LIMIT));
    } else if (q.has("before")) {
      const before = int("before"), limit = q.has("limit") ? int("limit") : 200;
      if (before === null || limit === null || limit < 1) return refuse(400, "bad_before", "before must be a row id and limit a number of rows.");
      rows = thread.before(before, Math.min(limit, PAGE_LIMIT));
    } else {
      const since = q.has("since") ? int("since") : 0;
      if (since === null) return refuse(400, "bad_since", "since must be a row id.");
      rows = thread.since(since);
    }
    return json({ thread_id: thread.state.thread_id, rows });
  }

  function voiceFailure(e: unknown): Response {
    if (e instanceof VoiceError) return refuse(e.code === "voice_busy" ? 429 : 502, e.code, e.message);
    return refuse(502, "voice_failed", "The voice service did not answer.");
  }

  const memoryAge = async (): Promise<number | null> => { try { return cfg.memoryAge ? await cfg.memoryAge() : null; } catch { return null; } };

  async function health(): Promise<Response> {
    const facts = { approvals: Boolean(approvals), sentinelUi: Boolean(sentinel), made: made?.available() ?? false };
    return json({
      status: "ok", commit: cfg.commit ?? "unknown", thread_id: thread.state.thread_id, last_message_at: thread.last()?.ts ?? null,
      memory_age_s: await memoryAge(), voice: Boolean(cfg.voice),
      // A queued turn is about to run, so the door is busy until the queue is empty (ISC-90).
      busy: active !== null || pending > 0, queued: Math.max(0, pending - (active ? 1 : 0)),
      // What this door's routes and cards are, so a client turns on only what is named, and its clock (native PLAN § 2.1, A1).
      api: API_VERSION, catalog: catalogOf(facts), features: featuresOf(facts), now: new Date().toISOString(),
    });
  }

  /** What the model is given: Max's words, with a hub note in front only when the memory copy is old. The log keeps his words alone. */
  async function forModel(text: string): Promise<string> {
    if (!cfg.memoryAge) return text;
    const note = staleNote(await memoryAge());
    return note ? `${note}\n\n${text}` : text;
  }

  /** Run the model once. A session that vanished or already exists is retried the other way, once. */
  async function runTurn(turn: number, text: string, send: (obj: unknown) => void, signal: AbortSignal): Promise<RunResult> {
    const resume = thread.state.session_started;
    if (!resume) { thread.state.session_started = true; thread.saveState(); } // before the spawn: a run that dies midway must still be resumed, never restarted
    const once = async (asResume: boolean): Promise<RunResult> => {
      if (signal.aborted) return { ok: false, text: "", code: "stopped", message: "Stopped before the run began." };
      spawns++;
      const seen = sightings(seenWaitMs);
      const input: RunInput = {
        text, sessionId: thread.state.session_id, resume: asResume, signal, turn,
        onDelta: (t) => send({ type: "delta", text: t }),
        onBoundary: () => send({ type: "boundary" }),
        // What a card Sentinel raises says it read comes from the tool calls the door saw this turn make (A11).
        onActivity: (tool) => { sentinel?.noteTool(turn, String(tool)); send({ type: "activity", tool: String(tool).slice(0, 64) }); },
        onToolUse: (id, name, toolInput) => { seen.record(id, name, toolInput); sentinel?.noteTool(turn, String(name), toolInput); },
      };
      if (!approvals && !sentinel) return cfg.run(input);
      // Each run gets its own secrets. The tool servers this run starts are the only things that hold them.
      const secret = approvals?.beginRun(turn, seen.verify);
      const uiSecret = sentinel?.beginRun(turn);
      const tool = cfg.approvals?.tool ?? cfg.sentinel?.tool;
      if (tool) {
        const servers: Record<string, unknown> = {};
        if (approvals && secret !== undefined && cfg.approvals?.tool) servers.hub = { command: cfg.approvals.tool.bun, args: [...(cfg.approvals.tool.flags ?? []), cfg.approvals.tool.script], env: { HUB_APPROVE_SOCK: approvals.socketPath, HUB_RUN_SECRET: secret } };
        if (sentinel && uiSecret !== undefined && cfg.sentinel?.tool) servers.sentinel = { command: cfg.sentinel.tool.bun, args: [...(cfg.sentinel.tool.flags ?? []), cfg.sentinel.tool.script], env: { HUB_SENTINEL_SOCK: sentinel.socketPath, HUB_RUN_SECRET: uiSecret } };
        writeFileSync(tool.configPath, JSON.stringify({ mcpServers: servers }), { mode: tool.mode ?? 0o600 });
        chmodSync(tool.configPath, tool.mode ?? 0o600);
      }
      try {
        return await cfg.run({
          ...input,
          ...(approvals && secret !== undefined ? { requestApproval: (t: string, i: unknown, id: string) => approvals.request(secret, t, i, id) } : {}),
          ...(sentinel && uiSecret !== undefined ? { sentinelTool: (t: string, i: unknown) => sentinel.call(uiSecret, t, i) } : {}),
        });
      } finally {
        if (secret !== undefined) approvals?.endRun(secret);
        if (uiSecret !== undefined) sentinel?.endRun(uiSecret);
        if (tool && !approvals?.running() && !sentinel?.running()) writeFileSync(tool.configPath, "{}", { mode: tool.mode ?? 0o600 });
      }
    };
    const first = await once(resume);
    if (signal.aborted) return first;
    const flip = (first.code === "no_session" && resume) || (first.code === "session_exists" && !resume);
    return flip ? once(!resume) : first;
  }

  /**
   * His answer to one of Sentinel's questions (native PLAN A11, THESIS § 4.3 rule 12). Choosing an option
   * starts a turn with the door's own fixed sentence, naming the option's value and never its label, so words
   * Sentinel wrote never come back to it as his; the label is kept in a system row, quoted as Sentinel's offer.
   * Answering in words makes his words the user row. Either way the card is settled before the turn starts,
   * so a question is answered once, and choosing runs nothing by itself.
   */
  function answer(body: { text?: unknown; device?: unknown; client_id?: unknown; answer?: unknown }, node: string | null): Response {
    if (!sentinel) return refuse(404, "questions_off", "Sentinel's questions are not on at this door.");
    const a = body.answer;
    const shape = typeof a === "object" && a !== null && !Array.isArray(a) ? (a as Record<string, unknown>) : null;
    if (!shape || Object.keys(shape).some((k) => k !== "question" && k !== "value") || typeof shape.question !== "number" || !Number.isSafeInteger(shape.question) || shape.question < 1 || (shape.value !== undefined && typeof shape.value !== "string")) {
      return refuse(400, "bad_answer", "An answer is {question, value?}: the card's id, and the option's value when choosing one.");
    }
    const id = shape.question, value = shape.value as string | undefined;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (value !== undefined && text) return refuse(400, "bad_answer", "Choose an option or answer in words, not both.");
    if (value === undefined && !text) return refuse(400, "empty", "There is no answer.");
    if (text.length > 20000) return refuse(413, "too_long", "The message is over 20,000 characters.");
    const clientId = body.client_id;
    if (clientId !== undefined && (typeof clientId !== "string" || !CLIENT_ID.test(clientId))) return refuse(400, "bad_client_id", "client_id must be 1 to 64 letters, digits, - or _.");
    // A resent answer is stored once and answered once, even though its card is settled by now (ISC-100).
    const seen = clientId ? thread.byClient(clientId) : undefined;
    if (seen) return new Response(JSON.stringify({ type: "duplicate", id: seen.id, turn: seen.turn }) + "\n", { headers: NDJSON });
    expireQuestions();
    const card = feed.get(id);
    const q = card?.kind === "question" ? card.question : undefined;
    if (!card || !q) return refuse(404, "no_such_question", "That question is no longer open.");
    const option = value === undefined ? undefined : q.options.find((o) => o.value === value);
    if (value !== undefined && !option) return refuse(400, "bad_answer", "That is not one of the question's options.");
    if (text && !q.words) return refuse(400, "words_not_allowed", "This question takes one of its options, not words.");
    if (pending - 1 >= QUEUE_LIMIT) return refuse(429, "queue_full", `${QUEUE_LIMIT} messages are already waiting. Send this when one has been answered.`);
    const device = deviceOf(body.device);
    feed.settle(card.id, "answered", device);
    if (option) return ask(choiceText(option.value, card.id), device, clientId, { record: { text: choiceRecordText(option.value, option.label), node } });
    return ask(text, device, clientId, { modelText: wordsModelText(card.id, text) });
  }

  /**
   * extra.modelText: what the model is given in place of the user row's text (an answer in his words).
   * extra.record: a system row written right after the user row, in the same turn (the record of a choice).
   */
  function ask(text: string, device: string, clientId: string | undefined, extra: { modelText?: string; record?: { text: string; node: string | null } } = {}): Response {
    // The message is in the log before anything else happens, so it survives whatever follows.
    const ahead = pending;
    const userRow = thread.appendUser(device, text, clientId);
    if (extra.record) thread.append({ role: "system", device, turn: userRow.turn, text: extra.record.text, ...(extra.record.node ? { node: extra.record.node } : {}) });
    pending++;
    const turn = userRow.turn;
    const enc = new TextEncoder();
    /** False once the device has gone; the turn carries on and the reply lands in the log. */
    let watching = true;
    let closed = false;
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    const send = (obj: unknown) => { if (!watching || closed) return; try { ctl.enqueue(enc.encode(JSON.stringify(obj) + "\n")); } catch { watching = false; } };
    const tick = setInterval(() => send({ type: "tick" }), tickMs);
    tick.unref(); // a live listener keeps the door up; a stream's tick never needs to
    const finish = () => {
      clearInterval(tick);
      if (closed) return;
      closed = true;
      if (watching) { try { ctl.close(); } catch { /* already gone */ } }
    };
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        ctl = c;
        send({ type: "accepted", id: userRow.id, turn, thread_id: thread.state.thread_id, ...(clientId ? { client_id: clientId } : {}) });
        if (ahead > 0) send({ type: "queued", ahead });
      },
      cancel() { watching = false; clearInterval(tick); },
    });
    const fail = (code: string, message: string) => {
      let replyId: number | undefined;
      // Read before sending: a failed send flips `watching`, and that must not be mistaken for a device that left earlier.
      const watched = watching;
      try { replyId = thread.append({ role: "system", device: "hub", turn, text: message, status: "error", code }).id; } catch { /* the log itself is failing; the client is still told */ }
      // A failure nobody was watching, or one only he can fix, needs him.
      if (replyId !== undefined && (!watched || code === "credential")) { try { feed.open("error", turn, replyId, message); } catch { /* the feed is not worth losing the turn over */ } }
      send({ type: "error", code, message, id: userRow.id, reply_id: replyId, turn, thread_id: thread.state.thread_id });
    };
    /** He pressed Stop. The thread says so, and from which device; he did it, so no card is opened. */
    const stopped = (by: { device: string; node: string | null }) => {
      const message = `Stopped from ${by.device}.`;
      let replyId: number | undefined;
      try { replyId = thread.append({ role: "system", device: by.device, turn, text: message, status: "stopped", code: "stopped", ...(by.node ? { node: by.node } : {}) }).id; } catch { /* the client is still told */ }
      send({ type: "error", code: "stopped", message, id: userRow.id, reply_id: replyId, turn, thread_id: thread.state.thread_id });
    };

    const work = async () => {
      const me: Active = { turn, ac: new AbortController(), stoppedBy: null };
      active = me;
      tell = send;
      const t0 = performance.now();
      let outcome: RunResult = { ok: false, text: "", code: "door_failed" };
      let runP: Promise<RunResult> | null = null;
      try {
        const stop = new Promise<null>((res) => me.ac.signal.addEventListener("abort", () => res(null), { once: true }));
        runP = (async () => runTurn(turn, await forModel(extra.modelText ?? text), send, me.ac.signal))()
          .catch((e): RunResult => ({ ok: false, text: "", code: "run_failed", message: (e as Error).message }))
          .then((r) => { outcome = r; return r; });
        // Stop ends the turn now, whether or not the runner has noticed yet (ISC-87).
        const result = await Promise.race([runP, stop]);
        if (result === null || result.code === "stopped") {
          outcome = { ...(result ?? {}), ok: false, text: "", code: "stopped" };
          stopped(me.stoppedBy ?? { device: "hub", node: null });
        } else if (result.ok) {
          const focus = liveFocus(sentinel?.finishTurn(turn));
          const row: Row = thread.append({ role: "assistant", device: "hub", turn, text: result.text, ...(focus ? { focus } : {}) });
          // An answer that finished while no device was watching is finished work he asked for and has not
          // seen. An answer he watched arrive is just the conversation, and adds nothing to the feed (ISC-63).
          if (!watching) { try { feed.open("reply", turn, row.id, result.text); } catch { /* the reply is in the thread either way */ } }
          send({ type: "done", id: userRow.id, reply_id: row.id, turn, thread_id: thread.state.thread_id, ...(focus ? { focus } : {}) });
        } else {
          fail(result.code ?? "run_failed", result.message ?? "The run failed.");
        }
      } catch (e) {
        // Anything the door itself got wrong lands here, so one bad turn can never wedge the ones behind it.
        fail("door_failed", `The door could not finish this turn: ${(e as Error).message}`);
      } finally {
        tell = () => {};
        finish();
        // A stopped run's processes get a moment to end before the next turn may start a run of its own.
        if (me.ac.signal.aborted && runP) await Promise.race([runP, Bun.sleep(stopGraceMs)]);
        sentinel?.finishTurn(turn); // a turn that failed or was stopped keeps no focus and no notes
        log(turnLogLine({ turn, ms: performance.now() - t0, code: me.ac.signal.aborted ? "stopped" : outcome.ok ? "ok" : outcome.code ?? "run_failed", exit: outcome.exit, stderrTail: outcome.stderrTail }));
        active = null;
        pending--;
      }
    };
    queue = queue.then(work).catch((e) => console.error(`[door] turn ${turn} escaped its handler: ${(e as Error).message}`));
    return new Response(stream, { headers: NDJSON });
  }

  return { handle, thread, feed, approvals, sentinel, passkeys, training, made, tickBrief, spawnCount: () => spawns, idle: () => queue, close: () => { if (briefTimer) clearInterval(briefTimer); approvals?.stop(); sentinel?.stop(); made?.close(); thread.close(); } };
}

/** The door on a listening socket. The body ceiling is a second line behind each route's own limit. */
export function serveDoor(door: { handle: (req: Request, ip: string) => Promise<Response> }, o: { hostname: string; port: number; tls?: { cert: ReturnType<typeof Bun.file>; key: ReturnType<typeof Bun.file> } }) {
  // Without this a thrown error is answered with a page showing the stack and file paths.
  const error = () => new Response(JSON.stringify({ error: { code: "server", message: "The door hit an error." } }), { status: 500, headers: { "content-type": "application/json" } });
  return Bun.serve({ hostname: o.hostname, port: o.port, idleTimeout: 0, maxRequestBodySize: MAX_BODY_BYTES, tls: o.tls, error, fetch: (req, srv) => {
    // The event stream keeps idleTimeout 0; a media body gets a finite idle limit of its own (§ 6.2), and made is told
    // when its request has ended: Bun forgets a request's address once its response is sent or its connection is gone.
    if (isMadePath(new URL(req.url).pathname)) { srv.timeout(req, MADE_IDLE_S); watchMadeRequest(req, () => srv.requestIP(req) !== null); }
    return door.handle(req, srv.requestIP(req)?.address ?? "");
  } });
}

// ── The real identity lookup and the real runner ────────────────────────────

/** Runs a command without blocking the door, with a time limit. Never throws. */
function capture(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    let out = "", err = "", done = false;
    const finish = (ok: boolean) => { if (!done) { done = true; clearTimeout(timer); resolve({ ok, out, err }); } };
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(false); }, timeoutMs);
    child.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { if (err.length < 4000) err += c.toString("utf8"); });
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
  });
}

/** Seconds since the newest commit in a repo: how long ago the Mac last pushed what the hub has. Read at most once a minute. */
export function gitAge(repo: string, now: () => number = Date.now): () => Promise<number | null> {
  let hit: { at: number; committed: number | null } | null = null;
  return async () => {
    if (!hit || now() - hit.at > 60_000) {
      const r = await capture("git", ["-C", repo, "log", "-1", "--format=%ct"], 5000);
      const ct = Number(r.out.trim());
      hit = { at: now(), committed: r.ok && Number.isFinite(ct) && ct > 0 ? ct : null };
    }
    return hit.committed === null ? null : Math.max(0, Math.round(now() / 1000 - hit.committed));
  };
}

/** Resolves to who is at an address, null for an address that is nobody on the tailnet, or throws IdentityUnavailable. */
export type Whois = (ip: string) => Promise<Identity | null>;

/** What `tailscale whois --json` says, as an identity. Exported for its test. */
export function parseWhois(out: string): Identity | null {
  let j: { UserProfile?: { LoginName?: unknown }; Node?: { ComputedName?: unknown; Name?: unknown; Hostinfo?: { Hostname?: unknown } } };
  try { j = JSON.parse(out); } catch { throw new IdentityUnavailable("tailscale whois gave unreadable output"); }
  const login = j.UserProfile?.LoginName;
  if (typeof login !== "string" || !login) return null;
  const n = j.Node;
  const name = typeof n?.ComputedName === "string" && n.ComputedName ? n.ComputedName
    : typeof n?.Name === "string" && n.Name ? n.Name.split(".")[0]!
    : typeof n?.Hostinfo?.Hostname === "string" && n.Hostinfo.Hostname ? n.Hostinfo.Hostname : null;
  return { login, node: name ? name.slice(0, 64) : null };
}

export const tailscaleWhois: Whois = async (ip) => {
  const r = await capture("tailscale", ["whois", "--json", ip], 5000);
  if (r.ok) return parseWhois(r.out);
  // An address the tailnet does not know is nobody. Anything else means the lookup itself failed.
  if (/no match|not found|unknown peer/i.test(r.err)) return null;
  throw new IdentityUnavailable("tailscale whois did not answer");
};

/** A caller's identity, cached for a minute. A failed or empty lookup is never cached, so a hiccup locks nobody out. */
export function makeIdentify(whois: Whois, isLocal: (ip: string) => boolean, now: () => number = Date.now): Identify {
  const cache = new Map<string, { id: Identity; at: number }>();
  return async (remoteIp) => {
    if (!remoteIp || isLocal(remoteIp)) return null;
    const hit = cache.get(remoteIp);
    if (hit && now() - hit.at < 60_000) return hit.id;
    const id = await whois(remoteIp);
    if (id) cache.set(remoteIp, { id, at: now() });
    return id;
  };
}

export function classify(stderr: string, resultText: string): { code: string; message: string } {
  const all = `${stderr}\n${resultText}`;
  if (/No conversation found with session ID/i.test(all)) return { code: "no_session", message: "The model session was not found." };
  if (/Session ID \S+ is already in use/i.test(all)) return { code: "session_exists", message: "The model session already exists." };
  if (/usage limit|limit reached|out of (extra )?usage/i.test(all)) return { code: "usage_limit", message: "Claude's usage window is exhausted for now." };
  if (/invalid api key|not logged in|please run \/login|authentication_error|oauth token (has )?expired/i.test(all)) return { code: "credential", message: "The hub's Claude sign-in is not valid. Sign in again on the hub." };
  return { code: "run_failed", message: (resultText || stderr || "The run ended without a reply.").trim().slice(0, 400) };
}

/**
 * The arguments never contain the message. It goes to the child on stdin, so text that begins with a
 * dash can never be read as a command-line option (ISC-60).
 */
export interface RunnerContext {
  /** Sentinel's prompt on the hub: channel rules plus Max's identity and memory files. Sent fresh on every run. */
  promptFile?: string;
  /** Folders the run may read besides its working directory: the hub's copies of the memory and system repos. */
  readDirs?: string[];
  /** Approval cards: where the approval tool's configuration is, and the settings file carrying the deny rules. */
  approve?: { mcpConfig: string; settings?: string };
  /**
   * Sentinel's cards with approvals off: where the `sentinel` tool server's configuration is, and the settings
   * file whose allow list names its two tools. With approvals on, the approval tool's file names both servers
   * and this is not used.
   */
  sentinel?: { mcpConfig: string; settings?: string };
}
export function claudeArgs(sessionId: string, resume: boolean, ctx: RunnerContext = {}): string[] {
  return [
    "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    // No settings file a run could have written is ever loaded: not the user's, the project's or the local one.
    // Only the file named with --settings applies, and only the tool servers named with --mcp-config.
    "--setting-sources", "", "--strict-mcp-config",
    // With approvals on, a tool call that needs permission goes to the approval tool and waits for Max.
    // With them off, it is refused outright. Neither form ever skips the permission check.
    ...(ctx.approve
      ? ["--permission-prompts", "host", "--permission-prompt-tool", "mcp__hub__approve", "--mcp-config", ctx.approve.mcpConfig, ...(ctx.approve.settings ? ["--settings", ctx.approve.settings] : [])]
      : ["--permission-prompts", "none", ...(ctx.sentinel ? ["--mcp-config", ctx.sentinel.mcpConfig, ...(ctx.sentinel.settings ? ["--settings", ctx.sentinel.settings] : [])] : [])]),
    // off: the prompt is read on every run, so a memory update reaches a conversation that is already days old
    ...(ctx.promptFile ? ["--system-prompt-snapshot", "off", "--append-system-prompt-file", ctx.promptFile] : []),
    ...(ctx.readDirs ?? []).flatMap((d) => ["--add-dir", d]),
    ...(resume ? ["--resume", sessionId] : ["--session-id", sessionId]),
  ];
}

/** The child gets a named set of variables, never the door's whole environment, and never an API key. */
export function childEnv(src: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["HOME", "PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "TMPDIR", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
    const v = src[k];
    if (v) out[k] = v;
  }
  return out;
}

/** How much of the child's stderr is kept: enough to classify a failure and to log its end. */
const STDERR_KEEP = 64 * 1024;
const STDERR_TAIL = 500;
const tailBytes = (s: string, n: number) => { const b = Buffer.from(s, "utf8"); return b.subarray(Math.max(0, b.length - n)).toString("utf8"); };

type StreamLine = {
  type?: string; parent_tool_use_id?: string | null; result?: string; is_error?: boolean;
  event?: { type?: string; index?: number; delta?: { type?: string; text?: string; partial_json?: string }; content_block?: { type?: string; id?: string; name?: string } };
  message?: { content?: Array<{ type?: string; id?: unknown; name?: unknown; input?: unknown }> };
};

/**
 * The other account Sentinel's runs execute as (ISC-111). The door starts each run as its own systemd
 * unit under that user, so the operating system, not a rule, keeps a run out of the door's state, the
 * keys, the passkeys, the served app and the SSH folder: the run cannot even see the door owner's home.
 * Stopping the unit ends everything the run started, whatever it did to hide.
 */
export interface RunAs { user: string; home: string; binDir: string; unit: string; memoryMax?: string }
export const RUN_USER_RE = /^[a-z_][a-z0-9_-]{0,30}$/;
const SUDO = "/usr/bin/sudo";
/** What the door executes to start a run. Without runAs it is the program itself, as the door's own user. */
export function runCommand(bin: string, args: string[], env: Record<string, string>, cwd: string, runAs?: RunAs, unit?: string): { cmd: string; args: string[]; env: Record<string, string> } {
  if (!runAs) return { cmd: bin, args, env };
  if (!RUN_USER_RE.test(runAs.user)) throw new Error("the run user's name is not a plain account name");
  const pass: Record<string, string> = { HOME: runAs.home, USER: runAs.user, LOGNAME: runAs.user, PATH: `${runAs.binDir}:/usr/bin:/bin`, DISABLE_AUTOUPDATER: "1",
    // No saved memory: Claude Code would write it under the run account's home and read it back at the start of every later run.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    // Each command starts in the run's own folder again, so an earlier `cd` does not move where a later, carded command runs.
    CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" };
  for (const k of ["LANG", "LC_ALL", "TERM", "MCP_TOOL_TIMEOUT"]) if (env[k]) pass[k] = env[k]!;
  return {
    cmd: SUDO,
    args: ["-n", "/usr/bin/systemd-run", "--quiet", "--pipe", "--wait", "--collect", `--unit=${unit ?? runAs.unit}`, `--uid=${runAs.user}`, `--gid=${runAs.user}`, `--working-directory=${cwd}`,
      ...Object.entries(pass).map(([k, v]) => `--setenv=${k}=${v}`),
      // No way back up, a private /tmp, every home folder but its own hidden, and a ceiling on memory.
      "-p", "NoNewPrivileges=yes", "-p", "PrivateTmp=yes", "-p", "ProtectHome=tmpfs", "-p", `BindPaths=${runAs.home}`, "-p", `MemoryMax=${runAs.memoryMax ?? "2G"}`,
      // It sees no other user's processes, has its own /dev, and cannot reach the tailnet or its control socket:
      // the hub's place on his private network is the door's, never a run's.
      "-p", "ProtectProc=invisible", "-p", "PrivateDevices=yes", "-p", "InaccessiblePaths=-/run/tailscale", "-p", "InaccessiblePaths=-/var/run/tailscale",
      "-p", "IPAddressDeny=100.64.0.0/10", "-p", "IPAddressDeny=fd7a:115c:a1e0::/48",
      "--", join(runAs.binDir, "claude"), ...args],
    env: { PATH: "/usr/bin:/bin" },
  };
}
/** Files in a run's folder that Claude Code would read as instructions or configuration. A link in place of the folder counts. */
export const PLANTABLE = [".claude", "CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".mcp.json", ".claude.json",
  // bun reads these from the folder a program is started in; with them a note in that folder runs as code inside whatever bun starts there.
  "bunfig.toml", ".env", ".env.local", ".env.production", ".env.development", ".env.test"] as const;
/**
 * How bun starts the tool servers of a run under the other account. A tool server is started by the run, so in the
 * run's folder, which the run can write. Bun reads `bunfig.toml` and `.env` from the folder it starts in, and a
 * `preload` line there runs a file of the run's choosing inside the approval tool. So bun is pointed at an empty,
 * root-owned config and moved to a root-owned folder before it reads anything (measured on bun 1.3.6: `--config=`
 * alone still loads `.env`, `--cwd=` stops both; the `-c path` form does not work, the `=` form does).
 */
export const TOOL_SERVER_FLAGS = ["--config=/opt/hub-run/bunfig.toml", "--cwd=/opt/hub-run"];
/** Free space below which no run starts: a run's output is saved to disk, and a full disk stops the door's own records. */
export const MIN_FREE_BYTES = 3 * 1024 ** 3;
const freeBytesAt = (dir: string): number | null => { try { const f = statfsSync(dir); return Number(f.bavail) * Number(f.bsize); } catch { return null; } };
/** Instruction files Claude Code also reads from the folders above a run's folder. */
export const PLANTABLE_ABOVE = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude/CLAUDE.md", ".claude/CLAUDE.local.md", ".claude/rules"] as const;
export function plantedIn(dir: string): string | null {
  // Only "not there" counts as absent. Anything the door cannot look at (no permission, a loop of links) starts nothing.
  const there = (p: string): "no" | "yes" | "link" | "unknown" => {
    try { return lstatSync(p).isSymbolicLink() ? "link" : "yes"; } catch (e) { const c = (e as { code?: string }).code; return c === "ENOENT" || c === "ENOTDIR" ? "no" : "unknown"; }
  };
  const at = there(dir);
  if (at === "no") return null;
  if (at === "link") return "a link where the folder should be";
  if (at === "unknown") return "a folder the door cannot check";
  for (const n of PLANTABLE) { const k = there(join(dir, n)); if (k === "unknown") return `${n}, which the door cannot check`; if (k !== "no") return n; }
  // bun loads every env file by pattern (.env.development.local and kin), so the folder is listed and any such name counts.
  let held: string[];
  try { held = readdirSync(dir); } catch { return "a folder the door cannot list"; }
  const envFile = held.find((n) => /^\.env(?:\.|$)/i.test(n));
  if (envFile) return envFile;
  // The folder above is the run account's home, which it can write: an instructions file there is read by every run.
  // Its .claude folder holds Claude Code's own state, so only the instruction files inside it are named, and it must not be a link.
  const above = dirname(dir);
  if (there(join(above, ".claude")) === "link") return ".claude in the folder above, which is a link";
  for (const n of PLANTABLE_ABOVE) { const k = there(join(above, n)); if (k === "unknown") return `${n} in the folder above, which the door cannot check`; if (k !== "no") return `${n} in the folder above`; }
  // Saved memory (.claude/projects/<name>/memory) is read at the start of a run. It is switched off, so it must be empty.
  const projects = join(above, ".claude", "projects");
  const names = (p: string): string[] | null => { try { return readdirSync(p); } catch (e) { const c = (e as { code?: string }).code; return c === "ENOENT" ? [] : null; } };
  const ps = there(projects) === "no" ? [] : there(projects) === "yes" ? names(projects) : null;
  if (!ps) return "saved memory in the folder above, which the door cannot check";
  for (const p of ps) {
    const m = join(projects, p, "memory"), k = there(m);
    if (k === "no") continue;
    const held = k === "yes" && there(join(projects, p)) === "yes" ? names(m) : null;
    if (!held) return "saved memory in the folder above, which the door cannot check";
    if (held.length) return "saved memory in the folder above";
  }
  return null;
}
/**
 * True when no memory folder is, holds or sits inside a scratch folder, judged by where each really is on disk
 * (links followed), so one folder under two names counts. A folder that cannot be found counts as overlapping.
 * Without this the rule for memory folders (patterns and deep reads) would cover a folder the run can fill.
 */
export function foldersApart(scratch: string[], memory: string[]): boolean {
  try {
    const real = (p: string) => realpathSync(p);
    const under = (a: string, b: string) => b === a || b.startsWith(a.endsWith("/") ? a : a + "/");
    const s = scratch.map(real), m = memory.map(real);
    // A memory folder is at least two levels down (/srv/hub-memory, never / or /home): a top-level folder would open far more than memory.
    if (!m.every((a) => a.split("/").filter(Boolean).length >= 2)) return false;
    return m.every((a) => s.every((b) => !under(a, b) && !under(b, a)));
  } catch { return false; }
}
/** What the door executes to end a run's unit and everything in it. */
export function stopCommand(unit: string, sig: "TERM" | "KILL"): { cmd: string; args: string[] } {
  return { cmd: SUDO, args: ["-n", "/usr/bin/systemctl", "kill", `--signal=SIG${sig}`, `${unit}.service`] };
}
/** Why a door may not start with approvals on, or null. A door that asks for a passkey is a real one, and a real one never runs Sentinel as itself. */
export function approvalsProblem(o: { approvalsOn: boolean; rpId?: string; runUser?: string; doorUser?: string }): string | null {
  if (o.approvalsOn && o.rpId && !o.runUser) return "approvals are on but HUB_RUN_USER is not set, so a run could reach the passkeys and the door's own files";
  if (o.runUser && !RUN_USER_RE.test(o.runUser)) return "HUB_RUN_USER is not a plain account name";
  if (o.runUser && (o.runUser === "root" || o.runUser === o.doorUser)) return "HUB_RUN_USER must be another account, never root and never the door's own";
  return null;
}

export function claudeRunner(opts: { cwd: string; bin?: string; args?: (sessionId: string, resume: boolean) => string[]; timeoutMs?: number; context?: RunnerContext; toolTimeoutMs?: number; runAs?: RunAs; freeBytes?: (dir: string) => number | null }): Runner {
  return ({ text, sessionId, resume, onDelta, onBoundary, onActivity, onToolUse, signal }) =>
    new Promise<RunResult>((resolve) => {
      if (signal.aborted) { resolve({ ok: false, text: "", code: "stopped", message: "Stopped before the run began." }); return; }
      // A run never has reason to leave instructions or settings for the next one. If its folder holds any, nothing starts.
      if (opts.runAs) { const planted = plantedIn(opts.cwd); if (planted) { resolve({ ok: false, text: "", code: "run_folder_tampered", message: `The run folder holds ${planted}, which a run should never have written. Nothing was started.` }); return; } }
      // What a run prints is saved to disk. With little room left nothing starts, so the door can still write its own records.
      if (opts.runAs) { const free = (opts.freeBytes ?? freeBytesAt)(opts.cwd); if (free === null || free < MIN_FREE_BYTES) { resolve({ ok: false, text: "", code: "disk_low", message: free === null ? "The door could not read how much disk is free, so nothing was started." : `The hub has ${(free / 1024 ** 3).toFixed(1)} GB of disk free, under the ${MIN_FREE_BYTES / 1024 ** 3} GB a run needs. Nothing was started.` }); return; } }
      const args = opts.args ? opts.args(sessionId, resume) : claudeArgs(sessionId, resume, opts.context);
      // Its own process group, so a stop reaches the tools and servers the run started, not only the run.
      // Each run gets a unit name of its own, so stopping it can never touch another door's run.
      const unit = opts.runAs ? `${opts.runAs.unit}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}` : undefined;
      const start = runCommand(opts.bin ?? "claude", args, { ...childEnv(), ...(opts.toolTimeoutMs ? { MCP_TOOL_TIMEOUT: String(opts.toolTimeoutMs) } : {}) }, opts.cwd, opts.runAs, unit);
      const child = spawn(start.cmd, start.args, { cwd: opts.runAs ? "/" : opts.cwd, env: start.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
      let buf = "", stderr = "", plain = "", final: RunResult | null = null, settled = false, exit: number | null = null;
      /** The text of each finished model message of this reply, and of the one being written. */
      const texts: string[] = [];
      let current = "";
      /** Tool calls being streamed, by message and block, until their input is complete. */
      const blocks = new Map<string, { id: string; name: string; json: string }>();
      const whole = () => [...texts, current].filter(Boolean).join("\n\n");
      const killGroup = (sig: NodeJS.Signals) => {
        try { if (child.pid) process.kill(-child.pid, sig); } catch { /* already gone, or another user's and so not ours to signal */ }
        if (!unit) return;
        // Another user's processes are ended through their unit, which holds everything the run started.
        const stop = stopCommand(unit, sig === "SIGKILL" ? "KILL" : "TERM");
        try { const k = spawn(stop.cmd, stop.args, { stdio: "ignore", env: { PATH: "/usr/bin:/bin" } }); k.on("error", () => {}); k.unref(); } catch { /* the unit is already gone */ }
      };
      const settle = () => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        killGroup("SIGKILL"); // nothing the run started outlives the turn
        resolve({ ...(final ?? { ok: false, text: "", ...classify(stderr, plain) }), exit, stderrTail: tailBytes(stderr, STDERR_TAIL) });
      };
      const timer = setTimeout(() => {
        if (final === null) final = { ok: false, text: "", code: "timeout", message: "The run took longer than its time limit and was stopped." };
        killGroup("SIGTERM");
        setTimeout(settle, 3000).unref();
      }, opts.timeoutMs ?? 600_000);
      // He pressed Stop: the whole group is asked to end, then made to.
      const onAbort = () => {
        if (final === null) final = { ok: false, text: "", code: "stopped", message: "Stopped." };
        killGroup("SIGTERM");
        setTimeout(settle, 1000).unref();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.stdin.on("error", () => {}); // the child may exit before reading; the exit handler reports it
      child.stdin.end(text);
      const line = (raw: string) => {
        let ev: StreamLine;
        try { ev = JSON.parse(raw) as StreamLine; } catch { plain += raw + "\n"; return; }
        // A subagent's own text is not the reply; its tool calls still count as calls this run made.
        const top = !ev.parent_tool_use_id;
        const e = ev.event;
        if (ev.type === "stream_event" && e) {
          const key = `${ev.parent_tool_use_id ?? ""}:${e.index ?? 0}`;
          if (e.type === "message_start" && top) { if (current) texts.push(current); current = ""; }
          else if (e.type === "content_block_start" && e.content_block?.type === "tool_use" && typeof e.content_block.id === "string" && typeof e.content_block.name === "string") {
            blocks.set(key, { id: e.content_block.id, name: e.content_block.name, json: "" });
            onActivity(e.content_block.name);
          } else if (e.type === "content_block_delta" && e.delta?.type === "text_delta" && e.delta.text && top) {
            // The client puts a blank line at each boundary, so one is announced only where the stored reply has one.
            if (!current && texts.length) onBoundary();
            current += e.delta.text;
            onDelta(e.delta.text);
          } else if (e.type === "content_block_delta" && e.delta?.type === "input_json_delta") {
            const b = blocks.get(key);
            if (b) b.json += e.delta.partial_json ?? "";
          } else if (e.type === "content_block_stop") {
            const b = blocks.get(key);
            if (b) {
              blocks.delete(key);
              try { onToolUse(b.id, b.name, b.json ? JSON.parse(b.json) : {}); } catch { /* an unreadable input is no sighting; the full message below may still carry it */ }
            }
          }
        } else if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
          for (const c of ev.message.content) if (c?.type === "tool_use" && typeof c.id === "string" && typeof c.name === "string") onToolUse(c.id, c.name, c.input ?? {});
        } else if (ev.type === "result" && final === null) {
          // The stored reply is everything written in the turn, in order, exactly as it streamed (ISC-88).
          final = ev.is_error ? { ok: false, text: "", ...classify(stderr, ev.result ?? "") } : { ok: true, text: whole() || (ev.result ?? "") };
        }
      };
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const raw = buf.slice(0, nl); buf = buf.slice(nl + 1);
          if (raw.trim()) line(raw);
        }
      });
      child.stderr.on("data", (c: Buffer) => { stderr = (stderr + c.toString("utf8")).slice(-STDERR_KEEP); });
      child.on("error", (e) => { final ??= { ok: false, text: "", code: "run_failed", message: `Could not start Claude: ${e.message}` }; settle(); });
      // The run is over when its process exits. Output still in the pipe gets a moment to arrive; a
      // grandchild holding the pipe open cannot keep the turn from ending.
      child.on("exit", (code) => { exit = code; setTimeout(settle, 500).unref(); });
      child.on("close", () => { plain += buf; settle(); });
    });
}

if (import.meta.main) {
  const need = (k: string) => { const v = process.env[k]; if (!v) { console.error(`[door] ${k} is not set`); process.exit(2); } return v; };
  const port = (k: string, fallback: string) => { const v = process.env[k] ?? fallback; if (!/^\d{1,5}$/.test(v) || Number(v) < 1 || Number(v) > 65535) { console.error(`[door] ${k} must be a port number`); process.exit(2); } return Number(v); };
  const bind = need("HUB_BIND");
  const hosts = need("HUB_ALLOWED_HOSTS").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const self = await capture("tailscale", ["ip"], 5000);
  const selfIps = new Set([bind, ...self.out.split("\n").map((s) => s.trim()).filter(Boolean)]);
  const isLocal = (ip: string) => isLoopback(ip) || selfIps.has(ip) || selfIps.has(ip.replace(/^::ffff:/, ""));
  const stateDir = process.env.HUB_STATE_DIR ?? join(homedir(), "hub-state");
  const workDir = process.env.HUB_WORK_DIR ?? join(homedir(), "hub-work");
  // Approval cards are on only when asked for. Off, every action that needs permission is refused.
  const approvalsOn = process.env.HUB_APPROVALS === "1";
  // on: read-only actions run without a card (autoapprove.ts). Anything but on or off stops the door, so a typo cannot widen it.
  const autoSetting = process.env.HUB_AUTO_APPROVE || "off";
  if (autoSetting !== "on" && autoSetting !== "off") { console.error("[door] HUB_AUTO_APPROVE must be on or off"); process.exit(2); }
  // Sentinel's own cards, focus and questions, are off unless named on (native PLAN A10, A11).
  const uiSetting = process.env.HUB_SENTINEL_UI || "off";
  if (uiSetting !== "on" && uiSetting !== "off") { console.error("[door] HUB_SENTINEL_UI must be on or off"); process.exit(2); }
  const sentinelOn = uiSetting === "on";
  // With approvals or Sentinel's cards on, a run must carry the hub's deny rules; without the file the door does not start (ISC-84, ISC-85).
  // With the cards on, the file must also allow their two tools, or every focus and question would be refused.
  const settingsFile = process.env.HUB_SETTINGS_FILE || undefined;
  if (approvalsOn || sentinelOn) { const problem = settingsProblem(settingsFile, { sentinel: sentinelOn }); if (problem) { console.error(`[door] ${problem}`); process.exit(2); } }
  // Approvals are accepted only with a passkey. A door that cannot offer one (plain http, for tests) must say so out loud.
  const rpId = process.env.HUB_PASSKEY_RPID || undefined;
  // Presence may be off only on the plain-http test door. A door with a certificate or a passkey site name is a real one.
  if (process.env.HUB_PRESENCE === "off" && (process.env.HUB_TLS_CERT || rpId)) { console.error("[door] HUB_PRESENCE=off is for the test door only; this door has a certificate or a passkey site name"); process.exit(2); }
  if (approvalsOn && !rpId && process.env.HUB_PRESENCE !== "off") { console.error("[door] approvals are on but HUB_PASSKEY_RPID is not set; set it, or HUB_PRESENCE=off on a test door"); process.exit(2); }
  // Runs execute as another account when one is named. A real door with approvals on must name one (ISC-111).
  const runUser = process.env.HUB_RUN_USER || undefined;
  { const problem = approvalsProblem({ approvalsOn, rpId, runUser, doorUser: userInfo().username }); if (problem) { console.error(`[door] ${problem}`); process.exit(2); } }
  const runDir = runUser ? need("HUB_RUN_DIR") : undefined;
  const runBin = runUser ? need("HUB_RUN_BIN") : undefined;
  const runAs: RunAs | undefined = runUser ? { user: runUser, home: process.env.HUB_RUN_HOME || `/home/${runUser}`, binDir: runBin!, unit: process.env.HUB_RUN_UNIT || "hub-run", memoryMax: process.env.HUB_RUN_MEMORY || undefined } : undefined;
  const windowS = Number(process.env.HUB_APPROVE_WINDOW_S ?? String(DEFAULT_WINDOW_S));
  if (!Number.isFinite(windowS) || windowS <= 0) { console.error("[door] HUB_APPROVE_WINDOW_S must be a positive number of seconds"); process.exit(2); }
  const limits = runLimits(windowS * 1000, approvalsOn);
  // Only the named keys are taken from the key file; any other name in it is ignored, so it can never reconfigure the door.
  const { keys, ignored } = readKeys(process.env.HUB_KEYS_FILE);
  if (ignored.length) console.error(`[door] the key file names ${ignored.join(", ")}, which the hub does not use; ignored`);
  // With another account running the model, what a run must read sits in the run folder, never in the state folder.
  const mcpConfig = runDir ? join(runDir, "mcp", "run-mcp.json") : join(stateDir, "run-mcp.json");
  let door: ReturnType<typeof createDoor>;
  try {
    door = createDoor({
      stateDir,
      passkey: rpId ? { rpId } : undefined,
      training: { planDir: process.env.HUB_PLAN_DIR || undefined, healthFile: join(stateDir, "health.json"), tz: process.env.HUB_TZ || undefined },
      approvals: approvalsOn ? { windowMs: windowS * 1000, workDir, auto: autoSetting === "on", autoReadDirs: (process.env.HUB_AUTO_READ_DIRS ?? "").split(":").filter((x) => x.startsWith("/")),
        ...(runDir ? { socketDir: join(runDir, "mcp"), socketMode: 0o660 } : {}),
        tool: runAs ? { configPath: mcpConfig, bun: join(runAs.binDir, "bun"), script: process.env.HUB_RUN_APPROVE_SCRIPT || "/opt/hub-run/approve-mcp.ts", mode: 0o640, flags: TOOL_SERVER_FLAGS } : { configPath: mcpConfig, bun: process.execPath, script: join(import.meta.dir, "approve-mcp.ts") } } : undefined,
      // The same file names the sentinel tool server when the cards are on, installed beside the approval tool.
      sentinel: sentinelOn ? {
        ...(runDir ? { socketDir: join(runDir, "mcp"), socketMode: 0o660 } : {}),
        tool: runAs ? { configPath: mcpConfig, bun: join(runAs.binDir, "bun"), script: process.env.HUB_RUN_SENTINEL_SCRIPT || "/opt/hub-run/sentinel-mcp.ts", mode: 0o640, flags: TOOL_SERVER_FLAGS } : { configPath: mcpConfig, bun: process.execPath, script: join(import.meta.dir, "sentinel-mcp.ts") } } : undefined,
      principalLogin: need("HUB_PRINCIPAL_LOGIN"),
      allowedHosts: hosts,
      allowedOrigins: (process.env.HUB_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      identify: makeIdentify(tailscaleWhois, isLocal),
      isLocal,
      run: claudeRunner({
        cwd: workDir,
        context: {
          promptFile: process.env.HUB_PROMPT_FILE || undefined,
          readDirs: (process.env.HUB_READ_DIRS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
          approve: approvalsOn ? { mcpConfig, settings: settingsFile } : undefined,
          sentinel: sentinelOn && !approvalsOn ? { mcpConfig, settings: settingsFile } : undefined,
        },
        timeoutMs: limits.runMs,
        toolTimeoutMs: limits.toolMs,
        runAs,
      }),
      commit: process.env.HUB_COMMIT,
      appDir: process.env.HUB_APP_DIR,
      memoryAge: process.env.HUB_MEMORY_REPO ? gitAge(process.env.HUB_MEMORY_REPO) : undefined,
      voice: keys.ELEVENLABS_API_KEY && keys.ELEVENLABS_VOICE_ID ? elevenLabs({ apiKey: keys.ELEVENLABS_API_KEY, voiceId: keys.ELEVENLABS_VOICE_ID }) : undefined,
      // Inert until hub-made's socket exists: the feature is not named and the made routes answer 503.
      made: { socket: process.env.HUB_MADE_SOCKET || MADE_SOCKET_DEFAULT, mediaRoot: process.env.HUB_MEDIA_ROOT || MADE_MEDIA_DEFAULT, tz: process.env.HUB_TZ || undefined },
    });
  } catch (e) { console.error(`[door] ${(e as Error).message}`); process.exit(1); }
  const server = serveDoor(door, { hostname: bind, port: port("HUB_PORT", "8787") });
  // The same door over HTTPS, with the tailnet's own certificate, when one is configured. It is a second
  // listener on the same address, so the caller's real tailnet address still reaches the identity check.
  const cert = process.env.HUB_TLS_CERT, key = process.env.HUB_TLS_KEY;
  const secure = cert && key && (await Bun.file(cert).exists()) && (await Bun.file(key).exists()) ? serveDoor(door, { hostname: bind, port: port("HUB_TLS_PORT", "8443"), tls: { cert: Bun.file(cert), key: Bun.file(key) } }) : null;
  if (secure) console.log(`[door] https on ${secure.hostname}:${secure.port}`);
  const stop = () => { door.close(); server.stop(true); secure?.stop(true); process.exit(0); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  console.log(`[door] listening on ${server.hostname}:${server.port}, thread ${door.thread.state.thread_id}, local addresses ${[...selfIps].join(", ")}`);
}
