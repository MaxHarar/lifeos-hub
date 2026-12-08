/**
 * keys.ts: the hub's key file, read by the door itself and filtered to the names it may hold.
 *
 * The key file (~/hub-state/keys.env, written by deploy/push-keys.ts) is never handed to systemd as an
 * environment file: a line such as HUB_PRINCIPAL_LOGIN=... in it would then override the door's own
 * configuration. The door reads it and keeps only the names below; anything else is ignored and reported
 * by name, never by value.
 */
import { readFileSync } from "node:fs";

/** Must match deploy/hub-keys.txt, the list push-keys.ts copies. A test holds the two together. */
export const KEY_NAMES = ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"] as const;
export type KeyName = (typeof KEY_NAMES)[number];

/** The allowed keys in a key file. A missing or unreadable file is no keys. */
export function readKeys(path: string | undefined, allowed: readonly string[] = KEY_NAMES): { keys: Partial<Record<KeyName, string>>; ignored: string[] } {
  const keys: Record<string, string> = {}, ignored: string[] = [];
  if (!path) return { keys, ignored };
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return { keys, ignored }; }
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!m) continue;
    const name = m[1]!;
    if (!allowed.includes(name)) { ignored.push(name); continue; }
    let v = m[2]!.trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    if (v) keys[name] = v;
  }
  return { keys, ignored };
}
