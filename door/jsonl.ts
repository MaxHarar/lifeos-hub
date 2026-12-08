/**
 * jsonl.ts: keep the door's files whole across a crash.
 *
 * Whole files (state, settings, a repaired log) are written by rename. For the append-only logs: a crash in the middle of an append leaves a last line with no newline. The next append would then be
 * glued onto that fragment, and both lines would be unreadable from then on (ISA ISC-91). Repairing the
 * tail on load prevents that: a complete last line gets its newline, a torn one is cut off.
 */
import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, truncateSync, writeSync } from "node:fs";

/** Write a file whole, mode 0600: a temporary file, flushed, then renamed, so a crash leaves the old file or the new one, never half. */
export function writeWhole(path: string, body: string, mode = 0o600): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try { writeSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
  // The file has its final mode before it has its final name, so no reader ever meets it half-ready.
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

/** What the repair did, so the caller can say so. */
export type TailRepair = "none" | "newline_added" | "torn_line_dropped";

export function repairTail(path: string): TailRepair {
  if (!existsSync(path)) return "none";
  const raw = readFileSync(path);
  if (raw.length === 0 || raw[raw.length - 1] === 0x0a) return "none";
  const lastNl = raw.lastIndexOf(0x0a);
  const fragment = raw.subarray(lastNl + 1).toString("utf8");
  try {
    JSON.parse(fragment);
    appendFileSync(path, "\n");
    return "newline_added";
  } catch {
    truncateSync(path, lastNl + 1);
    return "torn_line_dropped";
  }
}

/** Every readable line of a log, in order. Unreadable lines are skipped and counted. */
export function readLines<T>(path: string): { rows: T[]; bad: number } {
  if (!existsSync(path)) return { rows: [], bad: 0 };
  const rows: T[] = [];
  let bad = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line) as T); } catch { bad++; }
  }
  return { rows, bad };
}
