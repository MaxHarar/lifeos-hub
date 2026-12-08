/**
 * simulator.ts: one simulator at a time for the native checks (native PLAN § 14). It finds a simulator by name, boots
 * it, sets or clears its Face ID enrolment, matches a face, and shuts it down. Every command is `xcrun simctl`;
 * nothing here touches a real device.
 *
 * Face ID from the command line: the simulator's Features menu posts Darwin notifications, and `notifyutil` inside
 * the simulator posts the same ones. `com.apple.BiometricKit.enrollmentChanged` with state 1 or 0 enrols or clears;
 * `com.apple.BiometricKit_Sim.pearl.match` answers a waiting Face ID prompt with a matching face.
 */

export interface Simulator {
  udid: string;
  name: string;
  runtime: string;
}

interface Ran {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function simctl(args: string[], timeoutMs = 120_000): Ran {
  const p = Bun.spawnSync(["xcrun", "simctl", ...args], { timeout: timeoutMs });
  return { ok: p.exitCode === 0, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

function runtimeVersion(runtime: string): number[] {
  const m = /iOS-(\d+)-(\d+)(?:-(\d+))?$/.exec(runtime);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : [];
}

function newer(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

/** The available simulator with this exact name, or the first whose name matches the pattern, on the newest iOS runtime. */
export function findSimulator(name: string | RegExp): Simulator {
  const r = simctl(["list", "devices", "available", "-j"]);
  if (!r.ok) throw new Error(`simctl list failed: ${r.stderr.slice(0, 500)}`);
  const parsed: unknown = JSON.parse(r.stdout);
  if (typeof parsed !== "object" || parsed === null || typeof (parsed as { devices?: unknown }).devices !== "object") {
    throw new Error("simctl list answered without a devices object");
  }
  const devices = (parsed as { devices: Record<string, unknown> }).devices;
  let best: Simulator | null = null;
  for (const [runtime, list] of Object.entries(devices)) {
    if (!runtime.includes(".iOS-") || !Array.isArray(list)) continue;
    for (const d of list) {
      if (typeof d !== "object" || d === null) continue;
      const { name: n, udid } = d as { name?: unknown; udid?: unknown };
      if (typeof n !== "string" || typeof udid !== "string") continue;
      if (typeof name === "string" ? n !== name : !name.test(n)) continue;
      if (!best || newer(runtimeVersion(runtime), runtimeVersion(best.runtime))) best = { udid, name: n, runtime };
    }
  }
  if (!best) throw new Error(`no available simulator named ${String(name)}`);
  return best;
}

/** Boots the simulator (or finds it booted) and waits until it has finished booting. */
export function boot(sim: Simulator): void {
  const b = simctl(["boot", sim.udid]);
  if (!b.ok && !b.stderr.includes("current state: Booted")) throw new Error(`simctl boot failed: ${b.stderr.slice(0, 500)}`);
  const s = simctl(["bootstatus", sim.udid, "-b"], 600_000);
  if (!s.ok) throw new Error(`the simulator did not finish booting: ${s.stderr.slice(0, 500)}`);
}

function notify(sim: Simulator, args: string[]): void {
  const r = simctl(["spawn", sim.udid, "notifyutil", ...args], 30_000);
  if (!r.ok) throw new Error(`notifyutil ${args.join(" ")} failed: ${r.stderr.slice(0, 300)}`);
}

/** Enrols Face ID (true) or clears the enrolment (false). */
export function setFaceID(sim: Simulator, enrolled: boolean): void {
  notify(sim, ["-s", "com.apple.BiometricKit.enrollmentChanged", enrolled ? "1" : "0"]);
  notify(sim, ["-p", "com.apple.BiometricKit.enrollmentChanged"]);
}

/** Answers a waiting Face ID prompt with a matching face. With no prompt up, nothing happens. */
export function matchFace(sim: Simulator): void {
  notify(sim, ["-p", "com.apple.BiometricKit_Sim.pearl.match"]);
}

export function shutdown(sim: Simulator): void {
  simctl(["shutdown", sim.udid], 120_000);
}
