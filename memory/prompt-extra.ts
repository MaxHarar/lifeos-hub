#!/usr/bin/env bun
/**
 * prompt-extra.ts: add the Mac's terminal sessions to Sentinel's prompt on the hub (ISC-233).
 *
 *   bun memory/prompt-extra.ts <record-dir> <prompt-file>
 *
 * Reads `MEMORY/STATE/work.json` (the session registry, tracked in the record) and appends one section,
 * `## Terminal sessions on the Mac`: at most 10 sessions updated in the last 7 days, newest first, with the
 * registry's own update time. Run after build-prompt.ts, so no file under `door/` changes. The file is
 * rewritten by rename with mode 0640, so a run never reads half of it.
 * EXIT: 0 written · 1 the prompt file is missing
 */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const HEADING = "## Terminal sessions on the Mac";
const MAX = 10, WINDOW_MS = 7 * 24 * 3600 * 1000;

interface Session { sessionName?: unknown; task?: unknown; phase?: unknown; progress?: unknown; updatedAt?: unknown }
const one = (v: unknown, n = 160) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const et = (ms: number) => new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }) + " ET";

/** The section, or a short line saying the registry could not be read. Never throws. */
export function sessionsSection(registryText: string | null, now = new Date()): string {
  if (registryText === null) return `${HEADING}\n\nThe session registry is not in the record.\n`;
  let reg: { sessions?: Record<string, Session> };
  try { reg = JSON.parse(registryText); } catch { return `${HEADING}\n\nThe session registry could not be read.\n`; }
  const all = Object.values(reg.sessions ?? {}).map((s) => ({ s, t: Date.parse(String(s.updatedAt ?? "")) })).filter((x) => Number.isFinite(x.t));
  const updated = all.length ? Math.max(...all.map((x) => x.t)) : null;
  const recent = all.filter((x) => now.getTime() - x.t <= WINDOW_MS).sort((a, b) => b.t - a.t).slice(0, MAX);
  const lines = [HEADING, "", `From the Mac's session registry, last updated ${updated === null ? "never" : et(updated)}. Newest first; at most ${MAX}, from the last 7 days.`, ""];
  if (!recent.length) lines.push("No session was updated in the last 7 days.");
  for (const { s, t } of recent) {
    const bits = [one(s.phase, 40), one(s.progress, 20)].filter(Boolean).join(", ");
    lines.push(`- ${one(s.sessionName, 80) || "(unnamed)"}: ${one(s.task) || "(no task)"}${bits ? ` (${bits})` : ""}, updated ${et(t)}`);
  }
  return lines.join("\n") + "\n";
}

/** The prompt with the section put in place of an earlier one, or appended. */
export function withSection(prompt: string, section: string): string {
  const at = prompt.indexOf(`\n${HEADING}\n`);
  const base = (at >= 0 ? prompt.slice(0, at) : prompt).replace(/\s*$/, "");
  return `${base}\n\n${section}`;
}

if (import.meta.main) {
  const [record, out] = process.argv.slice(2);
  if (!record || !out) { console.error("usage: prompt-extra.ts <record-dir> <prompt-file>"); process.exit(2); }
  if (!existsSync(out)) { console.error(`no prompt at ${out}`); process.exit(1); }
  const reg = join(record, "MEMORY/STATE/work.json");
  const text = withSection(readFileSync(out, "utf8"), sessionsSection(existsSync(reg) ? readFileSync(reg, "utf8") : null));
  const tmp = `${out}.extra.tmp`;
  writeFileSync(tmp, text, { mode: 0o640 });
  chmodSync(tmp, 0o640);
  renameSync(tmp, out);
}
