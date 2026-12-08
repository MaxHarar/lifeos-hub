#!/usr/bin/env bun
/**
 * pushguard.ts: the Mac-side guard that keeps the hub the only writer of the record after cutover (ISC-235).
 *
 * Step C3 of the cutover sets `remote.origin.pushurl` to a dead value, which stops `git push origin main` but not
 * `git push <url> main`. This guard closes that spelling: a pre-push hook in the USER repo that, while the
 * window's memory mode is `m2`, refuses every ref update except `refs/heads/mac-outbox` (the window's mailbox),
 * whatever URL or remote name the push uses. In any other mode (`m1`, `shadow`, absent) it allows everything,
 * so today's backup job and session pushes are untouched.
 *
 * It is installed by `cutover.ts` step C3 and removed by `rollback.ts` step R5. The repo's existing pre-push hook
 * (the private-repository check) is kept under `pre-push.pre-m2` and still runs after this guard passes.
 *
 *   bun memory/pushguard.ts check <window-state-dir> <remote-name> <remote-url>   (from the hook; ref lines on stdin)
 *   bun memory/pushguard.ts status <repo>                                          installed or not, and the mode
 *
 * Limits, stated plainly: a client-side hook is skipped by `git push --no-verify` and by `-c core.hooksPath=...`.
 * It stops every ordinary and accidental push; it is not a server-side guarantee. That needs a GitHub rule on
 * `main` (rulesets or branch protection), which this account's plan does not offer for a private repository.
 * EXIT (check): 0 allowed · 1 refused
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const MARKER = "# lifeos-m2-push-guard";
export const OUTBOX_REF = "refs/heads/mac-outbox";
export const KEPT_SUFFIX = ".pre-m2";
const ZERO = /^0+$/;

/** The window's memory mode, read the way window.ts reads it: anything but `m2` or `shadow` is `m1`. */
export function modeAt(stateDir: string): "m1" | "shadow" | "m2" {
  try { const m = readFileSync(join(stateDir, "mode"), "utf8").trim(); return m === "m2" || m === "shadow" ? m : "m1"; } catch { return "m1"; }
}

/**
 * What a push may not do, from git's pre-push lines (`<local ref> <local sha> <remote ref> <remote sha>`).
 * Outside m2 nothing is refused. In m2 only a non-deleting update of refs/heads/mac-outbox passes; a line that
 * does not parse is refused, so a format git might add later fails closed.
 */
export function refusals(stdin: string, mode: string): string[] {
  if (mode !== "m2") return [];
  const out: string[] = [];
  for (const line of stdin.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const f = line.split(/\s+/);
    if (f.length !== 4) { out.push(`an update git described as "${line.slice(0, 80)}"`); continue; }
    const [, localSha, remoteRef] = f;
    if (remoteRef !== OUTBOX_REF) out.push(`${remoteRef}: in memory mode m2 the hub's keeper is the only writer of the record; the window ships`);
    else if (ZERO.test(localSha)) out.push(`${remoteRef}: deleting the window's mailbox`);
  }
  return out;
}

/** The hooks directory git uses for this repo (honours core.hooksPath), as an absolute path. */
export function hooksDir(repo: string): string {
  const r = spawnSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: repo, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`not a git repository: ${repo}`);
  const p = r.stdout.trim();
  return isAbsolute(p) ? p : resolve(repo, p);
}

/** The hook text. `kept` is the previous pre-push, run after the guard with the same arguments and input. */
export function hookScript(o: { bun: string; guard: string; stateDir: string; kept: string | null }): string {
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  return [
    "#!/bin/sh",
    MARKER,
    "# Installed by HUB/memory/cutover.ts step C3, removed by HUB/memory/rollback.ts step R5.",
    "# In memory mode m2 this repo may push refs/heads/mac-outbox and nothing else; in any other mode it allows every push.",
    "input=$(cat)",
    `printf '%s\\n' "$input" | ${q(o.bun)} ${q(o.guard)} check ${q(o.stateDir)} "$1" "$2" || exit 1`,
    ...(o.kept
      ? [`[ -x ${q(o.kept)} ] || { echo "lifeos-m2-push-guard: the kept pre-push hook is missing; refusing" >&2; exit 1; }`, `printf '%s\\n' "$input" | exec ${q(o.kept)} "$1" "$2"`]
      : ["exit 0"]),
    "",
  ].join("\n");
}

export function installed(repo: string): boolean {
  const f = join(hooksDir(repo), "pre-push");
  return existsSync(f) && readFileSync(f, "utf8").includes(MARKER);
}

/** Install the guard in front of the repo's pre-push hook. Idempotent. Postcondition: installed, executable. */
export function install(repo: string, stateDir: string, o: { bun?: string; guard?: string } = {}): { ok: boolean; detail: string } {
  const dir = hooksDir(repo), hook = join(dir, "pre-push"), kept = hook + KEPT_SUFFIX;
  if (existsSync(hook) && !readFileSync(hook, "utf8").includes(MARKER)) {
    if (existsSync(kept)) return { ok: false, detail: `both ${hook} and ${kept} exist and neither is the guard; refusing to overwrite either` };
    renameSync(hook, kept);
  }
  writeFileSync(hook, hookScript({ bun: o.bun ?? process.execPath, guard: o.guard ?? resolve(import.meta.path), stateDir, kept: existsSync(kept) ? kept : null }), { mode: 0o755 });
  chmodSync(hook, 0o755);
  const ok = installed(repo);
  return { ok, detail: ok ? `guard installed in ${hook}${existsSync(kept) ? `; the previous hook runs after it from ${kept}` : ""}` : "the guard is not in place after the write" };
}

/** Remove the guard and put the previous pre-push hook back. Idempotent. Postcondition: not installed. */
export function uninstall(repo: string): { ok: boolean; detail: string } {
  const dir = hooksDir(repo), hook = join(dir, "pre-push"), kept = hook + KEPT_SUFFIX;
  if (existsSync(hook) && readFileSync(hook, "utf8").includes(MARKER)) rmSync(hook);
  if (existsSync(kept) && !existsSync(hook)) renameSync(kept, hook);
  const ok = !installed(repo);
  return { ok, detail: ok ? `guard absent; pre-push ${existsSync(hook) ? "is the previous hook" : "absent"}` : "the guard is still installed" };
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "check" && rest.length >= 1) {
    const [stateDir, name = "?", url = "?"] = rest;
    const refused = refusals(await Bun.stdin.text(), modeAt(stateDir));
    for (const r of refused) process.stderr.write(`✗ lifeos-m2-push-guard: refused push to ${name} (${url}): ${r}\n`);
    process.exit(refused.length ? 1 : 0);
  } else if (cmd === "status" && rest[0]) {
    console.log(`guard ${installed(rest[0]) ? "installed" : "absent"} in ${hooksDir(rest[0])}`);
  } else {
    console.error("usage: pushguard.ts check <window-state-dir> <remote-name> <remote-url> | status <repo>");
    process.exit(2);
  }
}
