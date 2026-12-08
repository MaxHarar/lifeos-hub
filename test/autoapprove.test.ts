/**
 * What runs without a card, and what never does. The second list is the longer one on purpose: it holds every
 * way through the first version that the review of 2026-12-08 found, so none of them can come back.
 */
import { describe, expect, test } from "bun:test";
import { autoRule, pathOk, readOnlyCommand, type Kind } from "../door/autoapprove";

const WORK = "/home/sentinel/work", REPO = "/srv/hub-memory/lifeos-memory";
/** A pretend disk: three links, one file with a second name; otherwise a name with an extension is a file and the rest are folders. */
const LINKS = new Set([WORK + "/creds", WORK + "/linkdir", REPO + "/link.md"]), MULTI = new Set([WORK + "/hard.md"]);
const lstat = (p: string): Kind => (LINKS.has(p) ? "link" : MULTI.has(p) ? "multi" : /\.[a-z]+$/.test(p) ? "file" : "dir");
const OPTS = { scratchDirs: [WORK], readDirs: ["/srv/hub-memory"], lstat };
const bash = (command: string, extra: Record<string, unknown> = {}) => autoRule("Bash", { command, ...extra }, OPTS);

const LOOKS = [
  // The lookups of the night of 2026-12-07, in the forms that are read. (git is a card: it cannot open the memory folder as the run's account.)
  `grep -rn "Ironman" ${REPO}/TELOS`,
  `ls -la ${REPO} 2>/dev/null; which bun`,
  `find ${REPO} -name '*.md' -maxdepth 2`,
  `cd ${REPO} && grep -rn Ironman`,
  `cd ${REPO} && rg Ironman TELOS | head -20`,
  `cd ${REPO} && ls TELOS && cat TELOS/GOALS.md | tail -n 30`,
  `cd ${REPO} && ls -la`,
  `cat ${WORK}/notes.md | head -n 20`,
  `wc -l ${REPO}/TELOS/*.md`,
  `sed -n '1,40p' ${REPO}/PROJECTS.md`,
  `cd ${WORK} && sed -n '5,10p' notes.md`,
  `echo "=== done ==="`,
  `date +%H:%M`,
  `date -u '+%Y-%m-%d %H:%M'`,
  `cd ${WORK} && test -f draft.md && cat draft.md`,
  `cat ${WORK}/draft.md`,
  `ls -la ${WORK}`,
  `cd ${WORK} && ls -R`,
  `cd ${WORK} && find . -name '*.md'`,
  `cd ${WORK} && sort -rn counts.txt | uniq -c | head -5`,
  `cd ${WORK} && wc -l a.txt || echo none`,
  `stat -c '%s %n' ${WORK}/draft.md`,
  `du -sh ${REPO}`,
  `pwd; whoami; hostname; uname -a`,
  `cut -d, -f1 ${WORK}/data.csv | sort -u | wc -l`,
  `diff -u ${REPO}/a.md ${REPO}/b.md`,
];

const CARDS: [string, string[]][] = [
  ["sed that is more than printing line ranges (finding 1)", [
    `sed -n -e '1p' -e 'w /tmp/x' f`, `sed -n '1e id' f`, `sed '1p' f`, `sed -n '1,5w out' f`, `sed -i 's/a/b/' f`, `sed -n '1p' -- -x`,
  ]],
  ["git anywhere the run could have planted a repository (finding 2)", [
    `git status`, `git log -1`, `cd /home/sentinel/work/repo && git status`, `git -C /home/sentinel/work/r log`,
    `git --git-dir=${REPO}/.git log`, `git -c core.pager=sh -C ${REPO} log`, `cd ${REPO} ; git log`, `cd /nope || git status`,
    `cd ${REPO} | git log`, `ls | cd ${REPO} && git status`, `git -C repo log`, `git -C /srv/hub-memory/../x log`,
  ]],
  ["git flags and subcommands that are not on the list (finding 3)", [
    `git -C ${REPO} grep -O x`, `git -C ${REPO} grep x`, `git -C ${REPO} log --output=/tmp/x`, `git -C ${REPO} log --outp=/tmp/x`,
    `git -C ${REPO} diff --ext-diff`, `git -C ${REPO} show --textconv`, `git -C ${REPO} fetch`, `git -C ${REPO} log -p`,
    `git -C ${REPO} branch new`, `git -C ${REPO} config --get user.name`, `git -C ${REPO} log --format='%(trailers:key=$x)'`,
    `git -C ${REPO} push`, `git -C ${REPO} checkout main`, `git -C ${REPO} log -- -x`,
  ]],
  ["words the shell rewrites: braces and patterns (finding 4)", [
    `cat {a,/etc/passwd}`, `ls *`, `cat *`, `cat *.md`, `sort -*`, `cat /pr*/self/environ`, `cat /srv/*/x`, `cat ?.md`,
    `ls /ho*`, `cat a*/b`, `grep x *`, `head -n 5 -*`, `find * -name x`, `echo *`, `cd a* && ls`, `l* -la`, `cat [ab].md`,
  ]],
  ["programs and builtins that write or run (finding 5)", [
    `test -v x`, `test -f a -o -f b`, `printf -v a b`, `printf x`, `tree -o out`, `tree`, `xxd a b`, `[ -f x ]`, `strings f`,
    `seq 3`, `sleep 5`, `od f`, `column f`, `awk '{print}' f`, `jq . f`, `xargs ls`, `env`, `printenv`, `tee x`, `touch x`,
    `bash -c ls`, `sh x`, `python3 -c 1`, `bun x.ts`, `node x.js`, `eval ls`, `exec ls`, `command ls`, `time ls`, `/bin/ls`, `./ls`,
  ]],
  ["shortened long options and flags that write (finding 6)", [
    `sort --outp=x f`, `sort --output=x f`, `sort -o x f`, `sort --compress-program=sh f`, `sort -T /tmp f`, `uniq a b`,
    `rg --pre=sh x`, `rg --hidden x`, `rg -z x`, `rg --files`, `grep --file=/etc/passwd x`, `grep --incl=a x .`, `ls --color`,
    `tail -f log`, `head --lines=5 f`, `cat -`, `diff a b c`, `date -s now`, `date -f /etc/passwd`, `find . -exec id ;`,
    `find . -delete`, `find . -fprint x`, `find . -ok rm`, `find . -newer /etc/passwd`, `find -L . -name x`, `find . -name '.env'`, `find . -name '.*'`, `find . -path './.git/*'`,
  ]],
  ["variables, assignments and cd then a relative path (finding 7)", [
    `a=/etc/passwd; cat $a`, `x=1 ls`, `x=1`, `echo $HOME`, `echo "$HOME"`, `echo '$HOME' "$(id)"`, "echo `id`", `echo $(id)`,
    `cd /etc && cat passwd`, `cd / && cat proc/self/environ`, `cd / && grep -r key home`, `cd / ; ls`, `cd .. && cat x`,
    `cat ../x`, `cat a/../../x`, `cd ~ && ls`, `cd -`, `cd /nope ; cat /home/sentinel/work/x ; cd / ; cat etc/passwd`,
    `cd ${REPO} && cd .git && cat config`,
  ]],
  ["patterns that hide a file operand, and closed places (finding 8)", [
    `grep -ie pat /etc/passwd`, `grep -e pat f`, `grep -f /etc/shadow x`, `grep x /etc/passwd`, `grep x .env`, `grep -r x /`,
    `grep -r token ~`, `ls ~`, `ls ~/`, `cat ~root/x`, `grep -r x /home/sentinel`, `cat /home/sentinel/x`, `ls /home`,
    `cat /proc/self/environ`, `cat ~/.claude/.credentials.json`, `cat .env`, `cat a/.ssh/id`, `ls /root`, `cat /var/log/syslog`,
    `cat ${REPO}/a.md ${REPO}//a.md`, `cat ${REPO}/a.md ${REPO}/./a.md`, `cd ${REPO} && cat a.md ./a.md`, `cd ${REPO} && cat a.md ${REPO}/a.md`, `ls ${REPO}/ ${REPO}`, `cat ${REPO}/d/* ${REPO}/d/?*`, `grep -r x /srv/hub-memory /srv/hub-memory/lifeos-memory`, `cat ${REPO}/a.md ; cat ${REPO}/a.md`, `cat ${REPO}/d/*.md && cat ${REPO}/e/*.md`, `sed -n '1,$p;1,$p' ${REPO}/README.md`, `sed -n '1p;2p' ${REPO}/README.md`, `cat ${REPO}/README.md ${REPO}/README.md`, `cat ${Array.from({ length: 13 }, (_, i) => `${REPO}/f${i}.md`).join(" ")}`, `grep -E '(a*)*\\1b' ${REPO}/README.md`, `which /srv/hub-run/door.json`, `which ./x`, `which ../x`, `which .x`, `which -a bun`, `rg -n -t md Ironman ${REPO}`, `rg -t md x ${REPO}`, `rg -tmd x ${REPO}`, `rg -nt md x ${REPO}`, `rg -t sh x ${REPO}`, `rg -g '.env' x`, `rg -g '*env' TOKEN ${REPO}`, `rg -n -g '*.md' Ironman ${REPO}`, `rg -g'*config' x ${REPO}`, `rg x /`, `find / -name x`, `du -sh /`, `cat /home/sentinel/work/.secret`,
  ]],
  ["the second review of 2026-12-08: skipped cd, expanded patterns, tilde, git paths", [
    `false || cd ${REPO} && git status`, `true && cd ${REPO} && git log`, `ls ; cd ${REPO} && git log`, `cd /nope || cd ${REPO} && git status`,
    `cd ${REPO} && cd TELOS && ls`, `grep a* f`, `grep /etc/* x`, `rg a* .`, `grep -r a?c`, `uniq a*`, `diff a* b`, `basename a*`,
    `ls ..*`, `grep -r x ..*`, `cat ./..*`, `cat ..x`, `ls a/..?`, `cat a/...`, `rg -g '..*' x`,
    `cat ~/work/draft.md`, `cat ~/x`, `ls ~/work`, `grep -r x ~/snap`,
    `git -C ${REPO} diff /etc/passwd /etc/hostname`, `git -C ${REPO} diff /etc/passwd@ /etc/hostname@`, `git -C ${REPO} show HEAD:../x`,
    `git -C ${REPO} show HEAD:.git/config`, `git -C ${REPO} diff a/../../x@ b`, `git -C ${REPO} log -- /etc`, `git -C ${REPO} diff ~/x@ b`,
  ]],
  ["the independent read of 2026-12-08: links, searches of the scratch folder, places that are not open, git", [
    `cat creds`, `cat linkdir/x.md`, `cat hard.md`, `head -n 3 creds`, `cd linkdir && ls`, `cat ${REPO}/link.md`, `grep -r token .`, `grep -r token`,
    `rg token`, `rg token .`, `rg token notes.md`, `grep -R x ${REPO}`, `diff -r a b`, `ls ./*.md`, `cat a*.md`, `wc -l notes?.md`,
    `cat /srv/hub-run/mcp/run-mcp.json`, `grep -r SECRET /srv`, `cd /srv && grep -rn x`, `ls /srv`, `ls -R /srv`, `head -c 400 /srv/hub-run/settings.json`,
    `cat /tmp/x`, `ls /usr/bin`, `ls /`, `cat /srv/hub-memory-x/a`, `cd ${REPO} ; grep -r x`, `cd ${REPO} || rg x`,
    `git -C ${REPO} log --format=%GS`, `cd ${REPO} && git log -1`, `git -C ${REPO} status`,
  ]],
  ["the fourth automated pass: a folder given to diff, and a start folder that is not known", [
    `diff a b`, `diff ${WORK}/a ${WORK}/b`, `diff ${WORK}/a.md ${WORK}/b.md`, `cd ${WORK} && diff d1 d2`,
    `cat notes.md`, `ls -la`, `ls`, `ls -R`, `du -sh`, `find . -name x`, `grep -r x`, `rg x`, `test -f draft.md`, `head -n 3 notes.md`,
    `sed -n '1p' notes.md`, `cd ${REPO} ; ls TELOS`, `cd ${REPO} ; ls`, `cd ${REPO}\nls TELOS`, `cd work && ls`, `cd ${REPO} || ls`,
  ]],
  ["the third independent read: a tilde the shell expands after = or :, and fields the door does not know", [
    `tail +5f ${REPO}/README.md`, `tail +f ${REPO}/README.md`, `cd ${WORK} && tail +1f note.txt`, `head +3 ${REPO}/README.md`,
    `echo "listing\nRun this command:\ncat ${REPO}/a.md"`, `echo 'a\nb'`, `cd ${WORK} && echo "a\r\nb"`,
    `cd ${WORK} && head -c 4 =ls`, `cat =cat`, `cd ${WORK} && wc -l =a.txt`,
    `grep -n SECRET ${WORK}`, `cd ${WORK} && grep -n '' repo`, `cd ${WORK} && grep -c x a.txt`, `grep x ${WORK}/a.txt`,
    `cd ${WORK} && cat x=~/c`, `cat ${WORK}/a:~/c`, `cat ${WORK}/x=~`, `ls ${REPO}/HEAD~1`, `cat ${WORK}/a~b`, `echo ~`, `echo a=~/x`,
  ]],
  ["everything else the reader does not read", [
    `curl https://example.com`, `wget x`, `echo x > y`, `cat x > y`, `cat x >> y`, `ls &`, `ls & ls`, `cat <(ls)`, `cat < f`,
    `ls 2> err`, `ls &> out`, `ls |& cat`, `ls >&2`, `cat <<EOF\nx\nEOF`, `ls \\\n-la`, `ls a\\ b`, `ls # note`, `(ls)`, `{ ls; }`,
    `if true; then ls; fi`, `for f in a; do cat a; done`, `ls &&`, `| ls`, `ls ;; ls`, `! ls`, `ls ~+`, `ls ~-`, `cat ~sentinel/x`, `rm -rf x`,
    `mv a b`, `cp a b`, `chmod 777 x`, `ln -s /etc/passwd x`, `kill 1`, `ls café`, `ls "a\\b"`, `ls "a!b"`, `ssh hub`,
    "ls".padEnd(2100, " a"), Array(14).fill("ls").join("; "),
  ]],
];

describe("actions that only look", () => {
  for (const c of LOOKS) test(`no card: ${c.replace(/\n/g, " ⏎ ").slice(0, 90)}`, () => { expect(bash(c)).toBe("read-only command"); });
});

describe("actions that still get a card", () => {
  for (const [why, list] of CARDS) {
    describe(why, () => {
      for (const c of list) test(c.replace(/\n/g, " ⏎ ").slice(0, 90), () => { expect(bash(c)).toBeNull(); });
    });
  }
  test("a command with any field the door does not know", () => {
    expect(bash("pwd", { description: "Where" })).toBe("read-only command");
    expect(bash("pwd", { description: "Where", timeout: 5000 })).toBeNull();
    expect(bash("pwd", { timeout: 600000 })).toBeNull();
    for (const extra of [{ run_in_background: true }, { dangerouslyDisableSandbox: true }, { run_in_background: false }, { shell: "sh" }, { cwd: "/" }]) expect(bash("pwd", extra)).toBeNull();
    expect(autoRule("Bash", { command: 7 }, OPTS)).toBeNull();
    expect(autoRule("Bash", null, OPTS)).toBeNull();
  });
  test("with no way to look at the disk, or no folder named, nothing that names a file is read", () => {
    expect(readOnlyCommand("cat draft.md", { scratchDirs: [WORK] })).toBe(false);
    expect(readOnlyCommand("cat " + REPO + "/PROJECTS.md", { scratchDirs: [WORK], readDirs: ["/srv/hub-memory"] })).toBe(false);
    expect(readOnlyCommand("cat " + REPO + "/PROJECTS.md", { scratchDirs: [WORK], lstat })).toBe(false);
    expect(readOnlyCommand("cat draft.md")).toBe(false);
    expect(readOnlyCommand("date +%s")).toBe(true);
  });
});

describe("tools", () => {
  const rule = (tool: string, input: unknown) => autoRule(tool, input, OPTS);
  test("Read and Glob on open paths, and Grep in a memory folder, need no card", () => {
    expect(rule("Read", { file_path: REPO + "/TELOS/GOALS.md" })).toBe("read-only tool");
    expect(rule("Read", { file_path: WORK + "/a.md" })).toBe("read-only tool");
    expect(rule("Grep", { pattern: "x", path: REPO })).toBe("read-only tool");
    expect(rule("Grep", { pattern: "x", path: REPO, glob: "*.md" })).toBeNull();
    expect(rule("Grep", { pattern: "x", path: REPO, glob: "*env" })).toBeNull();
    expect(rule("Grep", { pattern: "--pre=sh", path: REPO })).toBeNull();
    expect(rule("Grep", { path: REPO })).toBeNull();
    expect(rule("Grep", { pattern: "x", path: REPO, "-A": 2, "-n": true, output_mode: "content", head_limit: 50 })).toBe("read-only tool");
    for (const bad of [{ "-A": "1 --pre=sh" }, { "-C": -1 }, { context: 1.5 }, { head_limit: "5" }, { "-n": "true" }, { multiline: 1 }, { output_mode: "--pre=sh" }, { offset: null }])
      expect(rule("Grep", { pattern: "x", path: REPO, ...bad })).toBeNull();
    for (const tool of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect(rule(tool, { a: 1 })).toBeNull();
    expect(rule("Glob", { pattern: "**/*.md", path: REPO })).toBe("read-only tool");
    expect(rule("Glob", { pattern: "**/*.md", path: WORK })).toBe("read-only tool");
  });
  test("they get a card on a link, a hidden or climbing path, and anywhere that is not open", () => {
    for (const file_path of ["/etc/passwd", "/home/sentinel/.claude/.credentials.json", "/", "a.md", "/srv/hub-memory/../etc/passwd", "/proc/self/environ",
      WORK + "/.env", "/home/sentinel/x", "/srv//hub-memory/x", REPO + "/.git/config", "~/x", WORK + "/creds", WORK + "/linkdir/a.md", WORK + "/hard.md",
      REPO + "/link.md", "/srv/hub-run/mcp/run-mcp.json", "/tmp/x", "/srv"]) expect(rule("Read", { file_path })).toBeNull();
    expect(rule("Read", {})).toBeNull();
    expect(rule("Read", { file_path: 7 })).toBeNull();
    expect(rule("Grep", { pattern: "x" })).toBeNull(); // no folder named: it would search the scratch folder
    for (const path of ["/", "/home", "/home/sentinel", "/etc", "work", WORK, WORK + "/notes", "/srv", "/srv/hub-run", REPO + "/.git"]) expect(rule("Grep", { pattern: "x", path })).toBeNull();
    for (const glob of [".env", "**/.env", "{a,.env}", "/etc/*", "../*", "~/x", "..*"]) expect(rule("Grep", { pattern: "x", path: REPO, glob })).toBeNull();
    for (const pattern of ["**/.env", ".*", "/etc/*", "../**", "a/.ssh/*"]) expect(rule("Glob", { pattern, path: REPO })).toBeNull();
    expect(rule("Glob", { pattern: "**/*.md" })).toBeNull(); // no folder named
    expect(autoRule("Read", { file_path: WORK + "/a.md" }, { scratchDirs: [WORK] })).toBeNull(); // no way to look at the disk
  });
  test("folder sets that overlap open nothing", () => {
    for (const readDirs of [[WORK], ["/home/sentinel"], [WORK + "/sub"], ["/srv/hub-memory", WORK + "/"]]) {
      const o = { scratchDirs: [WORK], readDirs, lstat };
      expect(readOnlyCommand(`cat ${WORK}/a.md`, o)).toBe(false);
      expect(readOnlyCommand(`cat ${WORK}/*`, o)).toBe(false);
      expect(readOnlyCommand(`grep -r x ${WORK}`, o)).toBe(false);
      expect(autoRule("Grep", { pattern: "x", path: WORK }, o)).toBeNull();
      expect(autoRule("Read", { file_path: WORK + "/a.md" }, o)).toBeNull();
      expect(autoRule("Write", { file_path: WORK + "/a.md", content: "x" }, o)).toBeNull();
    }
    expect(readOnlyCommand(`cat ${WORK}/a.md`, OPTS)).toBe(true);
  });
  test("a Read needs no card only for a plain file that is there", () => {
    const gone = WORK + "/Screenshot 2026-12-08 at 1.00.00 PM.png";
    const look = (p: string): Kind => (p === gone ? "none" : lstat(p));
    expect(autoRule("Read", { file_path: gone }, { ...OPTS, lstat: look })).toBeNull();
    expect(rule("Read", { file_path: WORK })).toBeNull();
    for (const file_path of [WORK + "/a.md ", WORK + "/a.md\t", WORK + "/cafe\u0301.md", WORK + "/caf\u00e9.md", WORK + "/a\u202fb.md", WORK + "/a\u007f.md"]) {
      expect(rule("Read", { file_path })).toBeNull();
      expect(rule("Write", { file_path, content: "x" })).toBeNull();
    }
    expect(rule("Read", { file_path: WORK + "/my notes.md" })).toBe("read-only tool");
    expect(rule("Read", { file_path: REPO + "/TELOS" })).toBeNull();
    expect(rule("Read", { file_path: WORK + "/a.md" })).toBe("read-only tool");
  });
  test("a write needs no card only inside the scratch folder, and never to a hidden name, a link or an instructions file", () => {
    expect(rule("Write", { file_path: WORK + "/draft.md", content: "x" })).toBe("scratch write");
    expect(rule("Edit", { file_path: WORK + "/a/b.md", old_string: "a", new_string: "b" })).toBe("scratch write");
    expect(rule("Edit", { file_path: WORK + "/a/b.md", old_string: "a", new_string: "b", replace_all: false })).toBe("scratch write");
    expect(rule("Write", { file_path: WORK + "/notes-2026/week_1/a.md", content: "x" })).toBe("scratch write");
    for (const folder of ["bunfig.toml", "package.json", "tsconfig.json", "a.b", "x.env"]) expect(rule("Write", { file_path: `${WORK}/${folder}/x.md`, content: "x" })).toBeNull();
    expect(rule("Write", { file_path: WORK + "/ok/bunfig.toml/x.md", content: "x" })).toBeNull();
    for (const all of [true, "true", 1, null]) expect(rule("Edit", { file_path: WORK + "/a/b.md", old_string: "a", new_string: "a".repeat(5000), replace_all: all })).toBeNull();
    for (const pattern of ["[.]env", "{,}.env", "*.{md,txt}", "a[bc].md"]) expect(rule("Glob", { pattern, path: WORK })).toBeNull();
    for (const pattern of ["\\.env", "**/\\.env", "\\.\\./\\.\\./*"]) expect(rule("Glob", { pattern, path: WORK })).toBeNull();
    expect(rule("Glob", { pattern: "**/*.md", path: WORK })).toBe("read-only tool");
    for (const file_path of [WORK + "/.gitconfig", WORK + "/.git/config", WORK + "/../x", "/home/sentinel/work2/x", WORK, WORK + "/", WORK + "//x",
      REPO + "/TELOS/GOALS.md", "draft.md", "/tmp/x", WORK + "/a/../../x", WORK + "/CLAUDE.md", WORK + "/a/claude.local.md", WORK + "/a/AGENTS.md",
      WORK + "/creds", WORK + "/linkdir/x.md", WORK + "/hard.md", WORK + "/bunfig.toml", WORK + "/package.json", WORK + "/tsconfig.json", WORK + "/p.ts",
      WORK + "/node_modules/x/index.md", WORK + "/Makefile", WORK + "/a.sh", WORK + "/notes", WORK + "/a.MD.sh", WORK + "/CLAUDE.md/x.md", WORK + "/a/AGENTS.md/b.md", WORK + "/claude.local.md/n/x.txt"]) {
      expect(rule("Write", { file_path, content: "x" })).toBeNull();
      expect(rule("MultiEdit", { file_path })).toBeNull();
    }
    expect(autoRule("Write", { file_path: WORK + "/draft.md" }, { scratchDirs: [WORK] })).toBeNull();
  });
  test("no other tool is ever auto-approved", () => {
    for (const tool of ["WebFetch", "WebSearch", "Agent", "NotebookEdit", "mcp__x__y", "Skill", ""]) expect(rule(tool, { url: "https://example.com", file_path: WORK + "/a" })).toBeNull();
    expect(rule("Read", { file_path: REPO + "/PROJECTS.md", limit: 20 })).toBe("read-only tool");
    for (const [tool, input] of [["Read", { file_path: REPO + "/PROJECTS.md", follow: true }], ["Glob", { pattern: "*.md", path: REPO, hidden: true }], ["Grep", { pattern: "x", path: REPO, "--hidden": true }],
      ["Write", { file_path: WORK + "/a.md", content: "x", mode: 511 }], ["Edit", { file_path: WORK + "/a.md", old_string: "a", new_string: "b", path: "/etc" }]] as [string, unknown][]) expect(rule(tool, input)).toBeNull();
    expect(rule("Read", [])).toBeNull();
    expect(rule("Read", "x")).toBeNull();
  });
});

describe("pathOk", () => {
  test("open", () => { for (const p of ["a.md", "./a/b", "/srv/hub-memory/x", "~/work/a", "/tmp/x", "a b", ""]) expect(pathOk(p)).toBe(true); });
  test("closed", () => { for (const p of ["..", "a/../b", ".env", "..x", "a/..*", "a/.git/config", "/etc/passwd", "/proc/1/environ", "//etc/passwd", "/home/x", "~root", "~/.ssh/id", "a\nb", "/var/x", "/dev/null"]) expect(pathOk(p)).toBe(false); });
});
