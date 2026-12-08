#!/usr/bin/env bun
/**
 * cutover.ts: the M2 cutover (HUB/memory/DESIGN.md section 6, Stage C; ISC-253).
 *
 *   bun memory/cutover.ts --check [--skip-tests]   print every go/no-go line G0 to G16 with its evidence; changes nothing
 *   bun memory/cutover.ts                          C0 (every line again), then C1 to C7; changes nothing if any line fails
 *   bun memory/cutover.ts --recover                finish undoing a cutover that stopped part way (from its journal)
 *
 * The cutover cannot stop half done. Each step is written to a journal (`<window state>/cutover-journal.json`)
 * before it starts. When a step fails, the steps already taken are undone at once:
 *   - a failure in C1 to C3K (the hub not yet touched) undoes C3 then C2 on the Mac: the push URL unset and the
 *     push guard removed, the backup job enabled and loaded again. The backup made in C1 is kept;
 *   - a failure in C4 or later (the hub may have changed) runs the real rollback, `rollback.ts` R1 to R8.
 * Then both machines' state is printed line by line. If the undo itself does not finish, the journal says so, every
 * later run refuses at G0, and `--recover` resumes the undo. A cutover killed outright leaves its journal unfinished
 * for the same reason.
 *
 * Every check is read-only. Three differ from the design's wording, on purpose:
 *   G0  the journal: no earlier cutover is unfinished or already done;
 *   G9  runs `window.ts tick --dry --timing` (built and scanned, nothing sent) instead of a shadow tick, so a check
 *       never pushes to GitHub;
 *   G11 and G12 read Max's rulings from ISA.md: a Decisions line holding `ruling:` and `decision <N>` settles
 *       decision N; the floor is the first `<n> GiB` on the decision-13 ruling line;
 *   G16 every live check C6 runs exists (`test/live.ts --list`), so a cutover never starts that C6 could not verify.
 * Two lines are stricter since the security review of 2026-12-08:
 *   G7  the repo is read from the hub record's push URL, and an anonymous 404 counts as private only when a signed-in
 *       read also finds it private (a renamed or deleted repo answers 404 too);
 *   G14 the recorded write key is listed at GitHub with the recorded title, write access and the fingerprint of the
 *       hub's public half, and no other deploy key has write access. Step C3K records that fingerprint and the repo, so
 *       rollback R3 can match the key it revokes.
 * EXIT: 0 every line holds (and, without --check, the cutover ran) · 1 a line failed, a step failed, or an undo did not finish · 2 usage
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type ExpectedKey, listDeployKeys, matchWriteKey, sshFingerprint, writeKeys } from "./deploykey";
import { slugFromUrl } from "./git";
import { WRITE_KEY } from "./install-hub";
import { KEEPER } from "./keeper";
import { guardPathspecs } from "./owners";
import * as pushguard from "./pushguard";

const HOME = homedir();
const HERE = dirname(import.meta.path);
const HUB_DIR = resolve(HERE, "..");
const USER_DIR = process.env.LIFEOS_USER_DIR ?? resolve(HUB_DIR, "..");
const ISA = join(HUB_DIR, "ISA.md");
const WINDOW_STATE = join(HOME, ".local/state/lifeos/memory-window");
const REHEARSAL_LOGS = join(HOME, "LifeOS-Backups", "m2-rehearsal");
const GUARD = join(HOME, ".claude", "LIFEOS", "TOOLS", "githooks", "pre-commit");
const OPS_PREFS = join(HOME, ".claude", "LIFEOS", "USER", "CONFIG", "OPERATIONAL_PREFERENCES.md");
export const GATED_DECISIONS = [1, 2, 4, 5, 6, 7, 9, 14] as const;
export const REPO_CONVENTION = "commit locally if you like, never push; the window ships";
export const DISABLED_PUSH_URL = "DISABLED-the-hub-writes-main";
export const BACKUP_LABEL = "com.lifeos.userbackup";
export const WINDOW_LABEL = "com.lifeos.memory-window";
/** The live checks C6 runs: the design's four, plus the read-only single-writer and link checks. */
export const C6_LIVE = ["ISC-222", "ISC-224", "ISC-225", "ISC-235", "ISC-236", "ISC-243", "ISC-250"] as const;
/** How long C6 waits for the keeper to apply the batch C5 shipped and push it (ISC-224's bound). */
export const C6_WAIT_MS = 600_000;

export interface Gate { id: string; ok: boolean; evidence: string }
export type Run = { ok: boolean; out: string; err: string; code: number };
export type Exec = (cmd: string, args: string[], o?: { cwd?: string; timeout?: number; env?: Record<string, string> }) => Run;
const exec: Exec = (cmd, args, o = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", cwd: o.cwd, timeout: o.timeout ?? 120_000, env: o.env ? { ...process.env, ...o.env } : undefined });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), code: r.status ?? -1 };
};
const run = (cmd: string, args: string[], o: { cwd?: string; timeout?: number } = {}): Run => exec(cmd, args, o);
const bun = process.execPath;
const sshHub = (cmd: string) => exec("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", process.env.HUB_SSH ?? "hub", cmd], { timeout: 180_000 });
const lastLine = (s: string) => s.split("\n").filter(Boolean).at(-1) ?? "";
const oneLine = (s: string, n = 240) => s.replace(/\s+/g, " ").trim().slice(0, n);

/** Decisions settled in the ISA: a line with `ruling:` and `decision <N>`. */
export function rulings(isaText: string): Map<number, string> {
  const m = new Map<number, string>();
  for (const line of isaText.split("\n")) {
    if (!/\bruling\b[^:\n]{0,40}:/.test(line)) continue;
    for (const d of line.matchAll(/\bdecisions? (\d+(?:(?:, | and )\d+)*)/g)) for (const n of d[1].split(/, | and /)) m.set(Number(n), line.trim());
  }
  return m;
}

/** The floor from the decision-13 ruling, in GiB, or null when Max has not set it. */
export function floorGib(isaText: string): number | null {
  const line = rulings(isaText).get(13);
  const n = line?.match(/(\d+(?:\.\d+)?) ?GiB/);
  return n ? Number(n[1]) : null;
}

/** The rehearsal logs show a hub-up run and a hub-down run (pending, then a resume) that each end with every step held. */
export function rehearsalEvidence(dir: string): { hubUp: string | null; hubDown: string | null; resume: string | null } {
  const logs = existsSync(dir) ? readdirSync(dir).filter((f) => /^rollback-.*Z\.log$/.test(f)).sort() : [];
  const read = (f: string) => readFileSync(join(dir, f), "utf8");
  const hubUp = logs.find((f) => { const t = read(f); return t.includes("rollback run") && !t.includes("hub does not answer") && t.includes("every step held; pending: none"); }) ?? null;
  const hubDown = logs.find((f) => { const t = read(f); return t.includes("rollback run") && t.includes("pending: resume-hub") && !/^FAIL/m.test(t); }) ?? null;
  const resume = hubDown ? logs.find((f) => f > hubDown && read(f).includes("rollback resume") && read(f).includes("every step held; pending: none")) ?? null : null;
  return { hubUp, hubDown, resume };
}

// ── The journal ─────────────────────────────────────────────────────────────

export type Outcome = "cut over" | "rolled back" | "rollback incomplete";
export interface Journal {
  started_at: string;
  /** Each step's state, written before the step starts and again when it ends. */
  steps: Record<string, "started" | "done" | "failed">;
  failed_step?: string;
  detail?: string;
  undo?: string[];
  /** The last rollback.ts run reached its summary line, so its pending file is whole and --resume may trust it. */
  rollback_loop_done?: boolean;
  outcome?: Outcome;
  finished_at?: string;
}
export const journalPath = (stateDir: string) => join(stateDir, "cutover-journal.json");
export function readJournal(stateDir: string): Journal | null {
  try { return JSON.parse(readFileSync(journalPath(stateDir), "utf8")) as Journal; } catch { return null; }
}
function writeJournal(stateDir: string, j: Journal) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const f = journalPath(stateDir);
  writeFileSync(`${f}.tmp`, JSON.stringify(j, null, 2) + "\n", { mode: 0o600 });
  renameSync(`${f}.tmp`, f);
}
/** G0: a cutover may start only when no earlier one is unfinished, half undone, or already done. */
export function journalGate(stateDir: string): Gate {
  const j = readJournal(stateDir);
  if (!j) return { id: "G0", ok: true, evidence: "no earlier cutover journal" };
  if (j.outcome === "rolled back") return { id: "G0", ok: true, evidence: `the cutover started ${j.started_at} failed at ${j.failed_step ?? "?"} and was rolled back` };
  if (j.outcome === "cut over") return { id: "G0", ok: false, evidence: `already cut over at ${j.finished_at ?? j.started_at}` };
  return { id: "G0", ok: false, evidence: `the cutover started ${j.started_at} ${j.outcome === "rollback incomplete" ? "was not fully rolled back" : "did not finish"}: run \`bun memory/cutover.ts --recover\` first` };
}

// ── The steps ───────────────────────────────────────────────────────────────

/** Everything the cutover touches, so a test can run it against scratch names and injected runners. */
export interface Deps {
  userDir: string;
  windowState: string;
  hubDir: string;
  memoryDir: string;
  bun: string;
  uid: string;
  home: string;
  exec: Exec;
  /** One command on the hub over SSH. */
  ssh: (cmd: string) => Run;
  out: (line: string) => void;
  now: () => Date;
  sleep: (ms: number) => void;
  guard: Pick<typeof pushguard, "install" | "uninstall" | "installed">;
}
export function realDeps(): Deps {
  return {
    userDir: USER_DIR, windowState: WINDOW_STATE, hubDir: HUB_DIR, memoryDir: HERE, bun, uid: String(process.getuid?.()), home: HOME,
    exec, ssh: sshHub, out: (l) => console.log(l), now: () => new Date(), sleep: (ms) => Bun.sleepSync(ms), guard: pushguard,
  };
}

interface StepOut { ok: boolean; detail: string }
interface Ctx { startedAt: Date; shippedSeq?: number }
export interface Step { id: string; /** The step may change the hub or start the window, so only the full rollback undoes it. */ touchesHub: boolean; run: (d: Deps, c: Ctx) => StepOut }
const failed = (what: string, r: Run): StepOut => ({ ok: false, detail: `${what} exit ${r.code}: ${oneLine(lastLine(r.err) || lastLine(r.out))}` });
const backupJob = (d: Deps) => `gui/${d.uid}/${BACKUP_LABEL}`;
const loaded = (d: Deps, label: string) => d.exec("launchctl", ["print", `gui/${d.uid}/${label}`]).ok;
const pushUrl = (d: Deps) => d.exec("git", ["config", "--get", "remote.origin.pushurl"], { cwd: d.userDir }).out;

/** The hub record's own repo, read from the push URL it uses (review L3). */
const HUB_PUSH_URL = "git -C ~/lifeos-memory remote get-url --push origin";

/**
 * The write key at GitHub is the one the cutover recorded (review M5): the repo named by the hub record's push URL
 * lists the recorded id with the recorded title, write access and the fingerprint of the hub's public half, and no
 * other write-enabled deploy key. Read-only: it lists keys and changes none.
 */
export function writeKeyCheck(d: Pick<Deps, "windowState" | "exec" | "ssh">): { ok: boolean; detail: string; slug?: string; fingerprint?: string } {
  let rec: { keyId?: string; keyTitle?: string; repo?: string } = {};
  try { rec = JSON.parse(readFileSync(join(d.windowState, "m2-cutover.json"), "utf8")); } catch { /* reported below */ }
  if (!rec.keyId || !rec.keyTitle) return { ok: false, detail: "no write key id and title recorded in m2-cutover.json" };
  const url = d.ssh(HUB_PUSH_URL);
  const slug = url.ok ? slugFromUrl(url.out) : null;
  if (!slug) return { ok: false, detail: `the hub record's push URL names no GitHub repo (${oneLine(url.out || url.err) || "no answer"})` };
  if (rec.repo && rec.repo !== slug) return { ok: false, detail: `the hub record pushes to ${slug}, the cutover recorded ${rec.repo}` };
  const pub = d.ssh(`cat ${WRITE_KEY}.pub`);
  const fingerprint = pub.ok ? sshFingerprint(pub.out) : null;
  if (!fingerprint) return { ok: false, detail: "the hub's write key has no readable public half" };
  const list = listDeployKeys((a) => d.exec("gh", a), slug);
  if (!list.ok) return { ok: false, detail: list.error };
  const want: ExpectedKey = { id: rec.keyId, title: rec.keyTitle, fingerprint };
  const m = matchWriteKey(list.keys, want);
  if (m.state !== "match") return { ok: false, detail: m.state === "absent" ? `${slug} lists no deploy key ${rec.keyId}` : `deploy key ${rec.keyId} is not the hub's write key: ${m.why.join("; ")}` };
  const others = writeKeys(list.keys.filter((k) => String(k.id) !== rec.keyId));
  if (others.length) return { ok: false, detail: `other write-enabled deploy keys on ${slug}: ${others.join(", ")}` };
  return { ok: true, detail: `${slug} deploy key ${rec.keyId} "${rec.keyTitle}" matches (write access, ${fingerprint}); no other write key`, slug, fingerprint };
}

/**
 * Whether the repo is private, told apart from gone (review L3): an anonymous 404 alone is also what a renamed or
 * deleted repo answers, so an authenticated read must also find it, marked private.
 */
export function privacyVerdict(anonCode: string, auth: Run): { answer: "private" | "public" | "gone" | "unknown"; evidence: string } {
  const authPrivate = auth.ok ? auth.out.trim() : "";
  if (anonCode === "200") return { answer: "public", evidence: "anonymous GitHub answer 200: the repo is public" };
  if (anonCode !== "404") return { answer: "unknown", evidence: `anonymous GitHub answer ${anonCode || "none"}` };
  if (!auth.ok) return { answer: "gone", evidence: `anonymous 404 and the signed-in read fails too (${oneLine(lastLine(auth.err)) || `exit ${auth.code}`}): renamed, deleted or unreachable` };
  return authPrivate === "true" ? { answer: "private", evidence: "anonymous 404; the signed-in read finds it, private" } : { answer: "unknown", evidence: `anonymous 404 but the signed-in read says private=${authPrivate || "?"}` };
}

/** The facts C6 reads on the hub (design C6), each named. Read-only. */
export function c6Facts(d: Deps, c: Ctx): Array<{ name: string; ok: boolean; evidence: string }> {
  const r = d.ssh([
    "echo \"status=$(~/.bun/bin/bun ~/hub/memory/keeper.ts status --json 2>/dev/null | tail -1)\"",
    "echo \"committer=$(git -C ~/lifeos-memory log -1 --format=%ce origin/main 2>/dev/null)\"",
    "diff -rq --exclude=.git ~/lifeos-memory/ /srv/hub-memory/lifeos-memory/ >/dev/null 2>&1 && echo mirror=equal || echo mirror=differs",
    "echo \"prompt=$(stat -c %Y /srv/hub-run/prompt.md 2>/dev/null || echo 0)\"",
  ].join("; "));
  const get = (k: string) => r.out.split("\n").find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1) ?? "";
  let applied: number | null = null;
  try { applied = (JSON.parse(get("status")) as { applied?: { seq?: number } | null }).applied?.seq ?? null; } catch { /* reported below */ }
  const prompt = Number(get("prompt"));
  return [
    { name: "keeper applied the batch C5 shipped", ok: c.shippedSeq !== undefined && applied !== null && applied >= c.shippedSeq, evidence: `shipped ${c.shippedSeq ?? "none"}, applied ${applied ?? "none"}` },
    { name: "the keeper committed GitHub's main", ok: get("committer") === KEEPER.email, evidence: `committer ${get("committer") || "unknown"}` },
    { name: "the run copy equals the record", ok: get("mirror") === "equal", evidence: get("mirror") || "unknown" },
    { name: "the prompt was rebuilt after the cutover began", ok: prompt * 1000 >= c.startedAt.getTime(), evidence: prompt ? new Date(prompt * 1000).toISOString() : "no prompt" },
  ];
}

/** C6's live verdict: live.ts must exit 0 and print PASS for every id asked. SKIP, FAIL, NOT BUILT or silence fail. */
export function liveVerdict(ids: readonly string[], r: Run): { ok: boolean; missing: string[] } {
  const lines = r.out.split("\n");
  const missing = ids.filter((id) => !lines.some((l) => new RegExp(`^PASS ${id}\\b`).test(l)));
  return { ok: r.ok && missing.length === 0, missing };
}

/** G16: the live checks C6 runs, against what `live.ts --list` says is built. */
export function c6Ready(listOut: string): { ok: boolean; evidence: string } {
  let list: { built?: string[]; not_built?: Record<string, string> } = {};
  try { list = JSON.parse(lastLine(listOut)); } catch { return { ok: false, evidence: "live.ts --list gave no list" }; }
  const missing = C6_LIVE.filter((id) => !(list.built ?? []).includes(id));
  return { ok: missing.length === 0, evidence: missing.length ? `C6 cannot verify a cutover: not built ${missing.map((id) => `${id} (${list.not_built?.[id] ?? "no such check"})`).join("; ")}` : `every C6 live check exists: ${C6_LIVE.join(", ")}` };
}

export const STEPS: Step[] = [
  { id: "C1", touchesHub: false, run: (d) => {
    const c = d.exec(d.bun, [join(d.memoryDir, "backup.ts"), "create"], { timeout: 900_000 });
    if (!c.ok) return failed("backup.ts create", c);
    const v = d.exec(d.bun, [join(d.memoryDir, "backup.ts"), "verify"], { timeout: 300_000 });
    if (!v.ok) return failed("backup.ts verify", v);
    return { ok: true, detail: "backup made and verified" };
  } },
  { id: "C2", touchesHub: false, run: (d) => {
    d.exec("launchctl", ["disable", backupJob(d)]);
    d.exec("launchctl", ["bootout", backupJob(d)]);
    if (loaded(d, BACKUP_LABEL)) return { ok: false, detail: `${BACKUP_LABEL} is still loaded after disable and bootout` };
    const r = d.exec("git", ["reset", "-q"], { cwd: d.userDir });
    if (!r.ok) return failed("git reset (index only)", r);
    return { ok: true, detail: `${BACKUP_LABEL} disabled and booted out (plist kept); index reset, HEAD and working tree unchanged` };
  } },
  { id: "C3", touchesHub: false, run: (d) => {
    const r = d.exec("git", ["config", "remote.origin.pushurl", DISABLED_PUSH_URL], { cwd: d.userDir });
    if (!r.ok) return failed("git config remote.origin.pushurl", r);
    const g = d.guard.install(d.userDir, d.windowState);
    const url = pushUrl(d), guarded = d.guard.installed(d.userDir);
    return { ok: url === DISABLED_PUSH_URL && g.ok && guarded, detail: `push URL ${url || "unset"}; ${g.detail}` };
  } },
  { id: "C3K", touchesHub: false, run: (d) => {
    // Before the hub becomes the writer, record the write key's fingerprint and repo, so rollback R3 can match the
    // key it revokes even after R4 has removed the hub's copy (review M5). Read-only at GitHub and on the hub.
    const k = writeKeyCheck(d);
    if (!k.ok) return { ok: false, detail: `write key not confirmed: ${k.detail}` };
    const cf = join(d.windowState, "m2-cutover.json");
    const prev = JSON.parse(readFileSync(cf, "utf8"));
    writeFileSync(cf, JSON.stringify({ ...prev, keyFingerprint: k.fingerprint, repo: k.slug }, null, 2) + "\n", { mode: 0o600 });
    return { ok: true, detail: k.detail };
  } },
  { id: "C4", touchesHub: true, run: (d) => {
    // install-hub.ts refuses --cutover unless HUB_M2_CUTOVER=1: only this script, past C0, may make the hub the writer.
    const r = d.exec(d.bun, [join(d.memoryDir, "install-hub.ts"), "--cutover"], { timeout: 900_000, env: { HUB_M2_CUTOVER: "1" } });
    return r.ok ? { ok: true, detail: "the hub is the committer of the record (install-hub.ts --cutover)" } : failed("install-hub.ts --cutover", r);
  } },
  { id: "C5", touchesHub: true, run: (d, c) => {
    const i = d.exec(d.bun, [join(d.memoryDir, "window.ts"), "install", "--mode", "m2"]);
    if (!i.ok) return failed("window.ts install --mode m2", i);
    // A probe file makes sure this tick ships a batch, so C6 has a seq to see applied.
    const p = d.exec(d.bun, [join(d.memoryDir, "window.ts"), "probe"]);
    if (!p.ok) return failed("window.ts probe", p);
    const t = d.exec(d.bun, [join(d.memoryDir, "window.ts"), "tick"], { timeout: 600_000 });
    let tr: { result?: string; seq?: number } = {};
    try { tr = JSON.parse(lastLine(t.out)); } catch { /* reported below */ }
    if (!t.ok || !tr.result?.startsWith("shipped") || typeof tr.seq !== "number") return { ok: false, detail: `window tick did not ship: ${oneLine(tr.result ?? lastLine(t.err) ?? "no result")}` };
    c.shippedSeq = tr.seq;
    return { ok: true, detail: `window in m2; ${tr.result}` };
  } },
  { id: "C6", touchesHub: true, run: (d, c) => {
    const deadline = d.now().getTime() + C6_WAIT_MS;
    let facts = c6Facts(d, c);
    while (!facts.every((f) => f.ok) && d.now().getTime() < deadline) { d.sleep(15_000); facts = c6Facts(d, c); }
    const live = d.exec(d.bun, [join(d.hubDir, "test", "live.ts"), ...C6_LIVE], { cwd: d.hubDir, timeout: 1_800_000 });
    const lv = liveVerdict(C6_LIVE, live);
    const jobs = d.exec(d.bun, [join(d.hubDir, "test", "no-double-jobs.ts")], { cwd: d.hubDir, timeout: 120_000 });
    const bad = [...facts.filter((f) => !f.ok).map((f) => `${f.name} (${f.evidence})`), ...lv.missing.map((id) => `${id} did not pass`), ...(jobs.ok ? [] : [`no double jobs (ISC-9): ${oneLine(lastLine(jobs.out) || lastLine(jobs.err))}`])];
    return { ok: bad.length === 0 && lv.ok && jobs.ok, detail: bad.length ? `not verified: ${bad.join("; ")}` : `verified: ${facts.map((f) => f.name).join(", ")}; live ${C6_LIVE.join(" ")} pass; ISC-9 pass` };
  } },
  { id: "C7", touchesHub: true, run: (d) => {
    const head = d.ssh("git -C ~/lifeos-memory rev-parse HEAD").out;
    const door = d.ssh("systemctl --user show -p MainPID --value hub-door").out;
    if (!/^[0-9a-f]{40}$/.test(head)) return { ok: false, detail: `could not read the record's commit on the hub (${oneLine(head) || "no answer"})` };
    const cf = join(d.windowState, "m2-cutover.json");
    let prev: Record<string, unknown> = {};
    try { prev = JSON.parse(readFileSync(cf, "utf8")); } catch { /* none yet */ }
    writeFileSync(cf, JSON.stringify({ ...prev, commit: head, doorPid: door, at: d.now().toISOString() }, null, 2) + "\n", { mode: 0o600 });
    return { ok: true, detail: `recorded cutover commit ${head.slice(0, 12)} and door pid ${door}; C8 (ISA tombstones) is a hand edit` };
  } },
];

// ── Undo, and the state of both machines ────────────────────────────────────

/** C3 undone: the push URL unset (only if it is ours) and the guard removed. */
function undoC3(d: Deps): StepOut {
  if (pushUrl(d) === DISABLED_PUSH_URL) d.exec("git", ["config", "--unset", "remote.origin.pushurl"], { cwd: d.userDir });
  const g = d.guard.uninstall(d.userDir);
  const url = pushUrl(d);
  return { ok: url !== DISABLED_PUSH_URL && g.ok && !d.guard.installed(d.userDir), detail: `undo C3: push URL ${url || "unset"}; ${g.detail}` };
}
/** C2 undone: the backup job enabled and loaded again. The index reset is not undone: the job stages again on its next run. */
function undoC2(d: Deps): StepOut {
  d.exec("launchctl", ["enable", backupJob(d)]);
  if (!loaded(d, BACKUP_LABEL)) d.exec("launchctl", ["bootstrap", `gui/${d.uid}`, join(d.home, "Library", "LaunchAgents", `${BACKUP_LABEL}.plist`)]);
  const ok = loaded(d, BACKUP_LABEL);
  return { ok, detail: `undo C2: ${BACKUP_LABEL} ${ok ? "enabled and loaded" : "NOT loaded"}; the index reset stays (the job stages again on its next run)` };
}

/** Each machine's state, names and states only: what the cutover changes. */
export function machineState(d: Deps): string[] {
  const disabled = d.exec("launchctl", ["print-disabled", `gui/${d.uid}`]).out;
  const isDisabled = (label: string) => new RegExp(`"${label.replaceAll(".", "\\.")}" => (disabled|true)`).test(disabled);
  const mac = [
    `mac ${BACKUP_LABEL}: ${loaded(d, BACKUP_LABEL) ? "loaded" : "not loaded"}${isDisabled(BACKUP_LABEL) ? ", disabled" : ""}`,
    `mac ${WINDOW_LABEL}: ${loaded(d, WINDOW_LABEL) ? "loaded" : "not loaded"}`,
    `mac window mode: ${pushguard.modeAt(d.windowState)}`,
    `mac push URL: ${pushUrl(d) || "unset"}`,
    `mac push guard: ${d.guard.installed(d.userDir) ? "installed" : "absent"}`,
  ];
  const h = d.ssh([
    "echo \"hub memory mode: $(cat ~/hub-state/memory-mode 2>/dev/null || echo 'absent (m1)')\"",
    "echo \"hub hub-pull.timer: $(systemctl --user is-active hub-pull.timer 2>/dev/null)\"",
    "e=$(systemctl --user is-enabled hub-keeper.timer 2>/dev/null); echo \"hub hub-keeper.timer: ${e:-absent} $(systemctl --user is-active hub-keeper.timer 2>/dev/null)\"",
    "echo \"hub record origin: $(git -C ~/lifeos-memory remote get-url origin 2>/dev/null)\"",
    "echo \"hub write alias in ~/.ssh/config: $(grep -c '^Host gh-lifeos-memory-rw$' ~/.ssh/config 2>/dev/null)\"",
    "echo \"hub door pid: $(systemctl --user show -p MainPID --value hub-door 2>/dev/null)\"",
  ].join("; "));
  const hub = h.ok && h.out ? h.out.split("\n").filter(Boolean) : [`hub: does not answer, state unknown (${oneLine(h.err, 120) || `exit ${h.code}`})`];
  return [...mac, ...hub];
}

/**
 * What a rollback.ts run proved (review: undo fail-open 2). Rolled back only on exit 0 AND a final summary line that
 * says "pending: none"; anything else (pending left, a failure, a run killed before its summary) is incomplete.
 * loopDone says the run reached its summary, so its pending file is whole and a later --resume can trust it.
 */
export function rollbackVerdict(r: Run): { ok: boolean; loopDone: boolean; summary: string | null } {
  const lines = r.out.split("\n").map((l) => l.trim()).filter(Boolean);
  const SUMMARY = /^(every step held|\d+ step\(s\) failed); pending: (.+?); log \S+$/;
  const last = lines.at(-1) ?? "";
  const m = SUMMARY.exec(last);
  return { ok: r.code === 0 && !!m && m[1] === "every step held" && m[2] === "none", loopDone: !!m, summary: m ? last : null };
}

export interface CutoverResult { cutOver: boolean; rolledBack: boolean; journal: Journal; state: string[] }

/**
 * Undo what a journal says was started. Hub-side steps go through the real rollback (resumed if an earlier undo
 * left it pending); Mac-only steps are undone here, newest first. Prints and returns both machines' state.
 */
export function undo(d: Deps, j: Journal): CutoverResult {
  const started = (id: string) => j.steps[id] !== undefined;
  const results: StepOut[] = [];
  if (STEPS.some((s) => s.touchesHub && started(s.id))) {
    // Resume only when the earlier rollback is known to have finished its loop (its summary line was seen), so its
    // pending file is complete; otherwise run every step again (review: undo fail-open 1).
    const resume = j.outcome === "rollback incomplete" && j.rollback_loop_done === true;
    d.out(`undo: a step from C4 on started, so the hub may have changed: running rollback.ts${resume ? " --resume" : ""} (R1 to R8)`);
    const r = d.exec(d.bun, [join(d.memoryDir, "rollback.ts"), ...(resume ? ["--resume"] : [])], { timeout: 1_800_000 });
    for (const l of (r.out + "\n" + r.err).split("\n").filter(Boolean)) d.out(`  ${l}`);
    const v = rollbackVerdict(r);
    j.rollback_loop_done = v.loopDone;
    results.push({ ok: v.ok, detail: v.ok ? "rollback.ts: every step held; pending: none" : `rollback.ts exit ${r.code}: ${v.summary ?? oneLine(lastLine(r.out) || lastLine(r.err))}` });
  } else {
    if (started("C3")) results.push(undoC3(d));
    if (started("C2")) results.push(undoC2(d));
    if (!results.length) results.push({ ok: true, detail: "nothing to undo: only the backup was made, and it is kept" });
  }
  for (const r of results) d.out(`${r.ok ? "ok  " : "FAIL"} ${r.detail}`);
  const ok = results.every((r) => r.ok);
  j.undo = [...(j.undo ?? []), ...results.map((r) => `${d.now().toISOString()} ${r.ok ? "ok" : "FAIL"} ${r.detail}`)];
  j.outcome = ok ? "rolled back" : "rollback incomplete";
  j.finished_at = d.now().toISOString();
  writeJournal(d.windowState, j);
  const state = machineState(d);
  d.out("state now:");
  for (const l of state) d.out(`  ${l}`);
  d.out(ok
    ? `rolled back: the cutover stopped at ${j.failed_step ?? "?"} and today's arrangement is restored (backup kept)`
    : `ROLLBACK INCOMPLETE: the machines are as listed above. Run \`bun memory/cutover.ts --recover\` (it resumes the rollback) before anything else; the journal is ${journalPath(d.windowState)}`);
  return { cutOver: false, rolledBack: ok, journal: j, state };
}

/** C1 to C7, each journaled before it starts; the first failure undoes what was taken. Reached only after C0 held. */
export function runCutover(d: Deps, steps: Step[] = STEPS): CutoverResult {
  const c: Ctx = { startedAt: d.now() };
  const j: Journal = { started_at: c.startedAt.toISOString(), steps: {} };
  writeJournal(d.windowState, j);
  for (const s of steps) {
    j.steps[s.id] = "started";
    writeJournal(d.windowState, j);
    let r: StepOut;
    try { r = s.run(d, c); } catch (e) { r = { ok: false, detail: `threw: ${oneLine((e as Error).message)}` }; }
    d.out(`${r.ok ? "ok  " : "FAIL"} ${s.id}: ${r.detail}`);
    if (!r.ok) {
      j.steps[s.id] = "failed"; j.failed_step = s.id; j.detail = r.detail;
      writeJournal(d.windowState, j);
      return undo(d, j);
    }
    j.steps[s.id] = "done";
    writeJournal(d.windowState, j);
  }
  j.outcome = "cut over";
  j.finished_at = d.now().toISOString();
  writeJournal(d.windowState, j);
  const state = machineState(d);
  d.out("state now:");
  for (const l of state) d.out(`  ${l}`);
  return { cutOver: true, rolledBack: false, journal: j, state };
}

// ── Go / no-go ──────────────────────────────────────────────────────────────

export function checks(o: { skipTests?: boolean; now?: Date } = {}): Gate[] {
  const now = o.now ?? new Date();
  const g: Gate[] = [];
  const add = (id: string, ok: boolean, evidence: string) => g.push({ id, ok, evidence: evidence.replace(/\s+/g, " ").slice(0, 400) });
  const isa = existsSync(ISA) ? readFileSync(ISA, "utf8") : "";

  const j0 = journalGate(WINDOW_STATE);
  add(j0.id, j0.ok, j0.evidence);

  const b = run(bun, [join(HERE, "backup.ts"), "verify"], { timeout: 300_000 });
  add("G1", b.ok, `backup.ts verify exit ${b.code}: ${b.out.split("\n").filter((l) => !l.startsWith("ok")).join("; ") || "every line ok"}`);

  const rh = rehearsalEvidence(REHEARSAL_LOGS);
  const dry = run(bun, [join(HERE, "rollback.ts"), "--dry-run"], { timeout: 300_000 });
  add("G2", !!(rh.hubUp && rh.hubDown && rh.resume) && dry.ok, `hub up ${rh.hubUp ?? "missing"}; hub down ${rh.hubDown ?? "missing"}; resume ${rh.resume ?? "missing"}; real dry run exit ${dry.code}`);

  if (o.skipTests) add("G3", false, "not run (--skip-tests)");
  else { const t = run(bun, ["test"], { cwd: HUB_DIR, timeout: 1_800_000 }); const lines = (t.err + "\n" + t.out).split("\n"); add("G3", t.ok, `bun test exit ${t.code}: ${lines.filter((l) => /^\s*\d+ (pass|fail)$/.test(l)).join(", ")}${t.ok ? "" : `; failed: ${lines.filter((l) => l.startsWith("(fail)")).join("; ")}`}`); }

  const ks = sshHub("~/.bun/bin/bun ~/hub/memory/keeper.ts status --json");
  let k: any = null; try { k = JSON.parse(lastLine(ks.out)); } catch { /* no status */ }
  const cmp = Array.isArray(k?.comparisons) ? k.comparisons.slice(-3) : [];
  add("G4", !!k && k.mode === "shadow" && (k.batches_applied ?? 0) >= 6 && cmp.length === 3 && cmp.every((c: any) => c.equal) && (k.errors ?? 1) === 0,
    k ? `mode ${k.mode}; batches applied ${k.batches_applied}; last comparisons ${JSON.stringify(cmp.map((c: any) => c.equal))}; errors ${k.errors}` : `no keeper status: ${ks.err.slice(0, 120)}`);

  const l237 = run(bun, [join(HUB_DIR, "test", "live.ts"), "ISC-237"], { cwd: HUB_DIR });
  add("G5", l237.ok, lastLine(l237.out) || l237.err.slice(0, 160));

  const g6 = sshHub("git -C ~/lifeos-memory -c core.hooksPath=/dev/null push --dry-run gh-lifeos-memory-rw:example-owner/lifeos-memory.git HEAD:refs/heads/hub-write-probe");
  add("G6", g6.ok, g6.ok ? "the hub's write key can push (dry run)" : `refused: ${lastLine(g6.err).slice(0, 160)}`);

  const g7url = sshHub(HUB_PUSH_URL), g7slug = g7url.ok ? slugFromUrl(g7url.out) : null;
  if (!g7slug) add("G7", false, `the hub record's push URL names no GitHub repo (${oneLine(g7url.out || g7url.err) || "no answer"})`);
  else {
    const anon = run("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "-m", "10", `https://api.github.com/repos/${g7slug}`]);
    const v = privacyVerdict(anon.out, run("gh", ["api", `repos/${g7slug}`, "--jq", ".private"]));
    add("G7", v.answer === "private", `${g7slug}: ${v.evidence}`);
  }

  const l24 = run(bun, [join(HUB_DIR, "test", "live.ts"), "ISC-24"], { cwd: HUB_DIR });
  const reboot = sshHub("test -e /var/run/reboot-required && echo pending || echo none").out;
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  const nearMidnight = mins < 30 || mins >= 23 * 60 + 30;
  add("G8", l24.ok && reboot === "none" && !nearMidnight, `${lastLine(l24.out)}; reboot ${reboot}; UTC ${now.toISOString().slice(11, 16)}${nearMidnight ? " (within 30 min of 00:00)" : ""}`);

  const t0 = Date.now();
  const w = run(bun, [join(HERE, "window.ts"), "tick", "--dry", "--timing"], { timeout: 300_000 });
  const secs = (Date.now() - t0) / 1000;
  add("G9", w.ok && secs < 60, `dry tick ${secs.toFixed(1)} s: ${(() => { try { return JSON.parse(lastLine(w.out)).result; } catch { return w.err.slice(0, 120); } })()}`);

  const gitDir = run("git", ["rev-parse", "--absolute-git-dir"], { cwd: USER_DIR }).out;
  const lock = existsSync(join(gitDir, "index.lock"));
  const ub = run("launchctl", ["print", `gui/${process.getuid?.()}/${BACKUP_LABEL}`]).out;
  const running = /state = running/.test(ub);
  add("G10", !lock && !running, `index.lock ${lock ? "present" : "absent"}; userbackup ${running ? "running" : "not running"}`);

  const r = rulings(isa);
  const missing = GATED_DECISIONS.filter((d) => !r.has(d));
  add("G11", missing.length === 0, missing.length ? `no ruling recorded for decision ${missing.join(", ")}` : "every gated decision has a ruling row");

  const floor = floorGib(isa);
  const free = Number(lastLine(run("df", ["-k", HOME]).out).split(/\s+/)[3]) / 1024 / 1024;
  add("G12", floor !== null && free >= floor, `free ${free.toFixed(1)} GiB; floor ${floor === null ? "not set (decision 13 has no ruling)" : `${floor} GiB`}`);

  const recent = run("git", ["log", "--since=1 hour ago", "--format=%an|%s"], { cwd: USER_DIR }).out.split("\n").filter(Boolean);
  const convention = existsSync(OPS_PREFS) && readFileSync(OPS_PREFS, "utf8").includes(REPO_CONVENTION);
  add("G13", recent.length === 0 && convention, `${recent.length} commit(s) in the last hour${recent.length ? ` (${recent.slice(0, 3).join("; ")})` : ""}; Repo conventions line ${convention ? "present" : "absent"}`);

  const g14 = writeKeyCheck({ windowState: WINDOW_STATE, exec, ssh: sshHub });
  add("G14", g14.ok, g14.detail);

  let specs: string[] = []; try { specs = guardPathspecs(GUARD); } catch { specs = []; }
  add("G15", specs.length === 7, `the guard parses to ${specs.length} pathspecs`);

  const list = run(bun, [join(HUB_DIR, "test", "live.ts"), "--list"], { cwd: HUB_DIR });
  const ready = c6Ready(list.out);
  const jobsCheck = existsSync(join(HUB_DIR, "test", "no-double-jobs.ts"));
  add("G16", ready.ok && jobsCheck, `${ready.evidence}; test/no-double-jobs.ts ${jobsCheck ? "present" : "missing"}`);
  return g;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.some((a) => !["--check", "--skip-tests", "--recover"].includes(a))) { console.error("usage: cutover.ts [--check] [--skip-tests] | --recover"); process.exit(2); }
  if (args.includes("--recover")) {
    const d = realDeps();
    const j = readJournal(d.windowState);
    if (!j || j.outcome === "cut over" || j.outcome === "rolled back") { console.log(`nothing to recover: ${j ? `the journal says "${j.outcome}"` : "no cutover journal"}`); process.exit(0); }
    process.exit(undo(d, j).rolledBack ? 0 : 1);
  }
  const g = checks({ skipTests: args.includes("--skip-tests") });
  for (const x of g) console.log(`${x.ok ? "go   " : "NO-GO"} ${x.id}  ${x.evidence}`);
  const no = g.filter((x) => !x.ok).map((x) => x.id);
  console.log(no.length ? `no-go: ${no.join(", ")}. Nothing was changed.` : "every go/no-go line holds");
  if (args.includes("--check") || no.length) process.exit(no.length ? 1 : 0);
  if (args.includes("--skip-tests")) { console.error("a cutover never runs with --skip-tests"); process.exit(1); }
  process.exit(runCutover(realDeps()).cutOver ? 0 : 1);
}
