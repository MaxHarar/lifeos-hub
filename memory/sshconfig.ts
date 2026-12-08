/**
 * sshconfig.ts: the hub's write alias in ~/.ssh/config, added and removed as one marked block.
 *
 * The stage A keygen appended the alias with `printf >>` and rollback R4 removed it with an awk rewrite that drops
 * every line from `Host <alias>` to the next `Host` line, whatever is there (security review L5, 2026-12-08). Now
 * the alias lives between two marker lines; adding is idempotent, removing touches only a block whose every line
 * is the one written, and each write is read back and compared. The legacy unmarked stanza (exactly the five lines
 * stage A wrote) is still recognised so a rollback can remove it. Anything else that names the alias is refused.
 */

export const beginMarker = (alias: string) => `# >>> lifeos-hub ${alias} >>>`;
export const endMarker = (alias: string) => `# <<< lifeos-hub ${alias} <<<`;
const stanza = (alias: string, key: string) => [`Host ${alias}`, "  HostName github.com", "  User git", `  IdentityFile ${key}`, "  IdentitiesOnly yes"];
export const aliasBlock = (alias: string, key: string): string[] => [beginMarker(alias), ...stanza(alias, key), endMarker(alias)];

const SAFE = /^[A-Za-z0-9._~/-]+$/;
export interface Edit { ok: boolean; text: string; detail: string }

/** Where our block or the legacy stanza sits, and whether anything else names the alias. */
function locate(lines: string[], alias: string, key: string): { block: [number, number] | null; legacy: number | null; stray: boolean; broken: string | null } {
  const b = lines.flatMap((l, i) => (l === beginMarker(alias) ? [i] : [])), e = lines.flatMap((l, i) => (l === endMarker(alias) ? [i] : []));
  let block: [number, number] | null = null, broken: string | null = null;
  if (b.length || e.length) {
    if (b.length !== 1 || e.length !== 1 || e[0] < b[0]) broken = `the markers for ${alias} are not one begin before one end`;
    else if (lines.slice(b[0], e[0] + 1).join("\n") !== aliasBlock(alias, key).join("\n")) broken = `the marked block for ${alias} was edited by hand`;
    else block = [b[0], e[0]];
  }
  const legacyLines = stanza(alias, key);
  let legacy: number | null = null;
  if (!block) for (let i = 0; i + legacyLines.length <= lines.length; i++) if (legacyLines.every((l, j) => lines[i + j] === l)) { legacy = i; break; }
  const hostLines = lines.flatMap((l, i) => (/^\s*Host\s/i.test(l) && l.trim().split(/\s+/).slice(1).includes(alias) ? [i] : []));
  const ours = block ? block[0] + 1 : legacy;
  const stray = hostLines.some((i) => i !== ours);
  return { block, legacy, stray, broken };
}

/** The config with the alias present exactly once. Unchanged when the block (or the legacy stanza) is already there. */
export function addAlias(text: string, alias: string, key: string): Edit {
  if (!SAFE.test(alias) || !SAFE.test(key)) return { ok: false, text, detail: "refusing an alias or key path with unexpected characters" };
  const lines = text.split("\n");
  const at = locate(lines, alias, key);
  if (at.broken) return { ok: false, text, detail: at.broken };
  if (at.stray) return { ok: false, text, detail: `another Host line names ${alias}; not editing` };
  if (at.block || at.legacy !== null) return { ok: true, text, detail: `${alias} already present` };
  const base = text === "" ? "" : text.endsWith("\n") ? text : `${text}\n`;
  const sep = base === "" || base.endsWith("\n\n") ? "" : "\n";
  return { ok: true, text: `${base}${sep}${aliasBlock(alias, key).join("\n")}\n`, detail: `${alias} added` };
}

/** The config without the alias. Only our block, or the exact legacy stanza, is removed; nothing else is touched. */
export function removeAlias(text: string, alias: string, key: string): Edit {
  if (!SAFE.test(alias) || !SAFE.test(key)) return { ok: false, text, detail: "refusing an alias or key path with unexpected characters" };
  const lines = text.split("\n");
  const at = locate(lines, alias, key);
  if (at.broken) return { ok: false, text, detail: at.broken };
  if (at.stray) return { ok: false, text, detail: `another Host line names ${alias}; not editing` };
  let from: number, to: number;
  if (at.block) [from, to] = at.block;
  else if (at.legacy !== null) { from = at.legacy; to = at.legacy + stanza(alias, key).length - 1; }
  else return { ok: true, text, detail: `${alias} already absent` };
  // Take one blank line that separated the block from what came before, so repeated add/remove does not grow the file.
  if (from > 0 && lines[from - 1] === "" && (to + 1 >= lines.length || lines[to + 1] === "")) from--;
  const out = [...lines.slice(0, from), ...lines.slice(to + 1)].join("\n");
  return { ok: true, text: out, detail: `${alias} removed` };
}

/** How the file is read and written: a local file in tests, the hub over SSH for real. */
export interface ConfigIo { read: () => string | null; write: (text: string) => boolean }

/**
 * Read, edit, write, read back. Holds only when the file afterwards is exactly the edited text and the alias
 * count is what the edit meant (1 after an add, 0 after a remove).
 */
export function editConfig(io: ConfigIo, edit: (text: string) => Edit, wantCount: 0 | 1, alias: string): Edit {
  const before = io.read();
  if (before === null) return { ok: false, text: "", detail: "could not read the ssh config" };
  const e = edit(before);
  if (!e.ok) return e;
  if (e.text !== before && !io.write(e.text)) return { ok: false, text: before, detail: `${e.detail}, but the write failed` };
  const after = io.read();
  if (after !== e.text) return { ok: false, text: after ?? "", detail: `${e.detail}, but the file read back differs from what was written` };
  const count = after.split("\n").filter((l) => /^\s*Host\s/i.test(l) && l.trim().split(/\s+/).slice(1).includes(alias)).length;
  if (count !== wantCount) return { ok: false, text: after, detail: `${e.detail}, but ${count} Host line(s) name ${alias} afterwards` };
  return { ok: true, text: after, detail: `${e.detail}; read back` };
}

/**
 * The hub's ~/.ssh/config over SSH. Bytes travel as base64 both ways, so no shell quoting or heredoc can change
 * them; an absent file reads as empty. A write goes to a temporary file at mode 0600 in the same folder and is moved
 * into place, so a failed write never leaves half a file.
 */
export function hubConfigIo(ssh: (script: string) => { ok: boolean; out: string }, file = "~/.ssh/config"): ConfigIo {
  if (!/^~?[A-Za-z0-9._/-]+$/.test(file)) throw new Error(`refusing the ssh config path ${file}`);
  return {
    read: () => {
      const r = ssh(`if [ -e ${file} ]; then echo "b64:$(base64 < ${file} | tr -d '\\n')"; else echo "b64:"; fi`);
      const m = /^b64:([A-Za-z0-9+/=]*)$/.exec(r.out.trim());
      return r.ok && m ? Buffer.from(m[1], "base64").toString("utf8") : null;
    },
    write: (text) => {
      const b64 = Buffer.from(text, "utf8").toString("base64");
      return ssh(`set -eu\nmkdir -p "$(dirname ${file})"\numask 077\nprintf %s '${b64}' | base64 -d > ${file}.lifeos-tmp\nchmod 600 ${file}.lifeos-tmp\nmv ${file}.lifeos-tmp ${file}`).ok;
    },
  };
}
