/**
 * alerts.ts: what the Mac's monitoring may put in front of Max through the door.
 *
 * Vigil on the Mac decides what he should be told. This is the hub's side of that hand-off, and it trusts
 * the sender with words only: the door writes the thread row and opens the card itself, the kind and the
 * controls are the feed's own, every field is cut to size, and two brakes hold whatever the sender does.
 * A key that already opened a card in the last 72 hours opens nothing, and no more than DAILY_CAP cards
 * open in any 24 hours. The log is append-only in the hub's state directory.
 *
 * The source names who is speaking in the row the door writes ("Alert from services (high): ..."), so it is
 * held to a plain name and may never be one of the door's own speakers, however it is spelled (native PLAN
 * A12, SECURITY.md S32).
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { readLines, repairTail } from "./jsonl";
import { isLookalike } from "./lookalike";

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];
export interface Alert { key: string; title: string; text: string; severity: Severity; source: string }
export const DAILY_CAP = 12;
/** Of the daily cap, this many are kept for critical and high, so a run of lesser alerts cannot shut them out. */
export const URGENT_RESERVE = 4;
export const REPEAT_MS = 72 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

/** Printable text on one line, cut to `max`. */
const line = (v: unknown, max: number): string => typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
/** Printable text that may keep its line breaks, cut to `max`. */
const block = (v: unknown, max: number): string => typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, max) : "";

/** Who an alert may never say it is from, compared after folding look-alike letters: the door's own speakers. */
export const RESERVED_SOURCES = ["sentinel", "hub", "door", "max"] as const;
const SOURCE_RE = /^[a-z0-9-]{1,40}$/;

/** The source as the row will name it, or why it is refused. A sender that names none is Vigil, as before. */
function checkSource(v: unknown): { ok: true; source: string } | { ok: false; why: string } {
  if (v === undefined || v === null) return { ok: true, source: "vigil" };
  const s = typeof v === "string" ? v.toLowerCase() : "";
  if (!SOURCE_RE.test(s)) return { ok: false, why: "A source must be 1 to 40 of a to z, 0 to 9 and hyphen." };
  if (isLookalike(s, RESERVED_SOURCES)) return { ok: false, why: "A source may not be sentinel, hub, door or max." };
  return { ok: true, source: s };
}

/** A sender's alert, checked and cut to size, or why it is refused. */
export function checkAlert(b: { key?: unknown; title?: unknown; text?: unknown; severity?: unknown; source?: unknown }): { ok: true; alert: Alert } | { ok: false; why: string } {
  const key = line(b.key, 200), title = line(b.title, 140), text = block(b.text, 1000);
  if (!key) return { ok: false, why: "An alert needs a key." };
  if (!title) return { ok: false, why: "An alert needs a title." };
  if (!(SEVERITIES as readonly unknown[]).includes(b.severity)) return { ok: false, why: "Severity must be critical, high, medium, low or info." };
  const source = checkSource(b.source);
  if (!source.ok) return source;
  return { ok: true, alert: { key, title, text, severity: b.severity as Severity, source: source.source } };
}

/** What the thread row says. The door writes it; nothing here is read as an instruction by anything. */
export function alertText(a: Alert): string {
  return `Alert from ${a.source} (${a.severity}): ${a.title}${a.text && a.text !== a.title ? `\n\n${a.text}` : ""}`;
}

type Entry = { key: string; ts: string; urgent?: boolean };
const isUrgent = (s: Severity) => s === "critical" || s === "high";

export class Alerts {
  private readonly path: string;
  private entries: Entry[] = [];

  constructor(dir: string) {
    this.path = join(dir, "alerts.jsonl");
    if (repairTail(this.path) === "torn_line_dropped") console.error(`[alerts] dropped a torn last line of ${this.path}`);
    this.entries = readLines<Entry>(this.path).rows.filter((e) => typeof e?.key === "string" && typeof e?.ts === "string");
  }

  /** Why this alert may not open a card right now, or null when it may. */
  refusal(key: string, now: Date, severity: Severity = "medium"): "repeat" | "cap" | null {
    const t = now.getTime();
    if (this.entries.some((e) => e.key === key && t - Date.parse(e.ts) < REPEAT_MS)) return "repeat";
    const day = this.entries.filter((e) => t - Date.parse(e.ts) < DAY_MS);
    if (day.length >= DAILY_CAP) return "cap";
    if (!isUrgent(severity) && day.filter((e) => !e.urgent).length >= DAILY_CAP - URGENT_RESERVE) return "cap";
    return null;
  }

  /** Record that a card opened for this key. */
  record(key: string, now: Date, severity: Severity = "medium"): void {
    const e: Entry = { key, ts: now.toISOString(), ...(isUrgent(severity) ? { urgent: true } : {}) };
    appendFileSync(this.path, JSON.stringify(e) + "\n", { mode: 0o600 });
    this.entries.push(e);
    // Only the last three days decide anything.
    this.entries = this.entries.filter((x) => now.getTime() - Date.parse(x.ts) < REPEAT_MS);
  }
}
