/**
 * feed.ts: the short list of what needs Max.
 *
 * An item exists only for something that needs him or for finished work he asked for and has not seen
 * (ISA ISC-63). The feed is an append-only log of two events, "open" and "settle", in the hub's state
 * directory; what is in the feed right now is those events folded. Because the hub holds it, settling a
 * card on one device clears it on every device (ISC-64).
 *
 * Cards are typed. The kinds below are the whole set, and each kind's controls are fixed in the app.
 * Nothing a model or a tool result says can add a kind or a control: it can only supply the words inside
 * a card the door decided to open.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { readLines, repairTail } from "./jsonl";

/** reply: an answer finished while no device was watching. interrupted: a turn died with the door. error: a turn failed and he has to know. approval: a run is paused on an action only he can allow. brief: the morning's training call, written by code. alert: something the Mac's monitoring (Vigil) decided he should be told, sent to the door by the Mac. */
export const KINDS = ["reply", "interrupted", "error", "approval", "brief", "alert"] as const;
/**
 * question: a decision Sentinel put to him (native PLAN A11). It is kept apart from KINDS because only the
 * `sentinel` tool server raises it, and only while HUB_SENTINEL_UI is on; the door's own kinds stay as they were.
 */
export const SENTINEL_KINDS = ["question"] as const;
export type Kind = (typeof KINDS)[number] | (typeof SENTINEL_KINDS)[number];
/** What settling a card can mean. "open" is going to see it; "dismiss" is waving it away. */
export const ACTIONS = ["open", "dismiss"] as const;
export type Action = (typeof ACTIONS)[number];

export interface Item {
  id: number;
  ts: string;
  kind: Kind;
  /** The turn the item is about, and the thread row to show when it is opened. */
  turn: number;
  row_id: number;
  title: string;
  /**
   * Only on an approval card, and only ever written by the door from the paused tool call itself. `risk` is
   * the door's labels and `input` the exact text the hash covers, absent when too long to carry (A2).
   */
  approval?: { id: number; tool: string; detail: string; hash: string; expires: string; lines: number; chars: number; risk?: string[]; input?: string };
  /** Stamped by the door on a card Sentinel raised; absent on the door's own cards (A11). */
  origin?: "sentinel";
  /** The kinds of outside content the turn that raised the card had read, from the door's table of tool names (A11). */
  outside?: string[];
  /** Only on a question card. */
  question?: { prompt: string; options: Array<{ value: string; label: string }>; words: boolean; expires: string };
}
/** What only a card Sentinel raised carries. */
export type SentinelParts = Pick<Item, "origin" | "outside" | "question">;
/** How a card left the feed. The first two are his taps on an ordinary card; the next three close an approval card; "answered" closes a question he answered. */
export type Closing = Action | "approved" | "denied" | "expired" | "answered";
type Event = ({ ev: "open" } & Item) | { ev: "settle"; id: number; ts: string; action: Closing; device: string };

/** One line for a card: the reply's first words, without markup. */
export function excerpt(text: string, max = 140): string {
  const flat = text.replace(/```[\s\S]*?```/g, " ").replace(/[`*_#>]+/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

export class Feed {
  private readonly path: string;
  private items = new Map<number, Item>();
  private nextId = 1;
  /** Thread rows that have ever had an item, so a restart never opens a second card for the same thing. */
  private seenRows = new Set<number>();

  /** The state directory must already be owned by this process (the Thread takes the lock). */
  constructor(dir: string) {
    this.path = join(dir, "feed.jsonl");
    // A line torn by a crash is cut off first, so the next card is never glued onto it (ISC-91).
    if (repairTail(this.path) === "torn_line_dropped") console.error(`[feed] dropped a torn last line of ${this.path}`);
    for (const e of readLines<Event>(this.path).rows) {
      if (e.ev === "open") { const { ev: _ev, ...item } = e; this.items.set(item.id, item); this.seenRows.add(item.row_id); this.nextId = Math.max(this.nextId, item.id + 1); }
      else this.items.delete(e.id);
    }
  }

  private write(e: Event): void { appendFileSync(this.path, JSON.stringify(e) + "\n", { mode: 0o600 }); }

  /** Open a card, once per thread row. Returns null when that row already had one. */
  open(kind: Kind, turn: number, rowId: number, title: string, approval?: Item["approval"], sentinel?: SentinelParts): Item | null {
    if (this.seenRows.has(rowId)) return null;
    const item: Item = { id: this.nextId++, ts: new Date().toISOString(), kind, turn, row_id: rowId, title: excerpt(title) || "(no text)", ...(approval ? { approval } : {}), ...(sentinel ?? {}) };
    this.write({ ev: "open", ...item });
    this.items.set(item.id, item); this.seenRows.add(rowId);
    return item;
  }

  hasRow(rowId: number): boolean { return this.seenRows.has(rowId); }

  /** Settle one card. False when it was already settled or never existed. */
  settle(id: number, action: Closing, device: string): boolean {
    if (!this.items.has(id)) return false;
    this.write({ ev: "settle", id, ts: new Date().toISOString(), action, device });
    this.items.delete(id);
    return true;
  }

  get(id: number): Item | undefined { return this.items.get(id); }

  /** What needs him now, newest first. */
  list(): Item[] { return [...this.items.values()].sort((a, b) => b.id - a.id); }
}
