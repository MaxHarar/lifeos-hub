#!/usr/bin/env bun
/**
 * install-hub.ts: put the memory keeper's code and tools on the hub, run from the Mac over SSH on the tailnet.
 *
 *   bun memory/install-hub.ts --prepare    copy HUB/memory/** to ~/hub/memory; install the pinned scanners (checksums verified)
 *   bun memory/install-hub.ts --keygen     make the hub's write key pair for the memory repo; print only the public half
 *   bun memory/install-hub.ts --status     versions, checksums, units, memory mode, key presence: names only
 *   bun memory/install-hub.ts --shadow     (stage C) clone ~/lifeos-memory-shadow read-only, install the shadow keeper units
 *   bun memory/install-hub.ts --cutover    (stage C, run only by cutover.ts) make the hub the committer of the record
 *
 * It never runs deploy/deploy.ts, never writes a file under ~/hub/door, and never restarts hub-door.
 * Nothing it prints carries a secret: the write key's private half never leaves the hub.
 * EXIT: 0 done · 1 a step failed · 2 usage
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FETCH_CHECKS_SH } from "./git";
import { addAlias, editConfig, hubConfigIo } from "./sshconfig";

export interface LockedScanner { name: string; version: string; url: string; sha256: string; binary: string; versionArgs: string[] }
export const LOCK_FILE = join(dirname(import.meta.path), "scanners.lock.json");
export const readLock = (file = LOCK_FILE): LockedScanner[] => JSON.parse(readFileSync(file, "utf8")).scanners;

const safe = (v: string, re: RegExp, what: string) => { if (!re.test(v)) throw new Error(`refusing to write ${what} "${v}" into a script`); return v; };

/**
 * The scanner install, run on the hub: download, check the SHA-256 against the lock, install root-owned into
 * /usr/local/bin, record what was installed in ~/hub-state/scanners/<name>.json, and confirm the version.
 */
export function scannersScript(lock: LockedScanner[]): string {
  const parts = ["set -euo pipefail", "tmp=$(mktemp -d)", "trap 'rm -rf \"$tmp\"' EXIT", "mkdir -p ~/hub-state/scanners", "chmod 700 ~/hub-state"];
  for (const s of lock) {
    const name = safe(s.name, /^[a-z]+$/, "a scanner name"), bin = safe(s.binary, /^[a-z]+$/, "a binary name");
    const sha = safe(s.sha256, /^[0-9a-f]{64}$/, "a checksum"), ver = safe(s.version, /^\d+\.\d+\.\d+$/, "a version");
    const url = safe(s.url, /^https:\/\/github\.com\/[A-Za-z0-9._/-]+\.tar\.gz$/, "a URL");
    const vargs = s.versionArgs.map((a) => safe(a, /^-{0,2}[a-z]+$/, "a version flag")).join(" ");
    parts.push(
      `# ${name} ${ver}`,
      `if [ -x /usr/local/bin/${bin} ] && [ "$(cat ~/hub-state/scanners/${name}.tar.sha256 2>/dev/null)" = "${sha}" ] && /usr/local/bin/${bin} ${vargs} 2>&1 | grep -q "${ver}"; then echo "${name} ${ver}: already installed"; else`,
      `  curl -fsSL --max-time 300 -o "$tmp/${name}.tar.gz" "${url}"`,
      `  got=$(sha256sum "$tmp/${name}.tar.gz" | cut -d' ' -f1)`,
      `  [ "$got" = "${sha}" ] || { echo "${name}: checksum mismatch ($got); not installed" >&2; exit 1; }`,
      `  mkdir -p "$tmp/${name}" && tar -xzf "$tmp/${name}.tar.gz" -C "$tmp/${name}" ${bin}`,
      `  sudo -n install -o root -g root -m 755 "$tmp/${name}/${bin}" /usr/local/bin/${bin}`,
      `  echo "${sha}" > ~/hub-state/scanners/${name}.tar.sha256`,
      `  printf '{"name":"${name}","version":"${ver}","tar_sha256":"${sha}","binary_sha256":"%s","installed_at":"%s"}\\n' "$(sha256sum /usr/local/bin/${bin} | cut -d' ' -f1)" "$(date -u +%FT%TZ)" > ~/hub-state/scanners/${name}.json`,
      `  /usr/local/bin/${bin} ${vargs} 2>&1 | grep -q "${ver}" || { echo "${name}: installed binary does not report ${ver}" >&2; exit 1; }`,
      `  echo "${name} ${ver}: installed, checksum verified"`,
      "fi",
    );
  }
  return parts.join("\n") + "\n";
}

export const WRITE_KEY = "~/.ssh/id_lifeos_memory_rw";
export const WRITE_ALIAS = "gh-lifeos-memory-rw";
export const WRITE_KEY_TITLE = "hub-write-lifeos-memory";

/**
 * Make the write key pair once and print the public half; the private half stays at 0600. The SSH alias is added
 * by --keygen afterwards as one marked block, read back (sshconfig.ts, review L5).
 */
export function keygenScript(): string {
  return `set -euo pipefail
k=${WRITE_KEY}
[ -f "$k" ] || ssh-keygen -q -t ed25519 -N "" -C ${WRITE_KEY_TITLE} -f "$k"
chmod 600 "$k"; chmod 644 "$k.pub"
cat "$k.pub"
`;
}

/** The keeper's units. `shadow` applies batches to ~/lifeos-memory-shadow and never pushes. */
export function keeperUnits(o: { shadow: boolean; macNode: string }): Record<string, string> {
  const node = safe(o.macNode, /^[A-Za-z0-9-]{1,63}$/, "a tailnet host name");
  const name = o.shadow ? "hub-keeper-shadow" : "hub-keeper";
  const svc = [
    "[Unit]",
    `Description=LifeOS hub: memory keeper tick${o.shadow ? " (shadow: never pushes)" : ""}`,
    "",
    "[Service]",
    "Type=oneshot",
    "Environment=PATH=%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin",
    `Environment=HUB_MAC_NODE=${node}`,
    "Environment=HUB_MEMORY_LOCK_HELD=1",
    "Nice=10",
    "CPUQuota=50%",
    "MemoryMax=1G",
    `ExecStart=/usr/bin/flock -w 600 %h/hub-state/memory.lock %h/.bun/bin/bun %h/hub/memory/keeper.ts tick${o.shadow ? " --shadow" : ""}`,
    "",
  ].join("\n");
  const timer = ["[Unit]", `Description=LifeOS hub: ${name} every two minutes`, "", "[Timer]", "OnBootSec=2min", "OnUnitActiveSec=120s", "AccuracySec=10s", "", "[Install]", "WantedBy=timers.target", ""].join("\n");
  const units: Record<string, string> = { [`${name}.service`]: svc, [`${name}.timer`]: timer };
  if (!o.shadow) {
    // The nightly full-history scan reads the record without the memory lock (ISC-242).
    units["hub-keeper-nightly.service"] = ["[Unit]", "Description=LifeOS hub: both scanners over the record's whole history", "", "[Service]", "Type=oneshot", "Environment=PATH=%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin", "Nice=15", "CPUQuota=50%", "MemoryMax=1G", "ExecStart=%h/.bun/bin/bun %h/hub/memory/keeper.ts nightly", ""].join("\n");
    units["hub-keeper-nightly.timer"] = ["[Unit]", "Description=LifeOS hub: nightly record scan", "", "[Timer]", "OnCalendar=*-*-* 09:30:00 UTC", "Persistent=true", "", "[Install]", "WantedBy=timers.target", ""].join("\n");
  }
  return units;
}

const writeUnits = (units: Record<string, string>) => Object.entries(units).map(([f, t]) => `cat > ~/.config/systemd/user/${f} <<'UNIT'\n${t}UNIT`).join("\n");

/** Stage C: the shadow clone (read-only key) and the shadow keeper. The real record and the door are untouched. */
export function shadowScript(macNode: string): string {
  return `set -euo pipefail
[ -d ~/lifeos-memory-shadow/.git ] || git -c core.hooksPath=/dev/null clone -q gh-lifeos-memory:example-owner/lifeos-memory.git ~/lifeos-memory-shadow
git -C ~/lifeos-memory-shadow config core.symlinks false
git -C ~/lifeos-memory-shadow config core.hooksPath /dev/null
echo shadow > ~/hub-state/memory-mode
mkdir -p ~/.config/systemd/user
${writeUnits(keeperUnits({ shadow: true, macNode }))}
systemctl --user daemon-reload
systemctl --user enable --now hub-keeper-shadow.timer
`;
}

/**
 * Stage C: make the hub the committer of the record. Run only by cutover.ts after every go/no-go line holds.
 * The M1 pull is stopped and waited out first; the record must equal GitHub's main; then the m2 pull unit is
 * written and the keeper's timers start. The door is not touched.
 */
export function cutoverScript(macNode: string, m2PullUnit: string): string {
  return `set -euo pipefail
systemctl --user stop hub-pull.timer
for i in $(seq 1 120); do systemctl --user is-active -q hub-pull.service || break; sleep 1; done
systemctl --user is-active -q hub-pull.service && { echo "hub-pull.service is still running" >&2; exit 1; }
cd ~/lifeos-memory
git -c core.hooksPath=/dev/null ${FETCH_CHECKS_SH} fetch -q origin
git -c core.hooksPath=/dev/null merge -q --ff-only origin/main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "the record clone is not at GitHub's main" >&2; exit 1; }
grep -q '^Host ${WRITE_ALIAS}$' ~/.ssh/config || { echo "the write key alias is missing; run --keygen first" >&2; exit 1; }
git remote set-url origin ${WRITE_ALIAS}:example-owner/lifeos-memory.git
git config core.symlinks false
git config user.name "LifeOS Hub Keeper"
git config user.email keeper@hub.invalid
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/hub-pull.service <<'PULL'
${m2PullUnit}PULL
${writeUnits(keeperUnits({ shadow: false, macNode }))}
echo m2 > ~/hub-state/memory-mode
systemctl --user daemon-reload
systemctl --user disable --now hub-keeper-shadow.timer 2>/dev/null || true
systemctl --user enable --now hub-keeper.timer hub-keeper-nightly.timer
systemctl --user start hub-pull.timer
git rev-parse HEAD > ~/hub-state/m2-cutover
`;
}

export function statusScript(): string {
  return `set -u
echo "memory-mode: $(cat ~/hub-state/memory-mode 2>/dev/null || echo 'absent (m1)')"
for s in gitleaks trufflehog; do
  if [ -x /usr/local/bin/$s ]; then
    rec=$(cat ~/hub-state/scanners/$s.json 2>/dev/null || echo '{}')
    now=$(sha256sum /usr/local/bin/$s | cut -d' ' -f1)
    echo "$s: $( (/usr/local/bin/$s version 2>/dev/null || /usr/local/bin/$s --version 2>&1) | head -1) owner $(stat -c %U:%G /usr/local/bin/$s) record $rec binary_now $now"
  else echo "$s: not installed"; fi
done
[ -f ${WRITE_KEY} ] && echo "write key: present, mode $(stat -c %a ${WRITE_KEY})" || echo "write key: absent"
grep -q '^Host ${WRITE_ALIAS}$' ~/.ssh/config && echo "alias ${WRITE_ALIAS}: present" || echo "alias ${WRITE_ALIAS}: absent"
[ -d ~/hub/memory ] && echo "code: $(ls ~/hub/memory | tr '\\n' ' ')" || echo "code: absent"
for u in hub-keeper.timer hub-keeper-shadow.timer hub-keeper-nightly.timer hub-pull.timer hub-door.service; do echo "$u: $(systemctl --user is-enabled $u 2>/dev/null || echo absent) $(systemctl --user is-active $u 2>/dev/null)"; done
echo "record origin: $(git -C ~/lifeos-memory remote get-url origin)"
`;
}

if (import.meta.main) {
  const HOST = process.env.HUB_SSH ?? "hub";
  const MAC_NODE = process.env.HUB_MAC_NODE ?? "mac-example";
  const sh = (cmd: string, args: string[], input?: string) => { const r = spawnSync(cmd, args, { encoding: "utf8", input, timeout: 900_000 }); return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() }; };
  const remote = (script: string) => sh("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", HOST, "bash", "-s"], script);
  const die = (step: string, detail: string): never => { console.error(`[install-hub] FAILED at ${step}: ${detail}`); process.exit(1); };
  const mode = process.argv[2];
  if (mode === "--prepare") {
    const mk = remote("mkdir -p ~/hub/memory");
    if (!mk.ok) die("mkdir", mk.err);
    // The design document stays in the record only; the hub needs the code.
    const sync = sh("rsync", ["-az", "--delete", "--exclude=DESIGN.md", "-e", "ssh -o BatchMode=yes", `${dirname(import.meta.path)}/`, `${HOST}:hub/memory/`]);
    if (!sync.ok) die("rsync hub/memory", sync.err);
    console.log("[install-hub] code copied to ~/hub/memory");
    const r = remote(scannersScript(readLock()));
    if (!r.ok) die("scanners", r.err || r.out);
    console.log(r.out);
  } else if (mode === "--keygen") {
    const r = remote(keygenScript());
    if (!r.ok) die("keygen", r.err);
    const a = editConfig(hubConfigIo(remote), (t) => addAlias(t, WRITE_ALIAS, WRITE_KEY), 1, WRITE_ALIAS);
    if (!a.ok) die("ssh alias", a.detail);
    console.log(`${r.out}\n[install-hub] ${a.detail}`);
  } else if (mode === "--status") {
    const r = remote(statusScript());
    console.log(r.out || r.err);
    process.exit(r.ok ? 0 : 1);
  } else if (mode === "--shadow") {
    const r = remote(shadowScript(MAC_NODE));
    if (!r.ok) die("shadow", r.err || r.out);
    console.log(r.out || "[install-hub] shadow keeper installed");
  } else if (mode === "--cutover") {
    if (process.env.HUB_M2_CUTOVER !== "1") die("cutover", "run only by memory/cutover.ts after every go/no-go line holds");
    const { pullUnit } = await import("../deploy/deploy");
    const r = remote(cutoverScript(MAC_NODE, pullUnit("m2")));
    if (!r.ok) die("cutover", r.err || r.out);
    console.log(r.out || "[install-hub] cutover done on the hub");
  } else {
    console.error("usage: install-hub.ts --prepare | --keygen | --status | --shadow | --cutover");
    process.exit(2);
  }
}
