/**
 * Alert tests: the Mac's monitoring can put a card in the feed, and only that. Scripted identity, as in feed.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDoor } from "../door/door";
import { Alerts, checkAlert, DAILY_CAP, URGENT_RESERVE } from "../door/alerts";
import { buildPrompt, section, systemCut } from "../door/build-prompt";

const PRINCIPAL = "principal@example.com", HOST = "hub.test.ts.net", ORIGIN = `https://${HOST}`, REMOTE = "100.64.0.9", SELF = "100.64.0.1";
function make(login: string | null = PRINCIPAL) {
  const dir = mkdtempSync(join(tmpdir(), "hub-alert-"));
  const door = createDoor({ stateDir: dir, principalLogin: PRINCIPAL, allowedHosts: [HOST], allowedOrigins: [ORIGIN], identify: async () => login, isLocal: (ip) => ip === SELF, run: async ({ text }) => ({ ok: true, text }), log: () => {} });
  const post = (path: string, body: unknown, headers: Record<string, string> = { "x-hub-token": door.thread.state.token }, from = REMOTE) =>
    door.handle(new Request(`http://${HOST}${path}`, { method: "POST", headers: { host: HOST, "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), from);
  const feed = async () => ((await (await door.handle(new Request(`http://${HOST}/feed`, { headers: { host: HOST } }), REMOTE)).json()) as { items: Array<{ id: number; kind: string; title: string; row_id: number }> }).items;
  return { door, dir, post, feed };
}
const good = { key: "services:health:fail", title: "The backup job has failed three nights running", text: "Last success 2026-12-03.", severity: "high", source: "services" };

describe("alerts", () => {
  test("an alert from the principal's own device opens one typed card and one thread row", async () => {
    const t = make();
    expect(await (await t.post("/alert", good)).json()).toMatchObject({ opened: true });
    const items = await t.feed();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "alert", title: good.title });
    const page = (await (await t.door.handle(new Request(`http://${HOST}/thread?tail=5`, { headers: { host: HOST } }), REMOTE)).json()) as { rows: Array<Record<string, unknown>> };
    expect(page.rows.at(-1)).toMatchObject({ device: "vigil", text: `Alert from services (high): ${good.title}\n\nLast success 2026-12-03.` });
  });

  test("the same key opens nothing again inside 72 hours, and a settled card can be dismissed like any other", async () => {
    const t = make();
    await t.post("/alert", good);
    expect(await (await t.post("/alert", { ...good, title: "worded differently" })).json()).toEqual({ opened: false, reason: "repeat" });
    expect(await t.feed()).toHaveLength(1);
    const id = (await t.feed())[0]!.id;
    expect((await t.post("/feed/settle", { id, action: "dismiss", device: "phone" })).status).toBe(200);
    expect(await t.feed()).toHaveLength(0);
  });

  test("no more than the daily cap of cards opens in 24 hours, whatever the sender does", async () => {
    const t = make();
    for (let i = 0; i < DAILY_CAP; i++) expect((await (await t.post("/alert", { ...good, key: `k${i}` })).json()).opened).toBe(true);
    expect(await (await t.post("/alert", { ...good, key: "one-more" })).json()).toEqual({ opened: false, reason: "cap" });
    expect(await t.feed()).toHaveLength(DAILY_CAP);
  });

  test("lesser alerts cannot use up the room kept for critical and high", async () => {
    const t = make(), lesser = DAILY_CAP - URGENT_RESERVE;
    for (let i = 0; i < lesser; i++) expect((await (await t.post("/alert", { ...good, severity: "medium", key: `m${i}` })).json()).opened).toBe(true);
    expect(await (await t.post("/alert", { ...good, severity: "low", key: "one-more" })).json()).toEqual({ opened: false, reason: "cap" });
    for (let i = 0; i < URGENT_RESERVE; i++) expect((await (await t.post("/alert", { ...good, severity: "critical", key: `c${i}` })).json()).opened).toBe(true);
    expect(await (await t.post("/alert", { ...good, severity: "critical", key: "past-the-cap" })).json()).toEqual({ opened: false, reason: "cap" });
  });

  test("it is refused without the token, from another identity, from the hub itself, and when malformed", async () => {
    const t = make();
    expect((await t.post("/alert", good, {})).status).toBe(403);
    expect((await t.post("/alert", good, { "x-hub-token": t.door.thread.state.token }, SELF)).status).toBe(403);
    expect((await make("someone@else.example").post("/alert", good)).status).toBe(403);
    for (const bad of [{ ...good, key: "" }, { ...good, title: 7 }, { ...good, severity: "urgent" }, {}]) expect((await t.post("/alert", bad)).status).toBe(400);
    expect(await t.feed()).toHaveLength(0);
  });

  test("the sender supplies words only: fields are cut to size and control characters are removed", () => {
    // Until A12 an overlong source was cut to 40; it is now refused (see "role and source" below).
    const c = checkAlert({ key: "k", title: `a\u0000b\n${"x".repeat(400)}`, text: "t".repeat(5000), severity: "info", source: "s".repeat(40) });
    if (!c.ok) throw new Error(c.why);
    expect(c.alert.title.length).toBe(140);
    expect(c.alert.title.startsWith("a b x")).toBe(true);
    expect(c.alert.text.length).toBe(1000);
    expect(c.alert.source.length).toBe(40);
  });

  describe("role and source (native PLAN A12)", () => {
    const rows = async (t: ReturnType<typeof make>) => ((await (await t.door.handle(new Request(`http://${HOST}/thread?tail=50`, { headers: { host: HOST } }), REMOTE)).json()) as { rows: Array<Record<string, unknown>> }).rows;

    test("role and source: a new alert is a system row from vigil, with no status, in no turn", async () => {
      const t = make();
      expect((await t.post("/alert", good)).status).toBe(200);
      const row = (await rows(t)).at(-1)!;
      expect(row).toMatchObject({ role: "system", device: "vigil", turn: 0, text: `Alert from services (high): ${good.title}\n\nLast success 2026-12-03.` });
      expect(row.status).toBeUndefined();
    });

    test("role and source: an alert is never the last thing Sentinel finished", async () => {
      const t = make();
      const reply = await t.door.handle(new Request(`http://${HOST}/ask`, { method: "POST", headers: { host: HOST, "content-type": "application/json", "x-hub-token": t.door.thread.state.token }, body: JSON.stringify({ text: "hello", device: "phone" }) }), REMOTE);
      await reply.text();
      const replyRow = (await rows(t)).findLast((r) => r.role === "assistant")!;
      await t.post("/alert", good);
      const feed = (await (await t.door.handle(new Request(`http://${HOST}/feed`, { headers: { host: HOST } }), REMOTE)).json()) as { last_finished: { row_id: number } | null };
      expect(feed.last_finished?.row_id).toBe(replyRow.id as number);
    });

    test("role and source: a missing source is vigil, and a source is stored lowercased", async () => {
      const { source: _s, ...bare } = good;
      const a = checkAlert(bare), b = checkAlert({ ...good, source: "Watch-Backup" }), n = checkAlert({ ...good, source: null });
      if (!a.ok || !b.ok || !n.ok) throw new Error("refused");
      expect(a.alert.source).toBe("vigil");
      expect(n.alert.source).toBe("vigil");
      expect(b.alert.source).toBe("watch-backup");
      for (const ok of ["vigil", "services", "achilles", "advocate-sleep", "watch-x2", "hubspot", "maxwell", "doorbell", "s".repeat(40), "0-9"]) {
        const c = checkAlert({ ...good, source: ok });
        expect(c.ok ? c.alert.source : c.why).toBe(ok);
      }
    });

    test("role and source: a malformed source, or one of the door's own names however spelled, is refused with bad_alert", async () => {
      const t = make();
      const refused = [
        "", " services", "a b", "under_score", "dot.ted", "s".repeat(41), 7, true, ["vigil"], { name: "vigil" },
        "sentinel", "Sentinel", "SENTINEL", "s3ntin3l", "5entinel", "sent1nel", "s-e-n-t-i-n-e-l", "hub", "HUB", "h-u-b", "door", "d00r", "DOOR",
        "max", "Max", "m4x", "rnax", "m-a-x",
        "ѕentinel", "mаx", "ｍａｘ", "séntinel",
      ];
      for (const source of refused) {
        const r = await t.post("/alert", { ...good, key: `k-${JSON.stringify(source)}`, source });
        expect({ source, status: r.status }).toEqual({ source, status: 400 });
        expect(((await r.json()) as { error: { code: string } }).error.code).toBe("bad_alert");
      }
      expect(await t.feed()).toHaveLength(0);
      expect((await rows(t)).filter((r) => r.device === "vigil")).toHaveLength(0);
    });
  });

  test("the record of opened keys survives a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-alert-"));
    const now = new Date("2026-12-06T12:00:00Z");
    new Alerts(dir).record("k", now);
    expect(new Alerts(dir).refusal("k", new Date("2026-12-08T12:00:00Z"))).toBe("repeat");
    expect(new Alerts(dir).refusal("k", new Date("2026-12-10T12:00:00Z"))).toBeNull();
  });
});

describe("the system prompt's cut", () => {
  const sys = "# Prompt\n\n## The One Loop\n\nMove from current to ideal.\n\n## Output Format\n\nTerminal only.\n\n## Permission Boundaries\n\n| P1 | ask |\n\n## Later\n\nx\n";
  test("only the named sections are taken, whole, and a missing one fails the build", () => {
    expect(section(sys, "The One Loop")).toBe("## The One Loop\n\nMove from current to ideal.");
    const cut = systemCut(sys);
    expect(cut).toContain("Move from current to ideal.");
    expect(cut).toContain("| P1 | ask |");
    expect(cut).not.toContain("Terminal only.");
    expect(() => systemCut("## The One Loop\n\nonly this")).toThrow(/Permission Boundaries/);
  });
  test("the built prompt carries the cut between the hub prompt and the identity files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-prompt-"));
    const w = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text); return p; };
    const hub = w("hub.md", "HUB RULES"), sysFile = w("sys.md", sys);
    for (const d of ["DIGITAL_ASSISTANT", "PRINCIPAL", "TELOS"]) Bun.spawnSync(["mkdir", "-p", join(dir, d)]);
    w("DIGITAL_ASSISTANT/DA_IDENTITY.md", "DA"); w("PRINCIPAL/PRINCIPAL_IDENTITY.md", "WHO"); w("TELOS/PRINCIPAL_TELOS.md", "GOALS");
    const text = await buildPrompt(hub, dir, sysFile);
    expect(text.indexOf("HUB RULES")).toBeLessThan(text.indexOf("Move from current to ideal."));
    expect(text.indexOf("Move from current to ideal.")).toBeLessThan(text.indexOf("DA"));
    await expect(buildPrompt(hub, dir, join(dir, "absent.md"))).rejects.toThrow(/missing/);
    expect(await buildPrompt(hub, dir)).not.toContain("From the system prompt");
  });
});
