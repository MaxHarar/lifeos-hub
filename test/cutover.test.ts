/**
 * cutover.test.ts: HUB/memory/cutover.ts without touching either machine (ISC-253).
 *
 * Go/no-go parsing: Max's rulings and the floor from the ISA, the rehearsal logs (G2, G11, G12), the journal (G0)
 * and whether C6's live checks exist (G16).
 * The cutover itself, transactional: C1 to C7 run against a scratch git repo and injected runners for launchctl,
 * ssh and the bun scripts, so every failure point can be forced and what is undone can be read back.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { c6Ready, C6_LIVE, type Deps, DISABLED_PUSH_URL, floorGib, GATED_DECISIONS, journalGate, liveVerdict, privacyVerdict, readJournal, rehearsalEvidence, rulings, runCutover, STEPS, undo, writeKeyCheck } from "../memory/cutover";
import { type DeployKey, sshFingerprint } from "../memory/deploykey";
import * as pushguard from "../memory/pushguard";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe("go no-go: rulings from the ISA (G11, G12)", () => {
  test("only lines with `ruling:` and a decision number count; lists of numbers are read", () => {
    const isa = [
      "- 2026-12-07 22:10 ET: ruling: \"mke the hub the single writer\". This settles milestone 2.",
      "- 2026-12-07 22:10 ET: Cutover waits for Max: decision 4, decision 9 are his.",
      "- 2026-12-09 10:00 ET: ruling (decision 1): \"yes, add the key\"",
      "- 2026-12-09 10:05 ET: ruling: decisions 2, 4 and 9: \"accept the risk; keep holding; yes\"",
      "- 2026-12-09 10:06 ET: ruling: decision 13: \"floor 15 GiB\"",
    ].join("\n");
    const r = rulings(isa);
    expect([...r.keys()].sort((a, b) => a - b)).toEqual([1, 2, 4, 9, 13]);
    expect(floorGib(isa)).toBe(15);
    expect(GATED_DECISIONS.filter((d) => !r.has(d))).toEqual([5, 6, 7, 14]);
  });

  test("the real ISA parses, and only design decision numbers (1 to 14) come out of it", async () => {
    const isa = await Bun.file(join(import.meta.dir, "..", "ISA.md")).text();
    for (const n of rulings(isa).keys()) expect(n >= 1 && n <= 14).toBe(true);
  });
});

describe("go no-go: rehearsal evidence (G2)", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-cutover-"));
  dirs.push(dir);
  const up = "rollback run, profile rehearsal\nok   R1 pre: x\nevery step held; pending: none; log x\n";
  const down = "rollback run, profile rehearsal\nok   R2 pre: hub does not answer | pending: resume-hub\nevery step held; pending: R2, R4, R7; log x\n";
  const resume = "rollback resume, profile rehearsal\nok   R2 pre: m2\nevery step held; pending: none; log x\n";

  test("needs a hub-up run, a hub-down run and a later resume that ends with nothing pending", () => {
    expect(rehearsalEvidence(dir)).toEqual({ hubUp: null, hubDown: null, resume: null });
    writeFileSync(join(dir, "rollback-20261208T010000Z.log"), up);
    writeFileSync(join(dir, "rollback-20261208T020000Z.log"), down);
    expect(rehearsalEvidence(dir).resume).toBeNull();
    writeFileSync(join(dir, "rollback-20261208T030000Z.log"), resume);
    writeFileSync(join(dir, "rollback-20261208T040000Z-dry.log"), up);
    expect(rehearsalEvidence(dir)).toEqual({ hubUp: "rollback-20261208T010000Z.log", hubDown: "rollback-20261208T020000Z.log", resume: "rollback-20261208T030000Z.log" });
  });

  test("a hub-down run with a failed step does not count", () => {
    const d2 = mkdtempSync(join(tmpdir(), "hub-cutover-"));
    dirs.push(d2);
    writeFileSync(join(d2, "rollback-20261208T020000Z.log"), down.replace("ok   R2", "FAIL R2"));
    writeFileSync(join(d2, "rollback-20261208T030000Z.log"), resume);
    expect(rehearsalEvidence(d2).hubDown).toBeNull();
  });
});

// ── The cutover, transactional ──────────────────────────────────────────────

const HUB_TEST = join(import.meta.dir, "..");
type Call = { cmd: string; args: string[]; env?: Record<string, string> };
interface Harness { d: Deps; calls: Call[]; lines: string[]; repo: string; state: string; job: { loaded: boolean; enabled: boolean } }

/**
 * A scratch Mac repo (with a bare "origin"), a scratch window state folder, and fakes for launchctl, ssh and the bun
 * scripts. git runs for real against the scratch repo; the push guard is the real one.
 */
/** A well-formed ed25519 public key line with random key bytes (no private half exists). */
function pubKey(): string {
  const t = Buffer.from("ssh-ed25519"), k = Buffer.from(Array.from({ length: 32 }, () => Math.floor(Math.random() * 256))), len = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  return `ssh-ed25519 ${Buffer.concat([len(t.length), t, len(k.length), k]).toString("base64")} hub-write`;
}
const HUB_PUB = pubKey(), STRANGER_PUB = pubKey();
const KEY_ID = "4242", KEY_TITLE = "hub-write-memory", REPO = "owner-x/memory-x";
const githubKeys = (): DeployKey[] => [{ id: 4242, title: KEY_TITLE, key: HUB_PUB, read_only: false }, { id: 7, title: "hub-read", key: STRANGER_PUB, read_only: true }];

function harness(o: {
  bootoutSticks?: boolean; guardInstallFails?: boolean; installHubFails?: boolean;
  liveOut?: string; rollbackExits?: Array<number | { code: number; out: string }>; tick?: string; keys?: DeployKey[];
} = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), "hub-cutover-run-"));
  dirs.push(root);
  const repo = join(root, "mac"), bare = join(root, "github.git"), state = join(root, "wstate");
  const g = (cwd: string, args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  g(root, ["init", "-q", "--bare", "-b", "main", bare]);
  g(root, ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "a.md"), "a\n");
  g(repo, ["add", "-A"]); g(repo, ["commit", "-qm", "seed"]);
  g(repo, ["remote", "add", "origin", bare]);
  // The repo's own pre-push (the private check in the real repo): it must still run after the guard.
  writeFileSync(join(repo, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "m2-cutover.json"), JSON.stringify({ keyId: KEY_ID, keyTitle: KEY_TITLE, repo: REPO }));
  const keys = o.keys ?? githubKeys();
  const job = { loaded: true, enabled: true };
  const calls: Call[] = [], lines: string[] = [];
  const clock = { t: Date.parse("2026-12-09T15:00:00Z") };
  const rollbackExits = [...(o.rollbackExits ?? [0])];
  const ok = (out = "") => ({ ok: true, out, err: "", code: 0 });
  const no = (err: string, code = 1) => ({ ok: false, out: "", err, code });
  const d: Deps = {
    userDir: repo, windowState: state, hubDir: "/scratch/HUB", memoryDir: "/scratch/HUB/memory", bun: "bun-fake", uid: "501", home: root,
    exec: (cmd, args, opts = {}) => {
      calls.push({ cmd, args, env: opts.env });
      if (cmd === "gh") return args.join(" ") === `api --paginate repos/${REPO}/keys` ? ok(JSON.stringify(keys)) : no(`unexpected gh ${args.join(" ")}`);
      if (cmd === "git") { const r = spawnSync("git", args, { cwd: opts.cwd, encoding: "utf8" }); return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), code: r.status ?? -1 }; }
      if (cmd === "launchctl") {
        const [verb, target = ""] = args;
        const backup = target.endsWith("com.lifeos.userbackup") || target.endsWith("com.lifeos.userbackup.plist") || args[2]?.endsWith("com.lifeos.userbackup.plist");
        if (verb === "print") return backup && job.loaded ? ok("state = not running") : no("not found", 113);
        if (verb === "print-disabled") return ok(job.enabled ? "" : '\t"com.lifeos.userbackup" => disabled');
        if (verb === "disable" && backup) { job.enabled = false; return ok(); }
        if (verb === "enable" && backup) { job.enabled = true; return ok(); }
        if (verb === "bootout" && backup) { if (!o.bootoutSticks) job.loaded = false; return ok(); }
        if (verb === "bootstrap" && backup) { job.loaded = true; return ok(); }
        return no("unexpected launchctl call");
      }
      if (cmd === "bun-fake") {
        const script = basename(args[0] ?? "");
        if (script === "backup.ts") return ok("ok");
        if (script === "install-hub.ts") {
          if (opts.env?.HUB_M2_CUTOVER !== "1") return no("[install-hub] FAILED at cutover: run only by memory/cutover.ts after every go/no-go line holds");
          return o.installHubFails ? no("[install-hub] FAILED at cutover: the record clone is not at GitHub's main") : ok("[install-hub] cutover done on the hub");
        }
        if (script === "window.ts") return args[1] === "tick" ? ok(o.tick ?? '{"result":"shipped batch 7","seq":7}') : ok("loaded com.lifeos.memory-window, mode m2");
        if (script === "live.ts") { const out = o.liveOut ?? C6_LIVE.map((id) => `PASS ${id}  fine`).join("\n"); return { ok: !/^(FAIL|SKIP)/m.test(out), out, err: "", code: /^(FAIL|SKIP)/m.test(out) ? 1 : 0 }; }
        if (script === "no-double-jobs.ts") return ok("PASS ISC-9  no duty runs on both machines");
        if (script === "rollback.ts") {
          const next = rollbackExits.shift() ?? 0;
          if (typeof next !== "number") return { ok: next.code === 0, out: next.out, err: "", code: next.code };
          return next === 0 ? ok("ok   R8 pre:  | action: follow-ups printed | post: x\nevery step held; pending: none; log /logs/rollback.log") : { ok: false, out: "FAIL R3 pre: x | action: y | post: z\n1 step(s) failed; pending: R3, R6; log /logs/rollback.log", err: "", code: next };
        }
      }
      return no(`unexpected call ${cmd} ${args.join(" ")}`);
    },
    ssh: (cmd) => {
      calls.push({ cmd: "ssh", args: [cmd] });
      if (cmd === "git -C ~/lifeos-memory remote get-url --push origin") return ok(`gh-alias-rw:${REPO}.git`);
      if (cmd.startsWith("cat ") && cmd.endsWith(".pub")) return ok(HUB_PUB);
      if (cmd.includes("status=$(")) return ok(`status={"mode":"m2","applied":{"seq":7}}\ncommitter=keeper@hub.invalid\nmirror=equal\nprompt=${Math.floor(clock.t / 1000) + 60}`);
      if (cmd.includes("hub memory mode")) return ok("hub memory mode: absent (m1)\nhub hub-pull.timer: active\nhub hub-keeper.timer: absent inactive\nhub record origin: gh-lifeos-memory:example-owner/lifeos-memory.git\nhub door pid: 305645");
      if (cmd.includes("rev-parse HEAD")) return ok("a".repeat(40));
      if (cmd.includes("MainPID")) return ok("305645");
      return no("unexpected ssh");
    },
    out: (l) => lines.push(l),
    now: () => new Date(clock.t),
    sleep: (ms) => { clock.t += ms; },
    guard: o.guardInstallFails ? { ...pushguard, install: () => ({ ok: false, detail: "the guard is not in place after the write" }) } : pushguard,
  };
  return { d, calls, lines, repo, state, job };
}
const pushUrlOf = (repo: string) => spawnSync("git", ["config", "--get", "remote.origin.pushurl"], { cwd: repo, encoding: "utf8" }).stdout.trim();
const scripts = (h: Harness) => h.calls.filter((c) => c.cmd === "bun-fake").map((c) => `${basename(c.args[0])}${c.args[1] ? ` ${c.args[1]}` : ""}`);

describe("cutover cannot half cut over (ISC-253, defect 1)", () => {
  test("C4 hands install-hub.ts the cutover flag it requires; without it install-hub refuses after C1 to C3 already ran", () => {
    // The real install-hub.ts, pointed at a closed port, so it can only get as far as SSH: with the flag it passes
    // its gate and fails to connect; without it (the old C4) it refuses at the gate.
    const env = { HUB_SSH: "ssh://nobody@127.0.0.1:1" };
    const real = (extra: Record<string, string>) => spawnSync(process.execPath, [join(HUB_TEST, "memory", "install-hub.ts"), "--cutover"], { encoding: "utf8", env: { ...process.env, HUB_M2_CUTOVER: "", ...env, ...extra }, timeout: 60_000 });
    expect(real({}).stderr).toContain("run only by memory/cutover.ts");
    const h = harness();
    const c4 = STEPS.find((s) => s.id === "C4")!;
    const realExec: Deps["exec"] = (cmd, args, opts = {}) => { const r = spawnSync(process.execPath, [join(HUB_TEST, "memory", basename(args[0]!)), ...args.slice(1)], { encoding: "utf8", env: { ...process.env, ...env, ...opts.env }, timeout: 60_000 }); return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), code: r.status ?? -1 }; };
    const r = c4.run({ ...h.d, exec: realExec }, { startedAt: new Date() });
    expect(r.ok).toBe(false);
    expect(r.detail).not.toContain("run only by memory/cutover.ts");
    expect(r.detail).toContain("install-hub.ts --cutover");
  }, 90_000);

  test("every step holding ends cut over: the journal says so, the push URL is dead, the guard is in, and the cutover commit is recorded", () => {
    const h = harness();
    const r = runCutover(h.d);
    expect(r.cutOver).toBe(true);
    expect(readJournal(h.state)?.outcome).toBe("cut over");
    expect(Object.values(readJournal(h.state)!.steps).every((s) => s === "done")).toBe(true);
    expect(h.calls.find((c) => c.cmd === "bun-fake" && basename(c.args[0]) === "install-hub.ts")?.env).toEqual({ HUB_M2_CUTOVER: "1" });
    expect(pushUrlOf(h.repo)).toBe(DISABLED_PUSH_URL);
    expect(pushguard.installed(h.repo)).toBe(true);
    expect(h.job).toEqual({ loaded: false, enabled: false });
    expect(JSON.parse(readFileSync(join(h.state, "m2-cutover.json"), "utf8")).commit).toBe("a".repeat(40));
    expect(scripts(h)).not.toContain("rollback.ts");
    expect(journalGate(h.state).ok).toBe(false);
  });

  test("a failure in C2 undoes C2 only: the backup job is enabled and loaded again, the hub is never asked to roll back", () => {
    const h = harness({ bootoutSticks: true });
    const r = runCutover(h.d);
    expect(r.cutOver).toBe(false);
    expect(r.rolledBack).toBe(true);
    expect(readJournal(h.state)).toMatchObject({ failed_step: "C2", outcome: "rolled back", steps: { C1: "done", C2: "failed" } });
    expect(h.job).toEqual({ loaded: true, enabled: true });
    expect(pushUrlOf(h.repo)).toBe("");
    expect(scripts(h)).toEqual(["backup.ts create", "backup.ts verify"]);
    expect(h.calls.some((c) => c.cmd === "ssh" && !c.args[0].includes("hub memory mode"))).toBe(false);
    expect(r.state).toContain("mac com.lifeos.userbackup: loaded");
    expect(r.state.some((l) => l.startsWith("hub memory mode"))).toBe(true);
    expect(journalGate(h.state).ok).toBe(true);
  });

  test("a failure in C3 undoes C3 then C2: push URL unset, guard gone, the previous pre-push back, the backup job back", () => {
    const h = harness({ guardInstallFails: true });
    pushguard.install(h.repo, h.state); // a half-written guard is what the undo must clear
    const r = runCutover(h.d);
    expect(r).toMatchObject({ cutOver: false, rolledBack: true });
    expect(readJournal(h.state)?.failed_step).toBe("C3");
    const undo = h.lines.filter((l) => /undo C[23]/.test(l));
    expect(undo.map((l) => l.match(/undo (C\d)/)![1])).toEqual(["C3", "C2"]);
    expect(pushUrlOf(h.repo)).toBe("");
    expect(pushguard.installed(h.repo)).toBe(false);
    expect(readFileSync(join(h.repo, ".git", "hooks", "pre-push"), "utf8")).toBe("#!/bin/sh\nexit 0\n");
    expect(h.job).toEqual({ loaded: true, enabled: true });
    expect(scripts(h)).not.toContain("rollback.ts");
  });

  test("a failure in C4 runs the real rollback and prints both machines' state; an incomplete rollback blocks every later run until --recover resumes it", () => {
    const h = harness({ installHubFails: true, rollbackExits: [1, 0] });
    const r = runCutover(h.d);
    expect(r).toMatchObject({ cutOver: false, rolledBack: false });
    expect(readJournal(h.state)).toMatchObject({ failed_step: "C4", outcome: "rollback incomplete" });
    expect(h.calls.filter((c) => c.cmd === "bun-fake" && basename(c.args[0]) === "rollback.ts").map((c) => c.args.slice(1))).toEqual([[]]);
    expect(h.lines.some((l) => l.startsWith("ROLLBACK INCOMPLETE"))).toBe(true);
    for (const l of ["mac com.lifeos.userbackup:", "mac push URL:", "mac push guard:", "hub memory mode:", "hub door pid:"]) expect(r.state.some((s) => s.startsWith(l))).toBe(true);
    const gate = journalGate(h.state);
    expect(gate.ok).toBe(false);
    expect(gate.evidence).toContain("--recover");
    const again = undo(h.d, readJournal(h.state)!);
    expect(again.rolledBack).toBe(true);
    expect(h.calls.filter((c) => c.cmd === "bun-fake" && basename(c.args[0]) === "rollback.ts").map((c) => c.args.slice(1))).toEqual([[], ["--resume"]]);
    expect(journalGate(h.state).ok).toBe(true);
  });

  test("C5 and C6 failures roll back too; C6 fails closed when a live check is missing, skipped or not built", () => {
    const quiet = harness({ tick: '{"result":"nothing to ship","seq":0}' });
    expect(runCutover(quiet.d)).toMatchObject({ cutOver: false, rolledBack: true });
    expect(readJournal(quiet.state)?.failed_step).toBe("C5");
    for (const liveOut of [
      C6_LIVE.filter((id) => id !== "ISC-236").map((id) => `PASS ${id}  fine`).join("\n") + "\nFAIL ISC-236  not built: must poll /health",
      C6_LIVE.map((id) => `${id === "ISC-250" ? "SKIP" : "PASS"} ${id}  fine`).join("\n"),
      "",
    ]) {
      const h = harness({ liveOut });
      expect(runCutover(h.d)).toMatchObject({ cutOver: false, rolledBack: true });
      expect(readJournal(h.state)?.failed_step).toBe("C6");
      expect(scripts(h)).toContain("rollback.ts");
    }
  });

  test("a cutover killed part way leaves its journal unfinished: G0 refuses, and the undo works from the journal", () => {
    const h = harness();
    pushguard.install(h.repo, h.state);
    spawnSync("git", ["config", "remote.origin.pushurl", DISABLED_PUSH_URL], { cwd: h.repo });
    h.job.loaded = false; h.job.enabled = false;
    mkdirSync(h.state, { recursive: true });
    writeFileSync(join(h.state, "cutover-journal.json"), JSON.stringify({ started_at: "2026-12-09T15:00:00.000Z", steps: { C1: "done", C2: "done", C3: "started" } }));
    expect(journalGate(h.state)).toMatchObject({ ok: false });
    expect(undo(h.d, readJournal(h.state)!).rolledBack).toBe(true);
    expect(pushUrlOf(h.repo)).toBe("");
    expect(pushguard.installed(h.repo)).toBe(false);
    expect(h.job).toEqual({ loaded: true, enabled: true });
  });
});

describe("C6 checks something (defect 2)", () => {
  test("the live verdict needs exit 0 and a PASS line for every id", () => {
    const pass = C6_LIVE.map((id) => `PASS ${id}  x`).join("\n");
    expect(liveVerdict(C6_LIVE, { ok: true, out: pass, err: "", code: 0 }).ok).toBe(true);
    expect(liveVerdict(C6_LIVE, { ok: true, out: "", err: "", code: 0 })).toEqual({ ok: false, missing: [...C6_LIVE] });
    expect(liveVerdict(["ISC-24"], { ok: true, out: "PASS ISC-243  x", err: "", code: 0 }).ok).toBe(false);
    expect(liveVerdict(C6_LIVE, { ok: false, out: pass, err: "", code: 1 }).ok).toBe(false);
  });

  test("live.ts fails, and says so, for an id it has no check for, without reaching the hub", () => {
    const live = (...ids: string[]) => spawnSync(process.execPath, [join(HUB_TEST, "test", "live.ts"), ...ids], { encoding: "utf8", env: { ...process.env, HUB_SSH: "ssh://nobody@127.0.0.1:1" }, timeout: 30_000 });
    const unknown = live("ISC-99999");
    expect(unknown.status).toBe(1);
    expect(unknown.stdout).toContain("FAIL ISC-99999  unknown");
    const notBuilt = live("ISC-224");
    expect(notBuilt.status).toBe(1);
    expect(notBuilt.stdout).toContain("FAIL ISC-224  not built");
    const list = JSON.parse(live("--list").stdout);
    for (const id of ["ISC-222", "ISC-235", "ISC-243", "ISC-250"]) expect(list.built).toContain(id);
    // G16 today: C6 cannot verify a cutover, so the gate is no-go and names what is missing.
    const ready = c6Ready(live("--list").stdout);
    expect(ready.ok).toBe(false);
    for (const id of ["ISC-224", "ISC-225", "ISC-236"]) expect(ready.evidence).toContain(id);
  }, 60_000);

  test("G16 is go only when every C6 id is built", () => {
    expect(c6Ready(JSON.stringify({ built: [...C6_LIVE], not_built: {} })).ok).toBe(true);
    expect(c6Ready("not json").ok).toBe(false);
  });
});

describe("the write key is matched before the hub becomes the writer (review M5)", () => {
  test("C3K confirms the key at GitHub and records its fingerprint and repo for rollback R3", () => {
    const h = harness();
    expect(runCutover(h.d).cutOver).toBe(true);
    const rec = JSON.parse(readFileSync(join(h.state, "m2-cutover.json"), "utf8"));
    expect(rec).toMatchObject({ keyId: KEY_ID, keyTitle: KEY_TITLE, repo: REPO, keyFingerprint: sshFingerprint(HUB_PUB) });
  });

  test("a recorded id whose key at GitHub is not the hub's stops the cutover before the hub is touched, and C3 and C2 are undone", () => {
    for (const keys of [
      [{ id: 4242, title: KEY_TITLE, key: STRANGER_PUB, read_only: false }],
      [{ id: 4242, title: "ci", key: HUB_PUB, read_only: false }],
      [{ id: 4242, title: KEY_TITLE, key: HUB_PUB, read_only: true }],
      [{ id: 9, title: KEY_TITLE, key: HUB_PUB, read_only: false }],
      [...githubKeys(), { id: 77, title: "another writer", key: STRANGER_PUB, read_only: false }],
    ]) {
      const h = harness({ keys });
      const before = readFileSync(join(h.state, "m2-cutover.json"), "utf8");
      const r = runCutover(h.d);
      expect(r).toMatchObject({ cutOver: false, rolledBack: true });
      expect(readJournal(h.state)?.failed_step).toBe("C3K");
      expect(scripts(h)).not.toContain("install-hub.ts --cutover");
      expect(scripts(h)).not.toContain("rollback.ts");
      expect(pushUrlOf(h.repo)).toBe("");
      expect(h.job).toEqual({ loaded: true, enabled: true });
      expect(readFileSync(join(h.state, "m2-cutover.json"), "utf8")).toBe(before);
    }
  });

  test("the hub record pushing to another repo than the one recorded is refused", () => {
    const h = harness();
    writeFileSync(join(h.state, "m2-cutover.json"), JSON.stringify({ keyId: KEY_ID, keyTitle: KEY_TITLE, repo: "owner-x/other" }));
    const k = writeKeyCheck(h.d);
    expect(k.ok).toBe(false);
    expect(k.detail).toContain("the cutover recorded owner-x/other");
  });
});

describe("private is told apart from gone (review L3)", () => {
  const run = (ok: boolean, out: string, err = "") => ({ ok, out, err, code: ok ? 0 : 1 });
  test("only an anonymous 404 plus a signed-in read that finds the repo private is private", () => {
    expect(privacyVerdict("404", run(true, "true")).answer).toBe("private");
    expect(privacyVerdict("404", run(false, "", "gh: Not Found (HTTP 404)"))).toMatchObject({ answer: "gone" });
    expect(privacyVerdict("404", run(true, "false")).answer).toBe("unknown");
    expect(privacyVerdict("200", run(true, "false")).answer).toBe("public");
    expect(privacyVerdict("000", run(true, "true")).answer).toBe("unknown");
  });
});

describe("the undo path trusts only a rollback that finished (review: undo fail-open 1 and 2)", () => {
  const rollbackArgs = (h: Harness) => h.calls.filter((c) => c.cmd === "bun-fake" && basename(c.args[0]) === "rollback.ts").map((c) => c.args.slice(1));

  test("exit 0 with steps still pending is not rolled back: G0 keeps refusing", () => {
    const h = harness({ installHubFails: true, rollbackExits: [{ code: 0, out: "every step held; pending: R2, R4, R7; log /logs/r.log" }] });
    expect(runCutover(h.d)).toMatchObject({ cutOver: false, rolledBack: false });
    expect(readJournal(h.state)).toMatchObject({ outcome: "rollback incomplete", rollback_loop_done: true });
    expect(journalGate(h.state).ok).toBe(false);
  });

  test("exit 0 without a summary line, or exit 3 with pending left, is incomplete too", () => {
    for (const run of [{ code: 0, out: "ok   R1 pre: x | action: y | post: z" }, { code: 3, out: "every step held; pending: R2; log /logs/r.log" }]) {
      const h = harness({ installHubFails: true, rollbackExits: [run] });
      expect(runCutover(h.d).rolledBack).toBe(false);
      expect(readJournal(h.state)?.outcome).toBe("rollback incomplete");
      expect(journalGate(h.state).ok).toBe(false);
    }
  });

  test("a rollback killed before its summary is run again in full, never resumed from a pending file it may not have finished", () => {
    const h = harness({ installHubFails: true, rollbackExits: [{ code: 137, out: "ok   R1 pre: x | action: y | post: z\nok   R2 pre: x | action: y | post: z" }, 0] });
    expect(runCutover(h.d).rolledBack).toBe(false);
    expect(readJournal(h.state)).toMatchObject({ outcome: "rollback incomplete", rollback_loop_done: false });
    expect(undo(h.d, readJournal(h.state)!).rolledBack).toBe(true);
    expect(rollbackArgs(h)).toEqual([[], []]);
    expect(journalGate(h.state).ok).toBe(true);
  });

  test("a rollback that finished its loop with steps pending is resumed, and only exit 0 plus 'pending: none' records rolled back", () => {
    const h = harness({ installHubFails: true, rollbackExits: [{ code: 3, out: "every step held; pending: R2, R4; log /logs/r.log" }, { code: 0, out: "every step held; pending: R4; log /logs/r.log" }, 0] });
    runCutover(h.d);
    expect(undo(h.d, readJournal(h.state)!).rolledBack).toBe(false);
    expect(undo(h.d, readJournal(h.state)!).rolledBack).toBe(true);
    expect(rollbackArgs(h)).toEqual([[], ["--resume"], ["--resume"]]);
  });
});
