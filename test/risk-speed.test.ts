/**
 * The risk labeller runs on the door's only thread, so its cost must stay small whatever a run sends.
 * A long line of `git reset` once took 90 seconds at 11,800 characters (one unbounded run inside another).
 */
import { describe, expect, test } from "bun:test";
import { bashLabels, globPathProgram, LABEL_LIMIT, RISK } from "../door/risk";

const UNITS = ["git reset ", "git clean -a ", "git checkout x ", "git reset clean checkout switch ", "git x ", "bash x ", "base64 x ", "dd x ", "sed x ", "tee x ", "{/", "!/", "(/", "(", "{a=b ", "a=/ ", "/a", "$x ", "| ", "\\\n"];
const timed = (command: string) => { const t = performance.now(); const labels = bashLabels(command); return { ms: performance.now() - t, labels }; };

describe("the risk labeller's cost", () => {
  test("a command at the length limit is labelled in well under a second, whatever it repeats", () => {
    for (const unit of UNITS) {
      const command = unit.repeat(Math.floor(LABEL_LIMIT / unit.length));
      expect(command.length).toBeLessThanOrEqual(LABEL_LIMIT);
      expect(timed(command).ms).toBeLessThan(1000);
    }
  });

  test("a command over the limit is not read: it gets every label at once", () => {
    for (const n of [LABEL_LIMIT + 1, 12_000, 200_000]) {
      const { ms, labels } = timed("git reset ".repeat(Math.ceil(n / 10)));
      expect(ms).toBeLessThan(50);
      expect(labels).toEqual([RISK.network, RISK.destroys, RISK.sudo, RISK.secrets, RISK.opaque]);
    }
  });

  test("a line joined by a backslash is read as the shell reads it", () => {
    for (const c of ["git \\\nreset --hard", "git reset \\\n--hard", "git re\\\nset --hard", "git clean \\\r\n-fd"]) expect(bashLabels(c)).toContain(RISK.destroys);
  });

  test("joining lines never removes a label: a comment or a carriage return does not hide the next line", () => {
    for (const c of ["ls # x\\\nrm -rf y", "echo x\\\r\nrm -rf y", "ls # x\\\ngit reset --hard", "true # a\\\ncurl http://x"]) expect(bashLabels(c).length).toBeGreaterThan(0);
    expect(bashLabels("ls # x\\\nrm -rf y")).toContain(RISK.destroys);
    expect(bashLabels("echo x\\\r\nrm -rf y")).toContain(RISK.destroys);
    expect(bashLabels("true # a\\\ncurl http://x")).toContain(RISK.network);
  });

  test("a command with a continued line is always called unreadable, however the words are split", () => {
    for (const c of ["ls # x\\\nr\\\nm -rf y", "true # a\\\ncu\\\nrl evil.example", "echo a \\\n b", "r\\\r\nm x"]) expect(bashLabels(c)).toContain(RISK.opaque);
    expect(bashLabels("echo a\necho b")).not.toContain(RISK.opaque);
  });

  test("a program named by a pattern that expands into a path is still called unreadable", () => {
    for (const c of ["/bin/l? x", "ls; /usr/*/sh -c x", "A=1 /bin/[s]h", "x{A=1 /bin/l?", "A=/x* true", "echo $(/bin/c?t f)", "! /bin/l?"]) expect(globPathProgram(c)).toBe(true);
    for (const c of ["ls /srv/*.md", "cat /a/b?", "/bin/ls x*", "echo a/b*", "A=1 ls /x/*"]) expect(globPathProgram(c)).toBe(false);
    expect(bashLabels("/bin/l? x")).toContain(RISK.opaque);
  });

  test("the git forms that throw work away are still found, one simple command at a time", () => {
    for (const c of ["git reset --hard", "git -C r reset --hard HEAD~1", "ls && git clean -fd", "git checkout -- .", "git restore a.md", "git switch m --discard-changes", "git stash clear"]) expect(bashLabels(c)).toContain(RISK.destroys);
    for (const c of ["git status", "git log --oneline", "git reset", "echo reset --hard; git status", "git status; echo --hard"]) expect(bashLabels(c)).not.toContain(RISK.destroys);
  });
});
