#!/usr/bin/env bun
/**
 * deploy.ts: put the door on the hub and prove it came up.
 *
 *   bun deploy/deploy.ts            copy door/, write the units and env, wait until no run is in progress, restart, wait for health
 *   bun deploy/deploy.ts --force    the same, without waiting for a run in progress to finish
 *   bun deploy/deploy.ts --status   show the unit state and health, change nothing
 *
 *   HUB_APPROVALS=off|test|all      where approval cards are on (default all)
 *   HUB_SENTINEL_UI=off|test|all    where Sentinel's own cards, focus and questions, are on (default off; the real
 *                                   door, "all", only on Max's word: native SECURITY.md S30)
 *
 * Slice 1 copies the door by rsync over the tailnet. The hub pulling the USER repo arrives with F1.
 * Nothing here is a secret: the env file holds names and addresses the hub reads from Tailscale itself.
 * The key file is never an environment file; the door reads the names it uses from it (door/keys.ts).
 * EXIT: 0 door healthy · 1 a step failed
 */
import { spawnSync } from "node:child_process";
import { FETCH_CHECKS_SH } from "../memory/git";
import { dirname, join } from "node:path";

export type Approvals = "off" | "test" | "all";
/**
 * Where Sentinel's own cards, focus and questions (native PLAN A10, A11), are on: "off", "test" (the test door
 * only) or "all". Off unless named; turning them on for the real door is Max's call (native SECURITY.md S30).
 */
export type SentinelUiSetting = "off" | "test" | "all";
export const SENTINEL_UI_SETTINGS: readonly SentinelUiSetting[] = ["off", "test", "all"];
export interface DeployOptions { port: string; testPort: string; tlsPort: string; approvals: Approvals; sentinelUi?: SentinelUiSetting; commit: string; force: boolean; waitS: number }

/** A port value is digits only and in range, because it is written into a shell script and unit files. */
export function validPort(v: string): boolean {
  return /^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= 65535;
}

/** The commit id is written into the env file; anything that is not a short hex id is written as "unknown". */
export const safeCommit = (c: string) => (/^[0-9a-f]{4,40}$/.test(c) ? c : "unknown");

/** The approval window, in seconds. The door scales its run and tool timeouts from it. */
export const APPROVE_WINDOW_S = 600;

/**
 * The pull unit: both memory copies, then the hub's settings file from the system copy's deny rules, then
 * the prompt. git runs with hooks and fsmonitor off, so nothing in a pulled repo can run code on the hub.
 */
/** The account Sentinel's runs execute as, and the folders it may read (ISC-111). Fixed names: they are written into unit files. */
export const RUN_USER = "sentinel";
export const RUN_HOME = `/home/${RUN_USER}`;
export const RUN_BIN = "/opt/hub-run/bin";
export const RUN_DIR = "/srv/hub-run";
export const MEMORY_DIR = "/srv/hub-memory";
/**
 * The memory lock (memory milestone 2, HUB/memory/DESIGN.md 3.5): the keeper, the pull unit and every copy of
 * the memory repo into the run copy take it, so a run copy is never made from a half-applied batch.
 */
export const MEMORY_LOCK = "%h/hub-state/memory.lock";
/** A copy of a memory repo the run account can read: no .git folder, no hidden file or folder, no link, nothing writable by it. Hidden names are left out because search programs the run may use without a card (grep -r, rg by type) read them. The memory repo's copy is made under the memory lock. */
const mirror = (repo: string) => `ExecStart=${repo === "lifeos-memory" ? `/usr/bin/flock -w 600 ${MEMORY_LOCK} ` : ""}/usr/bin/rsync -a --delete --delete-excluded --no-links --exclude=.git --exclude=.* --chmod=D750,F640 %h/${repo}/ ${MEMORY_DIR}/${repo}/`;

/**
 * Who writes the memory copy: "m1", the Mac pushes and this unit pulls it; "m2", the hub keeper commits it
 * (HUB/memory/keeper.ts), so this unit neither pulls nor mirrors it and asks the keeper for the prompt instead.
 * The install script reads ~/hub-state/memory-mode on the hub, so a later deploy cannot put back the M1 pull of
 * a repo the keeper writes.
 */
export type MemoryMode = "m1" | "m2";

export function pullUnit(mode: MemoryMode = "m1"): string {
  // Every pull checks the objects it receives, as every other fetch of the record does (FETCH_CHECKS, review L4).
  const git = (repo: string) => `ExecStart=/usr/bin/git -c core.hooksPath=/dev/null -c core.fsmonitor=false ${FETCH_CHECKS_SH} -C %h/${repo} pull -q --ff-only`;
  const settings = `ExecStart=%h/.bun/bin/bun %h/hub/door/settings.ts %h/lifeos/settings.json ${RUN_DIR}/settings.json ${RUN_HOME}`;
  if (mode === "m2") return [
    "[Unit]",
    "Description=LifeOS hub: pull the system copy, rebuild the settings and the prompt (the keeper owns the memory copy)",
    "",
    "[Service]",
    "Type=oneshot",
    "Environment=PATH=%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin",
    git("lifeos"),
    mirror("lifeos"),
    settings,
    // The keeper rebuilds the prompt from the record's newest commit, under the memory lock.
    "ExecStart=%h/.bun/bin/bun %h/hub/memory/keeper.ts prompt",
    "",
  ].join("\n");
  return [
    "[Unit]",
    "Description=LifeOS hub: pull the memory and system copies, rebuild the settings and the prompt",
    "",
    "[Service]",
    "Type=oneshot",
    "Environment=PATH=%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin",
    git("lifeos-memory"),
    git("lifeos"),
    mirror("lifeos-memory"),
    mirror("lifeos"),
    settings,
    // Both are written with their final mode before they take their final name, so a run never meets one it cannot read.
    `ExecStart=%h/.bun/bin/bun %h/hub/door/build-prompt.ts %h/hub/prompt/hub-prompt.md %h/lifeos-memory ${RUN_DIR}/prompt.md 640 %h/lifeos/LIFEOS/LIFEOS_SYSTEM_PROMPT.md`,
    "",
  ].join("\n");
}

/** The door's unit. The env file is the only environment file: the key file is read by the door, filtered. */
export function doorUnit(envFile: string, description: string): string {
  return [
    "[Unit]",
    `Description=${description}`,
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    `EnvironmentFile=%h/hub-state/${envFile}`,
    "Environment=PATH=%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin",
    "ExecStart=%h/.bun/bin/bun %h/hub/door/door.ts",
    "Restart=always",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** Shell that waits until the door on a port has no run in progress, or fails the deploy. Skipped under --force. */
export function waitIdle(port: string, o: Pick<DeployOptions, "force" | "waitS">): string {
  if (o.force) return `echo "--force: not waiting for port ${port} to be idle"`;
  return `~/.bun/bin/bun ~/hub/door/idle.ts --url "http://$IP:${port}/health" --host "$IP:${port}" --timeout ${o.waitS} || { echo "the door on port ${port} is still running a turn after ${o.waitS} s; deploy again later, or with --force to cut it off" >&2; exit 1; }`;
}

/** Everything that runs on the hub. Every value put into it is validated first. */
export function installScript(o: DeployOptions): string {
  for (const p of [o.port, o.testPort, o.tlsPort]) if (!validPort(p)) throw new Error(`not a port: ${p}`);
  if (!Number.isInteger(o.waitS) || o.waitS < 0) throw new Error("the wait must be a whole number of seconds");
  const ui = o.sentinelUi ?? "off";
  if (!SENTINEL_UI_SETTINGS.includes(ui)) throw new Error("Sentinel's cards must be off, test or all");
  const { port: PORT, testPort: TEST_PORT, tlsPort: TLS_PORT } = o;
  return `
set -euo pipefail
mkdir -p ~/hub-state ~/hub-state-test ~/.config/systemd/user
chmod 700 ~/hub-state ~/hub-state-test
# The account Sentinel's runs execute as (ISC-111). It has no password, no shell, no sudo and no SSH key.
# What it may read lives outside every home folder; what it may write is its own home and nothing else.
id ${RUN_USER} >/dev/null 2>&1 || sudo -n useradd --create-home --shell /usr/sbin/nologin --user-group ${RUN_USER}
sudo -n mkdir -p ${RUN_BIN} ${RUN_DIR}/mcp ${RUN_DIR}-test/mcp ${MEMORY_DIR}
# Nothing is ever done as root to a path inside the run account's home: that account can put a link there,
# and root following it would hand over whatever the link points at. Its folders are made as that account.
sudo -n -u ${RUN_USER} mkdir -p ${RUN_HOME}/work ${RUN_HOME}/work-test
for d in ${RUN_HOME}/work ${RUN_HOME}/work-test; do sudo -n -u ${RUN_USER} test ! -L "$d" || { echo "$d is a link; refusing to deploy" >&2; exit 1; }; done
sudo -n -u ${RUN_USER} chmod 700 ${RUN_HOME}
# The door looks at the work folder to say whether a write would replace a file, so it may list it and no more.
sudo -n -u ${RUN_USER} setfacl -m u:$USER:rx ${RUN_HOME} ${RUN_HOME}/work ${RUN_HOME}/work-test
sudo -n install -o root -g root -m 755 ~/.bun/bin/bun ${RUN_BIN}/bun
CLAUDE_BIN=$(readlink -f ~/.local/bin/claude)
cmp -s "$CLAUDE_BIN" ${RUN_BIN}/claude || sudo -n install -o root -g root -m 755 "$CLAUDE_BIN" ${RUN_BIN}/claude
sudo -n install -o root -g root -m 644 ~/hub/door/approve-mcp.ts /opt/hub-run/approve-mcp.ts
sudo -n install -o root -g root -m 644 ~/hub/door/sentinel-mcp.ts /opt/hub-run/sentinel-mcp.ts
# An empty config bun is pointed at when it starts a tool server, so it never reads one from a run's folder.
sudo -n install -o root -g root -m 644 /dev/null /opt/hub-run/bunfig.toml
sudo -n chown -R $USER:$USER ${RUN_DIR} ${RUN_DIR}-test ${MEMORY_DIR}
chmod 750 ${RUN_DIR} ${RUN_DIR}/mcp ${RUN_DIR}-test ${RUN_DIR}-test/mcp ${MEMORY_DIR}
for d in ${RUN_DIR} ${RUN_DIR}-test ${MEMORY_DIR}; do setfacl -m u:${RUN_USER}:rx,d:u:${RUN_USER}:rx "$d"; done
# The approval and Sentinel sockets need write to connect; the run's own tool settings need read.
for d in ${RUN_DIR}/mcp ${RUN_DIR}-test/mcp; do setfacl -m u:${RUN_USER}:rx,d:u:${RUN_USER}:rw "$d"; done
# Without linger a user unit does not start at boot, and the door would need a login to come back.
[ "$(loginctl show-user "$USER" -p Linger --value)" = "yes" ] || sudo -n loginctl enable-linger "$USER"
IP=$(tailscale ip -4)
NAME=$(tailscale status --json | jq -r '.Self.DNSName' | sed 's/\\.$//')
LOGIN=$(tailscale whois --json "$IP" | jq -r '.UserProfile.LoginName')
[ -n "$LOGIN" ] && [ "$LOGIN" != "null" ] || { echo "could not read the tailnet owner login" >&2; exit 1; }
umask 077
cat > ~/hub-state/door.env <<ENV
HUB_BIND=$IP
HUB_PORT=${PORT}
HUB_STATE_DIR=$HOME/hub-state
HUB_WORK_DIR=${RUN_HOME}/work
HUB_RUN_USER=${RUN_USER}
HUB_RUN_HOME=${RUN_HOME}
HUB_RUN_BIN=${RUN_BIN}
HUB_RUN_DIR=${RUN_DIR}
HUB_RUN_UNIT=hub-run-main
HUB_PRINCIPAL_LOGIN=$LOGIN
HUB_ALLOWED_HOSTS=$NAME:${PORT},$IP:${PORT},$NAME:${TLS_PORT},$NAME
HUB_ALLOWED_ORIGINS=http://$NAME:${PORT},http://$IP:${PORT},https://$NAME:${TLS_PORT},https://$NAME
HUB_APP_DIR=$HOME/hub/app
HUB_PROMPT_FILE=${RUN_DIR}/prompt.md
HUB_READ_DIRS=${MEMORY_DIR}/lifeos-memory,${MEMORY_DIR}/lifeos
HUB_MEMORY_REPO=$HOME/lifeos-memory
HUB_PLAN_DIR=$HOME/lifeos-memory/HEALTH/TRAINING
HUB_TZ=America/New_York
HUB_TLS_CERT=$HOME/hub-state/tls/hub.crt
HUB_TLS_KEY=$HOME/hub-state/tls/hub.key
HUB_TLS_PORT=${TLS_PORT}
HUB_APPROVALS=${o.approvals === "all" ? "1" : "0"}
HUB_AUTO_APPROVE=on
HUB_AUTO_READ_DIRS=${MEMORY_DIR}
HUB_SENTINEL_UI=${ui === "all" ? "on" : "off"}
HUB_PASSKEY_RPID=$NAME
HUB_APPROVE_WINDOW_S=${APPROVE_WINDOW_S}
HUB_SETTINGS_FILE=${RUN_DIR}/settings.json
HUB_KEYS_FILE=$HOME/hub-state/keys.env
HUB_COMMIT=${safeCommit(o.commit)}
ENV
# The deny rules a headless run obeys: the system copy's own, plus the hub's (door/settings.ts). The pull
# timer rebuilds this after every pull, so an upstream rule reaches the hub without a deploy.
[ -f ~/lifeos/settings.json ] || { echo "the system copy is not on the hub at ~/lifeos" >&2; exit 1; }
~/.bun/bin/bun ~/hub/door/settings.ts ~/lifeos/settings.json ${RUN_DIR}/settings.json ${RUN_HOME} >/dev/null
# Sentinel's prompt is rebuilt from the memory copy now and after every pull.
[ -d ~/lifeos-memory/.git ] || { echo "the memory repo is not on the hub at ~/lifeos-memory" >&2; exit 1; }
# After memory milestone 2's cutover the hub keeper writes the memory copy: it alone mirrors it and builds the prompt.
MEMORY_MODE=$(cat ~/hub-state/memory-mode 2>/dev/null || echo m1)
if [ "$MEMORY_MODE" = m2 ]; then
  ~/.bun/bin/bun ~/hub/memory/keeper.ts prompt >/dev/null
else
  ~/.bun/bin/bun ~/hub/door/build-prompt.ts ~/hub/prompt/hub-prompt.md ~/lifeos-memory ${RUN_DIR}/prompt.md 640 ~/lifeos/LIFEOS/LIFEOS_SYSTEM_PROMPT.md >/dev/null
  # The run account reads copies of the memory repos, without their .git folders. The pull timer refreshes them.
  flock -w 600 ~/hub-state/memory.lock rsync -a --delete --delete-excluded --no-links --exclude=.git --exclude='.*' --chmod=D750,F640 ~/lifeos-memory/ ${MEMORY_DIR}/lifeos-memory/
fi
rsync -a --delete --delete-excluded --no-links --exclude=.git --exclude='.*' --chmod=D750,F640 ~/lifeos/ ${MEMORY_DIR}/lifeos/
# The tailnet certificate: fetched now, renewed daily. Deploy restarts the door below, so this fetch does not.
~/.bun/bin/bun ~/hub/door/renew-cert.ts ~/hub-state/tls --no-restart >/dev/null 2>&1 || { sudo -n tailscale set --operator="$USER"; ~/.bun/bin/bun ~/hub/door/renew-cert.ts ~/hub-state/tls --no-restart >/dev/null 2>&1 || echo "certificate not available; the door will serve plain HTTP only" >&2; }
cat > ~/.config/systemd/user/hub-cert.service <<CERT
[Unit]
Description=LifeOS hub: renew the tailnet certificate, restarting the door only while it is idle

[Service]
Type=oneshot
Environment=PATH=%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=%h/.bun/bin/bun %h/hub/door/renew-cert.ts %h/hub-state/tls --health http://$IP:${PORT}/health --host $IP:${PORT}
CERT
cat > ~/.config/systemd/user/hub-cert.timer <<CTIMER
[Unit]
Description=LifeOS hub: renew the certificate daily

[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
CTIMER
if [ "$MEMORY_MODE" = m2 ]; then
cat > ~/.config/systemd/user/hub-pull.service <<'PULL'
${pullUnit("m2")}PULL
else
cat > ~/.config/systemd/user/hub-pull.service <<'PULL'
${pullUnit("m1")}PULL
fi
cat > ~/.config/systemd/user/hub-pull.timer <<TIMER
[Unit]
Description=LifeOS hub: pull every ten minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=10min
AccuracySec=30s

[Install]
WantedBy=timers.target
TIMER
# A second door for tests, with its own thread and its own work folder, so a test never writes into the
# real conversation or the real door's files. It does not start at boot; tests start it.
# Sentinel's cards are on there only when deploy was told test or all.
sed -e "s/^HUB_PORT=.*/HUB_PORT=${TEST_PORT}/" -e "s#^HUB_STATE_DIR=.*#HUB_STATE_DIR=$HOME/hub-state-test#" -e "s#^HUB_WORK_DIR=.*#HUB_WORK_DIR=${RUN_HOME}/work-test#" -e "s#^HUB_RUN_DIR=.*#HUB_RUN_DIR=${RUN_DIR}-test#" -e "s#^HUB_RUN_UNIT=.*#HUB_RUN_UNIT=hub-run-test#" -e "s/:${PORT}/:${TEST_PORT}/g" -e "/^HUB_TLS_/d" -e "/^HUB_PASSKEY_RPID=/d" -e "s/^HUB_SENTINEL_UI=.*/HUB_SENTINEL_UI=${ui === "off" ? "off" : "on"}/" -e "s/^HUB_APPROVALS=.*/HUB_APPROVALS=0/" ~/hub-state/door.env > ~/hub-state/door-test.env
# The test door never approves anything. It is plain http, so it cannot ask for a passkey, and its runs share an
# account with the real door's. Approvals are tested on the local door and by his own Face ID on the real one.
# The line below stays so a test door can never be started with approvals and no passkey by mistake.
echo HUB_PRESENCE=off >> ~/hub-state/door-test.env
cat > ~/.config/systemd/user/hub-door.service <<'UNIT'
${doorUnit("door.env", "LifeOS hub door")}UNIT
cat > ~/.config/systemd/user/hub-door-test.service <<'UNIT'
${doorUnit("door-test.env", "LifeOS hub door for tests")}UNIT
systemctl --user daemon-reload
systemctl --user enable hub-door hub-pull.timer hub-cert.timer >/dev/null 2>&1
systemctl --user disable hub-door-test >/dev/null 2>&1 || true
systemctl --user start hub-pull.timer hub-cert.timer
# A restart never cuts off a turn in progress (ISC-90).
${waitIdle(PORT, o)}
systemctl --user restart hub-door
if systemctl --user is-active -q hub-door-test; then
  ${waitIdle(TEST_PORT, o)}
  systemctl --user restart hub-door-test
fi
for i in $(seq 1 20); do
  if curl -sf -m 3 -H "Host: $IP:${PORT}" "http://$IP:${PORT}/health" >/dev/null; then echo "healthy after $i tries"; exit 0; fi
  sleep 1
done
journalctl --user -u hub-door -n 15 --no-pager >&2
exit 1
`;
}

export function statusScript(port: string): string {
  if (!validPort(port)) throw new Error(`not a port: ${port}`);
  return `
set -u
systemctl --user is-active hub-door || true
IP=$(tailscale ip -4)
curl -s -m 5 -H "Host: $IP:${port}" "http://$IP:${port}/health" || echo "health: no answer"
echo
`;
}

if (import.meta.main) {
  const ROOT = join(dirname(import.meta.path), "..");
  const HOST = process.env.HUB_SSH ?? "hub";
  const die = (step: string, detail: string): never => { console.error(`[deploy] FAILED at ${step}: ${detail}`); process.exit(1); };
  const sh = (cmd: string, args: string[], input?: string) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", input, timeout: 3_600_000 });
    return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
  };
  const remote = (script: string) => sh("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", HOST, "bash", "-s"], script);

  const ports = { port: process.env.HUB_PORT ?? "8787", testPort: process.env.HUB_TEST_PORT ?? "8788", tlsPort: process.env.HUB_TLS_PORT ?? "8443" };
  for (const [k, v] of Object.entries(ports)) if (!validPort(v)) die("config", `${k} must be a port number, got "${v}"`);
  /** Where approval cards are on: "off", "test" (the test door only) or "all". Off means every gated action is refused. */
  const approvals = (process.env.HUB_APPROVALS ?? "all") as Approvals;
  if (!["off", "test", "all"].includes(approvals)) die("config", "HUB_APPROVALS must be off, test or all");
  /** Where Sentinel's own cards are on. Off unless named. */
  const sentinelUi = (process.env.HUB_SENTINEL_UI ?? "off") as SentinelUiSetting;
  if (!SENTINEL_UI_SETTINGS.includes(sentinelUi)) die("config", "HUB_SENTINEL_UI must be off, test or all");
  const waitS = Number(process.env.HUB_DEPLOY_WAIT_S ?? "900");
  if (!Number.isInteger(waitS) || waitS < 0) die("config", "HUB_DEPLOY_WAIT_S must be a whole number of seconds");

  if (process.argv.includes("--status")) {
    const r = remote(statusScript(ports.port));
    console.log(r.out || r.err);
    process.exit(r.ok ? 0 : 1);
  }

  const commit = sh("git", ["-C", ROOT, "rev-parse", "--short", "HEAD"]).out || "unknown";
  const build = sh("bun", [join(ROOT, "deploy", "build-app.ts")]);
  if (!build.ok) die("build-app", build.err || build.out);
  const mk = remote("mkdir -p ~/hub/door ~/hub/app ~/hub/prompt");
  if (!mk.ok) die("mkdir", mk.err);
  for (const [from, to] of [[join(ROOT, "door") + "/", "hub/door/"], [join(ROOT, "app", "dist") + "/", "hub/app/"], [join(ROOT, "prompt") + "/", "hub/prompt/"]] as const) {
    const sync = sh("rsync", ["-az", "--delete", "-e", "ssh -o BatchMode=yes", from, `${HOST}:${to}`]);
    if (!sync.ok) die(`rsync ${to}`, sync.err);
  }
  const install = remote(installScript({ ...ports, approvals, sentinelUi, commit, force: process.argv.includes("--force"), waitS }));
  if (!install.ok) die("install", install.err || install.out);
  console.log(`[deploy] ${install.out}`);
  console.log(remote(statusScript(ports.port)).out);
}
