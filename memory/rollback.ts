#!/usr/bin/env bun
/**
 * rollback.ts: one command back to the M1 arrangement (design section 7): the Mac pushes memory hourly, the hub
 * pulls it every ten minutes.
 *
 *   bun memory/rollback.ts --dry-run [--profile real|rehearsal]   check every precondition, change nothing
 *   bun memory/rollback.ts [--profile real|rehearsal]             run R1 to R8
 *   bun memory/rollback.ts --resume [--profile ...]               run only the steps recorded as pending (and R3, R5)
 *
 * Exit 0: every step held and nothing is pending. Exit 1: a step failed. Exit 3 (EXIT_PENDING): no step failed but
 * something is pending (the hub did not answer, say). The last line is always the summary, ending "pending: none"
 * only when nothing is left. The pending file is written before the first step (every step id) and after each one,
 * so a run that dies part way leaves every step it did not finish pending.
 *
 * Every step logs its precondition, its action and its postcondition to
 * ~/LifeOS-Backups/m2-<cutover-stamp>/rollback-<stamp>.log (rehearsal: ~/LifeOS-Backups/m2-rehearsal/).
 * It never deletes memory, never rewrites history, never forces a push, and never restarts the door.
 * EXIT: 0 every step's postcondition held (or, with --dry-run, every precondition could be read) · 1 otherwise
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type ExpectedKey, type Gh, revokeWriteKey, sshFingerprint } from "./deploykey";
import { FETCH_CHECKS_SH, fetchChecks, forwardMain, git, isAncestor, must, revParse, slugFromUrl } from "./git";
import * as pushguard from "./pushguard";
import { editConfig, hubConfigIo, removeAlias } from "./sshconfig";

export interface Profile {
  name: "real" | "rehearsal";
  /** The Mac's USER repo (rehearsal: a clone of the scratch repo). */
  macRepo: string;
  windowLabel: string;
  backupLabel: string;
  /** Where the window keeps its mode and its cutover record. */
  windowState: string;
  hubHost: string;
  hubRecord: string;
  hubModeFile: string;
  hubMirror: string;
  keeperUnits: string[];
  pullUnit: string;
  readAlias: string;
  /** The record's origin after a rollback (the read-only alias; the rehearsal's scratch remote is a hub path). */
  readUrl: string;
  /** The hub's write alias and key; null in the rehearsal, whose scratch remote needs no key. */
  writeAlias: string | null;
  writeKey: string | null;
  logRoot: string;
  /** The hub folder that holds the memory lock, the mode file and the keeper's state. */
  hubStateDir: string;
  /** Environment the keeper runs with ("" for the real keeper). */
  keeperEnv: string;
}

const HOME = homedir();
/** The rehearsal keeper's scratch names (keeper.ts hubConfig reads them); shell text, expanded on the hub. */
export const REHEARSAL_KEEPER_ENV = "HUB_STATE_DIR_MEMORY=$HOME/m2-rehearsal/state HUB_MEMORY_RECORD=$HOME/m2-rehearsal/record HUB_MEMORY_MIRROR=$HOME/m2-rehearsal/mirror HUB_MEMORY_PROMPT=off HUB_MEMORY_PRIVATE=local-remote";
/** The hub's stand-in for today's M1 pull: the record follows the bare repo, then the run copy follows the record. */
export function rehearsalPullUnit(): string {
  return ["[Unit]", "Description=LifeOS hub rehearsal: stand-in for hub-pull (M1)", "", "[Service]", "Type=oneshot",
    `ExecStart=/usr/bin/flock -w 600 %h/m2-rehearsal/state/memory.lock /usr/bin/git -c core.hooksPath=/dev/null ${FETCH_CHECKS_SH} -C %h/m2-rehearsal/record pull -q --ff-only`,
    "ExecStart=/usr/bin/rsync -a --delete --exclude=.git %h/m2-rehearsal/record/ %h/m2-rehearsal/mirror/", ""].join("\n");
}
/** ssh and scp options: HUB_SSH_PORT points the rollback at another port (the hub-down rehearsal uses a closed one). */
export const sshOpts = (): string[] => ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...(process.env.HUB_SSH_PORT ? ["-o", `Port=${process.env.HUB_SSH_PORT}`] : [])];
export function profile(name: "real" | "rehearsal"): Profile {
  const real = name === "real";
  return {
    name,
    macRepo: real ? (process.env.LIFEOS_USER_DIR ?? join(dirname(import.meta.path), "..", "..")) : join(HOME, "LifeOS-Backups", "m2-rehearsal", "user"),
    windowLabel: real ? "com.lifeos.memory-window" : "com.lifeos.m2rehearsal.window",
    backupLabel: real ? "com.lifeos.userbackup" : "com.lifeos.m2rehearsal.backup",
    windowState: real ? join(HOME, ".local/state/lifeos/memory-window") : join(HOME, "LifeOS-Backups", "m2-rehearsal", "window-state"),
    hubHost: process.env.HUB_SSH ?? (real ? "hub" : "hub"),
    hubRecord: real ? "~/lifeos-memory" : "~/m2-rehearsal/record",
    hubModeFile: real ? "~/hub-state/memory-mode" : "~/m2-rehearsal/state/memory-mode",
    hubMirror: real ? "/srv/hub-memory/lifeos-memory" : "~/m2-rehearsal/mirror",
    keeperUnits: real ? ["hub-keeper.timer", "hub-keeper-nightly.timer"] : ["hub-keeper-rehearsal.timer"],
    pullUnit: real ? "hub-pull" : "hub-pull-rehearsal",
    readAlias: "gh-lifeos-memory",
    readUrl: real ? "gh-lifeos-memory:example-owner/lifeos-memory.git" : "$HOME/m2-rehearsal/github.git",
    writeAlias: real ? "gh-lifeos-memory-rw" : null,
    writeKey: real ? "~/.ssh/id_lifeos_memory_rw" : null,
    logRoot: join(HOME, "LifeOS-Backups"),
    hubStateDir: real ? "~/hub-state" : "~/m2-rehearsal/state",
    keeperEnv: real ? "" : REHEARSAL_KEEPER_ENV,
  };
}

type Run = { ok: boolean; out: string; err: string; code: number };
const run = (cmd: string, args: string[], input?: string, timeoutMs = 120_000): Run => {
  const r = spawnSync(cmd, args, { encoding: "utf8", input, timeout: timeoutMs });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), code: r.status ?? -1 };
};
const uid = () => run("id", ["-u"]).out;

export interface StepResult { id: string; pre: string; action: string; post: string; ok: boolean; pending?: string }
/** What the cutover recorded (window state m2-cutover.json). */
export interface CutoverRecord { keyId?: string; keyTitle?: string; keyFingerprint?: string; repo?: string; doorPid?: string }
export interface Ctx { p: Profile; dry: boolean; stamp: string; log: (line: string) => void; hubUp: () => boolean; ssh: (script: string) => Run; gh: Gh; r3ok: boolean; cutover: CutoverRecord }

/**
 * The GitHub repo the record is pushed to, from the remote URLs themselves (review L3): the hub record's push URL
 * when the hub answers, the Mac's origin fetch URL (its push URL is disabled in m2), and the repo the cutover
 * recorded. Every one that is known must name the same repo.
 */
export function recordSlug(c: Ctx): { slug: string | null; evidence: string } {
  const seen: Array<[string, string | null]> = [];
  const mac = git(["remote", "get-url", "origin"], { cwd: c.p.macRepo });
  if (mac.ok) seen.push(["Mac origin", slugFromUrl(mac.out)]);
  if (c.hubUp()) { const h = c.ssh(`git -C ${c.p.hubRecord} remote get-url --push origin`); if (h.ok) seen.push(["hub push URL", slugFromUrl(h.out)]); }
  if (c.cutover.repo) seen.push(["cutover record", slugFromUrl(`https://github.com/${c.cutover.repo}`)]);
  const evidence = seen.map(([k, v]) => `${k} ${v ?? "names no GitHub repo"}`).join("; ") || "no remote URL readable";
  const named = [...new Set(seen.map(([, v]) => v))];
  return { slug: named.length === 1 && named[0] ? named[0] : null, evidence };
}

export const STEPS: Array<{ id: string; run: (c: Ctx) => StepResult }> = [
  { id: "R1", run: (c) => {
    const plist = join(HOME, "Library/LaunchAgents", `${c.p.windowLabel}.plist`), mode = join(c.p.windowState, "mode");
    const loaded = () => run("launchctl", ["print", `gui/${uid()}/${c.p.windowLabel}`]).ok;
    const pre = `window job loaded: ${loaded()}; its plist present: ${existsSync(plist)}; mode: ${existsSync(mode) ? readFileSync(mode, "utf8").trim() : "absent"}`;
    if (c.dry) return { id: "R1", pre, action: "would disable, boot out, remove the window's own plist, write mode m1", post: "not run", ok: true };
    run("launchctl", ["disable", `gui/${uid()}/${c.p.windowLabel}`]);
    run("launchctl", ["bootout", `gui/${uid()}/${c.p.windowLabel}`]);
    rmSync(plist, { force: true });
    mkdirSync(c.p.windowState, { recursive: true });
    writeFileSync(mode, "m1\n");
    const ok = !loaded() && !existsSync(plist) && readFileSync(mode, "utf8").trim() === "m1";
    return { id: "R1", pre, action: "disabled, booted out, plist removed, mode m1", post: `loaded ${loaded()}, plist ${existsSync(plist)}, mode m1`, ok };
  } },
  { id: "R2", run: (c) => {
    if (!c.hubUp()) return { id: "R2", pre: "hub does not answer", action: "none", post: "pending", ok: true, pending: "resume-hub" };
    const units = c.p.keeperUnits.join(" ");
    const pre = c.ssh(`cat ${c.p.hubModeFile} 2>/dev/null || echo m1; for u in ${units}; do echo "$u $(systemctl --user is-enabled $u 2>/dev/null || echo absent)"; done; git -C ${c.p.hubRecord} rev-list --count origin/main..HEAD 2>/dev/null || echo "?"`).out.replace(/\n/g, "; ");
    if (c.dry) return { id: "R2", pre, action: "would stop the keeper timers, run a final tick, pin HEAD and bundle what GitHub lacks", post: "not run", ok: true };
    const script = `set -u
systemctl --user disable --now ${units} 2>/dev/null || true
for i in $(seq 1 120); do systemctl --user is-active -q ${c.p.keeperUnits[0].replace(".timer", ".service")} || break; sleep 1; done
if [ "$(cat ${c.p.hubModeFile} 2>/dev/null)" = m2 ] && [ -f ~/hub/memory/keeper.ts ]; then flock -w 600 ${c.p.hubStateDir}/memory.lock env HUB_MEMORY_LOCK_HELD=1 ${c.p.keeperEnv} ~/.bun/bin/bun ~/hub/memory/keeper.ts tick --final || echo "final tick failed"; fi
cd ${c.p.hubRecord} && git update-ref refs/rollback/${c.stamp} HEAD
n=$(git rev-list --count origin/main..HEAD)
if [ "$n" != 0 ]; then git bundle create -q ${c.p.hubStateDir}/rollback-${c.stamp}.bundle origin/main..HEAD && echo "bundle ${c.p.hubStateDir}/rollback-${c.stamp}.bundle"; else echo "nothing unpushed"; fi
for u in ${units}; do systemctl --user is-enabled -q $u 2>/dev/null && echo "still enabled: $u"; done; true`;
    const r = c.ssh(script);
    let fetched = "no bundle";
    const m = /bundle (\S+)/.exec(r.out);
    if (m) {
      const local = join(c.p.logRoot, `rollback-${c.stamp}.bundle`);
      const cp = run("scp", ["-q", ...sshOpts(), `${c.p.hubHost}:${m[1].replace("~/", "")}`, local]);
      must([...fetchChecks(), "fetch", "-q", "origin"], { cwd: c.p.macRepo }, "fetch");
      fetched = cp.ok && git(["bundle", "verify", "-q", local], { cwd: c.p.macRepo }).ok ? `bundle copied and verified at ${local}` : "bundle copy or verify failed";
    }
    const ok = r.ok && !/still enabled/.test(r.out) && !/failed/.test(fetched);
    return { id: "R2", pre, action: "keeper stopped, final tick, HEAD pinned", post: `${r.out.replace(/\n/g, "; ")}; ${fetched}`, ok };
  } },
  { id: "R3", run: (c) => {
    // The rehearsal's scratch remote needs no key, so there is nothing at GitHub to revoke.
    if (!c.p.writeKey) { c.r3ok = true; return { id: "R3", pre: "no write key in this profile", action: "none", post: "nothing to revoke", ok: true }; }
    const k = c.cutover;
    const { slug, evidence } = recordSlug(c);
    const pre = `${k.keyId ? `write key id ${k.keyId} "${k.keyTitle ?? "?"}" recorded` : "no write key id recorded"}; repo: ${evidence}`;
    const fail = (action: string, post: string): StepResult => {
      c.r3ok = false;
      console.error(`R3: ${action}. ${post}. The Mac backup job stays off until no write-enabled deploy key is listed: check with \`gh api repos/${slug ?? "<owner>/<repo>"}/keys\`.`);
      return { id: "R3", pre, action, post, ok: false, pending: "revoke-key" };
    };
    if (!slug) return fail("none: the remotes do not name one GitHub repo", evidence);
    let want: ExpectedKey | null = null;
    if (k.keyId) {
      // The fingerprint the cutover recorded, or the hub's public half while R4 has not removed it yet.
      const pub = !k.keyFingerprint && c.hubUp() ? c.ssh(`cat ${c.p.writeKey}.pub`) : null;
      const fingerprint = k.keyFingerprint ?? (pub?.ok ? sshFingerprint(pub.out) : null);
      if (!k.keyTitle || !fingerprint) return fail(`refused to revoke key ${k.keyId} unchecked`, `no ${!k.keyTitle ? "title" : "fingerprint"} to match it against`);
      want = { id: k.keyId, title: k.keyTitle, fingerprint };
    }
    const r = revokeWriteKey(c.gh, slug, want, c.dry);
    if (c.dry) return { id: "R3", pre, action: r.action, post: r.post, ok: r.ok };
    if (!r.ok) return fail(r.action, r.post);
    c.r3ok = true;
    return { id: "R3", pre, action: r.action, post: r.post, ok: true };
  } },
  { id: "R4", run: (c) => {
    if (!c.hubUp()) return { id: "R4", pre: "hub does not answer", action: "none", post: "pending", ok: true, pending: "resume-hub" };
    const pre = c.ssh(`echo "mode $(cat ${c.p.hubModeFile} 2>/dev/null || echo absent)"; echo "origin $(git -C ${c.p.hubRecord} remote get-url origin)"${c.p.writeAlias ? `; grep -c '^Host ${c.p.writeAlias}$' ~/.ssh/config || true` : ""}`).out.replace(/\n/g, "; ");
    if (c.dry) return { id: "R4", pre, action: "would write mode m1, point origin at the read alias, remove the write alias and key, reset the record to GitHub's main, write the M1 pull unit and check the run copy", post: "not run", ok: true };
    // The write alias goes first, as one marked block read back after the write (review L5); a config it cannot
    // edit safely stops R4 before anything else on the hub changes.
    if (c.p.writeAlias && c.p.writeKey) {
      const e = editConfig(hubConfigIo(c.ssh), (t) => removeAlias(t, c.p.writeAlias!, c.p.writeKey!), 0, c.p.writeAlias);
      if (!e.ok) return { id: "R4", pre, action: "none: the write alias could not be removed safely", post: e.detail, ok: false };
    }
    const pullUnitText: string = c.p.name === "real" ? require("../deploy/deploy").pullUnit("m1") : rehearsalPullUnit();
    const script = `set -eu
exec 9>${c.p.hubStateDir}/memory.lock; flock -w 600 9
echo m1 > ${c.p.hubModeFile}
git -C ${c.p.hubRecord} remote set-url origin ${c.p.readUrl}
${c.p.writeKey ? `rm -f ${c.p.writeKey} ${c.p.writeKey}.pub` : ""}
git -C ${c.p.hubRecord} -c core.hooksPath=/dev/null ${FETCH_CHECKS_SH} fetch -q origin
git -C ${c.p.hubRecord} -c core.hooksPath=/dev/null reset -q --hard origin/main
${pullUnitText ? `cat > ~/.config/systemd/user/${c.p.pullUnit}.service <<'PULL'\n${pullUnitText}PULL\nsystemctl --user daemon-reload` : ""}
flock -u 9
systemctl --user start ${c.p.pullUnit}.service
diff -rq --exclude='.*' ${c.p.hubRecord}/ ${c.p.hubMirror}/ >/dev/null && echo "mirror equals the record" || echo "mirror differs"
systemctl --user enable --now ${c.p.pullUnit}.timer 2>/dev/null || true
echo "mode $(cat ${c.p.hubModeFile})"`;
    const r = c.ssh(script);
    return { id: "R4", pre, action: "hub back to M1", post: r.out.replace(/\n/g, "; "), ok: r.ok && r.out.includes("mirror equals the record") && r.out.includes("mode m1") };
  } },
  { id: "R5", run: (c) => {
    const o = { cwd: c.p.macRepo };
    const pushurl = git(["config", "--get", "remote.origin.pushurl"], o).out.trim();
    const pre = `push URL: ${pushurl || "not set"}; push guard: ${(() => { try { return pushguard.installed(c.p.macRepo) ? "installed" : "absent"; } catch { return "unknown (no repo)"; } })()}; HEAD ${revParse("HEAD", o)?.slice(0, 12)}; origin/main ${revParse("origin/main", o)?.slice(0, 12)}`;
    if (c.dry) return { id: "R5", pre, action: "would unset the push URL, remove the push guard, fetch, and move main forward to include GitHub's main (never back)", post: "not run", ok: true };
    if (pushurl) git(["config", "--unset", "remote.origin.pushurl"], o);
    const guard = pushguard.uninstall(c.p.macRepo);
    must([...fetchChecks(), "fetch", "-q", "origin"], o, "fetch");
    const head = revParse("HEAD", o)!, rec = revParse("origin/main", o)!;
    let target = rec;
    if (!isAncestor(head, rec, o)) {
      if (isAncestor(rec, head, o)) target = head;
      else target = must(["commit-tree", `${rec}^{tree}`, "-p", head, "-p", rec, "-m", "rollback: merge the record forward into main"], o).trim();
    }
    const f = target === head ? { ok: true, detail: "already includes the record" } : forwardMain(c.p.macRepo, target, "memory rollback R5");
    const now = revParse("HEAD", o)!;
    const ok = f.ok && guard.ok && isAncestor(head, now, o) && isAncestor(rec, now, o) && !git(["config", "--get", "remote.origin.pushurl"], o).ok;
    return { id: "R5", pre, action: `${f.detail}; ${guard.detail}`, post: `main ${now.slice(0, 12)}; old HEAD and GitHub's main are both ancestors, push URL unset, guard absent: ${ok}`, ok, pending: f.ok && guard.ok ? undefined : "forward-main" };
  } },
  { id: "R6", run: (c) => {
    const plist = join(HOME, "Library/LaunchAgents", `${c.p.backupLabel}.plist`);
    const loaded = () => run("launchctl", ["print", `gui/${uid()}/${c.p.backupLabel}`]).ok;
    const pre = `backup job loaded: ${loaded()}; plist present: ${existsSync(plist)}; key revoked: ${c.r3ok}`;
    if (c.dry) return { id: "R6", pre, action: "would enable, bootstrap and kickstart the backup job (only after R3)", post: "not run", ok: true };
    if (!c.r3ok) return { id: "R6", pre, action: "skipped: the hub's write key is not revoked, so there would be two writers", post: "pending", ok: false, pending: "backup-job" };
    run("launchctl", ["enable", `gui/${uid()}/${c.p.backupLabel}`]);
    if (!loaded()) run("launchctl", ["bootstrap", `gui/${uid()}`, plist]);
    run("launchctl", ["kickstart", `gui/${uid()}/${c.p.backupLabel}`]);
    return { id: "R6", pre, action: "enabled, bootstrapped, kickstarted", post: `loaded ${loaded()}`, ok: loaded() };
  } },
  { id: "R7", run: (c) => {
    const r = c.hubUp() ? c.ssh("systemctl --user show -p MainPID --value hub-door; IP=$(tailscale ip -4); curl -s -m 5 -H \"Host: $IP:8787\" http://$IP:8787/health") : { ok: false, out: "", err: "", code: -1 };
    const [pid, health] = r.out.split("\n");
    const ok = /"status":"ok"/.test(health ?? "") && (!c.cutover.doorPid || c.cutover.doorPid === pid);
    return { id: "R7", pre: `door pid at cutover: ${c.cutover.doorPid ?? "not recorded"}`, action: "none (the door is never touched)", post: `pid ${pid ?? "?"}; health ${(health ?? "no answer").slice(0, 80)}`, ok: c.hubUp() ? ok : true, pending: c.hubUp() ? undefined : "resume-hub" };
  } },
  { id: "R8", run: () => ({ id: "R8", pre: "", action: "follow-ups printed", post: "revert the § Repo conventions line in OPERATIONAL_PREFERENCES.md; the hub key file is unchanged by a rollback (returning it to two names is a git revert of deploy/hub-keys.txt plus bun deploy/push-keys.ts, a separate act)", ok: true }) },
];

export const EXIT_PENDING = 3;
const STEP_IDS = () => STEPS.map((s) => s.id);

/**
 * The steps an earlier run left pending, from its pending file: null when the file is missing, unreadable, in the
 * old bare-array form, or names a step that does not exist, and a resume then treats every step as pending.
 */
export function readPending(file: string): string[] | null {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v) || !Array.isArray(v.pending)) return null;
    const ids = new Set(STEP_IDS());
    return v.pending.every((x: unknown) => typeof x === "string" && ids.has(x)) ? v.pending : null;
  } catch { return null; }
}

/**
 * The steps this run takes. A resume runs what the pending file lists, every step when the file cannot be trusted,
 * and always R3 and R5: R5 is forward-only and idempotent (a final keeper tick on the hub may have moved the record
 * after the first run, and the Mac backup job can only push once main includes it, rehearsal 2026-12-08); R3 is the
 * check that no write key is live, which R6 needs from this run before it restarts the backup job.
 */
export function stepsToRun(resume: boolean, pending: string[] | null): string[] {
  if (!resume || pending === null) return STEP_IDS();
  return STEP_IDS().filter((id) => pending.includes(id) || id === "R3" || id === "R5");
}

export interface RollbackRun { failed: number; left: string[]; code: number; summary: string }

/** Run the steps, keeping the pending file true at every moment (not written in a dry run). */
export function runSteps(c: Ctx, o: { resume: boolean; pendingFile: string; logFile: string; steps?: typeof STEPS }): RollbackRun {
  const steps = o.steps ?? STEPS;
  const earlier = o.resume ? readPending(o.pendingFile) : null;
  const take = stepsToRun(o.resume, earlier);
  // Pending until held: every step this run takes, plus anything an earlier run left that this run does not take.
  let todo = steps.map((s) => s.id).filter((id) => take.includes(id) || (earlier ?? []).includes(id));
  const write = (loop: "running" | "done") => { if (!c.dry) writeFileSync(o.pendingFile, JSON.stringify({ loop, stamp: c.stamp, pending: todo }) + "\n", { mode: 0o600 }); };
  write("running");
  let failed = 0;
  const left: string[] = [];
  for (const s of steps) {
    if (!take.includes(s.id)) continue;
    let r: StepResult;
    try { r = s.run(c); } catch (e) { r = { id: s.id, pre: "", action: "threw", post: (e as Error).message.split("\n")[0], ok: false }; }
    c.log(`${r.ok ? "ok  " : "FAIL"} ${r.id} pre: ${r.pre} | action: ${r.action} | post: ${r.post}${r.pending ? ` | pending: ${r.pending}` : ""}`);
    if (!r.ok) failed++;
    if (r.pending || !r.ok) left.push(r.id);
    else todo = todo.filter((id) => id !== s.id);
    write("running");
  }
  todo = steps.map((s) => s.id).filter((id) => todo.includes(id));
  write("done");
  const summary = `${failed ? `${failed} step(s) failed` : "every step held"}; pending: ${todo.join(", ") || "none"}; log ${o.logFile}`;
  return { failed, left: todo, code: failed ? 1 : todo.length ? EXIT_PENDING : 0, summary };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry-run"), resume = args.includes("--resume");
  const pi = args.indexOf("--profile");
  const p = profile(pi >= 0 && args[pi + 1] === "rehearsal" ? "rehearsal" : "real");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const cutFile = join(p.windowState, "m2-cutover.json");
  const cutover = existsSync(cutFile) ? JSON.parse(readFileSync(cutFile, "utf8")) : {};
  const logDir = p.name === "rehearsal" ? join(p.logRoot, "m2-rehearsal") : join(p.logRoot, cutover.stamp ? `m2-${cutover.stamp}` : "m2-rollback");
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logFile = join(logDir, `rollback-${stamp}${dry ? "-dry" : ""}.log`);
  const pendingFile = join(logDir, "rollback-pending.json");
  const log = (line: string) => { appendFileSync(logFile, line + "\n", { mode: 0o600 }); console.log(line); };
  let up: boolean | null = null;
  const ctx: Ctx = {
    p, dry, stamp, log, r3ok: false,
    cutover: { keyId: cutover.keyId, keyTitle: cutover.keyTitle, keyFingerprint: cutover.keyFingerprint, repo: cutover.repo, doorPid: cutover.doorPid },
    gh: (a) => run("gh", a),
    hubUp: () => (up ??= run("ssh", [...sshOpts(), p.hubHost, "true"], undefined, 20_000).ok),
    ssh: (script) => run("ssh", [...sshOpts(), p.hubHost, "bash", "-s"], script, 900_000),
  };
  log(`rollback ${dry ? "dry run" : resume ? "resume" : "run"}, profile ${p.name}, ${new Date().toISOString()}`);
  if (resume && readPending(pendingFile) === null) log("resume: the pending file is missing or unreadable, so every step is taken as pending");
  const r = runSteps(ctx, { resume, pendingFile, logFile });
  log(r.summary);
  process.exit(dry ? (r.failed ? 1 : 0) : r.code);
}
