/**
 * sentinel-ui.ts: the two things a run may ask of Max's app (native PLAN A10 and A11; research THESIS.md
 * § 4.2 to 4.4 and § 5.4).
 *
 * A run may name one task for the app to offer with its reply (`focus`), and put a decision to him as a
 * "Your call" card (`raise_question`). Both reach the door the way the approval tool does: Claude Code starts
 * sentinel-mcp.ts for the run, and it forwards each call over a private socket with the run's own secret.
 * Every field a run sends is checked here. What a card says about where it came from (`origin`, `outside`)
 * is stamped by the door from what it saw the turn do, never taken from the run.
 *
 * Off by default (HUB_SENTINEL_UI). While off, no tool is offered, nothing can be raised, and the door's
 * routes and shapes are as they were. A question never looks like an approval, and choosing an option runs
 * nothing: any gated step after it still raises its own approval card.
 */
import { appendFileSync, chmodSync, existsSync, rmSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { HIDDEN_RANGES } from "./approvals";
import { readLines, repairTail } from "./jsonl";
import { containsLookalike } from "./lookalike";
import { RISK, riskLabels } from "./risk";

/**
 * The tool server's name, as Claude Code prefixes its tools: mcp__sentinel__focus. The hub's settings allow
 * exactly these two names (settings.ts SENTINEL_ALLOW), so a call to either never becomes an approval card.
 */
export const SERVER = "sentinel";
export const FOCUS_TOOL = "focus";
export const QUESTION_TOOL = "raise_question";

/** Sentinel's cards per turn and per rolling hour (THESIS § 4.3 rule 7). */
export const TURN_CAP = 3;
export const HOUR_CAP = 10;
const HOUR_MS = 3_600_000;
export const PROMPT_MAX = 280;
export const LABEL_MAX = 40;
export const VALUE_RE = /^[a-z0-9_]{1,24}$/;
export const EXPIRES_MAX_MS = 7 * 24 * HOUR_MS;
/**
 * A label containing one of these, however it is spelled, is refused: approve and approval, allow,
 * authorize and authorise, confirm (and so "confirm payment"). Matched as parts of words, so "disallow" and
 * "preapproved" are refused too; an innocent word that contains one ("shallow") is refused as well, which
 * costs a rewording.
 */
export const APPROVAL_STEMS = ["approv", "allow", "authoriz", "authoris", "confirm"] as const;
/** The longest request line the socket reads. A question is far smaller. */
const MAX_LINE = 64 * 1024;

export interface QuestionOption { value: string; label: string }
export interface Question { prompt: string; options: QuestionOption[]; words: boolean; expires: string }
export interface Focus { target: "card" | "row"; id: number }
export interface ToolReply { ok: boolean; text: string }
export type Outside = "web" | "mail" | "browser" | "connector";
export const OUTSIDE_ORDER: readonly Outside[] = ["web", "mail", "browser", "connector"];

type Check<T> = { ok: true; value: T } | { ok: false; why: string };
const no = (why: string): { ok: false; why: string } => ({ ok: false, why });
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const codePoints = (s: string) => [...s].length;
const hasHidden = (s: string) => [...s].some((ch) => { const cp = ch.codePointAt(0)!; return HIDDEN_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi); });
const extraKey = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).find((k) => !keys.includes(k));
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** Half of a surrogate pair with no other half: JSON carries it as an escape some decoders refuse. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** The text with any lone surrogate removed: what is left is whole characters only. */
export const wellFormed = (s: string): string => s.replace(LONE_SURROGATE, "");
const isWellFormed = (s: string): boolean => wellFormed(s) === s;
/**
 * True when an ISO time names a real day and clock time. Date.parse alone is not enough: it reads 2026-02-30
 * as March 2. Years before 100 are left to the future check, which they always fail.
 */
function realTime(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(s);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x))) as [number, number, number, number, number, number];
  const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate(); // day 0 of the next month is the last of this one
  if (mo < 1 || mo > 12 || d < 1 || d > lastDay || h > 23 || mi > 59 || se > 59) return false;
  const off = /([+-])(\d{2}):(\d{2})$/.exec(s);
  return !off || (Number(off[2]) <= 23 && Number(off[3]) <= 59);
}

/** The approval stem a label reads as, however it is spelled, or null. */
export const approvalWord = (label: string): string | null => containsLookalike(label, APPROVAL_STEMS);

/** A question as the run sent it, checked field by field against THESIS § 5.4, with `expires` written the door's way. */
export function checkQuestion(v: unknown, now: Date): Check<Question> {
  if (!isRecord(v)) return no("A question is an object with prompt, options, words and expires.");
  const extra = extraKey(v, ["prompt", "options", "words", "expires"]);
  if (extra !== undefined) return no(`A question has no field ${JSON.stringify(extra)}.`);
  const { prompt, options, words, expires } = v;
  if (typeof prompt !== "string" || !prompt.trim() || codePoints(prompt) > PROMPT_MAX) return no(`prompt must be text of 1 to ${PROMPT_MAX} characters.`);
  if (hasHidden(prompt) || !isWellFormed(prompt)) return no("prompt has a character Max could not see.");
  if (!Array.isArray(options) || options.length < 2 || options.length > 4) return no("options must be a list of 2 to 4.");
  const out: QuestionOption[] = [];
  for (const [i, o] of options.entries()) {
    const n = `option ${i + 1}`;
    if (!isRecord(o)) return no(`${n} must be an object with value and label.`);
    const x = extraKey(o, ["value", "label"]);
    if (x !== undefined) return no(`${n} has no field ${JSON.stringify(x)}.`);
    if (typeof o.value !== "string" || !VALUE_RE.test(o.value)) return no(`${n}: value must be 1 to 24 of a to z, 0 to 9 and underscore.`);
    if (out.some((p) => p.value === o.value)) return no(`${n}: the value ${o.value} is already used.`);
    if (typeof o.label !== "string" || !o.label.trim() || codePoints(o.label) > LABEL_MAX) return no(`${n}: label must be text of 1 to ${LABEL_MAX} characters.`);
    if (/[\n\t]/.test(o.label) || hasHidden(o.label) || !isWellFormed(o.label)) return no(`${n}: label must be one line of characters Max can see.`);
    if (approvalWord(o.label)) return no(`${n}: a label may not read as approve, allow, authorize or confirm, however it is spelled. A question never asks for approval; a gated action raises its own card.`);
    out.push({ value: o.value, label: o.label });
  }
  if (typeof words !== "boolean") return no("words must be true or false.");
  if (typeof expires !== "string" || !ISO_RE.test(expires) || !realTime(expires) || !Number.isFinite(Date.parse(expires))) return no("expires must be an ISO 8601 time with its zone, such as 2026-12-07T17:00:00Z.");
  const at = Date.parse(expires);
  if (at <= now.getTime()) return no("expires must be in the future.");
  if (at - now.getTime() > EXPIRES_MAX_MS) return no("expires may be at most 7 days out.");
  return { ok: true, value: { prompt, options: out, words, expires: new Date(at).toISOString() } };
}

/** A focus as the run sent it: a card or a thread row, by id. Whether it exists is the door's to check. */
export function checkFocus(v: unknown): Check<Focus> {
  if (!isRecord(v)) return no("focus takes target and id.");
  const extra = extraKey(v, ["target", "id"]);
  if (extra !== undefined) return no(`focus has no field ${JSON.stringify(extra)}.`);
  if (v.target !== "card" && v.target !== "row") return no('target must be "card" or "row".');
  if (typeof v.id !== "number" || !Number.isSafeInteger(v.id) || v.id < 1) return no("id must be a whole number from 1.");
  return { ok: true, value: { target: v.target, id: v.id } };
}

/**
 * The kind of outside content a tool call brought into the turn, or null for one that brings none (THESIS
 * § 4.4). A tool server's name says what it reaches; the hub's own servers bring nothing in.
 */
export function outsideOf(name: string, input?: unknown): Outside | null {
  if (name === "WebFetch" || name === "WebSearch") return "web";
  if (name === "Bash") return input !== undefined && riskLabels("Bash", input).includes(RISK.network) ? "web" : null;
  if (!name.startsWith("mcp__") || name.startsWith("mcp__hub__") || name.startsWith(`mcp__${SERVER}__`)) return null;
  const n = name.toLowerCase();
  if (n.includes("mail")) return "mail";
  if (/browser|chrome|playwright|puppeteer|interceptor/.test(n)) return "browser";
  return "connector";
}

// ── What the thread says ─────────────────────────────────────────────────────

/** The thread row a question is raised on: Sentinel's words, quoted as Sentinel's. */
export const questionRowText = (q: Question): string =>
  `Sentinel asked: ${q.prompt}\nOptions offered: ${q.options.map((o) => `"${o.label}" (${o.value})`).join(", ")}`;
/** His user row, and what the model is given, when he chooses an option: the value and the card, never the label (THESIS § 4.3 rule 12). */
export const choiceText = (value: string, id: number): string => `Max chose option "${value}" on your question ${id}.`;
/** The record of his choice, with the label quoted as Sentinel's offer (native PLAN § 2.2). */
export const choiceRecordText = (value: string, label: string): string => `Max chose option "${value}" on Sentinel's question. Sentinel's offer read: "${label}"`;
/** What the model is given when he answers in his own words. His user row is his words alone. */
export const wordsModelText = (id: number, words: string): string => `Max is answering your question ${id} in his own words:\n\n${words}`;

// ── The door's side ──────────────────────────────────────────────────────────

/** What the door knows of a turn while it runs: the task it named, what it read from outside, and how many cards it raised. */
interface TurnNotes { focus?: Focus; outside: Set<Outside>; raised: number }
type CapRow = { ts: string; ev: "raised" | "held"; turn: number };

export interface SentinelUiOptions {
  /** Writes the question's thread row and opens its card, stamped with `outside`. Returns the card's id. */
  raise: (turn: number, q: Question, outside: Outside[]) => number;
  /** True for a card that is in the feed now. */
  cardOpen: (id: number) => boolean;
  /** True for a row that is in the thread. */
  rowExists: (id: number) => boolean;
  /** Where the socket is made, when runs execute as another user who cannot enter the state folder. */
  socketDir?: string;
  /** The socket's mode. 0600 unless another user's runs must connect to it. */
  socketMode?: number;
  now?: () => Date;
}

export class SentinelUi {
  private readonly log: string;
  readonly socketPath: string;
  private run: { secret: Buffer; turn: number } | null = null;
  private turns = new Map<number, TurnNotes>();
  /** Raised and held rows of the last hour, from the log, so the hourly cap holds across a restart. */
  private caps: CapRow[] = [];
  private server: { stop(force?: boolean): void } | null = null;
  private readonly now: () => Date;

  constructor(dir: string, private readonly opts: SentinelUiOptions) {
    this.log = join(dir, "sentinel.jsonl");
    this.socketPath = join(opts.socketDir ?? dir, "sentinel.sock");
    this.now = opts.now ?? (() => new Date());
    // A line torn by a crash is cut off first, so the next row is never glued onto it (ISC-91).
    if (repairTail(this.log) === "torn_line_dropped") console.error(`[sentinel] dropped a torn last line of ${this.log}`);
    const t = this.now().getTime();
    this.caps = readLines<CapRow>(this.log).rows.filter((r) =>
      (r?.ev === "raised" || r?.ev === "held") && typeof r.turn === "number" && typeof r.ts === "string" && t - Date.parse(r.ts) < HOUR_MS);
  }

  private notes(turn: number): TurnNotes {
    let n = this.turns.get(turn);
    if (!n) { n = { outside: new Set(), raised: 0 }; this.turns.set(turn, n); }
    return n;
  }

  private write(row: CapRow): void {
    appendFileSync(this.log, JSON.stringify(row) + "\n", { mode: 0o600 });
    this.caps.push(row);
  }

  /** A run starts: only a caller holding this run's secret may call the tools, and only for this turn. */
  beginRun(turn: number): string {
    const secret = randomBytes(32);
    this.run = { secret, turn };
    this.notes(turn);
    return secret.toString("base64url");
  }

  /** True while a run may call the tools. */
  running(): boolean { return this.run !== null; }

  /** The run holding this secret is over. A secret that is not the current run's changes nothing. */
  endRun(secret: string): void { if (this.holdsSecret(secret)) this.run = null; }

  private holdsSecret(secret: string): boolean {
    if (!this.run) return false;
    const given = Buffer.from(secret, "base64url");
    return given.length === this.run.secret.length && timingSafeEqual(given, this.run.secret);
  }

  /**
   * The door saw the turn use a tool. Only the kind of outside content it brought in is kept, and only for the
   * run in progress: a stopped run still winding down cannot add to a turn that has ended.
   */
  noteTool(turn: number, name: string, input?: unknown): void {
    if (this.run?.turn !== turn) return;
    const kind = outsideOf(name, input);
    if (kind) this.notes(turn).outside.add(kind);
  }

  /** The turn is over: the task it named for its reply, if any. The turn's notes are forgotten. */
  finishTurn(turn: number): Focus | undefined {
    const notes = this.turns.get(turn);
    this.turns.delete(turn);
    return notes?.focus;
  }

  /** How many cards the caps held back in the last hour, for /feed. */
  held(now: Date = this.now()): number {
    const t = now.getTime();
    return this.caps.filter((r) => r.ev === "held" && t - Date.parse(r.ts) < HOUR_MS).length;
  }

  /** One tool call from the run. Never throws: anything unexpected is a refusal, and nothing was done. */
  call(secret: string, tool: string, args: unknown): ToolReply {
    if (!this.holdsSecret(secret) || !this.run) return { ok: false, text: "This call did not come from the current run, so nothing was done." };
    const turn = this.run.turn;
    const notes = this.notes(turn);
    try {
      if (tool === FOCUS_TOOL) return this.focus(notes, args);
      if (tool === QUESTION_TOOL) return this.question(turn, notes, args);
      return { ok: false, text: `There is no tool named ${JSON.stringify(tool)}.` };
    } catch (e) {
      return { ok: false, text: `The door could not do this, so nothing was done: ${(e as Error).message}` };
    }
  }

  private focus(notes: TurnNotes, args: unknown): ToolReply {
    const c = checkFocus(args);
    if (!c.ok) return { ok: false, text: c.why };
    if (notes.focus) return { ok: false, text: `A turn may name one task, and this one already named ${notes.focus.target} ${notes.focus.id}.` };
    const { target, id } = c.value;
    const exists = target === "card" ? this.opts.cardOpen(id) : this.opts.rowExists(id);
    if (!exists) return { ok: false, text: target === "card" ? `There is no open card ${id}.` : `There is no thread row ${id}.` };
    notes.focus = c.value;
    return { ok: true, text: `Your reply will offer to open ${target} ${id}. The app opens it only while Max is looking and started this turn there; otherwise it shows an Open chip.` };
  }

  private question(turn: number, notes: TurnNotes, args: unknown): ToolReply {
    const now = this.now(), t = now.getTime();
    const c = checkQuestion(args, now);
    if (!c.ok) return { ok: false, text: `${c.why} Nothing was raised.` };
    // The turn's count is kept with the turn, not read back from the log: turn numbers belong to a thread, and a
    // log that outlived its thread must not count against a new turn that happens to share a number.
    this.caps = this.caps.filter((r) => t - Date.parse(r.ts) < HOUR_MS);
    const inHour = this.caps.filter((r) => r.ev === "raised").length;
    if (notes.raised >= TURN_CAP || inHour >= HOUR_CAP) {
      this.write({ ts: now.toISOString(), ev: "held", turn });
      const which = notes.raised >= TURN_CAP ? `${TURN_CAP} a turn` : `${HOUR_CAP} an hour`;
      return { ok: false, text: `Held back: Sentinel may raise at most ${TURN_CAP} cards a turn and ${HOUR_CAP} an hour, and this one would pass ${which}. Max was not shown it; ask in your reply instead.` };
    }
    // Counted before the card opens: a door that fails between the two shows fewer cards, never more.
    this.write({ ts: now.toISOString(), ev: "raised", turn });
    notes.raised++;
    const id = this.opts.raise(turn, c.value, OUTSIDE_ORDER.filter((k) => notes.outside.has(k)));
    return { ok: true, text: `Raised question card ${id}. Choosing runs nothing; his answer arrives as a new message.` };
  }

  /** The private socket the tool server calls. One request line in, one reply line out. */
  listen(): void {
    if (existsSync(this.socketPath)) rmSync(this.socketPath, { force: true });
    const self = this;
    this.server = Bun.listen<{ parts: Buffer[]; size: number }>({
      unix: this.socketPath,
      socket: {
        open(s) { s.data = { parts: [], size: 0 }; },
        data(s, chunk) {
          const piece = Buffer.from(chunk);
          s.data.parts.push(piece); s.data.size += piece.length;
          const all = Buffer.concat(s.data.parts);
          const nl = all.indexOf(0x0a);
          if (nl < 0) { if (s.data.size > MAX_LINE) s.end(); return; }
          s.data.parts = []; s.data.size = 0;
          let reply: ToolReply;
          try {
            const req = JSON.parse(all.subarray(0, nl).toString("utf8")) as { secret?: unknown; tool?: unknown; input?: unknown };
            reply = self.call(typeof req.secret === "string" ? req.secret : "", typeof req.tool === "string" ? req.tool : "", req.input);
          } catch { reply = { ok: false, text: "The request could not be read, so nothing was done." }; }
          try { s.end(JSON.stringify(reply) + "\n"); } catch { /* the tool server went away; nothing was half done */ }
        },
      },
    });
    chmodSync(this.socketPath, this.opts.socketMode ?? 0o600);
  }

  stop(): void {
    this.run = null;
    this.server?.stop(true); this.server = null;
    rmSync(this.socketPath, { force: true });
  }
}
