/**
 * risk.ts: the door's labels for what an approval card's action could do (native PLAN A2, ATTACK X11).
 *
 * Every card carries at least one label. File and web tools get a fixed label each; any other tool gets
 * "uses a tool". A Bash card always starts with "runs a command", and a conservative classifier adds what it
 * can read in the command itself: the network, deleting or overwriting files, sudo, secrets, and code it
 * cannot read at all. It errs toward labelling, because a label on a harmless command costs a second look
 * and a missing one costs trust. Every check runs twice, on the command as written and on a copy with its
 * quotes and backslashes taken out, so `c"u"rl` and `r\m` are read as curl and rm.
 *
 * What it cannot do: see inside a script file a command runs, follow a variable to its value, or know what
 * a program does with its arguments. So no label ever says safe, and a card with only "runs a command" means
 * the classifier matched nothing, never that nothing can happen. The card's own text is the action.
 */

export const RISK = {
  command: "runs a command",
  network: "reaches the network",
  destroys: "deletes or overwrites files",
  sudo: "uses sudo",
  secrets: "touches secrets",
  opaque: "could do anything: read every line",
  write: "writes a file",
  edit: "edits a file",
  web: "reads the web",
  tool: "uses a tool",
} as const;
export type RiskLabel = (typeof RISK)[keyof typeof RISK];

/** The fixed label of each tool other than Bash. A tool not named here gets RISK.tool. */
export const FIXED_LABELS: ReadonlyMap<string, RiskLabel> = new Map<string, RiskLabel>([
  ["Write", RISK.write], ["Edit", RISK.edit], ["MultiEdit", RISK.edit], ["NotebookEdit", RISK.edit],
  ["WebFetch", RISK.web], ["WebSearch", RISK.web],
]);

/** The labels a card shows, in the door's fixed order. */
export function riskLabels(tool: string, input: unknown): RiskLabel[] {
  if (tool !== "Bash") return [FIXED_LABELS.get(tool) ?? RISK.tool];
  const command = input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>).command : undefined;
  // A command the door cannot read as text is a command it cannot label: say so.
  if (typeof command !== "string") return [RISK.command, RISK.opaque];
  return [RISK.command, ...bashLabels(command)];
}

// ── The Bash classifier ─────────────────────────────────────────────────────

/** A name stands alone: not part of a longer name, a path segment's tail allowed (`/usr/bin/curl`). */
const B = String.raw`(?<![A-Za-z0-9_.\-])`;
const E = String.raw`(?![A-Za-z0-9_.\-])`;
const words = (names: string) => new RegExp(`${B}(?:${names})${E}`);
/** The rest of one simple command: up to the next separator. */
const REST = String.raw`[^;&|\n]*`;

const SHELLS = "sh|bash|zsh|dash|ksh|mksh|ash|fish|csh|tcsh|busybox";
const INTERPRETERS = String.raw`python[0-9.]*|pypy[0-9.]*|node|nodejs|bun|deno|perl[0-9.]*|ruby|php[0-9.]*|lua[0-9.]*|luajit|osascript|Rscript|pwsh|powershell|tclsh|jshell|groovy`;
const RUNNERS = `${SHELLS}|${INTERPRETERS}`;

const NETWORK: RegExp[] = [
  words("curl|wget|nc|ncat|netcat|ssh|scp|sftp|rsync|ftp|telnet|socat|dig|nslookup|ping6?|whois|traceroute|mtr|nmap|mosh|ssh-keyscan|ssh-copy-id|gh|aws|gcloud|gsutil|az|kubectl|docker|podman|http|https|xh|aria2c|lynx|w3m|tailscale|bunx|npx|pnpx|uvx"),
  new RegExp(`${B}git${E}${REST}\\s(?:push|pull|fetch|clone|ls-remote|submodule\\s+update|remote\\s+update)${E}`),
  // A package manager's first word after its flags: `bun install`, `apt-get -y install`, `go get`.
  new RegExp(`${B}(?:npm|pnpm|yarn|bun|pip[0-9.]*|pipx|uv|poetry|conda|mamba|brew|apt|apt-get|dnf|yum|apk|gem|cargo|go|deno|composer)${E}(?:\\s+-\\S+)*\\s+(?:install|i|ci|add|get|update|upgrade|download|sync|dlx|x|create|init)${E}`),
  new RegExp(`${B}openssl${E}${REST}\\ss_client${E}`),
  /\b(?:https?|ftps?|wss?|sftp|scp|ssh|git|rsync|telnet):\/\//i,
  /\/dev\/(?:tcp|udp)\//,
];

const DESTROYS: RegExp[] = [
  words(String.raw`rm|rmdir|unlink|shred|truncate|srm|wipe|mv|cp|mkfs(?:\.[a-z0-9]+)?`),
  new RegExp(`${B}dd${E}${REST}\\bof=`),
  new RegExp(`${B}ln${E}${REST}\\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)${E}`),
  new RegExp(`${B}sed${E}${REST}\\s(?:-[a-zA-Z]*i|--in-place)`),
  new RegExp(`${B}perl[0-9.]*${E}${REST}\\s-[a-zA-Z]*i`),
  new RegExp(`${B}rsync${E}${REST}\\s--(?:delete|remove-source-files)`),
  /(?:^|\s)-delete(?=$|[\s;&|)])/,
];
/**
 * `git` forms that throw work away. Read one simple command at a time, on what follows its first `git`: as one pattern
 * over the whole line this held one unbounded run inside another, and a long line of `git reset` froze the door for minutes.
 */
const GIT_WORD = new RegExp(`${B}git${E}`);
const GIT_DESTROYS = new RegExp(`\\s(?:reset${REST}\\s--hard|clean${REST}\\s-[a-zA-Z]*f|checkout${REST}\\s(?:--|\\.|-f|--force)(?=$|\\s)|restore${E}|switch${REST}\\s--discard-changes|stash\\s+(?:drop|clear)${E})`);
const gitDestroys = (text: string) => text.split(/[;&|\n]/).some((part) => { const m = GIT_WORD.exec(part); return m !== null && GIT_DESTROYS.test(part.slice(m.index + m[0].length)); });
/** The longest command the patterns are run on. They take time that grows with the square of the length, so a longer one gets every label unread. */
export const LABEL_LIMIT = 4096;

const SUDO = words("sudo|doas|pkexec|su|runas|run0");

const SECRETS: RegExp[] = [
  /(?:^|[^\w.-])\.ssh(?![\w.-])/,
  /\.env(?![A-Za-z0-9_])/,
  /\.envrc(?![\w-])/,
  /\bid_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?\b/,
  /\.aws\/credentials/, /\.netrc\b/, /\.credentials\.json\b/, /\.npmrc\b/, /\.pgpass\b/, /\.git-credentials\b/,
  /\.docker\/config\.json\b/, /\.kube\/config\b/, /\.gnupg\b/, /\.config\/gh\b/,
  /\/etc\/(?:shadow|gshadow|sudoers)\b/, /\/var\/lib\/tailscale\b/, /\/proc\/[^\s/]+\/environ\b/,
  /\bhub-state\b/, /\bhub-keys\b/,
  words("printenv"),
  // `env` on its own prints every variable the run can see; `env FOO=1 cmd` does not.
  new RegExp(`${B}env(?=\\s*(?:$|[|;&>)]))`),
];

const DECODER = new RegExp([
  `${B}base(?:64|32)${E}${REST}\\s(?:-[a-zA-Z]*[dD][a-zA-Z]*|--decode)${E}`,
  `${B}xxd${E}${REST}\\s-[a-zA-Z]*r`,
  `${B}uudecode${E}`,
  `${B}openssl${E}${REST}\\s-d${E}`,
  String.raw`${B}printf${E}${REST}\\(?:x[0-9a-fA-F]|[0-7]{1,3}|u[0-9a-fA-F])`,
  String.raw`${B}echo${E}\s+-[a-zA-Z]*e[a-zA-Z]*${REST}\\(?:x[0-9a-fA-F]|0?[0-7]{1,3})`,
].join("|"));
/** Where decoded text can become code: a substitution or a pipe. */
const CARRIER = /\$\(|`|\|/;

const OPAQUE: RegExp[] = [
  words("eval|exec"),
  /(?:^|[\s;&|(])(?:source|\.)\s+(?:<\(|\/dev\/(?:stdin|fd\/))/,
  // A shell given its code inline: -c (alone or among other flags), --command.
  new RegExp(`${B}(?:${SHELLS})${E}${REST}\\s(?:-[a-zA-Z]*c[a-zA-Z]*|--command|-s)(?=$|\\s)`),
  // An interpreter given its code inline.
  new RegExp(`${B}python[0-9.]*${E}${REST}\\s-[a-zA-Z]*c`),
  new RegExp(`${B}(?:node|nodejs|bun)${E}${REST}\\s(?:-[a-zA-Z]*[ep]|--eval|--print)(?=$|\\s|["'])`),
  new RegExp(`${B}deno${E}\\s+eval${E}`),
  new RegExp(`${B}(?:perl[0-9.]*|ruby|lua[0-9.]*|luajit|osascript|Rscript)${E}${REST}\\s-[a-zA-Z]*[eE]`),
  new RegExp(`${B}php[0-9.]*${E}${REST}\\s-[a-zA-Z]*r`),
  new RegExp(`${B}(?:pwsh|powershell)${E}${REST}\\s-(?:c|command|encodedcommand|e|ec)${E}`, "i"),
  new RegExp(`${B}[gmn]?awk${E}${REST}system\\s*\\(`),
  // Code from standard input, a here-document or a process substitution.
  new RegExp(`${B}(?:${RUNNERS})${E}${REST}(?:\\s-(?=$|\\s)|<<|\\s<\\()`),
  // A pipe into a shell or an interpreter, through sudo, env or xargs if need be.
  new RegExp(String.raw`\|\s*(?:(?:sudo|doas|env|command|exec|nohup|time|xargs)(?:\s+-\S+)*\s+)*(?:\S*/)?(?:${RUNNERS})${E}`),
  // ANSI-C quoting can spell any word without writing it.
  /\$'[^']*\\(?:x[0-9a-fA-F]|u[0-9a-fA-F]|U[0-9a-fA-F]|[0-7]{1,3})/,
  // A program named by a variable, or by a pattern the shell expands into a path.
  new RegExp(String.raw`(?:^|[;&|({\n!\x60]|\$\()\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:["']?\$\{?[\w!@#?*-]+\}?["']?)+(?=$|[\s;&|)])`),
];
// A program named by a pattern the shell expands into a path (`/bin/l?`, `/bin/[s]h`): the word where a command
// starts, or an assignment before it, holds a slash and later a `?`, a star or a `[`. Walked by hand: as one
// pattern this took 13 seconds on 4,096 characters of `{/`.
const STARTS = new Set([";", "&", "|", "(", "{", "\n", "!", "`"]);
const slashThenGlob = (w: string) => { const k = w.indexOf("/"); return k >= 0 && /[?*[]/.test(w.slice(k + 1)); };
export function globPathProgram(text: string): boolean {
  const space = /\s/, cut = /[;&|()]/, assign = /^[A-Za-z_]\w*=/;
  for (let i = 0; i < text.length; i++) {
    if (i > 0 && !STARTS.has(text[i - 1]!)) continue;
    let j = i;
    for (;;) {
      while (j < text.length && space.test(text[j]!)) j++;
      let e = j;
      while (e < text.length && !space.test(text[e]!)) e++;
      const token = text.slice(j, e), stop = token.search(cut);
      if (slashThenGlob(stop < 0 ? token : token.slice(0, stop))) return true;
      if (!assign.test(token) || e >= text.length) break;
      j = e;
    }
  }
  return false;
}

/** True when a `>` in the command writes a file from its start: not `>>`, not a descriptor copy, not /dev/null. */
export function truncatingRedirect(cmd: string): boolean {
  for (let i = 0; i < cmd.length; i++) {
    if (cmd[i] !== ">") continue;
    const prev = cmd[i - 1], next = cmd[i + 1];
    if (next === ">") { i++; continue; } // >> appends
    if (prev === ">" || prev === "<" || prev === "=" || prev === "-") continue; // part of >>, <> (read-write), =>, ->
    if (next === "(") continue; // >(cmd) is a process, not a file
    let j = i + 1;
    if (next === "|") j++; // >| forces a write
    if (cmd[j] === "&") {
      // >&2 and >&- copy or close a descriptor; >&file writes the file.
      if (/^&(?:[0-9]+|-)(?![\w./-])/.test(cmd.slice(j))) continue;
      j++;
    }
    while (cmd[j] === " " || cmd[j] === "\t") j++;
    const target = cmd.slice(j).match(/^[^\s;&|)]*/)![0].replace(/^["']|["']$/g, "");
    if (/^\/dev\/(?:null|stdout|stderr|tty|fd\/[0-9]+)$/.test(target)) continue;
    return true;
  }
  return false;
}

/** True when `tee` is given a file and not told to append: it writes that file from its start. */
export function teeOverwrites(cmd: string): boolean {
  for (const m of cmd.matchAll(/(?<![A-Za-z0-9_.\-])tee(?![A-Za-z0-9_.\-])([^;&|\n]*)/g)) {
    const args = m[1]!.trim().split(/\s+/).filter(Boolean);
    if (args.some((a) => a === "--append" || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(a))) continue;
    if (args.some((a) => !a.startsWith("-") && !/^\/dev\/(?:null|stdout|stderr|tty|fd\/[0-9]+)$/.test(a))) return true;
  }
  return false;
}

const any = (res: RegExp[], texts: string[]) => texts.some((t) => res.some((r) => r.test(t)));

/** The labels after "runs a command", in the door's order. */
export function bashLabels(command: string): RiskLabel[] {
  if (command.length > LABEL_LIMIT) return [RISK.network, RISK.destroys, RISK.sudo, RISK.secrets, RISK.opaque];
  // A backslash at the end of a line joins it to the next, as the shell does. The command is read both as written and
  // joined, so joining can only add labels: in a comment the shell does not join, and the next line still runs.
  const joined = command.replace(/\\\r?\n/g, "");
  const texts = [...new Set([command, joined].flatMap((t) => [t, t.replace(/["'\\]/g, "")]))];
  const out: RiskLabel[] = [];
  if (any(NETWORK, texts)) out.push(RISK.network);
  if (any(DESTROYS, texts) || texts.some((t) => gitDestroys(t) || truncatingRedirect(t) || teeOverwrites(t))) out.push(RISK.destroys);
  if (any([SUDO], texts)) out.push(RISK.sudo);
  if (any(SECRETS, texts)) out.push(RISK.secrets);
  // A backslash at a line's end can split any word across lines, and whether the shell joins it depends on comments
  // and quotes these patterns do not track: such a command is always called unreadable.
  if (/\\\r?\n/.test(command) || any(OPAQUE, texts) || texts.some((t) => globPathProgram(t) || (DECODER.test(t) && CARRIER.test(t)))) out.push(RISK.opaque);
  return out;
}
