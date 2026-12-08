#!/usr/bin/env bun
/**
 * rehearsal.ts: the design's dry run (HUB/memory/DESIGN.md section 7) on the real Mac and the real hub, under
 * scratch names only. Nothing here reads or writes the real record (~/lifeos-memory), the real run copy, the real
 * prompt, the real window state or the real backup job.
 *
 * Scratch names
 *   hub  ~/m2-rehearsal/github.git   a bare repo standing in for GitHub (the GitHub scratch repo of decision 14
 *                                    needs Max; this one never leaves the hub and the tailnet)
 *        ~/m2-rehearsal/record       the rehearsal record (the keeper's clone)
 *        ~/m2-rehearsal/mirror       the rehearsal run copy
 *        ~/m2-rehearsal/state        mode file, memory lock, keeper state
 *        hub-pull-rehearsal          stand-in for today's hub-pull (M1)
 *        hub-keeper-rehearsal        the keeper on the rehearsal names
 *   mac  ~/LifeOS-Backups/m2-rehearsal/user          the rehearsal Mac tree (a clone; objects borrowed from the real repo)
 *        ~/LifeOS-Backups/m2-rehearsal/window-state  window state
 *        com.lifeos.m2rehearsal.backup               stand-in for today's com.lifeos.userbackup (M1)
 *        com.lifeos.m2rehearsal.window               the window on the rehearsal names
 *
 * The bare repo is seeded from the hub's own clone of GitHub's main, so nothing new reaches the hub.
 *
 * Usage: bun memory/rehearsal.ts setup | cutover | checks | verify-m1 | m1-backup | teardown | status
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { FETCH_CHECKS_SH } from "./git";
import { REHEARSAL_KEEPER_ENV, rehearsalPullUnit, sshOpts } from "./rollback";
import { ownerOf } from "./owners";

const HOME = homedir();
export const ROOT = join(HOME, "LifeOS-Backups", "m2-rehearsal");
const USER = join(ROOT, "user"), WSTATE = join(ROOT, "window-state");
const HERE = dirname(import.meta.path);
const WINDOW = join(HERE, "window.ts");
const REAL_USER = resolve(HERE, "..", "..");
const BACKUP_LABEL = "com.lifeos.m2rehearsal.backup", WINDOW_LABEL = "com.lifeos.m2rehearsal.window";
const HUB = process.env.HUB_SSH ?? "hub";
export const REMOTE = "hub:m2-rehearsal/github.git";
export const CLOSED_REMOTE = "ssh://hub:1/~/m2-rehearsal/github.git";

/** The window's environment for the rehearsal names: no Vigil (nothing may text Max), no GitHub hooks or checks. */
export const WINDOW_ENV: Record<string, string> = {
  MEMORY_WINDOW_REPO: USER, MEMORY_WINDOW_STATE: WSTATE, MEMORY_WINDOW_REMOTE: REMOTE, MEMORY_WINDOW_LOG: join(ROOT, "window.jsonl"),
  MEMORY_WINDOW_HOOKS: "none", MEMORY_WINDOW_PRIVATE_REPO: "none", MEMORY_WINDOW_VIGIL: "off", MEMORY_WINDOW_LABEL: WINDOW_LABEL,
  MEMORY_WINDOW_SSH: "ssh -o BatchMode=yes -o ConnectTimeout=10", MEMORY_WINDOW_FLOOR_GIB: "5",
};

const pullTimer = ["[Unit]", "Description=LifeOS hub rehearsal: stand-in pull every ten minutes", "", "[Timer]", "OnUnitActiveSec=10min", "OnBootSec=5min", "", "[Install]", "WantedBy=timers.target", ""].join("\n");
const keeperService = ["[Unit]", "Description=LifeOS hub rehearsal: memory keeper tick on the rehearsal names", "", "[Service]", "Type=oneshot",
  "Environment=PATH=%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin",
  ...REHEARSAL_KEEPER_ENV.split(" ").map((kv) => `Environment=${kv.replace("$HOME", "%h")}`),
  "Environment=HUB_MEMORY_LOCK_HELD=1", "Nice=10", "CPUQuota=50%", "MemoryMax=1G",
  "ExecStart=/usr/bin/flock -w 600 %h/m2-rehearsal/state/memory.lock %h/.bun/bin/bun %h/hub/memory/keeper.ts tick", ""].join("\n");
const keeperTimer = ["[Unit]", "Description=LifeOS hub rehearsal: keeper every two minutes", "", "[Timer]", "OnUnitActiveSec=120s", "OnBootSec=2min", "AccuracySec=10s", "", "[Install]", "WantedBy=timers.target", ""].join("\n");
const unitFiles = (u: Record<string, string>) => Object.entries(u).map(([f, t]) => `cat > ~/.config/systemd/user/${f} <<'UNIT'\n${t}UNIT`).join("\n");

type Run = { ok: boolean; out: string; err: string; code: number };
const run = (cmd: string, args: string[], o: { input?: string; env?: Record<string, string>; cwd?: string; timeout?: number } = {}): Run => {
  const r = spawnSync(cmd, args, { encoding: "utf8", input: o.input, cwd: o.cwd, env: { ...process.env, ...(o.env ?? {}) }, timeout: o.timeout ?? 600_000 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), code: r.status ?? -1 };
};
export const ssh = (script: string) => run("ssh", [...sshOpts(), HUB, "bash", "-s"], { input: script });
const g = (args: string[], cwd = USER) => run("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd });
const uid = () => run("id", ["-u"]).out;
const LOG = join(ROOT, "rehearsal.log");
const log = (line: string) => { mkdirSync(ROOT, { recursive: true, mode: 0o700 }); appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); console.log(line); };
const windowRun = (args: string[], env: Record<string, string> = {}) => run(process.execPath, [WINDOW, ...args], { env: { ...WINDOW_ENV, ...env } });
const keeperRun = (cmd: string) => ssh(`env ${REHEARSAL_KEEPER_ENV} ~/.bun/bin/bun ~/hub/memory/keeper.ts ${cmd}`);

function backupPlist(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${BACKUP_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${process.execPath}</string><string>${resolve(import.meta.path)}</string><string>m1-backup</string></array>
  <key>StartInterval</key><integer>3600</integer>
  <key>RunAtLoad</key><false/>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin</string><key>HOME</key><string>${HOME}</string></dict>
  <key>StandardOutPath</key><string>${join(ROOT, "backup.out.log")}</string>
  <key>StandardErrorPath</key><string>${join(ROOT, "backup.err.log")}</string>
</dict>
</plist>
`;
}
const plistPath = (label: string) => join(HOME, "Library", "LaunchAgents", `${label}.plist`);
const loaded = (label: string) => run("launchctl", ["print", `gui/${uid()}/${label}`]).ok;

/** Today's arrangement on the rehearsal names: the Mac commits and pushes main, the hub pulls it. */
function setup(): boolean {
  log("setup: hub");
  const hub = ssh(`set -euo pipefail
mkdir -p ~/m2-rehearsal/state ~/m2-rehearsal/mirror ~/.config/systemd/user
[ -d ~/m2-rehearsal/github.git ] || git -c core.hooksPath=/dev/null clone -q --bare --single-branch --branch main ~/lifeos-memory ~/m2-rehearsal/github.git
[ -d ~/m2-rehearsal/record/.git ] || git -c core.hooksPath=/dev/null clone -q ~/m2-rehearsal/github.git ~/m2-rehearsal/record
cd ~/m2-rehearsal/record
git config core.symlinks false; git config core.hooksPath /dev/null
git config user.name "LifeOS Hub Keeper (rehearsal)"; git config user.email keeper@hub.invalid
echo m1 > ~/m2-rehearsal/state/memory-mode
${unitFiles({ "hub-pull-rehearsal.service": rehearsalPullUnit(), "hub-pull-rehearsal.timer": pullTimer, "hub-keeper-rehearsal.service": keeperService, "hub-keeper-rehearsal.timer": keeperTimer })}
systemctl --user daemon-reload
systemctl --user start hub-pull-rehearsal.service
systemctl --user enable --now hub-pull-rehearsal.timer
echo "bare main $(git -C ~/m2-rehearsal/github.git rev-parse main)"
echo "record $(git rev-parse HEAD)"
diff -rq --exclude=.git ~/m2-rehearsal/record/ ~/m2-rehearsal/mirror/ >/dev/null && echo "mirror equals the record"`);
  log(hub.out + (hub.ok ? "" : `\nhub setup failed: ${hub.err}`));
  if (!hub.ok) return false;
  log("setup: mac");
  mkdirSync(WSTATE, { recursive: true, mode: 0o700 });
  if (!existsSync(join(USER, ".git"))) {
    const c = run("git", ["-c", "core.hooksPath=/dev/null", "clone", "-q", "--reference", REAL_USER, REMOTE, USER], { env: { GIT_SSH_COMMAND: WINDOW_ENV.MEMORY_WINDOW_SSH } });
    if (!c.ok) { log(`clone failed: ${c.err}`); return false; }
  }
  g(["config", "user.name", "rehearsal session"]); g(["config", "user.email", "rehearsal@mac.invalid"]); g(["config", "core.sshCommand", WINDOW_ENV.MEMORY_WINDOW_SSH]);
  writeFileSync(join(WSTATE, "mode"), "m1\n");
  writeFileSync(plistPath(BACKUP_LABEL), backupPlist(), { mode: 0o644 });
  run("launchctl", ["enable", `gui/${uid()}/${BACKUP_LABEL}`]);
  if (!loaded(BACKUP_LABEL)) run("launchctl", ["bootstrap", `gui/${uid()}`, plistPath(BACKUP_LABEL)]);
  log(`mac: clone at ${g(["rev-parse", "HEAD"]).out.slice(0, 12)}; stand-in backup loaded ${loaded(BACKUP_LABEL)}`);
  return loaded(BACKUP_LABEL);
}

/** The stand-in for com.lifeos.userbackup: commit everything and push main (what today's job does). */
function m1Backup(): boolean {
  g(["add", "-A"]);
  const dirty = !g(["diff", "--cached", "--quiet"]).ok;
  if (dirty) g(["commit", "-q", "-m", `rehearsal backup ${new Date().toISOString()}`]);
  const p = g(["push", "-q", "origin", "HEAD:refs/heads/main"]);
  console.log(`m1-backup: committed ${dirty}; push ${p.ok ? "ok" : p.err}`);
  return p.ok;
}

/** Cutover steps C3 to C6 on the rehearsal names (C1 backup and C2 checks are the real-profile gates). */
function cutover(): boolean {
  log("cutover C3: stop the Mac's stand-in backup job (plist kept)");
  run("launchctl", ["disable", `gui/${uid()}/${BACKUP_LABEL}`]);
  run("launchctl", ["bootout", `gui/${uid()}/${BACKUP_LABEL}`]);
  log(`  backup loaded ${loaded(BACKUP_LABEL)}; plist kept ${existsSync(plistPath(BACKUP_LABEL))}`);
  log("cutover C4: the hub stops its pull, takes the record to the bare repo's main, writes mode m2, starts the keeper");
  const h = ssh(`set -euo pipefail
systemctl --user disable --now hub-pull-rehearsal.timer
for i in $(seq 1 120); do systemctl --user is-active -q hub-pull-rehearsal.service || break; sleep 1; done
cd ~/m2-rehearsal/record
git -c core.hooksPath=/dev/null ${FETCH_CHECKS_SH} fetch -q origin
git -c core.hooksPath=/dev/null merge -q --ff-only origin/main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ]
echo m2 > ~/m2-rehearsal/state/memory-mode
systemctl --user enable --now hub-keeper-rehearsal.timer
echo "record $(git rev-parse HEAD); mode $(cat ~/m2-rehearsal/state/memory-mode); keeper timer $(systemctl --user is-active hub-keeper-rehearsal.timer)"`);
  log(`  ${h.out}${h.ok ? "" : ` FAILED ${h.err}`}`);
  if (!h.ok) return false;
  log("cutover C5: the window on the Mac in m2");
  const i = windowRun(["install", "--mode", "m2"]);
  log(`  ${i.out || i.err}`);
  return i.ok && loaded(WINDOW_LABEL);
}

const jsonTick = (r: Run) => { try { return JSON.parse(r.out.split("\n").at(-1) ?? "{}"); } catch { return { result: r.out || r.err }; } };
const hubShow = (path: string, ref = "main") => ssh(`git -C ~/m2-rehearsal/github.git show ${ref}:${path} 2>/dev/null; echo "--record--"; cat ~/m2-rehearsal/record/${path} 2>/dev/null`).out.split("--record--").map((s) => s.trim());

/** The go/no-go writes on the rehearsal names. Returns the checks with evidence. */
function checks(): Array<{ id: string; ok: boolean; evidence: string }> {
  const out: Array<{ id: string; ok: boolean; evidence: string }> = [];
  const start = ssh("git -C ~/m2-rehearsal/github.git rev-parse main").out;
  const tickMac = (env: Record<string, string> = {}) => jsonTick(windowRun(["tick"], env));
  const tickHub = () => keeperRun("tick");

  // 1. A write made on the Mac appears on the hub and in the stand-in GitHub.
  const nonce = windowRun(["probe"]).out.trim();
  const t1 = tickMac();
  const k1 = tickHub();
  const [inBare, inRecord] = hubShow("MEMORY/SYNC/mac-probe.json");
  const mirror1 = ssh("cat ~/m2-rehearsal/mirror/MEMORY/SYNC/mac-probe.json 2>/dev/null").out;
  out.push({ id: "mac-write", ok: !!nonce && inBare.includes(nonce) && inRecord.includes(nonce) && mirror1.includes(nonce),
    evidence: `nonce ${nonce}; window: ${t1.result}; keeper: ${k1.out || k1.err}; in bare main ${inBare.includes(nonce)}, in record ${inRecord.includes(nonce)}, in run copy ${mirror1.includes(nonce)}` });

  // 2. A write made on the hub appears on the Mac.
  const hp = keeperRun("probe");
  const hubNonce = (hp.out.match(/[0-9a-f-]{16,}/) ?? [hp.out])[0];
  const k2 = tickHub();
  const t2 = tickMac();
  const onMac = existsSync(join(USER, "MEMORY/HUB/probe.json")) ? readFileSync(join(USER, "MEMORY/HUB/probe.json"), "utf8") : "";
  out.push({ id: "hub-write", ok: !!hubNonce && onMac.includes(hubNonce), evidence: `hub probe ${hp.out}; keeper: ${k2.out}; window: ${t2.result}, hub files written ${t2.hub?.written}; on the Mac ${onMac.includes(hubNonce)}` });

  // 3. Writes made while the hub is unreachable (the sender pointed at a closed port) queue and arrive in order.
  const q = "MEMORY/SYNC/rehearsal-queue.jsonl";
  const qf = join(USER, q);
  mkdirSync(dirname(qf), { recursive: true });
  const lines: string[] = existsSync(qf) ? readFileSync(qf, "utf8").split("\n").filter(Boolean) : [];
  const fails: string[] = [];
  for (let i = 0; i < 3; i++) {
    lines.push(JSON.stringify({ n: lines.length, at: new Date().toISOString() }));
    writeFileSync(qf, lines.join("\n") + "\n");
    fails.push(String(tickMac({ MEMORY_WINDOW_REMOTE: CLOSED_REMOTE }).result).slice(0, 80));
  }
  const notYet = !(hubShow(q)[0] ?? "").includes(lines.at(-1)!);
  const t3 = tickMac();
  const k3 = tickHub();
  const [qBare, qRecord] = hubShow(q);
  const want = lines.join("\n");
  out.push({ id: "offline-queue", ok: fails.every((f) => f.startsWith("failed")) && notYet && qBare === want && qRecord === want,
    evidence: `three ticks at the closed port: ${fails.join(" / ")}; absent on the hub meanwhile ${notYet}; then window: ${t3.result}; keeper: ${k3.out}; bare and record equal the Mac's ${lines.length} lines in order: ${qBare === want && qRecord === want}` });

  // 4. No file of record was written by both machines: Mac batches touch only Mac-owned paths, the hub only its own.
  const d = ssh(`cd ~/m2-rehearsal/github.git
for c in $(git rev-list --first-parent ${start}..main); do
  b=$(git log -1 --format=%B $c | sed -n 's/^Applied-Mac-Commit: //p')
  if [ -n "$b" ]; then git diff --name-only $b^ $b | sed "s|^|mac |"; fi
  git diff --name-only $c^ $c | sed "s|^|rec |"
done`);
  const mac = new Set<string>(), rec = new Set<string>();
  for (const l of d.out.split("\n").filter(Boolean)) (l.startsWith("mac ") ? mac : rec).add(l.slice(4));
  const hubOwned = (p: string) => ownerOf(p) === "hub";
  const macOnHub = [...mac].filter(hubOwned);
  const hubOnMac = [...rec].filter((p) => !mac.has(p) && !hubOwned(p));
  out.push({ id: "disjoint-writers", ok: d.ok && macOnHub.length === 0 && hubOnMac.length === 0 && mac.size > 0,
    evidence: `${start.slice(0, 12)}..main: Mac batches wrote ${[...mac].join(", ")}; hub alone wrote ${[...rec].filter((p) => !mac.has(p)).join(", ")}; Mac-written hub-owned paths: ${macOnHub.length}; hub-written Mac-owned paths: ${hubOnMac.length}` });

  // 5. The door still answers.
  const door = ssh("systemctl --user show -p MainPID --value hub-door; IP=$(tailscale ip -4); curl -s -m 5 -H \"Host: $IP:8787\" http://$IP:8787/health");
  out.push({ id: "door", ok: /"status":"ok"/.test(door.out), evidence: door.out.replace(/\n/g, " ") });
  for (const c of out) log(`${c.ok ? "PASS" : "FAIL"} ${c.id}: ${c.evidence}`);
  return out;
}

/** Today's arrangement works again: a Mac change rides the stand-in backup to the bare repo and the hub pulls it. */
function verifyM1(): boolean {
  const marker = `m1 check ${new Date().toISOString()}`;
  const f = join(USER, "MEMORY/SYNC/rehearsal-m1.txt");
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, marker + "\n");
  const k = run("launchctl", ["kickstart", "-k", `gui/${uid()}/${BACKUP_LABEL}`]);
  let inBare = false;
  for (let i = 0; i < 60 && !inBare; i++) { Bun.sleepSync(2000); inBare = (hubShow("MEMORY/SYNC/rehearsal-m1.txt")[0] ?? "").includes(marker); }
  const h = ssh("systemctl --user start hub-pull-rehearsal.service; cat ~/m2-rehearsal/record/MEMORY/SYNC/rehearsal-m1.txt; echo; cat ~/m2-rehearsal/mirror/MEMORY/SYNC/rehearsal-m1.txt; echo; echo \"mode $(cat ~/m2-rehearsal/state/memory-mode); keeper $(systemctl --user is-enabled hub-keeper-rehearsal.timer 2>/dev/null || echo absent); pull timer $(systemctl --user is-active hub-pull-rehearsal.timer)\"");
  const ok = k.ok && inBare && h.out.split(marker).length === 3 && /mode m1/.test(h.out) && !loaded(WINDOW_LABEL) && loaded(BACKUP_LABEL);
  log(`${ok ? "PASS" : "FAIL"} m1-restored: stand-in backup kickstarted ${k.ok}; Mac change in the bare repo ${inBare}; hub: ${h.out.replace(/\n/g, " | ")}; window loaded ${loaded(WINDOW_LABEL)}; backup loaded ${loaded(BACKUP_LABEL)}`);
  return ok;
}

/** Stop every rehearsal job on both machines. The scratch folders stay as evidence. */
function teardown(): boolean {
  for (const l of [WINDOW_LABEL, BACKUP_LABEL]) { run("launchctl", ["disable", `gui/${uid()}/${l}`]); run("launchctl", ["bootout", `gui/${uid()}/${l}`]); }
  const h = ssh("systemctl --user disable --now hub-keeper-rehearsal.timer hub-pull-rehearsal.timer 2>/dev/null; echo m1 > ~/m2-rehearsal/state/memory-mode; systemctl --user is-active hub-keeper-rehearsal.timer hub-pull-rehearsal.timer || true");
  log(`teardown: window loaded ${loaded(WINDOW_LABEL)}, backup loaded ${loaded(BACKUP_LABEL)}; hub timers ${h.out.replace(/\n/g, " ")}`);
  return !loaded(WINDOW_LABEL) && !loaded(BACKUP_LABEL);
}

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "setup") process.exit(setup() ? 0 : 1);
  else if (cmd === "m1-backup") process.exit(m1Backup() ? 0 : 1);
  else if (cmd === "cutover") process.exit(cutover() ? 0 : 1);
  else if (cmd === "checks") { const r = checks(); writeFileSync(join(ROOT, `checks-${Date.now()}.json`), JSON.stringify(r, null, 2)); process.exit(r.every((c) => c.ok) ? 0 : 1); }
  else if (cmd === "verify-m1") process.exit(verifyM1() ? 0 : 1);
  else if (cmd === "teardown") process.exit(teardown() ? 0 : 1);
  else if (cmd === "status") { console.log(`window ${loaded(WINDOW_LABEL)} backup ${loaded(BACKUP_LABEL)}`); console.log(ssh("cat ~/m2-rehearsal/state/memory-mode; systemctl --user is-active hub-keeper-rehearsal.timer hub-pull-rehearsal.timer").out); }
  else { console.error("usage: rehearsal.ts setup | cutover | checks | verify-m1 | m1-backup | teardown | status"); process.exit(2); }
}
