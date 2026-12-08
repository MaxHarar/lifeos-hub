/**
 * Deploy and policy tests: the settings every hub run starts with, what deploy writes onto the hub, and
 * the wait that keeps a restart from cutting off a run. Nothing here contacts a host.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DENIED_PROGRAMS, hubLayout, hubSettings, joinSettings, runLayout, SENTINEL_ALLOW, settingsProblem } from "../door/settings";
import { waitUntilIdle } from "../door/idle";
import { APPROVE_WINDOW_S, doorUnit, installScript, pullUnit, safeCommit, validPort } from "../deploy/deploy";
import { FOCUS_TOOL, QUESTION_TOOL, SERVER } from "../door/sentinel-ui";
import { TOOLS } from "../door/sentinel-mcp";
import { JOB_KEYS } from "../memory/jobkeys";

const newDir = () => mkdtempSync(join(tmpdir(), "hub-deploy-"));
const HOME = "/home/hub";
const UPSTREAM = { permissions: { allow: ["Bash(*)"], ask: ["Bash(git push *)"], deny: ["Bash(rm -rf /)", "Read(~/.aws/credentials)"], defaultMode: "auto" }, hooks: { PreToolUse: [] }, env: { X: "1" } };
const settings = () => hubSettings(UPSTREAM, hubLayout(HOME));
const deny = () => settings().permissions.deny;
const OPTS = { port: "8787", testPort: "8788", tlsPort: "8443", approvals: "all" as const, commit: "abc1234", force: false, waitS: 900 };

/**
 * The intent of a Bash rule, as plain wildcard matching: `*` is any run of characters. This checks the
 * patterns say what they mean; it is not Claude Code's own matcher, which the live checks exercise.
 */
const matches = (rule: string, command: string) => {
  const m = rule.match(/^Bash\((.*)\)$/);
  if (!m) return false;
  return new RegExp(`^${m[1]!.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s").test(command);
};

describe("hub settings", () => {
  test("command denies: sudo, tailscale, systemctl, systemd-run and crontab are refused however they are spelled, and upstream rules are kept (ISC-84)", () => {
    const d = deny();
    expect(d).toContain("Bash(rm -rf /)");
    expect(d).toContain("Read(~/.aws/credentials)");
    expect([...DENIED_PROGRAMS]).toEqual(["sudo", "tailscale", "systemctl", "systemd-run", "crontab"]);
    const spellings = (p: string) => [p, `${p} -h`, `/usr/bin/${p} x`, `sh -c '${p} x'`, `echo hi && ${p} x`, `env FOO=1 ${p}`, `$(which ${p}) x`];
    for (const p of DENIED_PROGRAMS) for (const cmd of spellings(p)) expect(d.some((r) => matches(r, cmd))).toBe(true);
    expect(d.some((r) => matches(r, "ls -la"))).toBe(false);
  });

  test("command denies: nothing of upstream but its deny rules is carried, hooks are off and bypass mode is disabled (ISC-84)", () => {
    const s = settings() as unknown as Record<string, unknown> & { permissions: Record<string, unknown> };
    expect(Object.keys(s).sort()).toEqual(["disableAllHooks", "permissions"]);
    expect(s.disableAllHooks).toBe(true);
    // Since native PLAN A11 the hub's own allow list is written too: the two Sentinel tools, never upstream's "Bash(*)" ("allow list" below).
    expect(Object.keys(s.permissions).sort()).toEqual(["allow", "deny", "disableBypassPermissionsMode"]);
    expect(s.permissions.allow).toEqual(["mcp__sentinel__focus", "mcp__sentinel__raise_question"]);
    expect(s.permissions.disableBypassPermissionsMode).toBe("disable");
    expect(new Set(deny()).size).toBe(deny().length);
    for (const bad of [null, "x", { permissions: { deny: "not a list" } }, { permissions: { deny: [1, "Bash(ok)"] } }]) {
      const out = hubSettings(bad, hubLayout(HOME)).permissions.deny;
      expect(out).toContain("Bash(*sudo*)");
      expect(out.every((r) => typeof r === "string")).toBe(true);
    }
  });

  test("policy paths: writes to every file that decides what a later run may do are refused, and both doors' state is unreadable (ISC-85)", () => {
    const d = deny();
    const both = (p: string) => { expect(d).toContain(`Edit(${p})`); expect(d).toContain(`Write(${p})`); };
    for (const p of [
      "~/.claude/**", "//home/hub/.claude/**", "~/.claude.json",
      "~/hub-work/.claude/**", "~/hub-work/CLAUDE.md", "~/hub-work-test/.claude/**", "~/hub-work-test/CLAUDE.md", "~/hub-work/.mcp.json",
      "~/lifeos-memory/**", "~/lifeos/**", "//home/hub/lifeos-memory/**",
      "//**/.git/**", "**/.git/**",
      "~/.config/**", "~/.gitconfig", "~/.bashrc", "~/.profile", "~/.ssh/**",
      "~/hub-state/**", "~/hub-state-test/**", "~/hub/**", "~/.local/bin/**", "~/.bun/**",
    ]) both(p);
    for (const p of ["~/hub-state/**", "~/hub-state-test/**", "//home/hub/hub-state/**", "~/.ssh/**", "~/.claude/.credentials.json"]) expect(d).toContain(`Read(${p})`);
  });

  test("the settings program writes the file whole, mode 0600, and leaves it untouched when upstream cannot be read", () => {
    const dir = newDir(), up = join(dir, "up.json"), out = join(dir, "hub-settings.json");
    const script = join(import.meta.dir, "..", "door", "settings.ts");
    writeFileSync(up, JSON.stringify(UPSTREAM));
    const ok = spawnSync(process.execPath, [script, up, out], { encoding: "utf8" });
    expect(ok.status).toBe(0);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    const written = readFileSync(out, "utf8");
    expect(JSON.parse(written).permissions.deny).toContain("Bash(rm -rf /)");
    expect(settingsProblem(out)).toBeNull();
    writeFileSync(up, "{ not json");
    const bad = spawnSync(process.execPath, [script, up, out], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(readFileSync(out, "utf8")).toBe(written);
  });

  test("the door refuses to start with approvals on and no settings file, or one without the hub's rules", () => {
    expect(settingsProblem(undefined)).toMatch(/HUB_SETTINGS_FILE/);
    const dir = newDir();
    expect(settingsProblem(join(dir, "missing.json"))).toMatch(/cannot be read/);
    writeFileSync(join(dir, "weak.json"), JSON.stringify({ permissions: { deny: ["Bash(rm -rf /)"] } }));
    expect(settingsProblem(join(dir, "weak.json"))).toMatch(/hooks and bypass/);
    writeFileSync(join(dir, "nodeny.json"), JSON.stringify({ disableAllHooks: true, permissions: { deny: [], disableBypassPermissionsMode: "disable" } }));
    expect(settingsProblem(join(dir, "nodeny.json"))).toMatch(/lacks the hub's deny rules/);
    const stateDir = join(dir, "state");
    const r = spawnSync(process.execPath, [join(import.meta.dir, "..", "door", "door.ts")], {
      encoding: "utf8", timeout: 15_000,
      env: { PATH: process.env.PATH ?? "", HOME: dir, HUB_BIND: "127.0.0.1", HUB_ALLOWED_HOSTS: "127.0.0.1:1", HUB_PRINCIPAL_LOGIN: "p@example.com", HUB_STATE_DIR: stateDir, HUB_APPROVALS: "1", HUB_PORT: "1" },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("HUB_SETTINGS_FILE");
    expect(existsSync(join(stateDir, "door.lock"))).toBe(false); // it stopped before touching any state
  });
});

describe("Sentinel's cards in the settings and the deploy (native PLAN A11)", () => {
  const write = (dir: string, name: string, body: unknown) => { const p = join(dir, name); writeFileSync(p, JSON.stringify(body)); return p; };
  const base = () => ({ disableAllHooks: true, permissions: { deny: DENIED_PROGRAMS.map((p) => `Bash(*${p}*)`), disableBypassPermissionsMode: "disable" } });

  test("allow list: the settings allow exactly the two Sentinel tools, by their full names, for both accounts, and never upstream's allow rules", () => {
    expect([...SENTINEL_ALLOW]).toEqual(["mcp__sentinel__focus", "mcp__sentinel__raise_question"]);
    // The names are the tool server's own: its server name and the two tools it lists.
    expect([...SENTINEL_ALLOW]).toEqual([FOCUS_TOOL, QUESTION_TOOL].map((t) => `mcp__${SERVER}__${t}`));
    expect(TOOLS.map((t) => t.name)).toEqual([FOCUS_TOOL, QUESTION_TOOL]);
    // No wildcard and no parentheses: Claude Code skips an mcp__ rule with parentheses, and a server-wide rule would allow any tool it grew.
    for (const r of SENTINEL_ALLOW) expect(r).toMatch(/^mcp__sentinel__[a-z_]+$/);
    const own = hubSettings(UPSTREAM, hubLayout(HOME)), joined = joinSettings(own, hubSettings(UPSTREAM, runLayout("/home/sentinel")));
    for (const s of [own, joined]) {
      expect(s.permissions.allow).toEqual([...SENTINEL_ALLOW]);
      expect(s.permissions.allow).not.toContain("Bash(*)");
      for (const r of s.permissions.allow) expect(s.permissions.deny).not.toContain(r);
    }
    // What the settings program writes passes the door's check with the cards on.
    const dir = newDir(), up = write(dir, "up.json", UPSTREAM), out = join(dir, "hub-settings.json");
    const r = spawnSync(process.execPath, [join(import.meta.dir, "..", "door", "settings.ts"), up, out, "/home/sentinel"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("2 allow rules");
    expect(JSON.parse(readFileSync(out, "utf8")).permissions.allow).toEqual([...SENTINEL_ALLOW]);
    expect(settingsProblem(out, { sentinel: true })).toBeNull();
    expect(settingsProblem(out)).toBeNull();
  });

  test("allow list: the door refuses a settings file that allows anything else, and, with the cards on, one that does not allow both tools", () => {
    const dir = newDir();
    // A file written before A11 has no allow list. It is still fit while the cards are off, and only then.
    const old = write(dir, "old.json", base());
    expect(settingsProblem(old)).toBeNull();
    expect(settingsProblem(old, { sentinel: true })).toMatch(/does not allow its two tools/);
    const one = write(dir, "one.json", { ...base(), permissions: { ...base().permissions, allow: ["mcp__sentinel__focus"] } });
    expect(settingsProblem(one)).toBeNull();
    expect(settingsProblem(one, { sentinel: true })).toMatch(/does not allow its two tools/);
    for (const allow of [["Bash(*)"], [...SENTINEL_ALLOW, "Bash(git push *)"], ["mcp__sentinel__*"], ["mcp__sentinel"], ["mcp__hub__approve"], [1], "mcp__sentinel__focus", { a: 1 }]) {
      const p = write(dir, "loose.json", { ...base(), permissions: { ...base().permissions, allow } });
      expect(settingsProblem(p)).toMatch(/allows something other than the two Sentinel tools/);
      expect(settingsProblem(p, { sentinel: true })).toMatch(/allows something other than the two Sentinel tools/);
    }
    // The checks that were there before still come first, in the same words.
    expect(settingsProblem(undefined, { sentinel: true })).toMatch(/Sentinel UI is on but HUB_SETTINGS_FILE is not set/);
    expect(settingsProblem(join(dir, "missing.json"), { sentinel: true })).toMatch(/cannot be read/);
  });

  test("sentinel ui off: deploy writes the cards off on both doors unless told otherwise, and installs the tool server beside the approval tool", () => {
    const s = installScript(OPTS);
    expect(s).toContain("\nHUB_SENTINEL_UI=off\n");
    expect(s).not.toContain("HUB_SENTINEL_UI=on");
    // The test door's own rule comes before the approvals rule the earlier tests pin, so both hold.
    expect(s).toContain('-e "s/^HUB_SENTINEL_UI=.*/HUB_SENTINEL_UI=off/" -e "s/^HUB_APPROVALS=.*/HUB_APPROVALS=0/" ~/hub-state/door.env > ~/hub-state/door-test.env');
    expect(s).toContain("sudo -n install -o root -g root -m 644 ~/hub/door/sentinel-mcp.ts /opt/hub-run/sentinel-mcp.ts");
    expect(s).toContain("sudo -n install -o root -g root -m 644 /dev/null /opt/hub-run/bunfig.toml"); // the empty config the tool servers are pointed at
    expect(s.indexOf("/opt/hub-run/sentinel-mcp.ts")).toBeGreaterThan(s.indexOf("/opt/hub-run/approve-mcp.ts"));
    expect(installScript({ ...OPTS, sentinelUi: "off" })).toBe(s);
    // test: the test door only. all: both doors, which is Max's call (native SECURITY.md S30).
    const test = installScript({ ...OPTS, sentinelUi: "test" });
    expect(test).toContain("\nHUB_SENTINEL_UI=off\n");
    expect(test).toContain('-e "s/^HUB_SENTINEL_UI=.*/HUB_SENTINEL_UI=on/"');
    const all = installScript({ ...OPTS, sentinelUi: "all" });
    expect(all).toContain("\nHUB_SENTINEL_UI=on\n");
    expect(all).toContain('-e "s/^HUB_SENTINEL_UI=.*/HUB_SENTINEL_UI=on/"');
    for (const bad of ["on", "yes", "", "all; reboot"]) expect(() => installScript({ ...OPTS, sentinelUi: bad as "off" })).toThrow(/off, test or all/);
  });

  test("sentinel ui off: the door will not start with the setting misspelled, or with the cards on and no settings file that allows their tools", () => {
    const run = (env: Record<string, string>) => {
      const dir = newDir(), stateDir = join(dir, "state");
      const r = spawnSync(process.execPath, [join(import.meta.dir, "..", "door", "door.ts")], {
        encoding: "utf8", timeout: 15_000,
        env: { PATH: process.env.PATH ?? "", HOME: dir, HUB_BIND: "127.0.0.1", HUB_ALLOWED_HOSTS: "127.0.0.1:1", HUB_PRINCIPAL_LOGIN: "p@example.com", HUB_STATE_DIR: stateDir, HUB_PORT: "1", ...env },
      });
      return { ...r, locked: existsSync(join(stateDir, "door.lock")), dir };
    };
    for (const v of ["1", "true", "ON", "maybe"]) {
      const r = run({ HUB_SENTINEL_UI: v });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("HUB_SENTINEL_UI must be on or off");
      expect(r.locked).toBe(false); // it stopped before touching any state
    }
    const none = run({ HUB_SENTINEL_UI: "on" });
    expect(none.status).toBe(2);
    expect(none.stderr).toContain("HUB_SETTINGS_FILE");
    expect(none.locked).toBe(false);
    const d = newDir();
    const old = run({ HUB_SENTINEL_UI: "on", HUB_SETTINGS_FILE: write(d, "old.json", base()) });
    expect(old.status).toBe(2);
    expect(old.stderr).toContain("does not allow its two tools");
    expect(old.locked).toBe(false);
  });
});

describe("deploy", () => {
  test("ports and commit ids are checked before they are written into a script", () => {
    for (const p of ["8787", "1", "65535"]) expect(validPort(p)).toBe(true);
    for (const p of ["", "0", "65536", "80 ", "8787; rm -rf ~", "$(id)", "-1", "1e3"]) expect(validPort(p)).toBe(false);
    expect(() => installScript({ ...OPTS, port: "8787; reboot" })).toThrow(/not a port/);
    expect(() => installScript({ ...OPTS, testPort: "x" })).toThrow(/not a port/);
    expect(safeCommit("3a6a8c7")).toBe("3a6a8c7");
    expect(safeCommit("$(reboot)")).toBe("unknown");
  });

  test("the pull timer runs git with hooks and fsmonitor off, then rebuilds the settings from upstream before the prompt", () => {
    const unit = pullUnit();
    const gits = unit.split("\n").filter((l) => l.includes("/usr/bin/git"));
    expect(gits).toHaveLength(2);
    for (const g of gits) { expect(g).toContain("-c core.hooksPath=/dev/null"); expect(g).toContain("-c core.fsmonitor=false"); expect(g).toContain("pull -q --ff-only"); }
    const settingsAt = unit.indexOf("door/settings.ts %h/lifeos/settings.json /srv/hub-run/settings.json /home/sentinel");
    expect(settingsAt).toBeGreaterThan(unit.lastIndexOf("/usr/bin/git"));
    expect(settingsAt).toBeLessThan(unit.indexOf("build-prompt.ts"));
    expect(installScript(OPTS)).toContain(unit);
  });

  test("pull unit m2: after cutover it neither pulls nor mirrors the memory repo, and asks the keeper for the prompt (memory milestone 2)", () => {
    const m2 = pullUnit("m2"), m1 = pullUnit("m1");
    expect(m1).toBe(pullUnit());
    expect(m2).not.toContain("lifeos-memory");
    expect(m2).toContain("-C %h/lifeos pull -q --ff-only");
    expect(m2).toContain("ExecStart=%h/.bun/bin/bun %h/hub/memory/keeper.ts prompt");
    expect(m2.indexOf("door/settings.ts")).toBeLessThan(m2.indexOf("keeper.ts prompt"));
    // M1: the memory repo's copy into the run copy is made under the memory lock.
    const userMirror = m1.split("\n").find((l) => l.includes("/srv/hub-memory/lifeos-memory/"))!;
    expect(userMirror.startsWith("ExecStart=/usr/bin/flock -w 600 %h/hub-state/memory.lock /usr/bin/rsync ")).toBe(true);
    // The install script picks the unit from the hub's own memory mode, so a deploy cannot restore the M1 pull after cutover.
    const s = installScript(OPTS);
    expect(s).toContain("MEMORY_MODE=$(cat ~/hub-state/memory-mode 2>/dev/null || echo m1)");
    expect(s).toContain(m2);
    expect(s).toContain(m1);
    expect(s).toContain("flock -w 600 ~/hub-state/memory.lock rsync -a --delete --delete-excluded --no-links --exclude=.git --exclude='.*' --chmod=D750,F640 ~/lifeos-memory/ /srv/hub-memory/lifeos-memory/");
    expect(s.match(/rsync [^\n]*~\/lifeos-memory\//g)).toHaveLength(1);
  });

  test("the key file is not an environment file: the door is told where it is and reads only its own names", () => {
    const s = installScript(OPTS);
    for (const u of [doorUnit("door.env", "d"), doorUnit("door-test.env", "t")]) {
      expect(u).not.toContain("keys.env");
      expect(u.split("\n").filter((l) => l.startsWith("EnvironmentFile="))).toHaveLength(1);
    }
    expect(s).toContain("HUB_KEYS_FILE=$HOME/hub-state/keys.env");
    expect(s).not.toMatch(/EnvironmentFile=.*keys\.env/);
  });

  test("no employer keys: hub-keys.txt and every job's names hold no key name used by employer work (ISC-240)", () => {
    // The employer projects' key names (map-secrets section 5) and any name that carries an employer word.
    const EMPLOYER_NAMES = ["WORKDOC_GMAIL_CLIENT_ID", "WORKDOC_GMAIL_CLIENT_SECRET", "DATABASE_URL", "CORS_ORIGINS", "VITE_API_URL"];
    const EMPLOYER_WORD = /(^|_)(ACME|WORKAPP|WORKPIPELINE|WORKDOC|WORKDOCS|ACMECO)(_|$)/i;
    const listed = readFileSync(join(import.meta.dir, "..", "deploy", "hub-keys.txt"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    const named = [...listed, ...Object.values(JOB_KEYS).flat()];
    expect(listed.length).toBeGreaterThan(0);
    for (const n of named) {
      expect(EMPLOYER_NAMES).not.toContain(n);
      expect(EMPLOYER_WORD.test(n)).toBe(false);
    }
    // The checker itself catches what it is meant to.
    for (const n of [...EMPLOYER_NAMES.slice(0, 2), "ACME_TOKEN", "WORKAPP_KEY"]) expect(EMPLOYER_NAMES.includes(n) || EMPLOYER_WORD.test(n)).toBe(true);
    expect(EMPLOYER_WORD.test("SECURE_TOKEN")).toBe(false);
    // GOOGLE_API_KEY waits for Max (design decision 12): its Google Cloud project is not on file.
    expect(listed).not.toContain("GOOGLE_API_KEY");
  });

  test("busy: deploy waits until neither door is running a turn before restarting it, and --force skips the wait (ISC-90)", () => {
    const s = installScript(OPTS);
    const waitMain = s.indexOf('idle.ts --url "http://$IP:8787/health" --host "$IP:8787" --timeout 900');
    const restartMain = s.indexOf("systemctl --user restart hub-door\n");
    const waitTest = s.indexOf('idle.ts --url "http://$IP:8788/health" --host "$IP:8788" --timeout 900');
    const restartTest = s.indexOf("systemctl --user restart hub-door-test");
    expect(waitMain).toBeGreaterThan(0);
    expect(waitMain).toBeLessThan(restartMain);
    expect(waitTest).toBeGreaterThan(0);
    expect(waitTest).toBeLessThan(restartTest);
    expect(s.match(/systemctl --user restart/g)).toHaveLength(2); // nothing else restarts a door
    const forced = installScript({ ...OPTS, force: true });
    expect(forced).not.toContain("idle.ts");
    expect(forced).toContain("--force: not waiting");
    // The certificate job restarts the door only through the same wait (door/renew-cert.ts).
    expect(s).toContain("renew-cert.ts %h/hub-state/tls --health http://$IP:8787/health --host $IP:8787");
    expect(s).toContain("renew-cert.ts ~/hub-state/tls --no-restart");
  });

  test("runs execute as another account: it is made with no shell, reads copies without .git, and owns nothing it reads (ISC-111)", () => {
    const s = installScript(OPTS), unit = pullUnit();
    expect(s).toContain("useradd --create-home --shell /usr/sbin/nologin --user-group sentinel");
    expect(s).toContain("HUB_RUN_USER=sentinel");
    expect(s).toContain("HUB_WORK_DIR=/home/sentinel/work");
    expect(s).toContain("HUB_READ_DIRS=/srv/hub-memory/lifeos-memory,/srv/hub-memory/lifeos");
    expect(s).toContain("HUB_PROMPT_FILE=/srv/hub-run/prompt.md");
    expect(s).toContain("HUB_SETTINGS_FILE=/srv/hub-run/settings.json");
    // What a run reads is owned by the door's account and only readable by the run account.
    expect(s).toContain("sudo -n chown -R $USER:$USER /srv/hub-run /srv/hub-run-test /srv/hub-memory");
    expect(s).toContain("install -o root -g root -m 755");
    expect(s).not.toMatch(/setfacl[^\n]*u:sentinel:[rwx-]*w[^\n]*(hub-memory|hub-run\b(?!\/mcp|-test\/mcp))/);
    // Nothing the run account can reach names a folder in the door owner's home.
    for (const line of s.split("\n").filter((l) => /^HUB_(WORK_DIR|READ_DIRS|PROMPT_FILE|SETTINGS_FILE|RUN_)/.test(l))) expect(line).not.toContain("$HOME");
    // Root never acts on a path inside the run account's home, where that account could have put a link.
    for (const line of s.split("\n").filter((l) => l.includes("/home/sentinel") && /\bsudo -n\b/.test(l))) expect(line).toMatch(/sudo -n -u sentinel /);
    expect(s).toContain("is a link; refusing to deploy");
    // The test door never approves: it cannot ask for a passkey and shares the run account.
    expect(s).toContain('-e "s/^HUB_APPROVALS=.*/HUB_APPROVALS=0/" ~/hub-state/door.env > ~/hub-state/door-test.env');
    expect(unit).not.toContain("/bin/chmod");
    const mirrors = unit.split("\n").filter((l) => l.includes("/usr/bin/rsync"));
    expect(mirrors).toHaveLength(2);
    for (const m of mirrors) { expect(m).toContain("--exclude=.git"); expect(m).toContain("--exclude=.*"); expect(m).toContain("--delete-excluded"); expect(m).toContain("--no-links"); expect(m).toContain("--chmod=D750,F640"); }
    expect(unit.indexOf("/usr/bin/rsync")).toBeGreaterThan(unit.lastIndexOf("/usr/bin/git"));
  });

  test("the test door has its own work folder and state, and does not start at boot", () => {
    const s = installScript(OPTS);
    expect(s).toContain('-e "s#^HUB_WORK_DIR=.*#HUB_WORK_DIR=/home/sentinel/work-test#"');
    expect(s).toContain('-e "s#^HUB_RUN_DIR=.*#HUB_RUN_DIR=/srv/hub-run-test#"');
    expect(s).toContain('-e "s#^HUB_RUN_UNIT=.*#HUB_RUN_UNIT=hub-run-test#"');
    expect(s).toContain('-e "s#^HUB_STATE_DIR=.*#HUB_STATE_DIR=$HOME/hub-state-test#"');
    expect(s).toContain("systemctl --user enable hub-door hub-pull.timer hub-cert.timer");
    expect(s).toContain("systemctl --user disable hub-door-test");
    expect(s).not.toMatch(/enable[^\n]*hub-door-test/);
  });

  test("the approval window is ten minutes", () => {
    expect(APPROVE_WINDOW_S).toBe(600);
    expect(installScript(OPTS)).toContain("HUB_APPROVE_WINDOW_S=600");
  });
});

describe("idle wait", () => {
  test("busy: it waits while the door reports a run or a queue, and returns once it reports neither (ISC-90)", async () => {
    const answers = [{ busy: true, queued: 0 }, { busy: false, queued: 1 }, { busy: false, queued: 0 }];
    const hosts: string[] = [];
    let slept = 0;
    const outcome = await waitUntilIdle({
      url: "http://h/health", host: "100.64.0.1:8787", timeoutMs: 60_000, intervalMs: 1,
      fetchFn: async (_u, init) => { hosts.push(new Headers(init.headers).get("host") ?? ""); return Response.json(answers.shift()); },
      sleep: async () => { slept++; },
    });
    expect(outcome).toBe("idle");
    expect(slept).toBe(2);
    expect(hosts).toEqual(["100.64.0.1:8787", "100.64.0.1:8787", "100.64.0.1:8787"]);
  });

  test("busy: a door still busy when the time runs out is reported busy; a door that does not answer is down (ISC-90)", async () => {
    let clock = 0;
    const busy = await waitUntilIdle({ url: "http://h/health", host: "h", timeoutMs: 1000, intervalMs: 300, fetchFn: async () => Response.json({ busy: true }), now: () => clock, sleep: async (ms) => { clock += ms; } });
    expect(busy).toBe("busy");
    expect(await waitUntilIdle({ url: "http://h/health", host: "h", timeoutMs: 1000, fetchFn: async () => { throw new Error("refused"); } })).toBe("down");
    // A door that answers without saying whether it is busy is not assumed idle.
    for (const answer of [new Response("no", { status: 421 }), new Response("not json")]) {
      clock = 0;
      expect(await waitUntilIdle({ url: "http://h/health", host: "h", timeoutMs: 1000, intervalMs: 300, fetchFn: async () => answer.clone(), now: () => clock, sleep: async (ms) => { clock += ms; } })).toBe("busy");
    }
  });

  test("busy: the wait reaches a real door's health with the Host header the door requires (ISC-90)", async () => {
    let seenHost = "";
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => { seenHost = req.headers.get("host") ?? ""; return Response.json({ status: "ok", busy: false, queued: 0 }); } });
    try {
      expect(await waitUntilIdle({ url: `http://127.0.0.1:${server.port}/health`, host: "100.64.0.1:8787", timeoutMs: 1000 })).toBe("idle");
      expect(seenHost).toBe("100.64.0.1:8787");
    } finally { server.stop(true); }
  });
});
