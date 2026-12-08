#!/usr/bin/env bun
/**
 * push-keys.ts: copy the named keys, and only those, from this Mac's env file to the hub's key file.
 *
 *   bun deploy/push-keys.ts            copy every name in deploy/hub-keys.txt (run by the principal)
 *   bun deploy/push-keys.ts --check    compare names and file mode only; reads no value, changes nothing
 *
 * The hub never gets the Mac's env file or its seal. It gets one file, ~/hub-state/keys.env, mode 0600,
 * holding exactly the names listed in hub-keys.txt. Values travel over SSH on stdin and are never
 * printed, never put in an argument, never written to a temporary file on this Mac.
 *
 * Moving a secret off this Mac is the principal's act: he runs the copy himself.
 * EXIT: 0 hub holds exactly the listed names · 1 a name is missing here or the copy failed
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = join(dirname(import.meta.path), "..");
const HOST = process.env.HUB_SSH ?? "hub";
const ENV_FILE = process.env.LIFEOS_SECRETS_ENV ?? join(homedir(), ".claude", ".env");
const names = readFileSync(join(ROOT, "deploy", "hub-keys.txt"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const ssh = (script: string, input?: string) => spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", HOST, script], { encoding: "utf8", input, timeout: 60_000 });

/** Names and mode of the hub's key file. Reads no value. */
function remoteState(): { names: string[]; mode: string } {
  const out = ssh("[ -f ~/hub-state/keys.env ] && { cut -d= -f1 ~/hub-state/keys.env | sort | tr '\\n' ' '; echo; stat -c %a ~/hub-state/keys.env; }").stdout.trim().split("\n");
  return { names: (out[0] ?? "").split(" ").filter(Boolean), mode: out[1] ?? "absent" };
}
const exact = (s: { names: string[]; mode: string }) => s.mode === "600" && s.names.join(" ") === [...names].sort().join(" ");

if (process.argv.includes("--check")) {
  const s = remoteState();
  console.log(`hub key file: mode ${s.mode}, names: ${s.names.join(", ") || "none"}; expected: ${[...names].sort().join(", ")}`);
  process.exit(exact(s) ? 0 : 1);
}

const values = new Map<string, string>();
for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
  const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (!m || !names.includes(m[1]!)) continue;
  let v = m[2]!.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  else v = v.replace(/\s+#.*$/, "");
  if (v) values.set(m[1]!, v);
}
const missing = names.filter((n) => !values.has(n));
if (missing.length) { console.error(`[push-keys] not set on this Mac: ${missing.join(", ")}`); process.exit(1); }

const body = names.map((n) => `${n}=${values.get(n)}`).join("\n") + "\n";
const r = ssh("umask 077; mkdir -p ~/hub-state && cat > ~/hub-state/keys.env.tmp && mv ~/hub-state/keys.env.tmp ~/hub-state/keys.env && chmod 600 ~/hub-state/keys.env", body);
if (r.status !== 0) { console.error(`[push-keys] copy failed: ${r.stderr.trim().split("\n").at(-1)}`); process.exit(1); }
const s = remoteState();
console.log(`[push-keys] hub key file: mode ${s.mode}, names: ${s.names.join(", ")}`);
process.exit(exact(s) ? 0 : 1);
