/**
 * local-door.ts: runs a copy of the door on this Mac for the native app's checks (native PLAN § 14).
 *
 * It is the real door from `deploy/dev.ts serve`: the scripted runner, the voice stub, and every caller treated as
 * the principal. It binds 127.0.0.1 only, on a port from 4800 to 4899, with its state in a new temporary folder
 * that `stop()` deletes. It never touches the hub, the real thread, or `.harness/dev-state`.
 *
 * `source: "head"` runs the door as last committed instead of the working tree: `git archive HEAD` of
 * HUB/door and HUB/deploy into a temporary folder. That keeps a check stable while someone is mid-edit on the
 * door, and it is the door the hub runs until the next deploy.
 */
import { mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const HUB = join(import.meta.dir, "..", "..", "..");

export interface LocalDoor {
  /** `http://127.0.0.1:<port>`, the only address the Debug app accepts. */
  url: string;
  port: number;
  /** The throwaway state folder. */
  state: string;
  /** The door's log, inside `state` until it is deleted. */
  log: string;
  stop(): Promise<void>;
}

export function checkPort(port: number): void {
  if (!Number.isInteger(port) || port < 4800 || port > 4899) throw new Error(`port ${port} is outside 4800 to 4899`);
}

async function answers(url: string): Promise<boolean> {
  try { return (await fetch(`${url}/health`, { signal: AbortSignal.timeout(800) })).ok; } catch { return false; }
}

/** Which door runs: the working tree, or the last commit (see the file comment). */
export type DoorSource = "tree" | "head";

/** HUB/door and HUB/deploy as of the last commit, in a new temporary folder. Returns the HUB root inside it. */
function exportHead(): { root: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-door-head-"));
  const repo = join(HUB, "..");
  const tar = Bun.spawnSync(["git", "-C", repo, "archive", "--format=tar", "HEAD", "HUB/door", "HUB/deploy"]);
  if (tar.exitCode !== 0) throw new Error(`git archive failed: ${tar.stderr.toString()}`);
  writeFileSync(join(dir, "door.tar"), tar.stdout);
  const x = Bun.spawnSync(["tar", "-x", "-f", join(dir, "door.tar"), "-C", dir]);
  if (x.exitCode !== 0) throw new Error(`tar failed: ${x.stderr.toString()}`);
  return { root: join(dir, "HUB"), dir };
}

/** Starts a door and waits until `/health` answers. Refuses a port something already answers on. */
export async function startLocalDoor(port: number, env: Record<string, string> = {}, source: DoorSource = "tree"): Promise<LocalDoor> {
  checkPort(port);
  const exported = source === "head" ? exportHead() : null;
  const root = exported?.root ?? HUB;
  const url = `http://127.0.0.1:${port}`;
  if (await answers(url)) throw new Error(`something already answers on ${url}; not starting a second door`);
  const state = mkdtempSync(join(tmpdir(), "sentinel-door-"));
  const log = join(state, "door.log");
  const out = openSync(log, "a");
  const child = Bun.spawn([process.execPath, join(root, "deploy", "dev.ts"), "serve", "--port", String(port)], {
    cwd: root,
    env: { ...process.env, HUB_DEV_STATE: state, HUB_DEV_WINDOW_S: "120", ...env },
    stdin: "ignore", stdout: out, stderr: out,
  });
  const stop = async () => {
    child.kill("SIGTERM");
    const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(5000).then(() => false)]);
    if (!exited) { child.kill("SIGKILL"); await child.exited; }
    rmSync(state, { recursive: true, force: true });
    if (exported) rmSync(exported.dir, { recursive: true, force: true });
  };
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) {
      const text = await Bun.file(log).text();
      rmSync(state, { recursive: true, force: true });
      if (exported) rmSync(exported.dir, { recursive: true, force: true });
      throw new Error(`the local door exited (${child.exitCode}) before answering:\n${text.slice(-2000)}`);
    }
    if (await answers(url)) return { url, port, state, log, stop };
    await Bun.sleep(150);
  }
  let said = "";
  try { said = await (await fetch(`${url}/health`, { signal: AbortSignal.timeout(800) })).text(); } catch { /* no answer at all */ }
  await stop();
  throw new Error(`the local door on ${url} did not answer its health check in 15 s${said ? `; /health said ${said.slice(0, 200)}` : ""}`);
}
