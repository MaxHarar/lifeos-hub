/**
 * thread.ts: the one thread, owned by the hub.
 *
 * An append-only JSONL log plus a small state file, both under the hub's state directory, which sits
 * outside every git tree (ISA ISC-54). A row is written before anything acts on it, so the conversation
 * never depends on a process staying alive. There is exactly one thread per state directory (ISC-31),
 * and exactly one process may own that directory at a time: a second one is refused before it can touch
 * the log (lock.ts).
 */
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { writeWhole } from "./jsonl";
import { takeLock } from "./lock";

export type Role = "user" | "assistant" | "system";
export type RowStatus = "interrupted" | "error" | "approval" | "approved" | "denied" | "expired" | "stopped";
export interface Row {
  id: number;
  ts: string;
  role: Role;
  /** The device string the client sent. */
  device: string;
  /** The id of the user row that opened the turn, so two turns can never share a number. */
  turn: number;
  text: string;
  /** Set on system rows: why the turn has no ordinary reply, or a step in an approval. */
  status?: RowStatus;
  code?: string;
  /** On a user row: the client's own id for the message, so a resend is recognised (ISC-100). */
  client_id?: string;
  /** On a decision or stop row: the tailnet node the request came from, as the identity lookup named it. */
  node?: string;
  /** On a reply row: the task the run offered to open with it, checked by the door when it was named (native PLAN A10). */
  focus?: { target: "card" | "row"; id: number };
}
export interface State {
  thread_id: string;
  session_id: string;
  /** True from the moment the first model run is about to start, so every later run resumes. */
  session_started: boolean;
  token: string;
  created: string;
}

/** The statuses that end a turn. An approval row is a step inside a turn, not its end. */
const ENDS_TURN = new Set<RowStatus | undefined>(["error", "interrupted", "stopped"]);
const endsTurn = (r: Row) => r.role === "assistant" || ENDS_TURN.has(r.status);

export class Thread {
  readonly dir: string;
  private readonly logPath: string;
  private readonly statePath: string;
  private readonly lockPath: string;
  private rows: Row[] = [];
  private byClientId = new Map<string, Row>();
  private locked = false;
  /** The newest assistant row, kept so a feed poll does not scan the whole thread. */
  lastAssistant: Row | undefined;
  state: State;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    this.logPath = join(dir, "thread.jsonl");
    this.statePath = join(dir, "state.json");
    this.lockPath = join(dir, "door.lock");
    takeLock(this.lockPath);
    this.locked = true;
    try {
      this.state = this.loadState();
      this.saveState();
      this.loadLog();
      this.markInterrupted();
    } catch (e) { this.close(); throw e; }
  }

  /** Release the directory. Called on a clean stop; a crash leaves the lock, which the next start detects as stale. */
  close(): void {
    if (this.locked) { rmSync(this.lockPath, { force: true }); this.locked = false; }
  }

  private loadState(): State {
    for (const p of [this.statePath, this.statePath + ".bak"]) {
      try {
        const s = JSON.parse(readFileSync(p, "utf8")) as State;
        if (s.thread_id && s.session_id && s.token) return s;
      } catch { /* missing or torn: try the next copy */ }
    }
    if (existsSync(this.logPath) && readFileSync(this.logPath, "utf8").trim()) {
      throw new Error(`${this.dir} has a thread log but no readable state; refusing to start a second thread over it`);
    }
    return { thread_id: randomUUID(), session_id: randomUUID(), session_started: false, token: randomBytes(32).toString("base64url"), created: new Date().toISOString() };
  }

  /** Written to a temporary file, flushed, then renamed, so a crash leaves the old state or the new one, never half. */
  saveState(): void {
    const body = JSON.stringify(this.state, null, 2) + "\n";
    for (const p of [this.statePath, this.statePath + ".bak"]) writeWhole(p, body);
  }

  /**
   * Read the log. A line that cannot be read costs that line and nothing else (ISC-92): every later row is
   * kept. Before anything is dropped, the file as found is copied aside, so nothing is ever lost for good.
   */
  private loadLog(): void {
    if (!existsSync(this.logPath)) return;
    const raw = readFileSync(this.logPath, "utf8");
    const kept: string[] = [];
    let dropped = 0;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let row: Row;
      try { row = JSON.parse(line) as Row; } catch { dropped++; continue; }
      if (typeof row?.id !== "number" || (this.rows.length && row.id <= this.rows.at(-1)!.id)) { dropped++; continue; }
      kept.push(line);
      this.index(row);
    }
    if (dropped === 0 && (raw.length === 0 || raw.endsWith("\n"))) return;
    if (dropped > 0) {
      const aside = `${this.logPath}.damaged-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      copyFileSync(this.logPath, aside);
      chmodSync(aside, 0o600);
      console.error(`[thread] ${dropped} unreadable line(s) dropped from ${this.logPath}; the file as found is at ${aside}`);
    }
    writeWhole(this.logPath, kept.length ? kept.join("\n") + "\n" : "");
  }

  private index(row: Row): void {
    this.rows.push(row);
    if (row.client_id) this.byClientId.set(row.client_id, row);
    if (row.role === "assistant") this.lastAssistant = row;
  }

  append(row: Omit<Row, "id" | "ts">): Row {
    const full: Row = { id: (this.rows.at(-1)?.id ?? 0) + 1, ts: new Date().toISOString(), ...row };
    appendFileSync(this.logPath, JSON.stringify(full) + "\n", { mode: 0o600 });
    this.index(full);
    return full;
  }

  /** A user row opens a turn, and the turn is that row's own id. */
  appendUser(device: string, text: string, clientId?: string): Row {
    const id = (this.rows.at(-1)?.id ?? 0) + 1;
    return this.append({ role: "user", device, turn: id, text, ...(clientId ? { client_id: clientId } : {}) });
  }

  /** The user row a client id was first stored with, if any. */
  byClient(clientId: string): Row | undefined { return this.byClientId.get(clientId); }

  /** Index of the first row whose id is at least `id`. Rows are in increasing id order. */
  private at(id: number): number {
    let lo = 0, hi = this.rows.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.rows[mid]!.id < id) lo = mid + 1; else hi = mid; }
    return lo;
  }

  since(id: number): Row[] { return this.rows.slice(this.at(id + 1)); }

  /** The last n rows. */
  tail(n: number): Row[] { return n <= 0 ? [] : this.rows.slice(-n); }

  /** Up to `limit` rows with an id below `id`, oldest first. */
  before(id: number, limit: number): Row[] {
    const end = this.at(id);
    return this.rows.slice(Math.max(0, end - limit), end);
  }

  get(id: number): Row | undefined {
    const r = this.rows[this.at(id)];
    return r?.id === id ? r : undefined;
  }

  last(): Row | undefined {
    return this.rows.at(-1);
  }

  /**
   * A user row with no reply and no status means the door died mid-turn. The turn is marked and never
   * re-run by itself: whatever it had already done must not happen twice (ISC-53). This runs only after
   * the lock is held, so a turn still running in a live door can never be marked.
   *
   * Turns run one after another in id order, so a turn that ended proves every earlier turn ended too.
   * That keeps a lost reply line (ISC-92) from being mistaken for an interrupted turn.
   */
  private markInterrupted(): void {
    const ended = new Set<number>();
    let latestEnded = 0;
    for (const r of this.rows) if (endsTurn(r)) { ended.add(r.turn); latestEnded = Math.max(latestEnded, r.turn); }
    for (const r of this.rows.filter((u) => u.role === "user" && u.turn > latestEnded && !ended.has(u.turn))) {
      this.append({ role: "system", device: "hub", turn: r.turn, text: "This turn was interrupted before it finished. It was not run again.", status: "interrupted" });
    }
  }
}
