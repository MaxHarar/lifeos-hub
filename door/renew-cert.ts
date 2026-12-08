#!/usr/bin/env bun
/**
 * renew-cert.ts: keep the hub's tailnet certificate current.
 *
 *   bun renew-cert.ts <tls-dir> --health <url> --host <host:port> [--wait <seconds>]
 *   bun renew-cert.ts <tls-dir> --no-restart
 *
 * Asks Tailscale for the certificate of this machine's own tailnet name. Tailscale returns the one it
 * has until renewal is due. When the certificate file changed, the door is restarted so it serves the new
 * one, but only once no run is in progress (ISA ISC-90). If the door stays busy past the wait, the restart
 * is left owed in a marker file and the next run of this job does it. --no-restart is for deploy, which
 * restarts the door itself.
 * EXIT: 0 current, or renewed and restarted · 1 the certificate could not be fetched · 3 restart still owed
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { waitUntilIdle } from "./idle";

const argv = process.argv.slice(2);
const dir = argv[0];
const opt = (k: string) => { const i = argv.indexOf(k); return i > 0 ? argv[i + 1] : undefined; };
const noRestart = argv.includes("--no-restart");
const health = opt("--health"), host = opt("--host"), waitS = Number(opt("--wait") ?? "1800");
if (!dir || (!noRestart && (!health || !host)) || !Number.isFinite(waitS) || waitS < 0) {
  console.error("usage: renew-cert.ts <tls-dir> (--health <url> --host <host:port> [--wait <seconds>] | --no-restart)");
  process.exit(1);
}
mkdirSync(dir, { recursive: true, mode: 0o700 });
const crt = join(dir, "hub.crt"), key = join(dir, "hub.key"), owed = join(dir, "restart-owed");
const digest = () => (existsSync(crt) ? createHash("sha256").update(readFileSync(crt)).digest("hex") : "");
const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8", timeout: 120_000 });

const status = run("tailscale", ["status", "--json"]);
let name = "";
try { name = status.status === 0 ? String((JSON.parse(status.stdout) as { Self?: { DNSName?: string } }).Self?.DNSName ?? "").replace(/\.$/, "") : ""; } catch { name = ""; }
if (!name) { console.error("[renew-cert] could not read this machine's tailnet name"); process.exit(1); }

const before = digest();
const got = run("tailscale", ["cert", "--cert-file", crt, "--key-file", key, name]);
if (got.status !== 0) { console.error(`[renew-cert] ${(got.stderr || got.stdout).trim().split("\n").at(-1)}`); process.exit(1); }
chmodSync(crt, 0o600); chmodSync(key, 0o600);
const changed = digest() !== before && before !== "";
if (noRestart) { console.log(`[renew-cert] certificate for ${name} is ${changed ? "renewed" : "current"}; restart left to the caller`); process.exit(0); }
if (!changed && !existsSync(owed)) { console.log(`[renew-cert] certificate for ${name} is current`); process.exit(0); }

writeFileSync(owed, new Date().toISOString() + "\n", { mode: 0o600 });
const idle = await waitUntilIdle({ url: health!, host: host!, timeoutMs: waitS * 1000, intervalMs: 10_000 });
if (idle === "busy") { console.error(`[renew-cert] certificate for ${name} renewed, but the door stayed busy for ${waitS} s; the restart is owed to the next run`); process.exit(3); }
run("systemctl", ["--user", "restart", "hub-door"]);
rmSync(owed, { force: true });
console.log(`[renew-cert] certificate for ${name} renewed; door restarted while idle`);
