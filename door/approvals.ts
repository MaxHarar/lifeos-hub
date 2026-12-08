/**
 * approvals.ts: nothing gated runs on the hub without Max's yes.
 *
 * When a run reaches a tool call that needs permission, Claude Code calls the approval tool
 * (approve-mcp.ts), which asks this module over a private socket and waits. The request becomes a card
 * showing the exact action. The run stays paused until he approves or denies it, or the window closes,
 * which counts as a denial (ISA ISC-43, ISC-44, ISC-47).
 *
 * An approval is bound to one call: it carries a hash of the tool name and its exact arguments, it works
 * once, and it expires (ISC-51). The decision is written to the approvals log before the run is told, so
 * every gated action that executes has an approval row earlier in the record (ISC-45).
 *
 * Before a card is opened, the request must match a tool call the door saw in the run's own output, by
 * id, tool and exact input (ISC-86), and its text must fit on a card (ISC-81). Neither refusal opens a card.
 */
import { appendFileSync, chmodSync, existsSync, rmSync, statSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { readLines, repairTail } from "./jsonl";
import { riskLabels } from "./risk";

export type Decision = "approved" | "denied";
export type Outcome = Decision | "expired";
export interface Pending {
  id: number;
  ts: string;
  turn: number;
  tool: string;
  /** The action in words a person can check, with every invisible character shown as a token. */
  detail: string;
  /** Lines and characters of the action text before any token was put in (ISC-80). */
  lines: number;
  chars: number;
  /** sha256 of the tool name and its exact arguments. An approval must quote it back. */
  hash: string;
  expires: string;
  /** The door's labels for what the action could do (risk.ts, native PLAN A2). Never one that says safe. */
  risk: string[];
  /** canonical(input), the exact text the hash covers, when it is at most INPUT_LIMIT characters (A2). */
  inputText?: string;
}
/** What the approval tool returns to Claude Code. */
export type Reply = { behavior: "allow"; updatedInput: unknown } | { behavior: "deny"; message: string };
/** True when a tool call with this id, tool and exact input appeared in the run's own output. */
export type Verify = (toolUseId: string, tool: string, input: unknown) => Promise<boolean>;

/** The same arguments always hash the same, whatever order their keys arrived in. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
export const actionHash = (tool: string, input: unknown) => createHash("sha256").update(`${tool}\n${canonical(input)}`).digest("hex");

/** The most a card carries, counted after invisible characters became tokens. A longer action gets no card. */
export const DETAIL_LIMIT = 6000;
/** The longest canonical input a card carries, in characters (code points). A longer one is left off the card, never cut. */
export const INPUT_LIMIT = 6000;

/**
 * Characters a person cannot see, or that change how the text around them is shown: C0 and C1 controls
 * other than newline and tab, direction overrides and isolates, zero-width characters, line and
 * paragraph separators, and the invisible tag and variation-selector ranges used to smuggle text.
 * Written as code point ranges, so no invisible character ever sits in this source file.
 */
export const HIDDEN_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x0008], [0x000b, 0x001f], [0x007f, 0x009f], // C0 controls but newline and tab, DEL, C1 controls
  [0x00ad, 0x00ad], [0x061c, 0x061c], [0x180e, 0x180e], // soft hyphen, Arabic letter mark, Mongolian vowel separator
  [0x200b, 0x200f], // zero-width space, non-joiner, joiner, left-to-right and right-to-left marks
  [0x2028, 0x202e], // line and paragraph separators, direction embeddings and overrides
  [0x2060, 0x2064], [0x2066, 0x2069], // word joiner and invisible operators, direction isolates
  [0xfe00, 0xfe0f], [0xfeff, 0xfeff], // variation selectors, zero-width no-break space
  [0xe0000, 0xe007f], [0xe0100, 0xe01ef], // tag characters, supplementary variation selectors
];
const hidden = (cp: number) => HIDDEN_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
const token = (cp: number) => `<U+${cp.toString(16).toUpperCase().padStart(4, "0")}>`;
/** More blank lines in a row than this become one token that says how many there were. */
const BLANK_RUN = 2;

/** The text with every hidden character as a visible token and every long run of blank lines folded (ISC-79). */
export function visible(text: string): string {
  const lines = Array.from(text, (ch) => { const cp = ch.codePointAt(0)!; return hidden(cp) ? token(cp) : ch; }).join("").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    if (/^[ \t]*$/.test(lines[i]!) && i < lines.length - 1) {
      let j = i;
      while (j < lines.length - 1 && /^[ \t]*$/.test(lines[j]!)) j++;
      const run = j - i;
      if (run > BLANK_RUN) out.push(`<${run} blank lines>`);
      else out.push(...lines.slice(i, j));
      i = j;
    } else out.push(lines[i++]!);
  }
  return out.join("\n");
}

/** What is at a path before a write, as far as the hub can tell. */
export type FileFacts = { kind: "missing" } | { kind: "file"; size: number } | { kind: "folder" } | { kind: "unknown" };
export type StatFn = (path: string) => FileFacts;
/** Looks a path up on this machine, relative paths against the run's working directory. */
export function statFacts(workDir: string): StatFn {
  return (p) => {
    if (!p) return { kind: "unknown" };
    try {
      const s = statSync(isAbsolute(p) ? p : resolve(workDir, p));
      return s.isDirectory() ? { kind: "folder" } : { kind: "file", size: s.size };
    } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unknown" }; }
  };
}
const writeFacts = (f: FileFacts) =>
  f.kind === "missing" ? "This creates a new file."
  : f.kind === "file" ? `This overwrites an existing file of ${f.size} bytes.`
  : f.kind === "folder" ? "That path is a folder, so this write will fail."
  : "The hub could not check whether this file already exists.";

export type Described = { ok: true; detail: string; lines: number; chars: number } | { ok: false; lines: number; chars: number };

/**
 * The keys each named tool draws in its own lines, and the type a value must have to be drawn there. Any
 * other key, or one of these with another type, is listed under ALSO_SET, so the card names every field the
 * hash covers and an approval would run (native PLAN A2, ATTACK X3). The native app holds the same table.
 */
export const OWN_KEYS: Readonly<Record<string, Readonly<Record<string, "string" | "boolean">>>> = {
  Bash: { command: "string", description: "string" },
  Write: { file_path: "string", content: "string" },
  Edit: { file_path: "string", old_string: "string", new_string: "string", replace_all: "boolean" },
  WebFetch: { url: "string", prompt: "string" },
  WebSearch: { query: "string" },
};
/** The line before every field a named tool's own lines do not draw. */
export const ALSO_SET = "Also set by Sentinel:";
/** The line before words the model wrote about its own action. */
export const UNCHECKED = "Sentinel's words, not checked:";
const BARE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
/** A key as the card prints it: bare when it is a plain name, otherwise as a JSON string, so no key can break a line or pass for two. */
export const printKey = (k: string): string => (BARE_KEY.test(k) ? k : JSON.stringify(k));
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The exact action, never a summary of it: he approves what will run, so he must be shown what will run.
 * Lines the door writes about the action (new file, every occurrence) come before anything the model
 * wrote, and the model's own reasons are labelled as its words (ISC-82). Every other field the input
 * carries follows under ALSO_SET as `key: <canonical JSON>`, sorted (A2). An input that is not an object,
 * or a tool the door has no lines for, is shown whole as JSON.
 */
export function describe(tool: string, input: unknown, stat: StatFn = () => ({ kind: "unknown" })): Described {
  const own = Object.hasOwn(OWN_KEYS, tool) ? OWN_KEYS[tool] : undefined;
  let text: string;
  if (own && isRecord(input)) {
    const i = input;
    const s = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : "");
    const said = (k: string) => (s(k) ? `\n${UNCHECKED}\n${s(k)}` : "");
    if (tool === "Bash") text = `Run this command:\n${s("command")}${said("description")}`;
    else if (tool === "Write") text = `Write the file ${s("file_path")}\n${writeFacts(stat(s("file_path")))}\nNew content, ${[...s("content")].length} characters:\n${s("content")}`;
    else if (tool === "Edit") text = `Edit the file ${s("file_path")}\n${i.replace_all === true ? "Every occurrence will be replaced." : "One occurrence will be replaced."}\nReplace:\n${s("old_string")}\nWith:\n${s("new_string")}`;
    else if (tool === "WebFetch") text = `Fetch this address:\n${s("url")}${said("prompt")}`;
    else text = `Search the web for:\n${s("query")}`;
    const also = Object.keys(i).filter((k) => !Object.hasOwn(own, k) || typeof i[k] !== own[k]).sort();
    if (also.length) text += `\n${ALSO_SET}\n${also.map((k) => `${printKey(k)}: ${canonical(i[k])}`).join("\n")}`;
  } else text = `Use the tool ${tool} with:\n${JSON.stringify(input, null, 2)}`;
  const counts = { lines: text.split("\n").length, chars: [...text].length };
  const detail = visible(text);
  return [...detail].length > DETAIL_LIMIT ? { ok: false, ...counts } : { ok: true, detail, ...counts };
}

interface Waiting extends Pending { input: unknown; resolve: (r: Reply) => void; timer: ReturnType<typeof setTimeout> }
interface LogRow { ev?: string; id?: unknown; turn?: unknown; tool?: unknown; hash?: unknown }

export class Approvals {
  private readonly log: string;
  readonly socketPath: string;
  private waiting = new Map<number, Waiting>();
  private nextId = 1;
  private run: { secret: Buffer; turn: number; verify: Verify } | null = null;
  private server: { stop(force?: boolean): void } | null = null;

  constructor(
    dir: string,
    private readonly opts: { windowMs: number; onOpen: (p: Pending) => void; onClose: (p: Pending, outcome: Outcome, device: string, node: string | null) => void; stat?: StatFn;
      /** Where the socket is made, when runs execute as another user who cannot enter the state folder. */
      socketDir?: string;
      /** The socket's mode. 0600 unless another user's runs must connect to it. */
      socketMode?: number;
      /** Names the rule under which an action needs no card (autoapprove.ts), or null. Unset: every action gets a card. */
      auto?: (tool: string, input: unknown) => string | null },
  ) {
    this.log = join(dir, "approvals.jsonl");
    this.socketPath = join(opts.socketDir ?? dir, "approve.sock");
    // A line torn by a crash is cut off first, so the next row is never glued onto it (ISC-91).
    if (repairTail(this.log) === "torn_line_dropped") console.error(`[approvals] dropped a torn last line of ${this.log}`);
    // A request with no decision belonged to a door that died. Its run is gone, so it is closed on record.
    const requests = new Map<number, LogRow>();
    for (const r of readLines<LogRow>(this.log).rows) {
      if (typeof r.id !== "number") continue;
      this.nextId = Math.max(this.nextId, r.id + 1); // ids never repeat, so an old card can never name a new one
      if (r.ev === "request") requests.set(r.id, r);
      else if (r.ev === "decision") requests.delete(r.id);
    }
    for (const [id, r] of requests) this.write({ ev: "decision", id, turn: r.turn, tool: r.tool, hash: r.hash, outcome: "expired", device: "hub" });
  }

  private write(row: Record<string, unknown>): void { appendFileSync(this.log, JSON.stringify({ ts: new Date().toISOString(), ...row }) + "\n", { mode: 0o600 }); }

  /** A run starts: only a caller holding this run's secret, asking about a call the run made, may ask. */
  beginRun(turn: number, verify: Verify): string {
    const secret = randomBytes(32);
    this.run = { secret, turn, verify };
    return secret.toString("base64url");
  }

  /** True while a run may ask. */
  running(): boolean { return this.run !== null; }

  /**
   * The run holding this secret is over. Anything still waiting belonged to it and is closed as expired.
   * A secret that is not the current run's changes nothing: a run that ends late cannot end a newer one.
   */
  endRun(secret: string): void {
    if (!this.holdsSecret(secret)) return;
    this.run = null;
    for (const w of [...this.waiting.values()]) this.close(w, "expired", "hub", null, "The run ended before this was decided.");
  }

  /** He stopped the run: every card it is waiting on closes as denied, from his device, and it may ask no more. */
  stopRun(device: string, node: string | null): void {
    this.run = null;
    for (const w of [...this.waiting.values()]) this.close(w, "denied", device, node, "Max stopped this run. It was not done.");
  }

  private holdsSecret(secret: string): boolean {
    if (!this.run) return false;
    const given = Buffer.from(secret, "base64url");
    return given.length === this.run.secret.length && timingSafeEqual(given, this.run.secret);
  }

  private refuse(why: string, tool: string, message: string): Reply {
    try { this.write({ ev: "refused", reason: why, turn: this.run?.turn ?? null, tool }); } catch { /* refusing does not depend on the record */ }
    return { behavior: "deny", message };
  }

  /** Ask for one action. Resolves when he decides or the window closes. Never rejects: any doubt is a denial. */
  async request(secret: string, tool: string, input: unknown, toolUseId?: unknown): Promise<Reply> {
    if (!this.holdsSecret(secret) || !this.run) return { behavior: "deny", message: "This approval request did not come from the current run." };
    if (typeof tool !== "string" || !tool) return { behavior: "deny", message: "The approval request named no tool." };
    const run = this.run;
    const seen = typeof toolUseId === "string" && toolUseId !== "" && (await run.verify(toolUseId, tool, input).catch(() => false));
    if (this.run !== run) return { behavior: "deny", message: "The run ended before this could be asked." };
    if (!seen) return this.refuse("unseen", tool, "This request matches no tool call in this run's own output, so it was not allowed and no card was shown.");
    const d = describe(tool, input, this.opts.stat);
    if (!d.ok) return this.refuse("oversize", tool, `This action is ${d.chars} characters, more than an approval card can show (${DETAIL_LIMIT}). Nothing was done and Max was not asked. Take a smaller step: split it into parts that each fit, and ask for each.`);
    // An action that only looks needs no card (autoapprove.ts, Max 2026-12-08). It goes on the record all the same, request
    // then decision, before the run is told (ISC-45). If the record cannot be written, it falls through to a card.
    let rule: string | null = null;
    try { rule = this.opts.auto?.(tool, input) ?? null; } catch { rule = null; }
    // Nobody sees a card for such an action, so its row is the only record: it carries the input exactly, to be checked
    // against the hash. The detail alone can mislead (Sentinel's description may hold lines that look like a second
    // command). An input too long to record whole gets a card instead.
    const inputText = canonical(input);
    if (rule && [...inputText].length <= INPUT_LIMIT) {
      const id = this.nextId++, hash = actionHash(tool, input);
      try {
        this.write({ ev: "request", id, turn: run.turn, tool, hash, detail: d.detail, lines: d.lines, chars: d.chars, auto: rule, inputText });
        this.write({ ev: "decision", id, turn: run.turn, tool, hash, outcome: "approved", device: "auto", rule });
        return { behavior: "allow", updatedInput: input };
      } catch { /* not on record, so not allowed this way */ }
    }
    const now = Date.now();
    // The card carries the exact text the hash covers, so a device can check the hash itself, unless it is too long to carry whole.
    const pending: Pending = {
      id: this.nextId++, ts: new Date(now).toISOString(), turn: run.turn, tool, detail: d.detail, lines: d.lines, chars: d.chars, hash: actionHash(tool, input),
      expires: new Date(now + this.opts.windowMs).toISOString(), risk: riskLabels(tool, input), ...([...inputText].length <= INPUT_LIMIT ? { inputText } : {}),
    };
    return new Promise<Reply>((resolve) => {
      const timer = setTimeout(() => { const w = this.waiting.get(pending.id); if (w) this.close(w, "expired", "hub", null, "You did not answer in time, so it was not done."); }, this.opts.windowMs);
      this.waiting.set(pending.id, { ...pending, input, resolve, timer });
      this.write({ ev: "request", id: pending.id, turn: pending.turn, tool, hash: pending.hash, detail: pending.detail, lines: pending.lines, chars: pending.chars, expires: pending.expires, risk: pending.risk });
      try { this.opts.onOpen(pending); } catch (e) { console.error(`[approvals] card could not be opened: ${(e as Error).message}`); }
    });
  }

  private close(w: Waiting, outcome: Outcome, device: string, node: string | null, message: string): void {
    clearTimeout(w.timer);
    this.waiting.delete(w.id);
    // Written first. If this fails, the action is not allowed: an approval that is not on record did not happen.
    let recorded = true;
    try { this.write({ ev: "decision", id: w.id, turn: w.turn, tool: w.tool, hash: w.hash, outcome, device, ...(node ? { node } : {}) }); } catch { recorded = false; }
    const { input, resolve, timer: _t, ...pending } = w;
    try { this.opts.onClose(pending, recorded ? outcome : "denied", device, node); } catch (e) { console.error(`[approvals] card could not be closed: ${(e as Error).message}`); }
    resolve(outcome === "approved" && recorded ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: recorded ? message : "The approval could not be recorded, so the action was not allowed." });
  }

  /**
   * He decided. The decision must name a card that is still waiting and quote the hash of exactly what it
   * showed: a card already decided is gone, and a hash that does not match is refused and changes nothing.
   */
  decide(id: number, decision: Decision, hash: string, device: string, node: string | null = null): "ok" | "gone" | "mismatch" {
    const w = this.waiting.get(id);
    if (!w) return "gone";
    if (hash !== w.hash) return "mismatch";
    this.close(w, decision, device, node, decision === "denied" ? "Max denied this. Do not try it again in another form; tell him it was not done." : "");
    return "ok";
  }

  pending(): Pending[] { return [...this.waiting.values()].map(({ input: _i, resolve: _r, timer: _t, ...p }) => p); }

  /** The private socket the approval tool calls. One request line in, one reply line out. */
  listen(): void {
    if (existsSync(this.socketPath)) rmSync(this.socketPath, { force: true });
    const self = this;
    this.server = Bun.listen<{ buf: string }>({
      unix: this.socketPath,
      socket: {
        open(s) { s.data = { buf: "" }; },
        data(s, chunk) {
          s.data.buf += chunk.toString("utf8");
          const nl = s.data.buf.indexOf("\n");
          if (nl < 0) { if (s.data.buf.length > 4_000_000) s.end(); return; }
          const line = s.data.buf.slice(0, nl); s.data.buf = "";
          let req: { secret?: unknown; tool_name?: unknown; input?: unknown; tool_use_id?: unknown };
          try { req = JSON.parse(line); } catch { s.end(JSON.stringify({ behavior: "deny", message: "Unreadable approval request." }) + "\n"); return; }
          void self.request(String(req.secret ?? ""), String(req.tool_name ?? ""), req.input, req.tool_use_id).then((reply) => { try { s.end(JSON.stringify(reply) + "\n"); } catch { /* the tool went away; the decision is already on record */ } });
        },
      },
    });
    chmodSync(this.socketPath, this.opts.socketMode ?? 0o600);
  }

  stop(): void {
    this.run = null;
    for (const w of [...this.waiting.values()]) this.close(w, "expired", "hub", null, "The hub stopped before this was decided.");
    this.server?.stop(true); this.server = null;
    rmSync(this.socketPath, { force: true });
  }
}
