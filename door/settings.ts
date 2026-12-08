#!/usr/bin/env bun
/**
 * settings.ts: the Claude Code settings file every run on the hub is started with.
 *
 *   bun settings.ts <upstream-settings.json> <out-file>
 *
 * The upstream file is the hub's copy of the system settings (~/lifeos/settings.json). Its deny rules are
 * kept; nothing else of it is (not its allow list, hooks or default mode), so anything not refused
 * outright goes to an approval card. To those the hub adds its own refusals (ISA ISC-84, ISC-85): the
 * programs that change the machine or its network, and writes to every file that decides what a later
 * run may do. Hooks are switched off and bypass mode is disabled.
 *
 * The only allow rules are the hub's own: the two tools of the door's `sentinel` tool server (native PLAN
 * A11), which change nothing on the machine. They exist in a run only when the door names that server in
 * the run's --mcp-config, which it does only with HUB_SENTINEL_UI on; every run starts with
 * --strict-mcp-config, so with the UI off the two rules name tools that are not there.
 *
 * Deploy runs this, and so does the pull timer after every pull, so a rule added upstream reaches the hub
 * within one pull. The output is written by rename, mode 0600, and only after the upstream file was read.
 * EXIT: 0 written · 1 the upstream file could not be read or the output could not be written
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeWhole } from "./jsonl";

/** Where things are on the hub. Both doors share one settings file, so it names both doors' folders. */
export interface HubLayout { home: string; stateDirs: string[]; workDirs: string[]; memoryDirs: string[]; codeDir: string }
export function hubLayout(home: string): HubLayout {
  return {
    home,
    stateDirs: [join(home, "hub-state"), join(home, "hub-state-test")],
    workDirs: [join(home, "hub-work"), join(home, "hub-work-test")],
    memoryDirs: [join(home, "lifeos-memory"), join(home, "lifeos")],
    codeDir: join(home, "hub"),
  };
}

/** Refused with no card, however they are spelled in a command: by name, by path, or inside another command. */
export const DENIED_PROGRAMS = ["sudo", "tailscale", "systemctl", "systemd-run", "crontab"] as const;

/** The only allow rules a hub settings file may carry (native PLAN A11). Nothing else is ever allowed without a card. */
export const SENTINEL_ALLOW = ["mcp__sentinel__focus", "mcp__sentinel__raise_question"] as const;

export interface HubSettings { disableAllHooks: true; permissions: { allow: string[]; deny: string[]; disableBypassPermissionsMode: "disable" } }

/**
 * Claude Code reads `//path` as absolute and `~/path` as under the home folder (a single leading `/` is
 * relative to the settings file). Every path is written both ways when it is under the home folder.
 */
function forms(home: string, abs: string): string[] {
  const out = [`/${abs}`];
  if (abs === home) out.push("~");
  else if (abs.startsWith(home + "/")) out.push(`~/${abs.slice(home.length + 1)}`);
  return out;
}

/** The same folders as the other account sees them, when Sentinel's runs execute as that account (ISC-111). */
export function runLayout(runHome: string): HubLayout {
  return {
    home: runHome,
    stateDirs: ["/srv/hub-run", "/srv/hub-run-test"],
    workDirs: [join(runHome, "work"), join(runHome, "work-test")],
    memoryDirs: ["/srv/hub-memory/lifeos-memory", "/srv/hub-memory/lifeos"],
    codeDir: "/opt/hub-run",
  };
}
/** One settings file for both accounts: the rules for each layout, joined. */
export function joinSettings(a: HubSettings, b: HubSettings): HubSettings {
  return { disableAllHooks: true, permissions: { allow: [...SENTINEL_ALLOW], deny: [...new Set([...a.permissions.deny, ...b.permissions.deny])], disableBypassPermissionsMode: "disable" } };
}

export function hubSettings(upstream: unknown, L: HubLayout): HubSettings {
  const up = (upstream && typeof upstream === "object" ? upstream : {}) as { permissions?: { deny?: unknown } };
  const upstreamDeny = Array.isArray(up.permissions?.deny) ? up.permissions.deny.filter((r): r is string => typeof r === "string") : [];
  const at = (abs: string, rest = "") => forms(L.home, abs).map((f) => f + rest);
  const home = (rel: string) => join(L.home, rel);

  const bash = DENIED_PROGRAMS.flatMap((p) => [`Bash(${p})`, `Bash(${p} *)`, `Bash(*${p}*)`]);
  const unreadable = [
    ...L.stateDirs.flatMap((d) => at(d, "/**")),
    ...at(home(".ssh"), "/**"),
    ...at(home(".claude/.credentials.json")),
  ];
  const unwritable = [
    ...L.stateDirs.flatMap((d) => at(d, "/**")),
    ...at(L.codeDir, "/**"),
    ...at(home(".claude"), "/**"),
    ...at(home(".claude.json")),
    ...["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"].flatMap((f) => at(home(f))),
    ...L.workDirs.flatMap((w) => [...at(w, "/.claude/**"), ...at(w, "/CLAUDE.md"), ...at(w, "/CLAUDE.local.md"), ...at(w, "/AGENTS.md"), ...at(w, "/.mcp.json"), ...at(w, "/bunfig.toml"), ...at(w, "/.env"), ...at(w, "/.env.*")]),
    ...L.memoryDirs.flatMap((d) => at(d, "/**")),
    "//**/.git/**", "**/.git/**",
    ...at(home(".config"), "/**"),
    ...at(home(".gitconfig")),
    ...[".bashrc", ".bash_profile", ".bash_login", ".bash_aliases", ".bash_logout", ".profile", ".zshrc", ".zprofile", ".zshenv", ".inputrc"].flatMap((f) => at(home(f))),
    ...at(home(".ssh"), "/**"),
    // Folders a shell startup file can put first on PATH (the door itself starts runs with /opt/hub-run/bin:/usr/bin:/bin): a file put there could replace a program a later run uses.
    ...at(home("bin"), "/**"),
    ...at(home(".local/bin"), "/**"),
    ...at(home(".bun"), "/**"),
  ];
  const deny = [...upstreamDeny, ...bash, ...unreadable.map((p) => `Read(${p})`), ...unwritable.flatMap((p) => [`Edit(${p})`, `Write(${p})`])];
  return { disableAllHooks: true, permissions: { allow: [...SENTINEL_ALLOW], deny: [...new Set(deny)], disableBypassPermissionsMode: "disable" } };
}

/**
 * Why a settings file is not fit to start runs with, or null when it is. The door will not start without
 * one while approvals or the Sentinel UI are on. An allow rule other than the two Sentinel tools is never
 * accepted; with the UI on, both must be there, or every focus and question would be refused. A file
 * written before A11, with no allow list, is still fit while the UI is off.
 */
export function settingsProblem(path: string | undefined, opts: { sentinel?: boolean } = {}): string | null {
  if (!path) return `${opts.sentinel ? "the Sentinel UI is" : "approvals are"} on but HUB_SETTINGS_FILE is not set, so runs would start without the hub's deny rules`;
  let s: Partial<HubSettings>;
  try { s = JSON.parse(readFileSync(path, "utf8")) as Partial<HubSettings>; } catch { return `the settings file ${path} cannot be read`; }
  if (s.disableAllHooks !== true || s.permissions?.disableBypassPermissionsMode !== "disable") return `the settings file ${path} does not switch off hooks and bypass mode`;
  if (!Array.isArray(s.permissions?.deny) || !DENIED_PROGRAMS.every((p) => s.permissions!.deny.includes(`Bash(*${p}*)`))) return `the settings file ${path} lacks the hub's deny rules`;
  const allow: unknown = s.permissions?.allow;
  if (allow !== undefined && (!Array.isArray(allow) || allow.some((r) => !(SENTINEL_ALLOW as readonly unknown[]).includes(r)))) return `the settings file ${path} allows something other than the two Sentinel tools`;
  if (opts.sentinel && !SENTINEL_ALLOW.every((r) => (allow as unknown[] | undefined)?.includes(r))) return `the Sentinel UI is on but the settings file ${path} does not allow its two tools`;
  return null;
}

if (import.meta.main) {
  const [upstreamPath, out, runHome] = process.argv.slice(2);
  if (!upstreamPath || !out) { console.error("usage: settings.ts <upstream-settings.json> <out-file> [run-user-home]"); process.exit(1); }
  let upstream: unknown;
  try { upstream = JSON.parse(readFileSync(upstreamPath, "utf8")); } catch (e) { console.error(`[settings] cannot read ${upstreamPath}: ${(e as Error).message}; ${out} left as it was`); process.exit(1); }
  const own = hubSettings(upstream, hubLayout(homedir()));
  const settings = runHome ? joinSettings(own, hubSettings(upstream, runLayout(runHome))) : own;
  // When another account's runs read this file, it is readable by that account from the moment it exists.
  try { writeWhole(out, JSON.stringify(settings, null, 2) + "\n", runHome ? 0o640 : 0o600); } catch (e) { console.error(`[settings] cannot write ${out}: ${(e as Error).message}`); process.exit(1); }
  console.log(`[settings] ${settings.permissions.deny.length} deny rules and ${settings.permissions.allow.length} allow rules written to ${out}`);
}
