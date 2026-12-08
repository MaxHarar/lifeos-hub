/**
 * Small pieces the door relies on to stay up and stay in charge of itself: the lock, the key file, and
 * log repair. Each is exercised through the door in door.test.ts too; these pin the rules down directly.
 */
import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEY_NAMES, readKeys } from "../door/keys";
import { JOB_KEYS } from "../memory/jobkeys";
import { bootId, parseLock, processStart, staleReason, takeLock } from "../door/lock";
import { repairTail } from "../door/jsonl";

const newDir = () => mkdtempSync(join(tmpdir(), "hub-hard-"));

describe("key file", () => {
  test("the key file cannot reconfigure the door: only the hub's own key names are read", () => {
    const f = join(newDir(), "keys.env");
    writeFileSync(f, ["HUB_PRINCIPAL_LOGIN=intruder@example.com", "HUB_SETTINGS_FILE=/tmp/none.json", "ELEVENLABS_API_KEY=k-123", 'export ELEVENLABS_VOICE_ID="v-9"', "PATH=/evil", "# a comment", ""].join("\n"));
    const { keys, ignored } = readKeys(f);
    expect(keys).toEqual({ ELEVENLABS_API_KEY: "k-123", ELEVENLABS_VOICE_ID: "v-9" });
    expect(ignored).toEqual(["HUB_PRINCIPAL_LOGIN", "HUB_SETTINGS_FILE", "PATH"]);
    expect(readKeys(join(newDir(), "absent.env"))).toEqual({ keys: {}, ignored: [] });
    expect(readKeys(undefined)).toEqual({ keys: {}, ignored: [] });
  });

  test("the door's key names are among the names push-keys copies, and are the door's entry in the job key table (ISC-239)", () => {
    const listed = readFileSync(join(import.meta.dir, "..", "deploy", "hub-keys.txt"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    for (const n of KEY_NAMES) expect(listed).toContain(n);
    expect(([...KEY_NAMES] as string[]).sort()).toEqual([...JOB_KEYS.door].sort());
  });
});

describe("lock", () => {
  const facts = (o: Partial<{ boot: string | null; alive: boolean; started: string | null; command: string | null }>) => ({
    boot: () => o.boot ?? "boot-now", alive: () => o.alive ?? true, started: () => o.started ?? "t1", command: () => o.command ?? null,
  });

  test("stale lock: a lock blocks only while its holder is the same living door on this boot (ISC-93)", () => {
    const rec = { pid: 4242, boot: "boot-now", started: "t1" };
    expect(staleReason(rec, facts({}))).toBeNull();
    expect(staleReason(rec, facts({ boot: "boot-later" }))).toBe("another boot");
    expect(staleReason(rec, facts({ alive: false }))).toBe("holder is gone");
    expect(staleReason(rec, facts({ started: "t2" }))).toBe("process id now belongs to another process");
    expect(staleReason(null, facts({}))).toBe("unreadable");
    // The old format, a bare process id: only a living process running door.ts holds it.
    const legacy = parseLock("4242");
    expect(legacy).toEqual({ pid: 4242, boot: null, started: null });
    expect(staleReason(legacy, facts({ command: "/home/hub/.bun/bin/bun /home/hub/hub/door/door.ts" }))).toBeNull();
    expect(staleReason(legacy, facts({ command: "/bin/zsh -c bun test test/door.test.ts" }))).toBe("holder is not a door");
    expect(staleReason(legacy, facts({ alive: false, command: "bun door.ts" }))).toBe("holder is gone");
    for (const bad of ["", "abc", "{}", '{"pid":-1}', '{"pid":"7"}']) expect(parseLock(bad)).toBeNull();
  });

  test("stale lock: on this machine, a living process with the recorded start time holds the lock and one with another does not (ISC-93)", async () => {
    expect(bootId()).not.toBeNull();
    expect(processStart(process.pid)).not.toBeNull();
    const child = spawn("sleep", ["30"]);
    try {
      await Bun.sleep(50);
      const pid = child.pid!;
      const path = join(newDir(), "door.lock");
      writeFileSync(path, JSON.stringify({ pid, boot: bootId(), started: processStart(pid) }));
      expect(() => takeLock(path)).toThrow(/another door \(pid \d+\) owns/);
      writeFileSync(path, JSON.stringify({ pid, boot: bootId(), started: "not when it started" }));
      expect(takeLock(path)).toMatchObject({ pid: process.pid, boot: bootId(), started: processStart(process.pid) });
      expect(JSON.parse(readFileSync(path, "utf8")).pid).toBe(process.pid);
      expect(() => takeLock(path)).toThrow(/already has a door open/);
    } finally { child.kill(); }
  });
});

describe("log repair", () => {
  test("torn then append: a torn last line is cut off, a whole one gets its newline, a clean log is left alone (ISC-91)", () => {
    const dir = newDir();
    const torn = join(dir, "a.jsonl"), whole = join(dir, "b.jsonl"), clean = join(dir, "c.jsonl");
    writeFileSync(torn, '{"a":1}\n{"b":');
    writeFileSync(whole, '{"a":1}\n{"b":2}');
    writeFileSync(clean, '{"a":1}\n');
    expect(repairTail(torn)).toBe("torn_line_dropped");
    expect(readFileSync(torn, "utf8")).toBe('{"a":1}\n');
    expect(repairTail(whole)).toBe("newline_added");
    expect(readFileSync(whole, "utf8")).toBe('{"a":1}\n{"b":2}\n');
    expect(repairTail(clean)).toBe("none");
    expect(repairTail(join(dir, "absent.jsonl"))).toBe("none");
  });
});
