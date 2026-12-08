/**
 * The auto path through the door: an action that only looks runs without a card and is still on the record;
 * everything else, and every doubt, is a card or a refusal exactly as before.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDoor, type Runner } from "../door/door";

const PRINCIPAL = "principal@example.com", HOST = "hub.test.ts.net", ORIGIN = `https://${HOST}`, REMOTE = "100.64.0.9", SELF = "100.64.0.1";

function make(o: { auto?: boolean; tool: string; input: unknown; report?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "hub-auto-"));
  const work = mkdtempSync(join(tmpdir(), "hub-auto-work-"));
  const ran: unknown[] = [];
  const input = typeof o.input === "function" ? (o.input as (w: string) => unknown)(work) : o.input;
  const run: Runner = async ({ requestApproval, onToolUse }) => {
    if (o.report !== false) onToolUse?.("toolu_1", o.tool, input);
    const r = await requestApproval!(o.tool, input, "toolu_1");
    if (r.behavior === "allow") { ran.push(r.updatedInput); return { ok: true, text: "Done." }; }
    return { ok: true, text: `Not done: ${r.message}` };
  };
  const door = createDoor({
    stateDir: dir, principalLogin: PRINCIPAL, allowedHosts: [HOST], allowedOrigins: [ORIGIN],
    identify: async () => PRINCIPAL, isLocal: (ip) => ip === SELF, run, seenWaitMs: 30, stopGraceMs: 50, log: () => {},
    approvals: { windowMs: 5000, workDir: work, autoReadDirs: [MEM], ...(o.auto === undefined ? {} : { auto: o.auto }) },
  });
  const ask = () => door.handle(new Request(`http://${HOST}/ask`, { method: "POST", headers: { host: HOST, "content-type": "application/json", "x-hub-token": door.thread.state.token }, body: JSON.stringify({ text: "look", device: "phone" }) }), REMOTE);
  const rows = () => (existsSync(join(dir, "approvals.jsonl")) ? readFileSync(join(dir, "approvals.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []);
  const waitCard = async () => { for (let i = 0; i < 400 && door.approvals!.pending().length === 0; i++) await Bun.sleep(5); return door.approvals!.pending()[0]; };
  return { door, dir, work, ran, input, ask, rows, waitCard };
}
/** A real folder standing in for the memory folder: the door looks at the disk before it lets a read through. */
const MEM = mkdtempSync(join(tmpdir(), "hub-auto-mem-"));
const LOOK = { command: `cd ${MEM} && grep -rn Ironman TELOS 2>&1`, description: "Search the goals" };

describe("auto-approval through the door", () => {
  test("a read-only command runs with no card, and the record holds its request then its decision", async () => {
    const a = make({ auto: true, tool: "Bash", input: LOOK });
    const res = await a.ask();
    await res.text();
    expect(a.ran).toEqual([LOOK]);
    expect(a.door.approvals!.pending()).toHaveLength(0);
    const rows = a.rows();
    expect(rows.map((r) => r.ev)).toEqual(["request", "decision"]);
    expect(rows[0]).toMatchObject({ tool: "Bash", auto: "read-only command" });
    expect(JSON.parse(rows[0]!.inputText as string)).toEqual(LOOK); // the exact input is on the record
    expect(String(rows[0]!.detail)).toContain("grep -rn Ironman");
    expect(rows[1]).toMatchObject({ outcome: "approved", device: "auto", rule: "read-only command", id: rows[0]!.id, hash: rows[0]!.hash });
    // No approval card reached the thread or the feed.
    expect(a.door.thread.rows.filter((r) => r.status === "approval")).toHaveLength(0);
    a.door.close();
  });

  test("an allowed action whose input is too long to record whole waits on a card", async () => {
    // Short enough to draw on a card, but its exact text (quotes escaped) is over the limit.
    const a = make({ auto: true, tool: "Bash", input: { command: "pwd", description: '"'.repeat(3200) } });
    const res = await a.ask();
    const card = await a.waitCard();
    expect(card).toBeDefined();
    expect(a.ran).toHaveLength(0);
    expect(a.rows().filter((r) => r.device === "auto")).toHaveLength(0);
    a.door.approvals!.decide(card!.id, "denied", card!.hash, "t");
    await res.text();
    a.door.close();
  });

  test("anything that is not only looking still waits on a card", async () => {
    for (const input of [{ command: "git push origin main" }, { command: "curl https://example.com" }, { command: "echo x > /tmp/y" }, { command: "cat ~/.ssh/id_ed25519" }]) {
      const a = make({ auto: true, tool: "Bash", input });
      const res = await a.ask();
      const card = await a.waitCard();
      expect(card).toBeDefined();
      expect(a.ran).toHaveLength(0);
      a.door.approvals!.decide(card!.id, "denied", card!.hash, "t");
      await res.text();
      expect(a.ran).toHaveLength(0);
      expect(a.rows().some((r) => r.device === "auto")).toBe(false);
      a.door.close();
    }
  });

  test("with the switch off, or unset, a read-only command gets a card as before", async () => {
    for (const auto of [false, undefined]) {
      const a = make({ auto, tool: "Bash", input: LOOK });
      const res = await a.ask();
      const card = await a.waitCard();
      expect(card).toBeDefined();
      expect(a.ran).toHaveLength(0);
      a.door.approvals!.decide(card!.id, "approved", card!.hash, "t");
      await res.text();
      expect(a.ran).toEqual([LOOK]);
      a.door.close();
    }
  });

  test("a read-only request that matches no tool call in the run's own output is refused, not auto-approved", async () => {
    const a = make({ auto: true, tool: "Bash", input: LOOK, report: false });
    const res = await a.ask();
    await res.text();
    expect(a.ran).toHaveLength(0);
    expect(a.rows().map((r) => r.ev)).toEqual(["refused"]);
    a.door.close();
  });

  test("a write inside the run's scratch folder needs no card; one outside it does", async () => {
    const inside = make({ auto: true, tool: "Write", input: ((w: string) => ({ file_path: join(w, "draft.md"), content: "x" })) as unknown });
    await (await inside.ask()).text();
    expect(inside.ran).toHaveLength(1);
    expect(inside.rows()[1]).toMatchObject({ device: "auto", rule: "scratch write" });
    inside.door.close();
    const outside = make({ auto: true, tool: "Write", input: { file_path: "/srv/hub-memory/lifeos-memory/TELOS/GOALS.md", content: "x" } });
    const res = await outside.ask();
    const card = await outside.waitCard();
    expect(card).toBeDefined();
    outside.door.approvals!.decide(card!.id, "denied", card!.hash, "t");
    await res.text();
    expect(outside.ran).toHaveLength(0);
    outside.door.close();
  });

  test("when the record cannot be written, nothing is auto-approved", async () => {
    const a = make({ auto: true, tool: "Bash", input: LOOK });
    // The approvals log becomes a folder: every write to it fails.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(a.dir, "approvals.jsonl"));
    const res = await a.ask();
    const card = await a.waitCard();
    // It fell through to the card path; with the record still unwritable, approving it allows nothing either.
    if (card) a.door.approvals!.decide(card.id, "approved", card.hash, "t");
    await res.text();
    expect(a.ran).toHaveLength(0);
    a.door.close();
    void chmodSync;
  });
});
