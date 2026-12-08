/**
 * lock.ts: one door per state directory, and a dead door never locks the next one out.
 *
 * The lock file records who holds it: the process id, the machine's boot id, and the process's start
 * time. A process id alone is not enough, because after a crash or a reboot the same number can belong
 * to something else entirely (ISA ISC-93). The lock blocks a start only when its holder is provably the
 * same process that wrote it and that process is still alive on this boot.
 *
 * Boot id: /proc/sys/kernel/random/boot_id on Linux; on macOS the kernel's boot time (kern.boottime).
 * Start time: /proc/<pid>/stat on Linux; `ps -o lstart=` on macOS.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";

export interface LockRecord { pid: number; boot: string | null; started: string | null }

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

const read = (path: string): string | null => { try { return readFileSync(path, "utf8"); } catch { return null; } };
const run = (cmd: string, args: string[]): string | null => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 3000 });
  return r.status === 0 ? r.stdout.trim() || null : null;
};

/** An id that changes on every boot of this machine, or null when it cannot be read. */
export function bootId(): string | null {
  if (process.platform === "linux") return read("/proc/sys/kernel/random/boot_id")?.trim() || null;
  if (process.platform === "darwin") return run("sysctl", ["-n", "kern.boottime"])?.match(/sec = (\d+)/)?.[1] ?? null;
  return null;
}

/** When a process started, as an opaque string that differs for any two processes ever given the same id. */
export function processStart(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    const stat = read(`/proc/${pid}/stat`);
    // The command name in field 2 may hold spaces and parentheses, so fields are counted after the last ")".
    const rest = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
    return rest?.[19] ?? null; // field 22, starttime
  }
  return run("ps", ["-o", "lstart=", "-p", String(pid)]);
}

/** The command line of a process, or null. Used only for a lock written before start times were recorded. */
function commandLine(pid: number): string | null {
  if (process.platform === "linux") return read(`/proc/${pid}/cmdline`)?.replace(/\0/g, " ").trim() || null;
  return run("ps", ["-o", "command=", "-p", String(pid)]);
}

export function parseLock(text: string): LockRecord | null {
  const t = text.trim();
  if (/^\d+$/.test(t)) return { pid: Number(t), boot: null, started: null }; // the old format: a bare process id
  try {
    const r = JSON.parse(t) as Partial<LockRecord>;
    if (typeof r.pid !== "number" || !Number.isInteger(r.pid) || r.pid <= 0) return null;
    return { pid: r.pid, boot: typeof r.boot === "string" ? r.boot : null, started: typeof r.started === "string" ? r.started : null };
  } catch { return null; }
}

/** Why a lock does not block a start, or null when its holder is a live door. */
export function staleReason(rec: LockRecord | null, facts: { boot: () => string | null; alive: (pid: number) => boolean; started: (pid: number) => string | null; command: (pid: number) => string | null } = { boot: bootId, alive, started: processStart, command: commandLine }): string | null {
  if (!rec) return "unreadable";
  const boot = facts.boot();
  if (rec.boot && boot && rec.boot !== boot) return "another boot";
  if (!facts.alive(rec.pid)) return "holder is gone";
  if (rec.started !== null) return facts.started(rec.pid) === rec.started ? null : "process id now belongs to another process";
  return /(^|\/)door\.ts(\s|$)/.test(facts.command(rec.pid) ?? "") ? null : "holder is not a door";
}

/** Take the lock or throw. Returns the record written. */
export function takeLock(path: string): LockRecord {
  const mine: LockRecord = { pid: process.pid, boot: bootId(), started: processStart(process.pid) };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, JSON.stringify(mine));
      closeSync(fd);
      return mine;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const rec = parseLock(read(path) ?? "");
      if (rec && rec.pid === process.pid && (rec.started === null || rec.started === mine.started)) throw new Error(`this process already has a door open on ${path}`);
      const why = staleReason(rec);
      if (why === null) throw new Error(`another door (pid ${rec!.pid}) owns ${path}`);
      console.error(`[lock] taking over ${path}: ${why}`);
      if (existsSync(path)) rmSync(path, { force: true });
    }
  }
  throw new Error(`could not take the lock ${path}`);
}
