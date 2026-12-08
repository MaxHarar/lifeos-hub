/**
 * autoapprove.ts: the actions that run on the hub without a card, because they only look.
 *
 * Max's word (2026-12-08): "auto approve more things ... it had too many approval gates". The four cards of the
 * night before were all read-only lookups in the memory folder (git log, grep, ls, find). This module says which
 * actions are that kind. Everything else still gets a card, exactly as before.
 *
 * It is an allowlist at every level. The first version named the bad flags of each program and read most of
 * the shell; a review the same morning showed eight ways through that (shortened GNU long options, `sed -e`,
 * a bare repository planted in the scratch folder, braces and patterns the shell rewrites, `cd` then a
 * relative path). So:
 *   - Shell: simple commands joined by && || ; | or a newline. A word is plain characters, a single-quoted
 *     string, or a double-quoted string with no `$`, backtick or backslash. No variables, no substitution, no
 *     assignment, no braces, no brackets, no backslash. The only redirects are 2>&1, 2>/dev/null, >/dev/null.
 *   - Programs: a fixed table. Each entry lists the exact flags it may be given. Any other flag, any shortened
 *     long option, any other program is a card.
 *   - Paths: only two kinds of folder are open at all. The memory folders the door names, which the run's
 *     account cannot write (checked on the hub, 2026-12-08), and the run's own scratch folder. Every file
 *     operand is resolved against every folder the command could be in, then looked at on disk: a link, or a
 *     file with a second name, anywhere on the way is a card. No `..`, nothing whose name starts with a dot.
 *     In the scratch folder, which the run can fill, there are no patterns and no searches of whole folders.
 *     A relative name is read only after the command's own `cd <absolute folder> &&`, because the shell keeps
 *     whatever folder an earlier command moved to.
 *     In a memory folder a `*` or `?` may appear only in the last part of a path and never first.
 *   - Tools: Read and Glob on open paths, Grep in the memory folders; Write and Edit only inside the scratch
 *     folder, only notes (.md, .txt, .csv), never to a hidden name, a link, or a CLAUDE.md.
 *
 * It errs toward the card: a refusal costs one tap. It does not make the run's account able to read more;
 * that account's file permissions (ISC-111) and the settings file's deny rules apply to these actions too.
 * Known and accepted: `grep -r` in a memory folder also reads hidden files inside it; a pattern or a diff of
 * two folders there follows a link Max himself committed (one on the hub, 2026-12-08: skills/find-skills, dangling, so it reads nothing); and a file could be
 * swapped for a link between the look and the run by something already running as the run's account.
 * Never auto-approved: the network, any interpreter or shell, git (it cannot open the memory folders as the
 * run's account, and anywhere else the run could plant a repository), awk, jq, xargs, sed beyond line ranges.
 */
import { lstatSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { bashLabels } from "./risk";

/** Why an action needs no card, in words for the approvals log. Null: it needs one. */
export type AutoRule = "read-only tool" | "scratch write" | "read-only command";
/** What is at a path, without following a link. `multi`: a regular file with more than one name. */
export type Kind = "none" | "dir" | "file" | "multi" | "link" | "error";
export interface AutoOpts {
  /** The run's own scratch folders: writes inside them need no card. The first is where a command starts. */
  scratchDirs: string[];
  /** Folders the run's account can read and cannot write. Only these and the scratch folders are open. */
  readDirs?: string[];
  /** Looks at a path on disk. The door passes `lookAt`. Without it nothing is open, since nothing can be checked. */
  lstat?: (path: string) => Kind;
}
/** The real look: lstat, so a link is seen as a link. */
export function lookAt(path: string): Kind {
  try {
    const s = lstatSync(path);
    return s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : s.isFile() ? (s.nlink > 1 ? "multi" : "file") : "error";
  } catch (e) { return (e as { code?: string }).code === "ENOENT" ? "none" : "error"; }
}

// ── Paths ───────────────────────────────────────────────────────────────────

/** A path part that starts with a dot and is not `.` alone: `.env`, `..x`, `..*`, and `..` itself. */
const HIDDEN = /(?:^|\/)\.[^/]/;
const CLOSED_ROOTS = /^(?:\/proc|\/sys|\/dev|\/etc|\/root|\/home|\/var|\/boot|\/run|\/mnt|\/media|\/lost\+found)(?:\/|$)/;

/** True when a word, read as a path, has no `..`, names nothing hidden and stays out of the closed parts of the machine. */
export function pathOk(word: string): boolean {
  if (/[\0\n\r]/.test(word)) return false;
  if (word.split("/").includes("..")) return false;
  let w = word;
  if (w === "~" || w.startsWith("~/")) w = w.slice(1) || "/"; // the run's own home: judged by what follows
  else if (w.startsWith("~")) return false; // ~user, ~+, ~-
  if (HIDDEN.test(w)) return false;
  if (w.startsWith("/") && CLOSED_ROOTS.test(w.replace(/\/+/g, "/"))) return false;
  return true;
}

/** True when nothing from `root` down to `target` is a link or a file with a second name. What does not exist yet is fine. */
function plain(root: string, target: string, opts: AutoOpts): boolean {
  const look = opts.lstat ?? ((): Kind => "error");
  if (look(root) !== "dir") return false;
  let at = root;
  for (const part of target === root ? [] : target.slice(root.length + 1).split("/")) {
    at += "/" + part;
    const k = look(at);
    if (k === "none" || k === "file") return true; // nothing below it can be reached
    if (k !== "dir") return false;
  }
  return true;
}
const below = (root: string, full: string) => full === root || full.startsWith(root + "/");

/**
 * An absolute path, already resolved: open to look at? Only inside a memory folder or a scratch folder.
 * `glob`: its last part is a pattern. `deep`: the program will read every file below it.
 */
/**
 * The two folder sets must be apart: a memory folder that is, holds or sits inside a scratch folder would be judged by
 * the memory rules (patterns and deep reads allowed) while the run can fill it. Set up that way, nothing is open.
 */
const apart = (opts: AutoOpts) => (opts.readDirs ?? []).every((r) => opts.scratchDirs.every((s) => { const a = resolve(r), b = resolve(s); return !below(a, b) && !below(b, a); }));
function openAbsolute(full: string, opts: AutoOpts, m: { glob?: boolean; deep?: boolean } = {}): boolean {
  if (!apart(opts)) return false;
  const target = m.glob ? full.slice(0, full.lastIndexOf("/")) : full;
  for (const d of opts.readDirs ?? []) {
    const root = resolve(d);
    if (below(root, full)) return below(root, target) && pathOk(full.slice(root.length + 1)) && plain(root, target, opts);
  }
  for (const d of opts.scratchDirs) {
    const root = resolve(d);
    // The run fills this folder, so no pattern (it could match a link) and no reading of everything below.
    if (below(root, full)) return !m.glob && !m.deep && pathOk(full.slice(root.length + 1)) && plain(root, full, opts);
  }
  return false;
}

interface Word { text: string; /** True when an unquoted * or ? is in it: the shell will replace the word. */ glob: boolean }

/** A file operand, judged in one folder the command could be in. `base` null: that folder is not known. */
function operandOk(w: Word, base: string | null, opts: AutoOpts, deep = false): boolean {
  const t = w.text;
  if (/[\0\n\r]/.test(t) || t.split("/").includes("..") || t.startsWith("~")) return false;
  if (w.glob) {
    const at = t.lastIndexOf("/");
    if (/^[*?]/.test(t) || /[*?]/.test(t.slice(0, at + 1))) return false; // never first, only in the last part
  }
  if (!isAbsolute(t) && base === null) return false;
  return openAbsolute(isAbsolute(t) ? resolve(t) : resolve(base!, t), opts, { glob: w.glob, deep });
}

// ── The shell reader ────────────────────────────────────────────────────────

class Refuse extends Error {}
const PLAIN = /[A-Za-z0-9_@%+=:,./^-]/;
type Sep = null | "&&" | "||" | ";" | "|";
interface Cmd { words: Word[]; /** What joined it to the command before. */ before: Sep }

/** The command as simple commands, each a list of words. Throws Refuse on anything it does not read. */
function read(s: string): Cmd[] {
  const out: Cmd[] = [];
  let i = 0, before: Sep = null;
  const fail = (): never => { throw new Refuse(); };
  const blanks = () => { while (s[i] === " " || s[i] === "\t") i++; };
  const lines = () => { blanks(); while (s[i] === "\n") { i++; blanks(); } };
  lines();
  while (i < s.length) {
    const words: Word[] = [];
    for (;;) {
      blanks();
      const c = s[i];
      if (c === undefined || c === ";" || c === "|" || c === "\n" || (c === "&" && s[i + 1] === "&")) break;
      // The three redirects that write nothing.
      const r = s.slice(i).match(/^(?:2>&1|2>[ \t]*\/dev\/null|1?>[ \t]*\/dev\/null)(?=$|[ \t\n;|&])/);
      if (r) { i += r[0].length; continue; }
      let text = "", glob = false, any = false;
      for (;;) {
        const d = s[i];
        if (d === undefined || d === " " || d === "\t" || d === "\n" || d === ";" || d === "|" || d === "&") break;
        if (d === "=" && !any) fail(); // zsh turns a word that starts with `=` into the path of that program (=ls)
        any = true;
        if (d === "'") {
          const end = s.indexOf("'", i + 1);
          if (end < 0) fail();
          // No line break inside a word: the record of a call that had no card is its text, and a quoted word
          // holding lines could make one command read as two.
          if (/[\n\r]/.test(s.slice(i + 1, end))) fail();
          text += s.slice(i + 1, end); i = end + 1;
        } else if (d === '"') {
          const end = s.indexOf('"', i + 1);
          if (end < 0) fail();
          const inner = s.slice(i + 1, end);
          if (/[$`\\!\n\r]/.test(inner)) fail(); // nothing the shell would fill in or unescape, and no line break
          text += inner; i = end + 1;
        } else if (d === "*" || d === "?") { glob = true; text += d; i++; }
        else if (d === "~") fail(); // the shell expands a tilde at the start of a word and after `=` or `:` (x=~/c); none is read
        else if (PLAIN.test(d)) { text += d; i++; }
        else fail(); // $ ` \ ( ) { } [ ] < > ! # and everything else
      }
      if (!any) fail();
      words.push({ text, glob });
    }
    if (words.length === 0) fail();
    if (words[0]!.text.includes("=")) fail(); // an assignment, alone or before a command
    out.push({ words, before });
    blanks();
    const two = s.slice(i, i + 2), one = s[i];
    if (two === "&&" || two === "||") { i += 2; before = two; lines(); if (i >= s.length) fail(); }
    else if (one === "|") { i++; if (s[i] === "&") fail(); before = "|"; blanks(); if (i >= s.length || s[i] === "\n") fail(); }
    else if (one === ";" || one === "\n") { i++; before = ";"; lines(); }
    else if (i < s.length) fail();
  }
  return out;
}

// ── The programs that only print ────────────────────────────────────────────

interface Spec {
  /** Short flags that take no value, as letters. */ short?: string;
  /** Short flags that take a value: `-n 5` or `-n5`. */ shortVal?: string;
  /** Long flags, exact, no value. */ long?: string[];
  /** Long flags given as `--name=value`, exact name. */ longVal?: string[];
  /** `-5`, as head and tail take it. */ digits?: boolean;
  /** The most operands (words that are not flags). */ max?: number;
  /** The first operand is a search pattern, not a path. */ pattern?: boolean;
  /** No operand is a path (sets, names, text). */ text?: boolean;
  /** Every operand is a plain program name with no slash, so it cannot ask whether a path exists. */ bare?: boolean;
}
interface Parsed { operands: Word[]; values: string[]; /** The short flags given. */ shorts: string }

/** The operands and flag values when every flag is on the program's list; null otherwise. */
function parse(spec: Spec, args: Word[]): Parsed | null {
  const operands: Word[] = [], values: string[] = [];
  let onlyOperands = false, shorts = "";
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!, a = w.text;
    if (onlyOperands || !a.startsWith("-")) { operands.push(w); continue; }
    if (w.glob || a === "-") return null; // a flag the shell would rewrite; standard input as a file
    if (a === "--") { onlyOperands = true; continue; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq < 0) { if (!spec.long?.includes(a)) return null; continue; }
      if (!spec.longVal?.includes(a.slice(0, eq))) return null;
      values.push(a.slice(eq + 1)); continue;
    }
    if (spec.digits && /^-[0-9]+$/.test(a)) continue;
    for (let k = 1; k < a.length; k++) {
      const ch = a[k]!;
      shorts += ch;
      if (spec.short?.includes(ch)) continue;
      if (!spec.shortVal?.includes(ch)) return null;
      const rest = a.slice(k + 1);
      if (rest !== "") values.push(rest);
      else { const next = args[++i]; if (!next || next.glob) return null; values.push(next.text); }
      break;
    }
  }
  if (spec.max !== undefined && operands.length > spec.max) return null;
  return { operands, values, shorts };
}

const SPECS: ReadonlyMap<string, Spec> = new Map<string, Spec>([
  ["ls", { short: "alhtrS1dRFAp" }],
  ["cat", { short: "n" }],
  ["head", { shortVal: "nc", digits: true }],
  ["tail", { shortVal: "nc", digits: true }],
  ["wc", { short: "lwcm" }],
  ["pwd", { max: 0 }],
  ["whoami", { max: 0 }],
  ["id", { max: 0, short: "un" }],
  ["hostname", { max: 0 }],
  ["uname", { max: 0, short: "asrm" }],
  ["true", { max: 0 }],
  ["false", { max: 0 }],
  ["which", { text: true, bare: true }],
  ["file", {}],
  ["stat", { shortVal: "c" }],
  ["du", { short: "shac", shortVal: "d" }],
  ["df", { short: "h" }],
  ["basename", { max: 2, text: true }],
  ["dirname", { text: true }],
  ["realpath", {}],
  ["tr", { short: "dsc", max: 2, text: true }],
  ["cut", { shortVal: "dfc" }],
  ["nl", {}],
  ["tac", {}],
  ["sort", { short: "rnufhVb", shortVal: "kt" }],
  ["uniq", { short: "cdui", max: 1 }],
  ["diff", { short: "uq", max: 2 }],
  ["sha256sum", {}],
  ["grep", { short: "rinlLcvEFwxohHIsq", shortVal: "ABCm", longVal: ["--include", "--exclude", "--exclude-dir"], pattern: true }],
  // No -g: a glob that matches a file makes rg read it even when it is hidden or ignored (`-g '*env'` reads .env).
  ["rg", { short: "nilcvwFSsoN", shortVal: "ABCm", long: ["--no-heading"], pattern: true }],
]);

/** What a program's own check gives back: the operands to judge as paths, or null for a card. */
type Check = (args: Word[]) => Word[] | null;
const noGlob = (args: Word[]) => args.every((w) => !w.glob);

/** `echo` prints its words. A pattern would list file names, so none. */
const echo: Check = (args) => (noGlob(args) ? [] : null);

/** `date` with at most one `+FORMAT`, and -u. Nothing that sets the clock or reads a file. */
const date: Check = (args) => (noGlob(args) && args.every((w) => w.text === "-u" || /^\+[A-Za-z0-9%:_ .,\/-]*$/.test(w.text)) && args.filter((w) => w.text.startsWith("+")).length <= 1 ? [] : null);

/** `sed -n '<lines>p' file...`: prints line ranges and does nothing else. */
/** The most files or folders one line may name, over all its commands. */
const MAX_PATHS = 12;
const SED_PRINT = /^(?:[0-9]+|\$)(?:,(?:[0-9]+|\$))?p$/;
const sed: Check = (args) => {
  if (args.length < 2 || args[0]!.text !== "-n" || !noGlob(args)) return null;
  // One range only: each further `;` part prints the input again, and stages in a pipe would multiply that.
  if (!SED_PRINT.test(args[1]!.text.trim())) return null;
  const files = args.slice(2);
  return files.some((f) => f.text.startsWith("-")) ? null : files;
};

/** `test` with file and string checks only. Never -v, -o, -a or anything that evaluates. */
const TEST_FILE = new Set(["-f", "-d", "-e", "-s", "-r"]), TEST_STRING = new Set(["-n", "-z"]);
const TEST_BINARY = new Set(["=", "-eq", "-ne", "-gt", "-lt", "-ge", "-le"]);
const test: Check = (args) => {
  if (!noGlob(args)) return null;
  const a = args.map((w) => w.text);
  if (a.length === 2 && !a[1]!.startsWith("-")) return TEST_FILE.has(a[0]!) ? [args[1]!] : TEST_STRING.has(a[0]!) ? [] : null;
  if (a.length === 3 && TEST_BINARY.has(a[1]!) && !a[0]!.startsWith("-") && !a[2]!.startsWith("-")) return [];
  return null;
};

/** `find <paths> <tests>` with tests that only match and print. No -exec, -delete, -fprint, -ok, -newer, -L. */
const FIND_TESTS: ReadonlyMap<string, number> = new Map([["-name", 1], ["-iname", 1], ["-path", 1], ["-ipath", 1], ["-type", 1], ["-maxdepth", 1], ["-mindepth", 1], ["-mtime", 1], ["-mmin", 1], ["-size", 1], ["-not", 0], ["-o", 0], ["-print", 0]]);
const find: Check = (args) => {
  if (!noGlob(args)) return null; // a pattern for find is quoted
  let i = 0;
  while (i < args.length && !args[i]!.text.startsWith("-")) i++;
  const paths = args.slice(0, i);
  if (paths.length === 0) return null;
  for (; i < args.length; i++) {
    const name = args[i]!.text, n = FIND_TESTS.get(name);
    if (n === undefined) return null;
    if (n === 0) continue;
    const v = args[++i]?.text;
    if (v === undefined || (v.startsWith("-") && !/^-[0-9]+$/.test(v))) return null;
    if (/name$|path$/.test(name) && /(?:^|\/)\./.test(v)) return null; // not a search for hidden names
  }
  return paths;
};

const CUSTOM: ReadonlyMap<string, Check> = new Map<string, Check>([["echo", echo], ["date", date], ["sed", sed], ["test", test], ["find", find]]);
const uniq = <T>(a: T[]) => [...new Set(a)];

/** True when the whole command is made of listed programs with listed flags, and this file could read all of it. */
export function readOnlyCommand(command: string, opts: AutoOpts = { scratchDirs: [] }): boolean {
  if (command.length > 2000 || /[^\x09\x0a\x20-\x7e]/.test(command)) return false; // plain ASCII only
  if (bashLabels(command).length > 0) return false;
  let list: Cmd[];
  try { list = read(command); } catch (e) { if (e instanceof Refuse) return false; throw e; }
  if (list.length === 0 || list.length > 12) return false;
  /** Every folder the next command could run in, and the ones it falls back to if a `cd` before it failed. */
  // Where a command starts is not known: the shell keeps the folder an earlier command moved to. So a relative
  // name is read only after this command's own `cd <absolute> &&`.
  let bases: (string | null)[] = [null], fallback: (string | null)[] = [];
  // Every place the whole line names, as it really is on disk, so one file under two spellings counts once.
  const named = new Set<string>();
  let globs = 0;
  for (let k = 0; k < list.length; k++) {
    const { words, before } = list[k]!, [name, ...args] = words;
    if (before === ";" || before === "||") { bases = uniq([...bases, ...fallback]); fallback = []; }
    if (name!.glob) return false;
    if (name!.text === "cd") {
      // In a pipeline `cd` changes nothing for what follows, so it is not read.
      // Only as the first command: after `a || cd X` the cd may be skipped while what follows still runs.
      if (before !== null || list[k + 1]?.before === "|") return false;
      const to = args[0];
      if (args.length !== 1 || to!.glob || to!.text.startsWith("-") || to!.text.startsWith("~")) return false;
      if (!bases.every((b) => operandOk(to!, b, opts))) return false;
      const next = bases.map((b) => (isAbsolute(to!.text) ? resolve(to!.text) : b === null ? null : resolve(b, to!.text)));
      fallback = uniq([...fallback, ...bases]);
      bases = uniq(next);
      continue;
    }
    let paths: Word[] | null;
    const custom = CUSTOM.get(name!.text), spec = SPECS.get(name!.text);
    let deep = false;
    if (custom) paths = custom(args);
    else if (spec) {
      const p = parse(spec, args);
      if (!p || (spec.pattern && p.operands.length === 0)) return false;
      if (p.values.some((v) => HIDDEN.test(v))) return false; // no flag value that names something hidden
      if ((spec.text || spec.max !== undefined) && !noGlob(p.operands)) return false;
      if (spec.bare && !p.operands.every((w) => /^[A-Za-z0-9_+][A-Za-z0-9_+.-]*$/.test(w.text))) return false;
      // A back-reference (`\1`) sends GNU grep to a matcher that can take exponential time on one line.
      if (spec.pattern && /\\[0-9]/.test(p.operands[0]!.text)) return false;
      if (spec.pattern && p.operands[0]!.glob) return false; // the search pattern is not judged as a path, so the shell must not expand it
      paths = spec.text ? [] : spec.pattern ? p.operands.slice(1) : p.operands;
      // head and tail read an operand such as `+5f` as an old-style option (`f`: keep following the file).
      if ((name!.text === "tail" || name!.text === "head") && p.operands.some((w) => w.text.startsWith("+"))) return false;
      // rg and grep -r read every file below what they are given; diff reads every file in a folder it is given.
      // Plain grep counts too: inside a Claude Code run `grep` is a shell function over ugrep, which, handed a folder
      // without -r, reads every file directly in it, hidden ones included.
      deep = name!.text === "rg" || name!.text === "diff" || name!.text === "grep";
      // With no operand these look at the folder they are in, so that folder is judged.
      if (paths.length === 0 && (deep || name!.text === "ls" || name!.text === "du")) paths = [{ text: ".", glob: false }];
    } else return false;
    if (!paths || !paths.every((w) => bases.every((b) => operandOk(w, b, opts, deep)))) return false;
    // The same file named many times multiplies what one line prints, and what is printed is saved to disk. So across
    // the whole line: at most MAX_PATHS places, each once however it is spelled (`a.md`, `./a.md`, `d//a.md`), one
    // pattern at most (two patterns can match the same files), and within one command no place inside another.
    const here: string[] = [];
    // `test` prints nothing, so what it names is not counted (`test -f a.md && cat a.md`).
    for (const w of name!.text === "test" ? [] : paths) {
      if (w.glob && ++globs > 1) return false;
      const keys = [...new Set(bases.map((b) => (isAbsolute(w.text) ? resolve(w.text) : resolve(b!, w.text))))];
      for (const key of keys) {
        if (named.has(key)) return false;
        if (here.some((h) => h.startsWith(key === "/" ? "/" : key + "/") || key.startsWith(h === "/" ? "/" : h + "/"))) return false;
      }
      for (const key of keys) { named.add(key); here.push(key); }
      if (named.size > MAX_PATHS) return false;
    }
  }
  return true;
}

// ── Tools ───────────────────────────────────────────────────────────────────

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
/** The input fields each tool may carry. Any other field, one added to the tool later included, is a card. */
const FIELDS: Record<string, string[]> = {
  // No `timeout`: a run that sets its own gets a card, so no free command runs longer than Claude Code's default.
  Bash: ["command", "description"],
  Read: ["file_path", "offset", "limit"],
  Glob: ["pattern", "path"],
  Grep: ["pattern", "path", "glob", "output_mode", "-A", "-B", "-C", "-n", "-i", "context", "head_limit", "offset", "multiline"],
  Write: ["file_path", "content"],
  Edit: ["file_path", "old_string", "new_string", "replace_all"],
  MultiEdit: ["file_path", "edits"],
};
/** A path exactly as written: absolute, no `..`, no doubled or trailing slash. */
// A tool path is judged as written, so it must be one the tool will not rewrite: printable ASCII, no space at either end
// (a tool that trims the name or changes its Unicode form would open a different file from the one looked at).
const exact = (p: string) => isAbsolute(p) && /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(p) && resolve(p) === p;
// Names a later run would load as instructions. Any part of the path counts: a folder with such a name makes the door refuse every run.
const INSTRUCTIONS = /(?:^|\/)(?:CLAUDE(?:\.local)?|AGENTS)\.md(?:\/|$)/i;
/**
 * What a scratch write may be: a note. Programs the hub starts in this folder load settings from it by name
 * (bunfig.toml, package.json, tsconfig.json, node_modules), so only these kinds of file are written without a card.
 */
const NOTE = /\.(?:md|txt|csv)$/;
/** Every folder on the way to a scratch note has a plain name with no dot, so a free write cannot make a folder called `bunfig.toml` or `package.json`, which the door or a tool would take for the file of that name. */
const plainFolders = (rel: string) => rel.split("/").slice(0, -1).every((part) => /^[A-Za-z0-9_-]+$/.test(part));
const insideScratch = (opts: AutoOpts, p: string) => exact(p) && apart(opts) && opts.scratchDirs.some((d) => { const root = resolve(d); return p.startsWith(root + "/") && pathOk(p.slice(root.length + 1)) && plainFolders(p.slice(root.length + 1)) && !INSTRUCTIONS.test(p) && NOTE.test(p) && !p.split("/").includes("node_modules") && plain(root, p, opts); });

/** The rule under which this action needs no card, or null when it needs one. */
export function autoRule(tool: string, input: unknown, opts: AutoOpts): AutoRule | null {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  const known = Object.hasOwn(FIELDS, tool) ? FIELDS[tool] : undefined; // `constructor` and the like are not tools
  if (!known || Object.keys(o).some((k) => !known.includes(k))) return null;
  if (tool === "Bash") {
    const command = str(o.command);
    if (command === null) return null;
    return readOnlyCommand(command, opts) ? "read-only command" : null;
  }
  if (tool === "Read" || tool === "Glob" || tool === "Grep") {
    if (tool === "Read" && str(o.file_path) === null) return null;
    // Grep is rg underneath: a `glob` would reach hidden and ignored files as -g does, and a pattern that starts with a dash could be read as an option.
    if (tool === "Grep" && (o.glob !== undefined || typeof o.pattern !== "string" || o.pattern.startsWith("-"))) return null;
    // Every other Grep field is of the kind the tool documents, so none can carry text where a number or a switch belongs.
    if (tool === "Grep") {
      const whole = (v: unknown) => v === undefined || (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100_000);
      const flag = (v: unknown) => v === undefined || typeof v === "boolean";
      if (!["-A", "-B", "-C", "context", "head_limit", "offset"].every((k) => whole(o[k]))) return null;
      if (!["-n", "-i", "multiline"].every((k) => flag(o[k]))) return null;
      if (o.output_mode !== undefined && !["content", "files_with_matches", "count"].includes(o.output_mode as string)) return null;
    }
    // Where it looks: an exact absolute path that is open. Unset: the scratch folder the run starts in.
    for (const k of ["file_path", "path"]) {
      if (!(k in o) || o[k] === undefined) continue;
      const v = o[k];
      if (typeof v !== "string" || !exact(v) || !openAbsolute(v, opts, { deep: tool === "Grep" })) return null;
    }
    // Read is of a file that is there: asked for a missing name, the Read tool tries other spellings of it, which nothing here has judged.
    if (tool === "Read" && (opts.lstat ?? ((): Kind => "error"))(resolve(o.file_path as string)) !== "file") return null;
    // Grep and Glob must say where they look: the folder a run is in is not known. Grep reads every file below it, so for Grep that is a memory folder.
    if (tool !== "Read" && typeof o.path !== "string") return null;
    // What it matches by name: nothing hidden, nothing that climbs.
    for (const k of ["glob", ...(tool === "Glob" ? ["pattern"] : [])]) {
      if (!(k in o) || o[k] === undefined) continue;
      const v = o[k];
      // No bracket set, no braces and no backslash: `[.]env`, `{,}.env` and `\.env` spell a hidden name the dot check does not see.
      if (typeof v !== "string" || v.startsWith("/") || v.startsWith("~") || !pathOk(v) || /(?:^|\/|\{|,)\.[^/]/.test(v) || /[[\]{}\\]/.test(v)) return null;
    }
    return "read-only tool";
  }
  if (tool === "Write" || tool === "Edit" || tool === "MultiEdit") {
    const p = str(o.file_path);
    // Replace-all multiplies a file: a few calls turn a small note into gigabytes with no card. One Write or one plain Edit adds at most its own request.
    if (tool === "MultiEdit" || (o.replace_all !== undefined && o.replace_all !== false)) return null;
    return p !== null && insideScratch(opts, p) ? "scratch write" : null;
  }
  return null;
}
