#!/usr/bin/env bun
/**
 * passkey.ts: open or close the window in which a passkey can be added to the hub (ISA ISC-110).
 *
 *   bun deploy/passkey.ts open      prints a one-time code; adding a passkey is allowed for 10 minutes, for one key
 *   bun deploy/passkey.ts close     shut it now
 *   bun deploy/passkey.ts status    how many passkeys the hub holds, and whether adding one is open
 *
 * The window is a file in the door's state folder that only this command writes, over SSH from the Mac.
 * Nothing reachable from a web page or from a Sentinel run can open it, which is the point: a passkey is
 * what proves an approval came from Max, so adding one must take more than being on the tailnet.
 * EXIT: 0 done · 1 the hub could not be reached or the command is unknown
 */
import { spawnSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { codeHash } from "../door/passkey";

const SSH = process.env.HUB_SSH ?? "hub";
const STATE = process.env.HUB_STATE ?? "$HOME/hub-state";
const MINUTES = 10;
const remote = (script: string, input?: string) => { const r = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", SSH, script], { encoding: "utf8", timeout: 30_000, input }); return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() }; };
const cmd = process.argv[2];

if (cmd === "open") {
  // The code is made here and never leaves this machine: the hub gets only a slow salted hash of it, on standard input.
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  // The door reads the window against the hub's clock, so the end time is counted from the hub's clock too.
  const hubNow = Number(remote("date +%s").out) * 1000;
  if (!Number.isFinite(hubNow) || hubNow <= 0) { console.error("[passkey] could not read the hub's clock"); process.exit(1); }
  const before = remote(`grep -c '"id"' ${STATE}/passkeys.json 2>/dev/null || true`).out || "0";
  const r = remote(`umask 077; cat > ${STATE}/passkey-enroll && echo ok`, (() => { const salt = randomBytes(16).toString("hex"); return JSON.stringify({ until: hubNow + MINUTES * 60_000, salt, hash: codeHash(code, salt), tries: 5 }); })());
  if (!r.ok || r.out !== "ok") { console.error(`[passkey] could not open: ${r.err || r.out}`); process.exit(1); }
  console.log(`[passkey] the hub holds ${before} passkey(s). Adding one is open for ${MINUTES} minutes, for one key.`);
  console.log(`[passkey] code: ${code}   (type it into the app's "Set up approvals" card)`);
} else if (cmd === "close") {
  const r = remote(`rm -f ${STATE}/passkey-enroll && echo ok`);
  if (!r.ok) { console.error(`[passkey] could not close: ${r.err}`); process.exit(1); }
  console.log("[passkey] adding a passkey is closed.");
} else if (cmd === "status") {
  const r = remote(`n=$(grep -c '"id"' ${STATE}/passkeys.json 2>/dev/null || true); until=$(jq -r '.until // 0' ${STATE}/passkey-enroll 2>/dev/null || echo 0); now=$(( $(date +%s) * 1000 )); echo "\${n:-0} $([ "\${until:-0}" -gt "$now" ] && echo open || echo closed)"`);
  if (!r.ok) { console.error(`[passkey] could not read: ${r.err}`); process.exit(1); }
  const [n, state] = r.out.split(" ");
  console.log(`[passkey] ${n} passkey(s) on the hub; adding one is ${state}.`);
} else { console.error("usage: bun deploy/passkey.ts open|close|status"); process.exit(1); }
