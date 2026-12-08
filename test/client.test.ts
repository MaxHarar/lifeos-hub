/**
 * client.test.ts: the web client's rules, tested without a browser.
 *
 * app/logic.ts holds every decision that does not need a page; these tests run it directly. The last
 * groups read the page, the styles and the manifest as files, for the promises that live there (no markup
 * path, one live region, colour contrast, no orientation lock). Names carry the ISA criterion and a short
 * phrase, so `bun test -t "keeps growing"` selects one.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as L from "../app/logic";
import * as T from "../app/training";
import * as M from "../app/made";
import { manifest } from "../app/manifest";

const APP = join(import.meta.dir, "..", "app");
const read = (f: string) => readFileSync(join(APP, f), "utf8");
const at = (iso: string) => new Date(iso);
const run = (events: L.StreamEvent[]) => events.reduce(L.step, L.freshLive());
const row = (p: Partial<L.Row> & Pick<L.Row, "id" | "role" | "turn">): L.Row => ({ ts: "2026-11-20T12:00:00Z", device: "hub", text: "", ...p });
const NEVER_LATER = /\blater\b|will (be )?sen[dt]|when (the )?(connection|hub) (is )?back|queued/i;

describe("ISC-95 keeps growing", () => {
  test("keeps growing: an approval row for the same turn does not end the live bubble", () => {
    expect(L.endsTurn(row({ id: 9, role: "system", turn: 4, status: "approval" }), 4)).toBe(false);
    for (const status of ["approved", "denied", "expired"] as const) expect(L.endsTurn(row({ id: 10, role: "system", turn: 4, status }), 4)).toBe(false);
  });
  test("keeps growing: the turn's assistant, error or interrupted row ends it", () => {
    expect(L.endsTurn(row({ id: 11, role: "assistant", turn: 4 }), 4)).toBe(true);
    expect(L.endsTurn(row({ id: 12, role: "system", turn: 4, status: "error" }), 4)).toBe(true);
    expect(L.endsTurn(row({ id: 13, role: "system", turn: 4, status: "interrupted" }), 4)).toBe(true);
  });
  test("keeps growing: a row from another turn, or no turn yet, ends nothing", () => {
    expect(L.endsTurn(row({ id: 11, role: "assistant", turn: 3 }), 4)).toBe(false);
    expect(L.endsTurn(row({ id: 11, role: "assistant", turn: 4 }), null)).toBe(false);
    expect(L.endsTurn(row({ id: 1, role: "user", turn: 4 }), 4)).toBe(false);
  });
  test("keeps growing: text streamed before and after an approval is all kept", () => {
    const live = run([
      { type: "accepted", id: 1, turn: 4, client_id: "c1" },
      { type: "delta", text: "Checking the file." },
      { type: "approval" },
      { type: "approval_closed" },
      { type: "delta", text: " Done." },
    ]);
    expect(L.streamedText(live)).toBe("Checking the file. Done.");
  });
  test("keeps growing: a boundary starts a new message after a blank line and keeps everything shown", () => {
    const live = run([
      { type: "accepted", id: 1, turn: 2, client_id: null },
      { type: "delta", text: "First message." },
      { type: "boundary" },
      { type: "delta", text: "Second message." },
      { type: "boundary" },
      { type: "boundary" },
      { type: "delta", text: "Third." },
    ]);
    // The stored row is all deltas joined with a blank line at each boundary; the bubble must match it.
    expect(L.streamedText(live)).toBe(["First message.", "Second message.", "Third."].join("\n\n"));
  });
  test("keeps growing: a boundary before any text adds nothing", () => {
    expect(L.streamedText(run([{ type: "boundary" }, { type: "delta", text: "Hi" }]))).toBe("Hi");
  });
  test("keeps growing: text after the end changes nothing", () => {
    const live = run([{ type: "delta", text: "A" }, { type: "done", reply_id: 5, turn: 1 }, { type: "delta", text: "B" }]);
    expect(live.text).toBe("A");
    expect(live.replyId).toBe(5);
  });
  test("keeps growing: the open turn is the last user row with no ending row", () => {
    const rows = [row({ id: 1, role: "user", turn: 1 }), row({ id: 2, role: "assistant", turn: 1 }), row({ id: 3, role: "user", turn: 2 }), row({ id: 4, role: "system", turn: 2, status: "approval" })];
    expect(L.openTurn(rows)).toBe(2);
    expect(L.openTurn([...rows, row({ id: 5, role: "assistant", turn: 2 })])).toBe(null);
  });
});

describe("ISC-102 plain status", () => {
  test("plain status: tools are named as a person would say them", () => {
    expect(L.toolWords("Bash")).toBe("Running a command");
    expect(L.toolWords("Read")).toBe("Reading a file");
    expect(L.toolWords("Edit")).toBe("Editing a file");
    expect(L.toolWords("Write")).toBe("Editing a file");
    expect(L.toolWords("WebSearch")).toBe("Searching the web");
    expect(L.toolWords("WebFetch")).toBe("Reading a page");
    expect(L.toolWords("mcp__hub__approve")).toBe(null);
  });
  test("plain status: each phase reads in words", () => {
    expect(L.liveStatus(L.freshLive())).toBe("Sending");
    expect(L.liveStatus(run([{ type: "accepted", id: 1, turn: 1, client_id: null }]))).toBe("Thinking");
    expect(L.liveStatus(run([{ type: "queued", ahead: 2 }]))).toBe("Waiting behind 2");
    expect(L.liveStatus(run([{ type: "queued", ahead: 0 }]))).toBe("Up next");
    expect(L.liveStatus(run([{ type: "activity", tool: "Bash" }]))).toBe("Working: Running a command");
    expect(L.liveStatus(run([{ type: "activity", tool: "SomethingNew" }]))).toBe("Working");
    expect(L.liveStatus(run([{ type: "duplicate", id: 3, turn: 2 }]))).toBe("Still working on the hub");
    expect(L.liveStatus(run([{ type: "error", code: "stopped", message: "x", reply_id: null }]))).toBe("Stopped");
  });
  test("plain status: text arriving clears the tool, so the words never go stale", () => {
    const live = run([{ type: "activity", tool: "Read" }, { type: "delta", text: "Here" }]);
    expect(live.tool).toBe(null);
    expect(L.liveStatus(live)).toBe("");
  });
  test("plain status: a stream silent for 20 s is dead; a tick keeps it alive", () => {
    expect(L.streamDead(0, 20_000)).toBe(false);
    expect(L.streamDead(0, 20_001)).toBe(true);
    expect(L.step(L.freshLive(), { type: "tick" })).toEqual(L.freshLive());
  });
});

describe("stream events are shape-checked", () => {
  test("parseEvent reads the contract and refuses what is not in it", () => {
    expect(L.parseEvent('{"type":"accepted","id":3,"turn":2,"client_id":"abc"}')).toEqual({ type: "accepted", id: 3, turn: 2, client_id: "abc" });
    expect(L.parseEvent('{"type":"accepted","id":3,"turn":2}')).toEqual({ type: "accepted", id: 3, turn: 2, client_id: null });
    expect(L.parseEvent('{"type":"duplicate","id":3,"turn":2}')).toEqual({ type: "duplicate", id: 3, turn: 2 });
    expect(L.parseEvent('{"type":"queued","ahead":1}')).toEqual({ type: "queued", ahead: 1 });
    expect(L.parseEvent('{"type":"activity","tool":"Bash"}')).toEqual({ type: "activity", tool: "Bash" });
    expect(L.parseEvent('{"type":"tick"}')).toEqual({ type: "tick" });
    expect(L.parseEvent('{"type":"error","code":"stopped"}')).toMatchObject({ type: "error", code: "stopped" });
    expect(L.parseEvent('{"type":"delta","text":5}')).toBe(null);
    expect(L.parseEvent('{"type":"accepted","id":"3","turn":2}')).toBe(null);
    expect(L.parseEvent('{"type":"button","label":"Pay"}')).toBe(null);
    expect(L.parseEvent("{torn")).toBe(null);
    expect(L.parseEvent("[]")).toBe(null);
  });
  test("asRows drops a malformed row and keeps the rest, oldest first", () => {
    const rows = L.asRows({ rows: [{ id: 2, ts: "t", role: "assistant", device: "hub", turn: 1, text: "b" }, { id: "x" }, { id: 1, ts: "t", role: "user", device: "iphone-a", turn: 1, text: "a", client_id: "c1" }, { id: 3, ts: "t", role: "admin", turn: 1, text: "" }] });
    expect(rows.map((r) => r.id)).toEqual([1, 2]);
    expect(rows[0]!.client_id).toBe("c1");
    expect(() => L.asRows({})).toThrow();
  });
  test("asFeed never keeps an approval item without its exact action", () => {
    const feed = L.asFeed({ items: [
      { id: 1, ts: "t", kind: "approval", turn: 1, row_id: 4, title: "x" },
      { id: 2, ts: "t", kind: "approval", turn: 1, row_id: 5, title: "x", approval: { id: 7, tool: "Bash", detail: "ls", hash: "h", expires: "e", lines: 1, chars: 2 } },
      { id: 3, ts: "t", kind: "reply", turn: 2, row_id: 9, title: "hello" },
    ], last_finished: null });
    expect(feed.items.map((i) => i.id)).toEqual([2, 3]);
    expect(feed.items[0]!.approval).toEqual({ id: 7, tool: "Bash", detail: "ls", hash: "h", expires: "e", lines: 1, chars: 2 });
  });
  test("asHealth reads busy and queued, and degrades when an older hub omits them", () => {
    expect(L.asHealth({ status: "ok", voice: true, busy: true, queued: 2 })).toEqual({ voice: true, busy: true, queued: 2 });
    expect(L.asHealth({ status: "ok" })).toEqual({ voice: false, busy: null, queued: null });
  });
  test("client ids fit the hub's pattern and do not repeat", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 500; i++) { const id = L.newClientId(Date.now(), Math.random); expect(id).toMatch(L.CLIENT_ID); ids.add(id); }
    expect(ids.size).toBe(500);
    expect(L.newClientId(Number.MAX_SAFE_INTEGER, () => 0.999).length).toBeLessThanOrEqual(64);
  });
});

describe("ISC-96 true notice", () => {
  test("true notice: with an empty box it says only that it is reconnecting", () => {
    expect(L.offlineNotice(false)).toBe(L.RECONNECTING);
    expect(L.connNotice("offline", false)).toBe(L.RECONNECTING);
  });
  test("true notice: with words in the box it says they are still there and not sent", () => {
    expect(L.offlineNotice(true)).toMatch(/still in the box/);
    expect(L.offlineNotice(true)).toMatch(/not sent/);
    expect(L.sendFailedNotice("offline")).toMatch(/still in the box/);
    expect(L.sendFailedNotice("unconfirmed")).toMatch(/still in the box/);
  });
  test("true notice: no notice ever promises a later send", () => {
    const all = [
      L.offlineNotice(true), L.offlineNotice(false),
      ...(["offline", "unconfirmed", "refused", "identity", "server"] as const).flatMap((k) => [L.sendFailedNotice(k), L.sendFailedNotice(k, "busy"), L.connNotice(k, true), L.connNotice(k, false, "x")]),
    ];
    for (const n of all) expect(n).not.toMatch(NEVER_LATER);
  });
  test("true notice: the app source never says a message will send later", () => {
    expect(read("app.ts")).not.toMatch(/will send when|send it later|sent later|when the connection is back/i);
  });
  test("ISC-101 a 503 identity_unavailable is try-again, never refused", () => {
    expect(L.failureOf(503, "identity_unavailable")).toBe("identity");
    expect(L.sendFailedNotice("identity")).toMatch(/try again/i);
    expect(L.sendFailedNotice("identity")).not.toMatch(/refus/i);
    expect(L.failureOf(403, "not_principal")).toBe("refused");
    expect(L.failureOf(503, "voice_not_set_up")).toBe("server");
  });
  test("errorOf reads both error shapes and survives junk", () => {
    expect(L.errorOf({ error: { code: "c", message: "m" } })).toEqual({ code: "c", message: "m" });
    expect(L.errorOf({ error: "identity_unavailable" })).toEqual({ code: "identity_unavailable", message: "" });
    expect(L.errorOf(null)).toEqual({ code: "", message: "" });
  });
});

describe("ISC-97 early release", () => {
  test("early release: let go before the microphone is ready records nothing and sends nothing", () => {
    expect(L.onRelease({ ready: false, heldMs: 2000, bytes: 0 })).toBe("nothing");
    expect(L.onRelease({ ready: false, heldMs: 2000, bytes: 99_999 })).toBe("nothing");
  });
  test("early release: a short tap shows how the button works and sends nothing", () => {
    expect(L.onRelease({ ready: false, heldMs: 120, bytes: 0 })).toBe("hint");
    expect(L.onRelease({ ready: true, heldMs: 120, bytes: 50_000 })).toBe("hint");
    expect(L.onRelease({ ready: true, heldMs: 900, bytes: 300 })).toBe("hint");
  });
  test("early release: a real hold with sound is transcribed", () => {
    expect(L.onRelease({ ready: true, heldMs: 1500, bytes: 40_000 })).toBe("transcribe");
  });
  test("early release: the app checks readiness after the microphone resolves, before recording starts", () => {
    const src = read("app.ts");
    const start = src.indexOf("async function pressStart");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    expect(body.indexOf("await getMic()")).toBeGreaterThan(0);
    expect(body.indexOf("p.released")).toBeGreaterThan(body.indexOf("await getMic()"));
    expect(body.indexOf("new MediaRecorder")).toBeGreaterThan(body.indexOf("p.released"));
  });
  test("the listening timer reads m:ss", () => {
    expect(L.clockOf(0)).toBe("0:00");
    expect(L.clockOf(65_400)).toBe("1:05");
  });
});

describe("ISC-103 device names", () => {
  test("device names: stored ids become plain names", () => {
    expect(L.deviceName("iphone-k3x9")).toBe("iPhone");
    expect(L.deviceName("ipad-1a2b")).toBe("iPad");
    expect(L.deviceName("mac-mj6t")).toBe("Mac");
    expect(L.deviceName("windows-zz00")).toBe("Windows PC");
    expect(L.deviceName("android-0000")).toBe("Android phone");
    expect(L.deviceName("browser-a1b2")).toBe("Browser");
    expect(L.deviceName("live-test-a")).toBe(null);
  });
  test("device names: system rows read like a person wrote them", () => {
    expect(L.eventText(row({ id: 1, role: "system", turn: 1, status: "denied", device: "iphone-k3x9", text: "Denied from iphone-k3x9. It was not done." }))).toBe("You denied this on your iPhone. It was not done.");
    expect(L.eventText(row({ id: 1, role: "system", turn: 1, status: "approved", device: "mac-mj6t" }))).toBe("You approved this on your Mac.");
    expect(L.eventText(row({ id: 1, role: "system", turn: 1, status: "approved", device: "browser-a1b2" }))).toBe("You approved this in your browser.");
    expect(L.eventText(row({ id: 1, role: "system", turn: 1, status: "expired" }))).toBe("Not answered in time, so it was not done.");
    expect(L.eventText(row({ id: 1, role: "system", turn: 1, status: "approval", text: "Run this command:\ntouch /tmp/x" }))).toBe("Asked to run this command");
  });
  test("device names: no internal id ever appears in an event line", () => {
    for (const device of ["iphone-k3x9", "mac-mj6t", "live-test-a", "unknown", "hub", "windows-q1w2"]) {
      for (const status of ["approved", "denied", "expired"] as const) {
        const text = L.eventText(row({ id: 1, role: "system", turn: 1, status, device, text: `Approved from ${device}.` }));
        expect(text).not.toContain(device === "hub" ? "hub-" : device);
      }
    }
  });
  test("device names: the device kind comes from the browser", () => {
    expect(L.deviceKind("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")).toBe("iphone");
    expect(L.deviceKind("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("mac");
    expect(L.deviceKind("Mozilla/5.0 (Linux; Android 15)")).toBe("android");
    expect(L.deviceKind("curl/8")).toBe("browser");
  });
});

describe("ISC-94 should settle", () => {
  test("should settle: a short reply settles at 60% of itself", () => {
    expect(L.shouldSettle(59, 100, 800)).toBe(false);
    expect(L.shouldSettle(60, 100, 800)).toBe(true);
  });
  test("should settle: a reply taller than the screen settles at 60% of the screen", () => {
    expect(L.shouldSettle(479, 3000, 800)).toBe(false);
    expect(L.shouldSettle(480, 3000, 800)).toBe(true);
  });
  test("should settle: nothing on screen, or no screen, never settles", () => {
    expect(L.shouldSettle(0, 100, 800)).toBe(false);
    expect(L.shouldSettle(100, 0, 800)).toBe(false);
    expect(L.shouldSettle(100, 100, 0)).toBe(false);
  });
});

describe("ISC-83 approve gate", () => {
  test("approve gate: Approve waits for the end of the action and for the card to hold still", () => {
    expect(L.canApprove({ endSeen: false, now: 10_000, since: 0 })).toBe(false);
    expect(L.canApprove({ endSeen: true, now: 1_499, since: 0 })).toBe(false);
    expect(L.canApprove({ endSeen: true, now: 1_500, since: 0 })).toBe(true);
  });
  test("approve gate: the end is on screen only when scrolled to it", () => {
    expect(L.atEnd(0, 200, 200)).toBe(true); // fits without scrolling
    expect(L.atEnd(0, 200, 600)).toBe(false);
    expect(L.atEnd(399, 200, 600)).toBe(true);
    expect(L.atEnd(390, 200, 600)).toBe(false);
  });
  test("ISC-80 the card states lines and characters, the hub's counts first", () => {
    const a: L.Approval = { id: 1, tool: "Bash", detail: "one\ntwo", hash: "h", expires: "e" };
    expect(L.approvalSize(a).label).toBe("2 lines · 7 characters");
    expect(L.approvalSize({ ...a, lines: 40, chars: 1234 }).label).toBe("40 lines · 1,234 characters");
    expect(L.approvalSize({ ...a, detail: "x" }).label).toBe("1 line · 1 character");
  });
  test("approve gate: the app renders the exact action text, untouched, with both buttons", () => {
    const src = read("app.ts");
    expect(src).toContain("document.createTextNode(a.detail)");
    expect(src).toMatch(/button\("act primary", "Approve"/);
    expect(src).toMatch(/button\("act", "Deny"/);
  });
  test("approve gate: card buttons carry their card's subject", () => {
    expect(L.subject("Run this command:\ntouch /home/hub/hub-work/flag-check.txt")).toBe("Run this command: touch /home/hub/hub-work/flag-check.txt");
    expect(L.subject("x".repeat(100)).length).toBe(60);
    expect(L.subject("   ")).toBe("this card");
  });
});

describe("ISC-98 countdown", () => {
  test("countdown: repaints to the second and says when it is closing", () => {
    const now = Date.parse("2026-11-20T12:00:00Z");
    expect(L.countdown("2026-11-20T12:01:05Z", now)).toBe("1:05 left");
    expect(L.countdown("2026-11-20T12:01:04Z", now)).toBe("1:04 left");
    expect(L.countdown("2026-11-20T11:59:00Z", now)).toBe("Closing");
  });
  test("countdown: the app ticks it from its own one-second timer, apart from the network", () => {
    expect(read("app.ts")).toMatch(/L\.countdown\(t\.dataset\.expires!, Date\.now\(\)\)[^]{0,40}\}, 1000\)/);
  });
  test("countdown: the feed is polled on the same beat even while this device waits on its own turn", () => {
    const src = read("app.ts");
    expect(src).toMatch(/setInterval\(\(\) => \{ if \(!document\.hidden\) void syncAll\(\); \}, 3000\)/);
    expect(src).toContain("Promise.all([syncThread(), syncFeed(), syncHealth(), syncPresence(), syncTraining()])");
    // Training rides the same beat but can never fail it: its read swallows its own errors.
    const t = src.slice(src.indexOf("async function syncTraining("), src.indexOf("\n}\n", src.indexOf("async function syncTraining(")));
    expect(t).toContain("try { applyTraining(await getJson(\"/training\")); }");
    expect(t).toContain("catch (e) {");
  });
});

describe("ISC-107 approvals first", () => {
  test("approvals first: waiting approvals lead the feed, oldest first, then the rest newest first", () => {
    const a = (id: number): L.Item => ({ id, ts: "t", kind: "approval", turn: 1, row_id: id, title: "", approval: { id, tool: "Bash", detail: "x", hash: "h", expires: "e" } });
    const r = (id: number, kind = "reply"): L.Item => ({ id, ts: "t", kind, turn: 1, row_id: id, title: "" });
    expect(L.orderFeed([r(1), a(5), r(7, "error"), a(3), r(4)]).map((i) => i.id)).toEqual([3, 5, 7, 4, 1]);
  });
  test("approvals first: the conversation's one line counts them", () => {
    expect(L.approvalsWaiting(1)).toBe("1 approval waiting");
    expect(L.approvalsWaiting(3)).toBe("3 approvals waiting");
  });
  test("kind labels appear only for the exceptions", () => {
    expect(L.kindLabel("reply")).toBe(null);
    expect(L.kindLabel("error")).toBe("Failed");
    expect(L.kindLabel("interrupted")).toBe("Interrupted");
    expect(L.kindLabel("approval")).toBe("Approval");
    expect(L.kindLabel("anything")).toBe(null);
  });
});

describe("ISC-104 first paint", () => {
  test("first paint: the cached feed never carries an approval", () => {
    const state: L.FeedState = { items: [{ id: 1, ts: "t", kind: "approval", turn: 1, row_id: 1, title: "", approval: { id: 1, tool: "Bash", detail: "x", hash: "h", expires: "e" } }, { id: 2, ts: "t", kind: "reply", turn: 2, row_id: 3, title: "hi" }], last_finished: null };
    expect(L.cacheable(state).items.map((i) => i.id)).toEqual([2]);
  });
  test("first paint: the page itself holds a placeholder where the feed goes", () => {
    expect(read("index.html")).toMatch(/<div id="feed"><div class="skeleton"/);
  });
  test("first paint: the cached feed is painted before the first request", () => {
    const src = read("app.ts");
    const start = src.indexOf("// ── Start");
    expect(src.indexOf("paintCachedFeed();", start)).toBeLessThan(src.indexOf("void syncAll()", start));
  });
});

describe("ISC-106 one slot", () => {
  test("one slot: microphone on an empty box, Send with text, Stop during a run", () => {
    expect(L.slotFor({ text: "", running: false, voice: true })).toBe("talk");
    expect(L.slotFor({ text: "hi", running: false, voice: true })).toBe("send");
    expect(L.slotFor({ text: "", running: true, voice: true })).toBe("stop");
    expect(L.slotFor({ text: "hi", running: true, voice: false })).toBe("stop");
  });
  test("one slot: Send is never offered on an empty box", () => {
    expect(L.slotFor({ text: "   ", running: false, voice: false })).toBe("send-off");
    expect(L.slotFor({ text: "\n", running: false, voice: true })).toBe("talk");
  });
  test("one slot: the talk control is a microphone drawn with createElementNS, named Hold to talk", () => {
    expect(read("index.html")).toMatch(/id="talk" aria-label="Hold to talk"/);
    const src = read("app.ts");
    expect(src).toContain('document.createElementNS(SVG_NS, "svg")');
    expect(src).toContain('talkBtn.append(icon("mic"))');
  });
});

describe("ISC-99 older rows", () => {
  test("older rows: only rows before the first shown are prepended, oldest first", () => {
    const rows = [5, 3, 9, 4].map((id) => row({ id, role: "user", turn: id }));
    expect(L.olderRows(rows, 5).map((r) => r.id)).toEqual([3, 4]);
  });
  test("older rows: the app opens on the last 200 and pages back by 100", () => {
    const src = read("app.ts");
    expect(src).toContain('"/thread?tail=200"');
    expect(src).toContain("`/thread?before=${first.id}&limit=100`");
  });
});

describe("conversation time groups", () => {
  const now = at("2026-11-20T18:00:00");
  test("a new day reads Today or Yesterday", () => {
    expect(L.separator(null, "2026-11-20T09:00:00", now)?.label.startsWith("Today · ")).toBe(true);
    expect(L.separator("2026-11-18T23:00:00", "2026-11-19T09:00:00", now)?.label.startsWith("Yesterday · ")).toBe(true);
    expect(L.separator(null, "2026-11-20T09:00:00", now)?.day).toBe(true);
  });
  test("messages within five minutes share one time", () => {
    expect(L.separator("2026-11-20T09:00:00", "2026-11-20T09:04:59", now)).toBe(null);
    const sep = L.separator("2026-11-20T09:00:00", "2026-11-20T09:05:00", now);
    expect(sep?.day).toBe(false);
  });
  test("card ages read like a person says them", () => {
    expect(L.relTime("2026-11-20T17:59:40", now)).toBe("just now");
    expect(L.relTime("2026-11-20T17:56:00", now)).toBe("4 min ago");
    expect(L.relTime("2026-11-20T15:00:00", now)).toBe("3 h ago");
    expect(L.relTime("2026-11-19T20:00:00", now)).toBe("Yesterday");
  });
});

describe("ISC-76 replies render as formatting", () => {
  test("replies in the conversation go through markdown.ts, and card excerpts through plain()", () => {
    const src = read("app.ts");
    expect(src).toContain('import { plain, toDom } from "./markdown"');
    expect(src).toContain("b.append(toDom(document, r.text.trim()))");
    expect(src).toContain("body.replaceChildren(toDom(document, text))");
    expect(src).toContain('el("span", "card-text", plain(item.title)');
  });
  test("a streaming reply repaints at most once a frame and keeps the view at the end only if it was there", () => {
    const src = read("app.ts");
    const start = src.indexOf("function paintLive(");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    expect(body).toContain("requestAnimationFrame");
    expect(body.indexOf("const stick = atBottom()")).toBeLessThan(body.indexOf("paintLiveNode("));
    expect(body).toContain("if (stick) toBottom()");
  });
});

describe("the page contract", () => {
  const sources = readdirSync(APP).filter((f) => f.endsWith(".ts"));
  test("no source sets HTML from text", () => {
    for (const f of sources) expect(read(f)).not.toMatch(/\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write\(|DOMParser|createContextualFragment/);
  });
  test("the page has no inline script, inline style or style attribute (strict CSP)", () => {
    const html = read("index.html");
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
    expect(html).not.toMatch(/<style[\s>]/);
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });
  test("no source sets a style attribute or loads data: media (both are refused by the page's policy)", () => {
    for (const f of sources) {
      expect(read(f)).not.toMatch(/setAttribute\(\s*["']style["']/);
      expect(read(f)).not.toMatch(/["']data:audio/);
    }
  });
  test("ISC-108 the thread is not a live region; one hidden polite region announces replies", () => {
    const html = read("index.html");
    expect(html.match(/aria-live=/g)?.length).toBe(1);
    expect(html).toMatch(/<div class="sr" id="announce" aria-live="polite"><\/div>/);
    expect(html).not.toMatch(/id="thread"[^>]*aria-live/);
    expect(read("app.ts")).toContain("announce(`Sentinel: ${plain(newReply.text)}`)");
  });
  test("localStorage is only ever touched inside the guarded store", () => {
    const src = read("app.ts");
    const uses = src.match(/localStorage\./g) ?? [];
    expect(uses.length).toBe(3);
    expect(src).toMatch(/get\(k: string\): string \| null \{ try \{ return localStorage\.getItem\(k\); \} catch/);
  });
  test("the session token stays in memory", () => {
    expect(read("app.ts")).not.toMatch(/store\.set\([^)]*token/);
  });
});

describe("the manifest", () => {
  test("no orientation lock, and separate any and maskable icons", () => {
    expect("orientation" in manifest).toBe(false);
    const purposes = manifest.icons.map((i) => i.purpose);
    expect(purposes).toContain("any");
    expect(purposes).toContain("maskable");
    for (const p of purposes) expect(p.split(" ").length).toBe(1);
    expect(manifest.icons.some((i) => i.sizes === "192x192")).toBe(true);
    expect(manifest.icons.some((i) => i.sizes === "512x512")).toBe(true);
    expect(manifest.display).toBe("standalone");
  });
  test("every icon path is one the door serves", () => {
    for (const i of manifest.icons) expect(["/icon.svg", "/icon-192.png", "/icon-512.png"]).toContain(i.src);
  });
});

describe("the styles", () => {
  const css = read("app.css");
  const block = (start: number): string => {
    const open = css.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < css.length; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}" && --depth === 0) return css.slice(open + 1, i);
    }
    throw new Error("unbalanced block");
  };
  const vars = (src: string): Record<string, string> => Object.fromEntries([...src.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)].map((m) => [m[1]!, m[2]!.toLowerCase()]));
  const dark = vars(block(css.indexOf(":root {")));
  const light = { ...dark, ...vars(block(css.indexOf(":root {", css.indexOf("@media (prefers-color-scheme: light)")))) };
  const lum = (hex: string): number => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string): number => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number]; return (hi + 0.05) / (lo + 0.05); };
  // Every text colour on every background it is drawn on.
  const PAIRS: [string, string][] = [
    ["text", "bg"], ["text", "surface"], ["text", "surface-2"], ["dim", "bg"], ["dim", "surface"], ["dim", "surface-2"], ["dim", "wait-bg"],
    ["placeholder", "surface"], ["on-accent", "accent-strong"], ["on-mine", "mine"], ["accent-text", "surface"], ["accent-text", "bg"],
    ["wait", "wait-bg"], ["wait", "bg"], ["wait", "surface"], ["fail", "fail-bg"], ["fail", "bg"], ["fail", "surface"], ["done", "bg"], ["done", "surface"],
    ["text", "fail-bg"], ["text", "wait-bg"], ["text", "code-bg"], ["bg", "text"],
  ];
  for (const [theme, t] of [["dark", dark], ["light", light]] as const) {
    test(`${theme} theme: every text colour passes 4.5:1 on its background`, () => {
      for (const [fg, bg] of PAIRS) {
        expect(t[fg], `--${fg}`).toBeDefined();
        expect(t[bg], `--${bg}`).toBeDefined();
        expect(ratio(t[fg]!, t[bg]!), `${theme} --${fg} on --${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
  test("one accent, Sentinel's blue", () => {
    expect(dark.accent).toBe("#3b82f6");
    expect(light.accent).toBe("#3b82f6");
  });
  test("four type sizes and two weights", () => {
    expect(css).toMatch(/--fs-1: 13px; --fs-2: 15px; --fs-3: 17px; --fs-4: 22px;/);
    expect(css).toMatch(/--fw-1: 400; --fw-2: 600;/);
    // Every size is one of the four tokens (or the message size, which is one of them); no px, em or calc in between.
    const sizes = [...css.matchAll(/font-size:\s*([^;}]+)/g)].map((m) => m[1]!.trim());
    expect(sizes.length).toBeGreaterThan(10);
    expect(sizes.filter((s) => !/^var\(--fs-(1|2|3|4|msg)\)$/.test(s))).toEqual([]);
    const shorthands = [...css.matchAll(/(?<![-\w])font:\s*([^;}]+)/g)].map((m) => m[1]!.trim());
    expect(shorthands.filter((s) => !/var\(--fs-(1|2|3|4|msg)\)/.test(s) && s !== "inherit")).toEqual([]);
    const weights = new Set([...css.matchAll(/font-weight:\s*(\d{3})/g)].map((m) => m[1]));
    expect([...weights].filter((w) => w !== "400" && w !== "600")).toEqual([]);
  });
  test("the textarea shows a focus ring and its placeholder has its own colour", () => {
    expect(css).toMatch(/\.composer textarea:focus \{[^}]*box-shadow/);
    expect(css).toMatch(/textarea::placeholder \{ color: var\(--placeholder\)/);
  });
  test("every animation stops under prefers-reduced-motion", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\*, \*::before, \*::after \{ animation: none !important; transition: none !important; \}/);
  });
  test("ISC-105 side by side at 1100 px, the feed column about 360 px, header on the same edges", () => {
    expect(css).toMatch(/@media \(min-width: 1100px\) \{[^]*grid-template-columns: var\(--side\) minmax\(0, 1fr\)/);
    expect(css).toMatch(/--side: 384px;/);
    expect(read("index.html")).toMatch(/class="bar-in col"/);
    expect(css).toMatch(/\.bar-in \{ max-width: var\(--shell\);/);
    expect(css).toMatch(/\.panes \{\s*max-width: var\(--shell\); margin: 0 auto; padding-inline: var\(--gutter\);/);
  });
  test("the shell is sized from the visual viewport, with 100dvh as the fallback", () => {
    expect(css).toContain("height: var(--app-h, 100dvh);");
    expect(read("app.ts")).toContain('root.style.setProperty("--app-h"');
  });
});

describe("device names: a stopped run (ISC-103)", () => {
  test("device names: a stopped run never shows the stored device id", () => {
    const text = L.eventText({ id: 9, ts: "2026-11-20T21:00:00.000Z", role: "system", device: "iphone-ab12", turn: 8, text: "Stopped from iphone-ab12.", status: "stopped" } as Parameters<typeof L.eventText>[0]);
    expect(text).not.toContain("iphone-ab12");
    expect(text).toMatch(/^You stopped this on your iPhone\.$/);
  });
});

describe("device names: a stopped row from the hub (ISC-103)", () => {
  test("device names: a stopped row keeps its status through the shape check, so its wording is the client's", () => {
    const row = L.asRow({ id: 9, ts: "2026-11-20T21:00:00.000Z", role: "system", device: "iphone-ab12", turn: 8, text: "Stopped from iphone-ab12.", status: "stopped", code: "stopped" });
    expect(row?.status).toBe("stopped");
    expect(L.eventText(row!)).toBe("You stopped this on your iPhone.");
  });
});

// ── The Training task (F10 step 8) ──────────────────────────────────────────
// app/training.ts reads the door's own day view (built here by the door's trainingView, sent through JSON as
// the door sends it) and says every word and number the task shows.
describe("the Training task (ISC-117, 118, 119, 121, 123, 124)", () => {
  const { mkdtempSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const D = require("../door/training") as typeof import("../door/training");
  const EVIL = "<img src=x onerror=alert(1)>";
  const tmp = () => mkdtempSync(join(tmpdir(), "hub-app-train-"));
  const season = () => JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "season-wk1-5.json"), "utf8"));
  /** The door's view of 2026-12-08 as the app receives it: plan, a Garmin day, a hand log, through JSON. */
  const doorDay = (opts: { plan?: boolean; health?: boolean; evil?: boolean } = {}) => {
    const plans = tmp(), logDir = tmp();
    if (opts.plan !== false) {
      const s = season();
      if (opts.evil) s.sessions = s.sessions.map((x: { day: string; title: string }) => (x.day === "2026-12-08" ? { ...x, title: EVIL } : x));
      writeFileSync(join(plans, "plan-ironman-maryland.json"), JSON.stringify(s));
    }
    // Pushed 12 minutes before the view, from a Garmin pull 4 hours old: the push ran on while the pull failed (V2).
    const health = opts.health === false ? null : { pushed_at: "2026-12-08T11:00:00.000Z", fetched_at: "2026-12-08T07:12:00.000Z", days: [D.compactDay("2026-12-08", { sleep_duration_h: 7.2, garmin_sleep_score: 81, avg_sleep_hrv: 64, hrv_balanced_low: 60, hrv_balanced_high: 84, hrv_status: "BALANCED", resting_hr: 48,
      activities: [{ type: "lap_swimming", name: opts.evil ? EVIL : "Pool swim", start_local: "2026-12-08 06:20:00", distance_m: 1097.28, duration_s: 1560, moving_s: 1500, avg_hr: 132 }] })!] };
    const log = new D.TrainingLog(logDir);
    log.add({ kind: "lift", date: "2026-12-08", exercise: opts.evil ? EVIL : "Squat", lb: 185, reps: 5, sets: 3 }, "test");
    log.add({ kind: "weight", date: "2026-12-08", lb: 181.4 }, "test");
    const v = D.trainingView("2026-12-08", D.readPlan(plans), health, log, new Date("2026-12-08T11:12:00Z"), "2026-12-08");
    return { door: v, app: T.asTraining(JSON.parse(JSON.stringify(v))) };
  };

  test("ISC-117 the door's own day view reads in whole: sessions, last night, Garmin today, the week, the race", () => {
    const { door, app } = doorDay();
    expect(app.date).toBe("2026-12-08");
    expect(app.sessions.map((s) => [s.source, s.rev, s.start, s.title, s.state])).toEqual(door.sessions.map((s) => [s.source, s.rev, s.start, s.title, s.state]));
    expect(app.sessions.length).toBeGreaterThan(0);
    expect(app.last_night).toMatchObject({ sleep_h: 7.2, hrv: 64, hrv_low: 60, hrv_high: 84, rhr: 48 });
    expect(app.done).toHaveLength(1);
    expect(app.logged.map((e) => e.kind)).toEqual(["lift", "weight"]);
    expect(app.week.planned.swim_yd).toBe(door.week.planned.swim_yd);
    expect(app.week.actual.swim_yd).toBe(door.week.actual.swim_yd);
    expect(app.race).toEqual({ name: "IRONMAN Maryland", day: "2027-09-18", days_to_go: 284 });
    expect(app.health_age_s).toBe(720);
    expect(app.garmin_age_s).toBe(4 * 3600);
    // The age is Garmin's, not the push's: a 12-minute-old push of a 4-hour-old pull reads 4 h and stale (V2).
    expect(T.ageLine(app)).toEqual({ text: "Garmin read 4 h ago", stale: true });
    expect(T.callHead(app.call.call)).toBe("Go as planned.");
  });

  test("ISC-117 last night and Garmin today in exact numbers with units", () => {
    const { app } = doorDay();
    expect(T.nightRows(app.last_night)).toEqual([["Sleep", "7.2 h · score 81"], ["HRV", "64 ms · balanced 60 to 84"], ["Resting HR", "48 bpm"]]);
    expect(T.activityLine(app.done[0]!)).toEqual({ name: "Pool swim", value: "1,200 yd · 25 min · 132 bpm" });
    expect(T.activityLine({ type: "running", name: "", start: "", dist_m: 5000, dur_s: 1700, moving_s: 0, avg_hr: null })).toEqual({ name: "Run", value: "3.1 mi · 28 min" });
    expect(T.activityLine({ type: "road_biking", name: "Ride", start: "", dist_m: 40_233.6, dur_s: 0, moving_s: 4500, avg_hr: null }).value).toBe("25 mi · 1 h 15 min");
    expect(T.nightRows(null)).toBeNull();
    expect(T.nightRows({ sleep_h: null, sleep_score: null, hrv: null, hrv_status: "LOW", hrv_low: null, hrv_high: null, rhr: null, bb_max: null })).toEqual([["HRV", "low"]]);
  });

  test("ISC-121 the data's age is counted from Garmin's read, stale past 90 minutes, and an unknown read time says so (V2)", () => {
    const age = (garmin: number | null, pushed: number | null) => T.ageLine({ garmin_age_s: garmin, health_age_s: pushed });
    expect(age(null, null)).toEqual({ text: "No Garmin data on the hub yet.", stale: true });
    // Pushed a minute ago, but nobody said when Garmin was read: never borrow the push's age.
    expect(age(null, 60)).toEqual({ text: "When Garmin was last read is not known.", stale: true });
    expect(age(20, 20).text).toBe("Garmin read just now");
    expect(age(5400, 30)).toEqual({ text: "Garmin read 1 h ago", stale: false });
    expect(age(5401, 30).stale).toBe(true);
    expect(age(258 * 60, 180)).toEqual({ text: "Garmin read 4 h ago", stale: true });
    expect(age(3 * 86_400, 30).text).toBe("Garmin read 3 d ago");
    expect(T.asTraining({ date: "2026-12-08", sessions: [], health_age_s: 30, garmin_age_s: "soon" }).garmin_age_s).toBeNull();
  });

  test("V4 the no-reading call is one plain line: no rule line, no 'none:' anywhere; a weighed call keeps its why and rule", () => {
    const { app } = doorDay({ plan: false, health: false });
    expect(app.call.call).toBe("nodata");
    const lines = T.callLines(app.call);
    expect(lines).toEqual({ head: "No reading yet.", why: null, rule: null });
    expect(JSON.stringify(lines)).not.toContain("none:");
    expect(app.call.rule).not.toMatch(/^none/);
    expect(T.callLines({ call: "ease", why: "HRV 55 is under its balanced range.", rule: "HRV below its balanced band (D4)", from: "plan" }))
      .toEqual({ head: "Ease off today.", why: "HRV 55 is under its balanced range.", rule: "Rule: HRV below its balanced band (D4)." });
    // The Today section paints these lines, not its own.
    const src = read("app.ts");
    expect(src).toContain("const call = T.callLines(vm.call)");
    expect(src).not.toContain("`Rule: ${c.rule}.`");
  });

  test("V7 one failed read never hides Training until a reload: the door is asked again on its minute, and a day clears the flag", () => {
    const at = 1_000_000;
    expect(T.trainingDue({ force: false, open: false, lastAt: at, now: at + 59_999 })).toBe(false);
    expect(T.trainingDue({ force: false, open: false, lastAt: at, now: at + T.TRAINING_IDLE_MS })).toBe(true);
    expect(T.trainingDue({ force: false, open: true, lastAt: at, now: at + 1 })).toBe(true);
    expect(T.trainingDue({ force: true, open: false, lastAt: at, now: at })).toBe(true);
    const src = read("app.ts");
    const sync = src.slice(src.indexOf("async function syncTraining("), src.indexOf("\n}\n", src.indexOf("async function syncTraining(")));
    // No latch: the flag no longer stops the read, and the read's timing is the pure rule above.
    expect(sync).not.toMatch(/if \(trainingOff/);
    expect(sync).toContain("T.trainingDue({ force, open: view === \"training\", lastAt: trainingAt, now: Date.now() })");
    expect(sync).toContain("trainingSig = \"\"");
    const apply = src.slice(src.indexOf("function applyTraining("), src.indexOf("\n}\n", src.indexOf("function applyTraining(")));
    expect(apply).toMatch(/T\.asTraining\(raw\);[^]*trainingOff = false;/);
  });

  test("ISC-118 the week planned against done, per sport and in hours, units shown", () => {
    const { app } = doorDay();
    const rows = T.weekRows(app.week);
    expect(rows.map((r) => r.label)).toEqual(["Swim", "Bike", "Run", "Lifts", "Hours"]);
    expect(rows[0]).toEqual({ label: "Swim", planned: `${T.fmt(app.week.planned.swim_yd)} yd`, done: "1,200 yd" });
    expect(rows[1]!.planned).toMatch(/^[\d,]+ min$/);
    expect(rows[2]!.done).toBe("0 mi");
    expect(rows[3]!.done).toBe("1"); // the lift he logged makes the 8th a lift day
    expect(T.weekHead({ number: 3, block: "Base", recovery: true })).toBe("Week 3 · Base · recovery");
    expect(T.weekHead({ number: null, block: null, recovery: false })).toBeNull();
    expect(T.raceText({ name: "IRONMAN Maryland", day: "2027-09-18", days_to_go: 284 })).toBe("284 days to IRONMAN Maryland");
    expect(T.raceText({ name: "X", day: "d", days_to_go: 1 })).toBe("1 day to X");
    expect(T.raceText({ name: "X", day: "d", days_to_go: 0 })).toBe("Race day: X");
    expect(T.raceText({ name: "X", day: "d", days_to_go: -3 })).toBeNull();
  });

  test("the day reads as his calendar day, whatever the device's time zone", () => {
    expect(T.dayText("2026-12-08")).toBe("Tue, Dec 8");
    expect(T.dayText("2027-09-18")).toBe("Sat, Sep 18");
    expect(T.dayText("nonsense")).toBe("nonsense");
  });

  test("Training is a task, not a tab: a board line in the feed and the morning card open it, and the page has no tab bar", () => {
    const html = read("index.html"), src = read("app.ts"), css = read("app.css");
    expect(html).toMatch(/<section class="pane training-pane" id="training-pane" aria-label="Training">/);
    expect(html).not.toMatch(/role="tab|tablist|class="tabs/);
    expect(src).toContain('if (item.kind === "brief" && training) {');
    expect(src).toContain("feedEl.replaceChildren(approvalHost, setupHost, cardList, quiet, boardHost)");
    expect(src).toContain('btn.addEventListener("click", showTraining)');
    // Wide: Training takes the conversation's pane and the feed stays beside it.
    expect(css).toMatch(/@media \(min-width: 1100px\) \{\s*\.app\[data-view="training"\] \.feed-pane \{ display: block; \}\s*\.app\[data-view="training"\] \.thread-pane \{ display: none; \}/);
    // The fields are 17 px, so a phone does not zoom the page when one is focused.
    expect(css).toMatch(/\.t-box input \{[^}]*font: var\(--fw-1\) var\(--fs-3\)/);
  });

  test("the call is the door's own four sentences, word for word", () => {
    for (const call of ["go", "ease", "rest", "nodata"] as const) expect(D.briefText("2026-12-08", [], { call, why: "w", rule: "r", from: "plan" })).toContain(T.callHead(call));
  });

  test("a session's state words and its buttons: Done and Skip while planned, Undo once marked, none when Garmin did it", () => {
    expect(T.stateWords({ state: "done", by: "garmin", partial: false })).toBe("Done · Garmin");
    expect(T.stateWords({ state: "done", by: "mark", partial: false })).toBe("Done");
    expect(T.stateWords({ state: "done", by: "garmin", partial: true })).toBe("Part done · Garmin");
    expect(T.stateWords({ state: "missed", by: null, partial: false })).toBe("Missed");
    expect(T.stateWords({ state: "planned", by: null, partial: false })).toBe("");
    expect(T.sessionActs({ mark: "planned", state: "planned", mark_id: null })).toEqual([{ label: "Done", mark: "done" }, { label: "Skip", mark: "skipped" }]);
    expect(T.sessionActs({ mark: "planned", state: "missed", mark_id: null }).map((a) => a.label)).toEqual(["Done", "Skip"]);
    // V1: Undo removes the event that set the mark; it never sets a "planned" mark on top of it.
    expect(T.sessionActs({ mark: "done", state: "done", mark_id: 7 })).toEqual([{ label: "Undo", remove: 7 }]);
    expect(T.sessionActs({ mark: "skipped", state: "skipped", mark_id: 9 })).toEqual([{ label: "Undo", remove: 9 }]);
    expect(T.sessionActs({ mark: "done", state: "done", mark_id: null })).toEqual([]);
    expect(T.sessionActs({ mark: "planned", state: "done", mark_id: null })).toEqual([]);
    for (const m of ["done", "skipped"] as const) expect(JSON.stringify(T.sessionActs({ mark: m, state: m, mark_id: 3 }))).not.toContain("planned");
    expect(T.undoBody({ rev: 2 }, 7, "2026-12-08", "mac-x")).toEqual({ id: 7, rev: 2, date: "2026-12-08", device: "mac-x" });
    const src = read("app.ts");
    expect(src).toContain('post("/training/remove", T.undoBody(s, id, training?.date ?? s.day, DEVICE))');
    expect(src).not.toMatch(/op: "mark", mark: "planned"/);
    expect(T.sessionLine({ start: null, title: "Mobility", key: true })).toEqual({ time: "Any time", title: "Mobility (key)" });
  });

  test("the board line: the next session to do and today's count, the race in its head", () => {
    const { app } = doorDay();
    const b = T.boardLine(app);
    expect(b.head).toBe("Training · 284 days to IRONMAN Maryland");
    const next = app.sessions.find((s) => s.state === "planned")!;
    expect(b.text).toContain(next.title);
    expect(b.text).toMatch(/ · \d of \d done$/);
    expect(T.boardLine({ ...app, sessions: [] }).text).toBe("No plan for today.");
    const allDone = app.sessions.map((s) => ({ ...s, state: "done" as const }));
    expect(T.boardLine({ ...app, sessions: allDone }).text).toBe(`${allDone.length} of ${allDone.length} done today.`);
    expect(T.boardLine({ ...app, call: { ...app.call, call: "ease" } }).text.startsWith("Ease off today. ")).toBe(true);
  });

  test("ISC-119 the hand log names a mistake before sending, and what it sends the door takes", () => {
    const ok = (kind: T.LogKind, raw: Record<string, string>) => { const r = T.logBody(kind, raw); if (!r.ok) throw new Error(r.why); return r.body; };
    const cases: Array<[T.LogKind, Record<string, string>]> = [
      ["swim", { yards: "1,500", minutes: "32" }], ["bike", { miles: "18.5", minutes: "60" }], ["run", { miles: "", minutes: "30" }],
      ["lift", { exercise: "  Back   squat ", lb: "185", reps: "5", sets: "3" }], ["weight", { lb: "181.4" }],
    ];
    for (const [kind, raw] of cases) {
      const body = ok(kind, raw);
      const c = D.checkEntry(body, "2026-12-08");
      expect([kind, c.ok]).toEqual([kind, true]);
    }
    expect(ok("swim", { yards: "1,500", minutes: "32" })).toEqual({ kind: "activity", sport: "swim", minutes: 32, yards: 1500 });
    expect(ok("lift", { exercise: "  Back   squat ", lb: "185", reps: "5", sets: "3" })).toEqual({ kind: "lift", exercise: "Back squat", lb: 185, reps: 5, sets: 3 });
    const why = (kind: T.LogKind, raw: Record<string, string>) => { const r = T.logBody(kind, raw); return r.ok ? "" : r.why; };
    expect(why("weight", { lb: "20" })).toBe("Body weight must be between 80 and 500 lb.");
    expect(why("weight", { lb: "abc" })).toBe("Body weight must be between 80 and 500 lb.");
    expect(why("lift", { exercise: "", lb: "1", reps: "1", sets: "1" })).toBe("Name the lift.");
    expect(why("lift", { exercise: "x", lb: "100", reps: "2.5", sets: "1" })).toBe("Reps are a whole number from 1 to 500.");
    expect(why("lift", { exercise: "x", lb: "100", reps: "5", sets: "0" })).toBe("Sets are a whole number from 1 to 50.");
    expect(why("run", { miles: "3" })).toBe("Give the minutes, 1 to 1,440.");
    expect(why("swim", { yards: "30000", minutes: "10" })).toBe("Yards go from 0 to 20,000.");
    expect(why("bike", { miles: "-1", minutes: "10" })).toBe("Miles go from 0 to 200.");
    expect(T.logFields("swim").map((f) => f.unit)).toEqual(["yd", "min"]);
    expect(T.logFields("lift").map((f) => f.name)).toEqual(["exercise", "lb", "reps", "sets"]);
    expect(T.LOG_KINDS.map((k) => k.label)).toEqual(["Swim", "Bike", "Run", "Lift", "Weight"]);
  });

  test("ISC-119 a logged entry as one line, and a hand swim Garmin also recorded says so", () => {
    const { app } = doorDay();
    expect(app.logged.map(T.entryLine)).toEqual(["Squat · 185 lb × 5 × 3", "Weight · 181.4 lb"]);
    expect(T.entryLine({ id: 3, date: "d", duplicate: true, kind: "activity", sport: "swim", minutes: 25, miles: null, yards: 1200 })).toBe("Swim · 1,200 yd · 25 min · Garmin has it");
    expect(T.entryLine({ id: 4, date: "d", duplicate: false, kind: "activity", sport: "bike", minutes: 75, miles: 18.5, yards: null })).toBe("Ride · 18.5 mi · 1 h 15 min");
  });

  test("ISC-124 no plan and no Garmin data still read, and say so in words", () => {
    const { app } = doorDay({ plan: false, health: false });
    expect(app.sessions).toEqual([]);
    expect(app.has_plan).toBe(false);
    expect(app.last_night).toBeNull();
    expect(app.done).toEqual([]);
    expect(T.boardLine(app).text).toBe("No plan for today.");
    expect(T.ageLine(app).text).toBe("No Garmin data on the hub yet.");
    expect(T.callHead(app.call.call)).toBe("No reading yet.");
    // The hand log is the same whether or not there is a plan.
    expect(T.logBody("weight", { lb: "181" }).ok).toBe(true);
  });

  test("ISC-123 hostile text from the plan, Garmin and the log stays the same characters, never markup", () => {
    const { app } = doorDay({ evil: true });
    expect(app.sessions.some((s) => s.title === EVIL)).toBe(true);
    expect(T.activityLine(app.done[0]!).name).toBe(EVIL);
    expect(T.entryLine(app.logged[0]!)).toBe(`${EVIL} · 185 lb × 5 × 3`);
    expect(T.boardLine({ ...app, sessions: app.sessions.filter((s) => s.title === EVIL) }).text).toContain(EVIL);
    const src = read("app.ts");
    // Every Training string reaches the page through el(..., text) or textContent.
    expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
  });

  test("a junk answer is refused, and a partial one is read with what it has", () => {
    expect(() => T.asTraining(null)).toThrow();
    expect(() => T.asTraining({ date: "2026-12-08" })).toThrow();
    const thin = T.asTraining({ date: "2026-12-08", sessions: [{ source: "x" }, { source: "a", rev: 1, day: "2026-12-08", title: "Swim", mark: "weird", state: "nope" }, 5] });
    expect(thin.sessions).toEqual([{ source: "a", rev: 1, day: "2026-12-08", start: null, sport: "other", title: "Swim", detail: "", key: false, mark: "planned", state: "planned", by: null, partial: false, note: "", mark_id: null }]);
    expect(thin.call.call).toBe("nodata");
    expect(thin.week.planned.hours.total).toBe(0);
    expect(thin.race).toBeNull();
  });
});

describe("Made (F13, MEDIA-DESIGN § 4, § 5)", () => {
  const SHA = "a".repeat(64), SHA2 = "b".repeat(64), PIECE = "01JF0000000000000000000000";
  const AT = "2026-12-08T03:00:00.000Z";
  const EVIL = "<img src=x onerror=alert(1)>";
  const view = (o: Record<string, unknown> = {}) => ({
    piece: PIECE, title: "The Iron Cowboy", series: null, stage: "ready", since: AT,
    ask: { id: 1, ask: "watch", role: "draft", v: 1, verb: "render_final", code: null },
    settled: null, newer: null, outside: [],
    current: {
      role: "draft", v: 1, pkg: 0, presenter: "video", made_at: AT,
      video: { renditions: [{ sha256: SHA, kind: "rendition", mime: "video/mp4", bytes: 1000, w: 1280, h: 720, ms: 8000 }], ms: 8000 },
      poster: { sha256: SHA2, kind: "poster", mime: "image/jpeg", bytes: 500, w: 1280, h: 720 },
    },
    history: [], notes: [], facts: [], package: null, published: null,
    record: [{ stage: "writing", at: AT, state: "done" }, { stage: "ready", at: AT, state: "running" }],
    progress: null, eta_s: null, cost: { usd_api: 0, mac_min: 0 }, position: null, played: null, gate: null,
    can: { stop: false, drop: true, retry: false }, ...o,
  });
  const row = (o: Record<string, unknown> = {}) => ({ piece: PIECE, title: "The Iron Cowboy", stage: "rendering", words: "Rendering The Iron Cowboy · shot 3 of 9", done: 3, total: 9, unit: "shot", since: AT, due: null, ...o });
  const refuses = (f: () => unknown) => expect(f).toThrow(M.MadeRefused);

  test("an address is built only from a whole 64-hex hash: anything else gives no address at all", () => {
    expect(M.hlsUrl(SHA)).toBe(`/hls/${SHA}.m3u8`);
    expect(M.mediaUrl(SHA)).toBe(`/media/${SHA}`);
    expect(M.viewUrl(PIECE)).toBe(`/made/${PIECE}`);
    const hostile: unknown[] = ["A".repeat(64), "a".repeat(63), "a".repeat(65), `${SHA}\n`, `${SHA}/../x`, "../../etc/passwd", "javascript:alert(1)", `https://evil.example/${SHA}`, EVIL, 1, null, undefined, { toString: () => SHA }, [SHA]];
    for (const h of hostile) { expect(M.hlsUrl(h)).toBeNull(); expect(M.mediaUrl(h)).toBeNull(); expect(M.viewUrl(h)).toBeNull(); }
    expect(M.viewUrl("01JF000000000000000000000U")).toBeNull(); // U is not Crockford
    expect(M.isMediaPath(`/media/${SHA}`)).toBe(true);
    expect(M.isMediaPath(`/hls/${SHA}.m3u8`)).toBe(true);
    expect(M.isMediaPath("/made/active")).toBe(false);
  });

  test("the feature is on only when /health names it (ISC-164)", () => {
    expect(M.hasMade({ features: ["approval_input", "made"] })).toBe(true);
    expect(M.hasMade({ features: ["approval_input"] })).toBe(false);
    expect(M.hasMade({ ok: true })).toBe(false);
    expect(M.hasMade(null)).toBe(false);
    expect(M.hasMade({ features: "made" })).toBe(false);
  });

  test("the board rows decode through the contract's own allow-list, bare or wrapped, and refuse anything else", () => {
    expect(M.asActive({ rows: [row()] })).toHaveLength(1);
    expect(M.asActive([row()])).toHaveLength(1);
    expect(M.asActive({ rows: [] })).toEqual([]);
    refuses(() => M.asActive({ rows: [row({ thumbnail_url: "https://x" })] }));
    refuses(() => M.asActive({ rows: [row({ piece: "../x" })] }));
    refuses(() => M.asActive({ rows: [row({ stage: "exploded" })] }));
    refuses(() => M.asActive({ rows: Array.from({ length: 21 }, () => row()) }));
    refuses(() => M.asActive({ rows: [row({ title: "a​b" })] }));
    refuses(() => M.asActive({ rows: [row()], more: 1 }));
    refuses(() => M.asActive("rows"));
    // A hostile title is still only text: it decodes as those characters, to be drawn as typed.
    expect(M.asActive([row({ title: EVIL, words: `Rendering ${EVIL}` })])[0]!.title).toBe(EVIL);
  });

  test("the folded line counts in flight and waiting, names no title, and is absent when the board is empty", () => {
    const rows = M.asActive([row(), row({ stage: "ready", words: "Waiting for you: Pacing", title: "Pacing", done: undefined, total: undefined, unit: undefined }), row({ stage: "rendering", due: AT })]);
    expect(M.activeLine(rows)).toBe("1 in flight, 2 waiting on you");
    expect(M.activeLine(rows.slice(0, 1))).toBe("1 in flight");
    expect(M.activeLine([])).toBeNull();
    expect(M.activeLine(M.asActive([row({ stage: "public", words: "Published: The Iron Cowboy", done: undefined, total: undefined, unit: undefined })]))).toBe("1 on the board today");
    expect(M.activeLine(rows)).not.toContain("Iron");
  });

  test("a row shows the door's words, and the title or count only when the words do not already carry them", () => {
    const [r] = M.asActive([row()]);
    expect(M.rowLines(r!)).toEqual({ main: "Rendering The Iron Cowboy · shot 3 of 9", sub: null });
    const [bare] = M.asActive([row({ words: "Rendering" })]);
    expect(M.rowLines(bare!)).toEqual({ main: "Rendering", sub: "The Iron Cowboy · shot 3 of 9" });
  });

  test("the view decodes whole, and one key it does not declare, anywhere, refuses all of it (F14)", () => {
    expect(M.asView(view()).title).toBe("The Iron Cowboy");
    refuses(() => M.asView(view({ thumbnail_url: "https://evil.example/x.jpg" })));
    refuses(() => M.asView(view({ current: { ...view().current, src: "https://evil.example/x.m3u8" } })));
    refuses(() => M.asView(view({ current: { ...view().current, poster: { ...view().current.poster, sha256: "A".repeat(64) } } })));
    refuses(() => M.asView(view({ piece: "x" })));
    refuses(() => M.asView([]));
    expect(M.REFUSED_VIEW).toBe("This version of the app can't show this piece.");
    // The hostile title survives as a string, character for character: textContent then shows exactly this.
    const v = M.asView(view({ title: EVIL }));
    expect(v.title).toBe(EVIL);
    expect(M.headLine(v)).toBe("Draft cut v1 · 0:08");
  });

  test("the player's src is the full rendition's playlist and its poster the poster's bytes, and nothing else can be", () => {
    const v = M.asView(view());
    expect(M.playerPlan(v, true)).toEqual({ kind: "video", src: `/hls/${SHA}.m3u8`, poster: `/media/${SHA2}`, ms: 8000, sha: SHA });
    // A browser without HLS gets the design's words, not a library (B3).
    expect(M.playerPlan(v, false)).toEqual({ kind: "none", why: "no-hls" });
    expect(M.PLAYER_WORDS["no-hls"]).toContain("Safari");
    expect(M.playerPlan(M.asView(view({ ask: null, current: null, stage: "rendering" })), true)).toEqual({ kind: "none", why: "no-ask" });
    expect(M.playerPlan({ current: { ...v.current!, presenter: "document", video: undefined } }, true)).toEqual({ kind: "none", why: "not-video" });
    // Even a view built past the decoder cannot put a non-hash in the src.
    const forged = { current: { ...v.current!, video: { ms: 8000, renditions: [{ ...v.current!.video!.renditions[0]!, sha256: "https://evil.example/a" }] } } };
    expect(M.playerPlan(forged, true)).toEqual({ kind: "none", why: "not-video" });
  });

  test("play opens where he left off on any device, unless that is within 2 seconds of the end (§ 5.7)", () => {
    expect(M.startAt(null, 8000)).toEqual({ ms: 0, from: null });
    expect(M.startAt({ ms: 192_000, device: "iphone-1", at: AT }, 492_000)).toEqual({ ms: 192_000, from: "From 3:12 (iPhone)" });
    expect(M.startAt({ ms: 6_500, device: "mac", at: AT }, 8000)).toEqual({ ms: 0, from: null });
    expect(M.startAt({ ms: 3_000, device: "x", at: AT }, 8000)).toEqual({ ms: 3_000, from: "From 0:03" });
  });

  test("a film that fails says why: removed from the hub, the hub lost, or this browser cannot", () => {
    expect(M.failedState(404)).toBe("purged");
    expect(M.failedState(410)).toBe("purged");
    expect(M.failedState(200)).toBe("cannot");
    expect(M.failedState(null)).toBe("offline");
    expect(M.playWords("purged", 0)).toBe("This cut is no longer on the hub.");
    expect(M.playWords("offline", 192_000)).toBe("Lost the hub at 3:12. Playback resumes when it answers.");
    expect(M.playWords("loading", 0)).toBe("Loading the cut…");
    expect(M.playWords("playing", 0)).toBe("");
  });

  test("the words: clock, notes by version, changes, facts, settled, the slot", () => {
    expect([M.clock(0), M.clock(48_000), M.clock(3_723_000)]).toEqual(["0:00", "0:48", "1:02:03"]);
    const note = (n: number, v: number, at: unknown) => ({ n, role: "draft", v, at, text: EVIL, via: "typed", device: "iphone", made: AT, state: "sent" });
    const v = M.asView(view({ notes: [note(1, 1, { ms: 48_000 }), note(2, 1, null)], ask: { id: 2, ask: "watch", role: "draft", v: 2, verb: null, code: null }, current: { ...view().current, v: 2 } }));
    const groups = M.noteGroups(v.notes, { role: "draft", v: 2 });
    expect(groups.map((g) => [g.head, g.current, g.notes.length])).toEqual([["Your notes on draft cut v1", false, 2], ["Notes on v2", true, 0]]);
    expect(groups[0]!.notes[0]!.text).toBe(EVIL);
    expect([M.noteWhere({ ms: 48_000 }), M.noteWhere(null), M.noteWhere({ frame: 4 }), M.noteWhere({ field: "thumb" })]).toEqual(["0:48", "Whole cut", "Frame 4", "Thumbnail"]);
    expect(M.changeLine({ from_ms: 41_000, to_ms: 58_000, what: "shot", shot: 2 })).toBe("0:41 to 0:58 · Shot 2 changed");
    expect(M.changeSeeks({ from_ms: 0, to_ms: 0, what: "thumb" })).toBe(false);
    expect(M.factsHead([{ n: 1, claim: "c", verdict: "softened", host: "ironman.com", year: "2015", quote: "q", checkable: true }])).toBe("Facts · 1 claim · 1 softened");
    expect(M.settledLine({ closing: "sent_back", device: "iphone-2", at: AT }, "6:41 PM")).toBe("Sent back on your iPhone at 6:41 PM.");
    expect(M.publishLine(null)).toBeNull();
    expect(M.descHead("abc")).toBe("Description, 3 characters");
  });

  test("the page: the feed never names /media or /hls, the film is the system's own, no subtitle track, no tab", () => {
    const src = read("app.ts"), html = read("index.html"), css = read("app.css"), made = read("made.ts");
    const section = (from: string, to: string) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
    // The line and its rows ask only for /made/active; only the opened piece builds a media address.
    const line = section("async function syncMade(", "// The task ---");
    expect(line).toContain('getJson("/made/active")');
    expect(line).not.toMatch(/\/media|\/hls|mediaUrl|hlsUrl|<img|"img"/);
    // Every address is built in made.ts from a checked hash: app.ts never writes the route words itself.
    expect(src).not.toMatch(/["'`]\/(media|hls)\//);
    expect(made.match(/`\/hls\/\$\{sha\}\.m3u8`/g)).toHaveLength(1);
    expect(made.match(/`\/media\/\$\{sha\}`/g)).toHaveLength(1);
    // The system player, kept inside the window: no picture in picture, no AirPlay, nothing fetched before play.
    const film = section("function renderStage(", "function paintPlayWords(");
    for (const s of ['v.controls = true', 'v.preload = "none"', '"disablepictureinpicture"', '"disableremoteplayback"', '"x-webkit-airplay", "deny"', "navigator.mediaSession.metadata = null", "v.src = plan.src"]) expect(film).toContain(s);
    // Captions are burned into the cut (§ 5.6): the app adds no track.
    expect(src).not.toMatch(/createElement\("track"\)|"track"|textTracks|addTextTrack/);
    // Hidden or leaving: paused and the source taken away.
    expect(src).toContain('window.addEventListener("pagehide", playerAway)');
    // A task, not a tab: its own pane, one history entry, the conversation's column when wide.
    expect(html).toMatch(/<section class="pane made-pane" id="made-pane" aria-label="Made">/);
    expect(html).not.toMatch(/role="tab|tablist|class="tabs/);
    expect(src).toContain('history.pushState(st, "")');
    expect(css).toMatch(/@media \(min-width: 1100px\) \{\s*\.app\[data-view="made"\] \.feed-pane \{ display: block; \}\s*\.app\[data-view="made"\] \.thread-pane \{ display: none; \}/);
    // Every made control is at least the tap size.
    for (const cls of ["made-row", "m-when", "m-seek"]) expect(css).toMatch(new RegExp(`\\.${cls}[^{]*\\{[^}]*min-height: var\\(--tap\\)`));
    // No text from a view becomes markup: the made section sets no HTML and no attribute from view text.
    const all = section("// ── Made things", "// ── Approvals");
    expect(all).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|DOMParser|document\.write/);
  });

  // ── His notes (step 3.1b) ──
  const OPEN = { ask: { id: 1, ask: "watch", role: "draft", v: 1, verb: "render_final", code: null } } as const;
  test("note mode: an ask open on a cut this app shows, not settled elsewhere", () => {
    const v = M.asView(view());
    expect(M.noteMode(v)).toBe(true);
    expect(M.noteMode(null)).toBe(false);
    expect(M.noteMode(M.asView(view({ ask: null })))).toBe(false);
    expect(M.noteMode({ ...v, settled: { closing: "decided", device: "iPhone", at: AT } } as M.MadeView)).toBe(false);
    expect(M.noteMode({ ...v, ask: { ...OPEN.ask, v: 2 } } as M.MadeView)).toBe(false);
    expect(M.noteMode({ ...v, current: { ...v.current!, presenter: "document" } } as M.MadeView)).toBe(false);
  });

  test("the note target (U3): the whole cut before the first play and after the end, else the playhead", () => {
    expect(M.noteTarget({ played: false, ended: false, ms: 3000, length: 8000 })).toBeNull();
    expect(M.noteTarget({ played: true, ended: false, ms: 3120.6, length: 8000 })).toEqual({ ms: 3121 });
    expect(M.noteTarget({ played: true, ended: true, ms: 8000, length: 8000 })).toBeNull();
    expect(M.noteTarget({ played: true, ended: false, ms: 9000, length: 8000 })).toEqual({ ms: 8000 });
    expect(M.noteTarget({ played: true, ended: false, ms: -5, length: 8000 })).toEqual({ ms: 0 });
    expect(M.noteTarget({ played: true, ended: false, ms: 10, length: 0 })).toBeNull();
  });

  test("the composer's words name the target", () => {
    expect(M.notePlaceholder({ ms: 192_000 })).toBe("Note at 3:12");
    expect(M.notePlaceholder(null)).toBe("Note on the whole cut");
    expect(M.notePlaceholder({ frame: 4 })).toBe("Note on frame 4");
    expect(M.notePlaceholder({ para: 6 })).toBe("Note on paragraph 6");
    expect(M.notePlaceholder({ field: "thumb" })).toBe("Note on the thumbnail");
    expect(M.notePlaceholder({ field: "description" })).toBe("Note on the description");
  });

  test("a note's body: one line, 1 to 280 characters, the client id kept for the upsert", () => {
    const base = { role: "draft" as const, v: 1, at: { ms: 1200 }, via: "typed" as const, clientId: "c-1" };
    expect(M.noteBody({ ...base, text: "  Cut\nthe   pause " })).toEqual({ role: "draft", v: 1, at: { ms: 1200 }, text: "Cut the pause", via: "typed", client_id: "c-1" });
    expect(M.noteBody({ ...base, text: "   " })).toBeNull();
    expect(M.noteBody({ ...base, text: "é".repeat(280) })!.text.length).toBe(280);
    expect(M.noteBody({ ...base, text: "x".repeat(281) })).toBeNull();
    // Markup is his words, sent as words.
    expect(M.noteBody({ ...base, text: EVIL })!.text).toBe(EVIL);
  });

  test("a failed save says why in the bar's words, and offline first", () => {
    expect(M.noteFailWords(null, null)).toBe("Not saved: the hub can't be reached.");
    expect(M.noteFailWords(409, "too_many_notes")).toBe("Not saved: a version holds at most 30 notes.");
    expect(M.noteFailWords(400, "bad_text")).toBe("Not saved: a note is 1 to 280 characters.");
    expect(M.noteFailWords(409, "not_current")).toBe("Not saved: that version is no longer open.");
    expect(M.noteFailWords(507, "review_full")).toBe("Not saved: the hub's notes are full.");
    expect(M.noteFailWords(500, "x")).toBe("Not saved. Try again.");
  });

  test("note addresses are built only from a piece id and a whole note number", () => {
    expect(M.notesUrl(PIECE)).toBe(`/made/${PIECE}/notes`);
    expect(M.notesUrl("../x")).toBeNull();
    expect(M.noteActUrl(PIECE, 3, "withdraw")).toBe(`/made/${PIECE}/notes/3/withdraw`);
    expect(M.noteActUrl(PIECE, 3, "whole")).toBe(`/made/${PIECE}/notes/3/whole`);
    for (const n of [0, -1, 1.5, "3", Number.NaN, 2_000_000]) expect(M.noteActUrl(PIECE, n, "withdraw")).toBeNull();
    expect(M.noteActUrl(`${PIECE}/../x`, 1, "withdraw")).toBeNull();
    expect(M.watchedUrl(PIECE)).toBe(`/made/${PIECE}/watched`);
    expect(M.watchedUrl(EVIL)).toBeNull();
  });

  test("which notes he can still change, and which can lose their time", () => {
    const n = (o: Partial<M.MadeNote> = {}): M.MadeNote => ({ n: 1, role: "draft", v: 1, at: { ms: 10 }, text: "x", via: "typed", device: "iPhone", made: AT, state: "open", ...o });
    expect(M.noteOpenHere(n(), { role: "draft", v: 1 })).toBe(true);
    expect(M.noteOpenHere(n({ state: "withdrawn" }), { role: "draft", v: 1 })).toBe(false);
    expect(M.noteOpenHere(n({ v: 1 }), { role: "draft", v: 2 })).toBe(false);
    expect(M.noteOpenHere(n(), null)).toBe(false);
    expect(M.canWholeCut(n())).toBe(true);
    expect(M.canWholeCut(n({ at: null }))).toBe(false);
    expect(M.canWholeCut(n({ state: "sent" }))).toBe(false);
  });

  test("played spans: continuous play extends, a seek starts anew, take hands over and keeps the open span", () => {
    const s = new M.PlayedSpans();
    for (const t of [0, 250, 500, 1000, 2000]) s.tick(t);
    s.tick(6000); // a seek forward
    s.tick(6500);
    expect(s.take(8000)).toEqual([[0, 2000], [6000, 6500]]);
    s.tick(7000);
    expect(s.take(8000)).toEqual([[6500, 7000]]);
    expect(s.take(8000)).toEqual([]);
    s.tick(7500); s.tick(9000 - 500); s.close();
    s.tick(100); s.tick(200); s.close();
    // Held to the version's length, merged and sorted.
    expect(s.take(8000)).toEqual([[100, 200], [7000, 8000]]);
    // Never more than the door's 200 spans.
    const many = new M.PlayedSpans();
    for (let i = 0; i < 500; i++) { many.tick(i * 5000); many.tick(i * 5000 + 100); many.close(); }
    expect(many.take(10_000_000).length).toBe(200);
    expect(M.mergeSpans([[5, 9], [0, 3], [2, 6], [4, 4]])).toEqual([[0, 9]]);
  });

  test("the watched body keeps the position inside the version", () => {
    expect(M.watchedBody(1, 9000.4, 8000, [[0, 8000]])).toEqual({ v: 1, position_ms: 8000, spans: [[0, 8000]] });
    expect(M.watchedBody(2, -3, 8000, [])).toEqual({ v: 2, position_ms: 0, spans: [] });
  });

  test("the web view's note wiring: words through textContent, saves on Return and a 2-second pause, Undo before Withdraw", () => {
    const src = read("app.ts"), css = read("app.css");
    const notes = src.slice(src.indexOf("// His notes (§ 4.4, § 6.1)"), src.indexOf("// The film (§ 5.2, § 5.5)"));
    expect(notes.length).toBeGreaterThan(1000);
    expect(notes).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|DOMParser|document\.write/);
    // Every address through the checked helpers.
    expect(notes).not.toMatch(/`\/made\//);
    for (const h of ["M.notesUrl(openPiece)", "M.noteActUrl(w.piece, w.n, \"withdraw\")", "M.noteActUrl(openPiece, n, \"whole\")", "M.watchedUrl(openPiece)"]) expect(notes).toContain(h);
    // Withdraw waits out the undo window; leaving the page commits it at once.
    expect(notes).toContain("window.setTimeout(() => void commitWithdraw(), L.UNDO_MS)");
    expect(src).toMatch(/if \(withdrawing\) void commitWithdraw\(\);\s*pressEnd\(true\);/);
    // Autosave after the pause, upsert by the same client id until he leaves the field.
    expect(src).toContain("window.setTimeout(() => void saveNote(false), M.NOTE_AUTOSAVE_MS)");
    expect(notes).toContain('box.addEventListener("blur", () => { if (inNoteMode() && noteDraft && box.value.trim()) void saveNote(true); });');
    // A note never becomes the conversation's draft, and never starts a turn.
    expect(src).toContain('if (inNoteMode()) { if (!noteDraft) pinNote("typed"); void saveNote(true); return; }');
    expect(notes).not.toContain("send(");
    // In note mode the slot never shows Stop.
    expect(src).toContain("running: running() && !inNoteMode()");
    // Withdraw is a 44 pt target.
    expect(css).toMatch(/\.m-withdraw \{[^}]*width: var\(--tap\); height: var\(--tap\)/);
  });
});
