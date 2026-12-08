#!/usr/bin/env bun
/**
 * no-mac-secrets.ts: the ISC-7 check, run from the Mac. On the hub: no Mac `.env` file, no `.env.age`, no other
 * `.env` or `.env.*` file (other than .example, .sample, .template), no age identity, and no file outside
 * ~/hub-state/keys.env with a non-empty line for a name in the key file; plus the shell histories and journals
 * hold no NAME=value line. File names and counts only (memory/leakcheck.ts names); no matched line is printed.
 *
 *   bun test/no-mac-secrets.ts
 *
 * EXIT: 0 none found · 1 something found · 2 the check could not run
 */
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const SSH = process.env.HUB_SSH ?? "hub";
// Every name in the Mac's LifeOS .env (names only, from Secrets.ts), so a name that is not on the hub is checked too.
const env = { ...process.env };
delete env.LIFEOS_CONFIG_DIR;
const keys = spawnSync("bun", [join(homedir(), ".claude", "LIFEOS", "TOOLS", "Secrets.ts"), "keys"], { encoding: "utf8", env });
const macNames = (keys.stdout ?? "").split("\n").map((l) => l.trim()).filter((l) => /^[A-Z][A-Z0-9_]*$/.test(l));
if (!macNames.length) { console.log("ERROR ISC-7: could not list the Mac's .env names"); process.exit(2); }
const r = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", SSH, `~/.bun/bin/bun ~/hub/memory/leakcheck.ts names --also ${macNames.join(",")}`], { encoding: "utf8", timeout: 900_000 });
const out = (r.stdout ?? "").trim();
console.log(out || (r.stderr ?? "").trim().split("\n").at(-1));
console.log(r.status === 0 ? "PASS ISC-7" : r.status === 1 ? "FAIL ISC-7" : "ERROR ISC-7: the check could not run");
process.exit(r.status === 0 ? 0 : r.status === 1 ? 1 : 2);
