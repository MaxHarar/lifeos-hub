#!/usr/bin/env bun
/**
 * build-prompt.ts: assemble the prompt Sentinel runs with on the hub.
 *
 *   bun build-prompt.ts <hub-prompt.md> <user-repo-dir> <out-file> [640] [<system-prompt.md>]
 *
 * The hub prompt comes first, then the sections of the system prompt that hold on every door (the one
 * loop and the permission table), cut from the hub's copy of that file so they have one home, then Max's
 * own identity, goals, projects and memory files, read from the hub's copy of his memory repo. It runs after every pull, so the prompt is as fresh as the copy. The
 * output is written by rename, so a run in progress never reads half a file.
 * EXIT: 0 written · 1 a required file is missing
 */
import { chmodSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** In order. The first three are required: without them the hub would answer as nobody in particular. */
export const SOURCES: Array<[file: string, required: boolean]> = [
  ["DIGITAL_ASSISTANT/DA_IDENTITY.md", true],
  ["PRINCIPAL/PRINCIPAL_IDENTITY.md", true],
  ["TELOS/PRINCIPAL_TELOS.md", true],
  ["TELOS/CURRENT_STATE/GAP.md", false],
  ["PROJECTS.md", false],
  ["PRINCIPAL/PRINCIPAL_MEMORY.md", false],
  ["DIGITAL_ASSISTANT/DA_MEMORY.md", false],
];

/** The system prompt's sections that apply on the hub as written. Its output format and terminal rules do not. */
export const SYSTEM_SECTIONS = ["The One Loop", "Permission Boundaries"] as const;

/** One `## ` section of a markdown file, heading included, or null when the file has no such section. */
export function section(markdown: string, heading: string): string | null {
  const lines = markdown.split("\n");
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start, end).join("\n").trim();
}

/** The cut of the system prompt the hub runs under. Throws when a named section is gone, so a rename upstream is seen at build time. */
export function systemCut(systemPrompt: string): string {
  const cut = SYSTEM_SECTIONS.map((h) => { const s = section(systemPrompt, h); if (!s) throw new Error(`the system prompt has no "## ${h}" section`); return s; });
  return ["# From the system prompt", "", "These sections are copied from the system prompt Sentinel runs under in the terminal. They hold here exactly as written. A run on the hub that he did not ask for in this conversation is self-initiated. Where a row says ask, the ask is an approval card.", "", ...cut].join("\n\n").replace(/\n{3,}/g, "\n\n");
}

export async function buildPrompt(hubPrompt: string, userDir: string, systemPrompt?: string): Promise<string> {
  const parts = [(await Bun.file(hubPrompt).text()).trim()];
  if (systemPrompt) {
    if (!existsSync(systemPrompt)) throw new Error(`required file is missing: ${systemPrompt}`);
    parts.push(`<!-- from LIFEOS_SYSTEM_PROMPT.md -->\n\n${systemCut(await Bun.file(systemPrompt).text())}`);
  }
  for (const [file, required] of SOURCES) {
    const p = join(userDir, file);
    if (!existsSync(p)) { if (required) throw new Error(`required file is missing: ${file}`); continue; }
    parts.push(`<!-- from ${file} -->\n\n${(await Bun.file(p).text()).trim()}`);
  }
  return parts.join("\n\n---\n\n") + "\n";
}

if (import.meta.main) {
  const [hubPrompt, userDir, out] = process.argv.slice(2);
  if (!hubPrompt || !userDir || !out) { console.error("usage: build-prompt.ts <hub-prompt.md> <user-repo-dir> <out-file>"); process.exit(1); }
  try {
    const text = await buildPrompt(hubPrompt, userDir, process.argv[6]);
    const tmp = `${out}.${process.pid}.tmp`;
    const mode = process.argv[5] === "640" ? 0o640 : 0o600;
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, mode);
    renameSync(tmp, out);
    console.log(`[build-prompt] wrote ${out} (${text.length} characters)`);
  } catch (e) { console.error(`[build-prompt] ${(e as Error).message}`); process.exit(1); }
}
