#!/usr/bin/env bun
/**
 * no-double-jobs.ts: ISC-9. No scheduled job with an outside side effect runs on both the Mac and the hub at once.
 *
 * Each pair below is one duty with a Mac job and its hub counterpart. A pair fails when the Mac job is loaded in
 * launchd and the hub unit is active in systemd at the same time. Read-only on both machines: `launchctl print`
 * on the Mac, `systemctl --user is-active` on the hub. A hub that does not answer fails the check, since the
 * intersection cannot be shown empty.
 *
 *   bun test/no-double-jobs.ts
 * EXIT: 0 no duty runs on both · 1 one does, or the hub did not answer
 */
import { spawnSync } from "node:child_process";

/** Mac LaunchAgent label → hub systemd unit doing the same duty. */
export const PAIRS: ReadonlyArray<{ duty: string; mac: string; hub: string }> = [
  { duty: "commit and push the memory record", mac: "com.lifeos.userbackup", hub: "hub-keeper.timer" },
];

export interface PairState { duty: string; mac: string; hub: string; macLoaded: boolean; hubActive: boolean | null }
/** The pairs running on both, or null when a hub state is unknown. */
export function doubled(states: PairState[]): PairState[] | null {
  if (states.some((s) => s.hubActive === null)) return null;
  return states.filter((s) => s.macLoaded && s.hubActive);
}

if (import.meta.main) {
  const uid = String(process.getuid?.());
  const units = PAIRS.map((p) => p.hub);
  const h = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", process.env.HUB_SSH ?? "hub", `for u in ${units.join(" ")}; do echo "$u $(systemctl --user is-active $u 2>/dev/null)"; done`], { encoding: "utf8", timeout: 60_000 });
  const hubLines = h.status === 0 ? (h.stdout ?? "").trim().split("\n") : [];
  const states: PairState[] = PAIRS.map((p) => {
    const line = hubLines.find((l) => l.startsWith(`${p.hub} `));
    return { ...p, macLoaded: spawnSync("launchctl", ["print", `gui/${uid}/${p.mac}`]).status === 0, hubActive: line ? line.slice(p.hub.length + 1).trim() === "active" : null };
  });
  for (const s of states) console.log(`${s.duty}: Mac ${s.mac} ${s.macLoaded ? "loaded" : "not loaded"}; hub ${s.hub} ${s.hubActive === null ? "unknown" : s.hubActive ? "active" : "not active"}`);
  const both = doubled(states);
  if (both === null) { console.log(`FAIL ISC-9  the hub did not answer (${(h.stderr ?? "").trim().split("\n")[0] || `exit ${h.status}`}); the check cannot show no duty runs twice`); process.exit(1); }
  console.log(both.length ? `FAIL ISC-9  running on both machines: ${both.map((s) => s.duty).join("; ")}` : "PASS ISC-9  no duty runs on both machines");
  process.exit(both.length ? 1 : 0);
}
