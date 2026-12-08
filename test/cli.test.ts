/**
 * Terminal client tests: cli/hub.ts against the real door (door/door.ts) with a scripted runner, served on
 * a local port the way the hub serves it. A thin layer in front of the door records every request the
 * client makes and, when a test asks, cuts an /ask stream the way a dropped connection would. The client
 * runs as its own process, exactly as `bun cli/hub.ts` runs from a shell.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDoor, type Runner } from "../door/door";
import * as H from "../cli/hub";

const PRINCIPAL = "principal@example.com";
const REMOTE = "100.64.0.9";
const CLI = join(import.meta.dir, "..", "cli", "hub.ts");
/** An escape-laden reply: OSC 52 clipboard write, clear screen, cursor home, window title, 8-bit CSI, a bare CR. */
const HOSTILE = "Safe start. \x1b]52;c;ZXZpbA==\x07\x1b[2J\x1b[1;1H\x1b]0;owned\x07\x9b31mred\x1b[0m ‮done.\r";

type Cut = "before_accept" | "mid_reply";

/** Passes an /ask stream through until its first delta, then drops the connection; the door keeps working. */
function cutStream(res: Response, how: Cut): Response {
  const src = res.body!.getReader();
  if (how === "before_accept") { void src.cancel(); return new Response("", { headers: res.headers }); }
  const dec = new TextDecoder(), enc = new TextEncoder();
  let buf = "";
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      const { done, value } = await src.read();
      if (done) { c.close(); return; }
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl + 1); buf = buf.slice(nl + 1);
        c.enqueue(enc.encode(line));
        if (line.includes('"type":"delta"')) { await src.cancel(); c.close(); return; }
      }
    },
  });
  return new Response(body, { headers: res.headers });
}

function fakeHub() {
  const dir = mkdtempSync(join(tmpdir(), "hub-cli-"));
  const hosts: string[] = [];
  const requests: string[] = [];
  const ran: string[] = [];
  let cutNext: Cut | null = null;
  const run: Runner = async ({ text, onDelta, onBoundary, onToolUse, requestApproval, signal }) => {
    ran.push(text);
    if (text === "cut") { onDelta("First half, "); await Bun.sleep(200); onDelta("second half."); return { ok: true, text: "First half, second half." }; }
    // The sequence is split across two deltas, the way a stream may split it.
    if (text === "hostile") { onDelta(HOSTILE.slice(0, 16)); onDelta(HOSTILE.slice(16)); return { ok: true, text: HOSTILE }; }
    if (text === "two") { onDelta("One."); onBoundary(); onDelta("Two."); return { ok: true, text: "One.\n\nTwo." }; }
    if (text === "approve") {
      const input = { command: "git push origin main" };
      onToolUse("toolu_1", "Bash", input);
      const r = await requestApproval!("Bash", input, "toolu_1");
      const said = r.behavior === "allow" ? "Pushed." : "Not done.";
      onDelta(said);
      return { ok: true, text: said };
    }
    if (text === "slow") {
      onDelta("Working on it");
      await new Promise((res) => signal.addEventListener("abort", res, { once: true }));
      return { ok: false, text: "", code: "stopped" };
    }
    onDelta("re: "); onDelta(text);
    return { ok: true, text: `re: ${text}` };
  };
  const door = createDoor({
    stateDir: dir, principalLogin: PRINCIPAL, allowedHosts: hosts, allowedOrigins: [],
    identify: async () => PRINCIPAL, isLocal: () => false, run, commit: "testsha",
    approvals: { windowMs: 700 }, seenWaitMs: 50, stopGraceMs: 50, tickMs: 200, log: () => {},
  });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}`);
      const res = await door.handle(req, REMOTE);
      if (req.method === "POST" && url.pathname === "/ask" && cutNext) { const how = cutNext; cutNext = null; return cutStream(res, how); }
      return res;
    },
  });
  hosts.push(`127.0.0.1:${server.port}`);
  const base = `http://127.0.0.1:${server.port}`;
  const rows = () => readFileSync(join(dir, "thread.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as H.Row);
  /** Puts one exchange in the thread as another device would. */
  const seed = async (text: string, device: string) => {
    const token = door.thread.state.token;
    const res = await fetch(`${base}/ask`, { method: "POST", headers: { "content-type": "application/json", "x-hub-token": token }, body: JSON.stringify({ text, device }) });
    await res.text();
    await door.idle();
  };
  return { door, base, requests, ran, rows, seed, cut: (how: Cut) => { cutNext = how; }, close: () => { server.stop(true); door.close(); } };
}

const { HUB_URL: _ignored, ...ENV } = process.env;
async function cli(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn([process.execPath, CLI, ...args], { env: { ...ENV, HUB_POLL_MS: "100", ...env }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

let hub: ReturnType<typeof fakeHub>;
beforeAll(() => { hub = fakeHub(); });
afterAll(() => hub.close());
const env = () => ({ HUB_URL: hub.base });

describe("thread", () => {
  test("prints the last N turns with role, Eastern time and a plain device name", async () => {
    await hub.seed("first from the phone", "iphone-k3x9");
    await hub.seed("second from the browser", "browser-zz12");
    await hub.seed("third from the phone", "iphone-k3x9");
    const r = await cli(["thread", "--n", "2"], env());
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("first from the phone");
    expect(r.out).toContain("You · browser · ");
    expect(r.out).toContain("second from the browser");
    expect(r.out).toContain("You · iPhone · ");
    expect(r.out).toContain("Sentinel · hub · ");
    expect(r.out).toContain("re: third from the phone");
    expect(r.out).toMatch(/· \w{3}, \w{3} \d{1,2}, \d{1,2}:\d{2} [AP]M ET\n/);
    // Never the internal device id.
    expect(r.out).not.toContain("k3x9");
  });

  test("lastTurns counts a turn's rows together and a row outside any turn on its own", () => {
    const row = (id: number, turn: number, role: H.Row["role"]): H.Row => ({ id, turn, role, ts: "2026-12-08T01:00:00Z", device: "hub", text: String(id) });
    const rows = [row(1, 1, "user"), row(2, 1, "assistant"), row(3, 0, "system"), row(4, 4, "user"), row(5, 4, "system"), row(6, 4, "assistant")];
    expect(H.lastTurns(rows, 1).map((r) => r.id)).toEqual([4, 5, 6]);
    expect(H.lastTurns(rows, 2).map((r) => r.id)).toEqual([3, 4, 5, 6]);
    expect(H.lastTurns(rows, 9).map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("a bad --n is a usage error", async () => {
    expect((await cli(["thread", "--n", "0"], env())).code).toBe(2);
    expect((await cli(["thread", "--n", "x"], env())).code).toBe(2);
    expect((await cli(["thread", "--bogus"], env())).code).toBe(2);
  });
});

describe("ask", () => {
  test("a completed stream prints the reply and exits 0, sent as the Mac terminal with a fresh client id", async () => {
    const r = await cli(["ask", "hello", "there"], env());
    expect(r.code).toBe(0);
    expect(r.out).toBe("re: hello there\n");
    const user = hub.rows().filter((x) => x.role === "user" && x.text === "hello there");
    expect(user).toHaveLength(1);
    expect(user[0]!.device).toBe(H.DEVICE);
    expect(user[0]!.client_id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });

  test("a reply of two messages keeps the blank line the stored reply has", async () => {
    const r = await cli(["ask", "two"], env());
    expect(r.code).toBe(0);
    expect(r.out).toBe("One.\n\nTwo.\n");
  });

  test("a stream cut mid-reply is recovered whole from /thread", async () => {
    hub.cut("mid_reply");
    const before = hub.ran.filter((t) => t === "cut").length;
    const r = await cli(["ask", "cut"], env());
    expect(r.code).toBe(0);
    expect(r.out).toBe("First half, second half.\n");
    expect(r.err).toContain("dropped");
    expect(hub.ran.filter((t) => t === "cut").length).toBe(before + 1); // recovered, not asked again
  });

  test("a send dropped before the door confirmed it is resent under the same client id and stored once", async () => {
    hub.cut("before_accept");
    const r = await cli(["ask", "only once please"], env());
    expect(r.code).toBe(0);
    expect(r.out).toBe("re: only once please\n");
    expect(hub.rows().filter((x) => x.role === "user" && x.text === "only once please")).toHaveLength(1);
    expect(hub.ran.filter((t) => t === "only once please")).toHaveLength(1);
    expect(hub.requests.filter((x) => x === "POST /ask").length).toBeGreaterThanOrEqual(2);
  });

  test("the same client id sent twice is stored once and answered once; the second read recovers the reply", async () => {
    const door = new H.Door(hub.base, () => null);
    const sink = (): H.Out & { text: string } => { const o = { text: "", reply: (t: string) => { o.text += t; }, notice: () => {} }; return o; };
    const a = sink(), b = sink();
    const first = await H.converse(door, "twice by id", a, { clientId: "fixed-client-id-1" });
    const second = await H.converse(door, "twice by id", b, { clientId: "fixed-client-id-1" });
    expect(first).toMatchObject({ ok: true, recovered: false });
    expect(second).toMatchObject({ ok: true, recovered: true, replyId: first.replyId });
    expect(a.text).toBe("re: twice by id");
    expect(b.text).toBe("re: twice by id");
    expect(hub.rows().filter((x) => x.client_id === "fixed-client-id-1")).toHaveLength(1);
    expect(hub.ran.filter((t) => t === "twice by id")).toHaveLength(1);
  });
});

describe("untrusted text", () => {
  const forbidden = (s: string) => {
    expect(s).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/); // no ESC, no CR, no C1 introducer
    expect(s).not.toContain("ZXZpbA=="); // the OSC 52 clipboard payload
    expect(s).not.toContain("owned"); // the title
    expect(s).not.toContain("‮");
  };

  test("a streamed reply with OSC 52, cursor moves and a title set prints as plain text", async () => {
    const r = await cli(["ask", "hostile"], env());
    expect(r.code).toBe(0);
    forbidden(r.out);
    expect(r.out).toBe("Safe start. red done.\n");
  });

  test("the same reply read back from the thread is cleaned the same way", async () => {
    const r = await cli(["thread", "--n", "1"], env());
    expect(r.code).toBe(0);
    forbidden(r.out);
    expect(r.out).toContain("Safe start. red done.");
  });

  test("clean and CleanStream: no split of a sequence lets an escape or its payload through", () => {
    expect(H.clean("a\x1b]52;c;ZXZpbA==\x07b")).toBe("ab");
    expect(H.clean("a\x1b]52;c;ZXZpbA==\x1b\\b")).toBe("ab");
    expect(H.clean("a\x1b]52;c;ZXZpbA==")).toBe("a"); // left open: the payload is swallowed, not shown
    expect(H.clean("x\x1b[10;20Hy\x1b[?1049hz\x1bcq")).toBe("xyzq");
    expect(H.clean("\x9d0;t\x9cok\x9b2J")).toBe("ok");
    expect(H.clean("line\r\nnext\rover")).toBe("line\nnextover");
    expect(H.clean("tab\tkept\nnewline kept")).toBe("tab\tkept\nnewline kept");
    for (let i = 0; i <= HOSTILE.length; i++) {
      const s = new H.CleanStream();
      const printed = s.push(HOSTILE.slice(0, i)) + s.push(HOSTILE.slice(i)) + s.flush();
      forbidden(printed);
      expect(printed).toBe("Safe start. red done.");
    }
  });
});

describe("reaching the hub", () => {
  test("status prints the door's health line", async () => {
    const r = await cli(["status"], env());
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^hub ok · commit testsha · last message \w{3}, .+ ET · features: approval_input · idle\n$/);
  });

  test("a door that is down gives one line saying so and a non-zero exit", async () => {
    const gone = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const port = gone.port;
    gone.stop(true);
    for (const args of [["status"], ["thread"], ["ask", "hi"]]) {
      const r = await cli(args, { HUB_URL: `http://127.0.0.1:${port}` });
      expect(r.code).toBe(1);
      expect(r.out).toBe("");
      expect(r.err.trim().split("\n")).toHaveLength(1);
      expect(r.err).toStartWith(`door down: nothing answers at 127.0.0.1:${port}`);
    }
  });

  test("not on the tailnet: Tailscale stopped, or no tailscale command, each says so in one line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-cli-ts-"));
    const fake = join(dir, "tailscale");
    writeFileSync(fake, "#!/bin/sh\necho '{\"BackendState\":\"Stopped\",\"Peer\":{}}'\n");
    chmodSync(fake, 0o755);
    const stopped = await cli(["status"], { HUB_TAILSCALE_BIN: fake });
    expect(stopped.code).toBe(1);
    expect(stopped.err).toBe("not on the tailnet: Tailscale on this Mac is Stopped; start it and sign in\n");
    const missing = await cli(["status"], { HUB_TAILSCALE_BIN: join(dir, "no-such-tailscale") });
    expect(missing.code).toBe(1);
    expect(missing.err).toStartWith("not on the tailnet: the tailscale command is not available");
  });

  test("the address comes from the tailnet by device name when HUB_URL is not set", () => {
    const status = JSON.stringify({ BackendState: "Running", MagicDNSSuffix: "example.ts.net", Self: { UserID: 7 }, Peer: { a: { HostName: "phone", DNSName: "phone.example.ts.net.", UserID: 7, TailscaleIPs: ["100.64.0.5"], Online: true }, b: { HostName: "hub", DNSName: "hub.example.ts.net.", UserID: 7, TailscaleIPs: ["100.64.0.7", "fd7a:115c:a1e0::7"], Online: true } } });
    const t = H.parseTailnet(status, "hub");
    expect(t).toEqual({ state: "Running", running: true, hub: { ip: "100.64.0.7", online: true } });
    expect(H.findDoor({}, () => t)).toEqual({ base: "http://100.64.0.7:8787" });
    expect(H.findDoor({ HUB_PORT: "8788" }, () => t)).toEqual({ base: "http://100.64.0.7:8788" });
    expect(H.findDoor({ HUB_URL: "http://example.test:1/" }, () => t)).toEqual({ base: "http://example.test:1" });
    expect(H.findDoor({}, () => ({ ...t, hub: null }))).toEqual({ problem: "not on the tailnet: no single device of yours is named hub on this tailnet (or set HUB_URL)" });
  });

  test("an offline hub and a silent one are each named for what they are", () => {
    const offline = () => ({ state: "Running", running: true, hub: { ip: "100.64.0.7", online: false } });
    const online = () => ({ state: "Running", running: true, hub: { ip: "100.64.0.7", online: true } });
    expect(H.unreachableLine("timeout", "http://100.64.0.7:8787", offline)).toBe("hub unreachable: the hub is offline on the tailnet");
    expect(H.unreachableLine("refused", "http://100.64.0.7:8787", online)).toBe("door down: the hub is on the tailnet but nothing answers at 100.64.0.7:8787");
    expect(H.unreachableLine("timeout", "http://100.64.0.7:8787", online)).toBe("hub unreachable: no answer from 100.64.0.7:8787 within 10 seconds");
    expect(H.refusalLine(403, "not_principal", "", "http://100.64.0.7:8787")).toStartWith("refused: the hub answers only the principal's tailnet login");
    expect(H.refusalLine(503, "identity_unavailable", "", "http://100.64.0.7:8787")).toStartWith("door busy:");
  });
});

describe("cards", () => {
  test("an approval the door raises is shown as a notice to settle it in the app, and the terminal never settles it", async () => {
    const before = hub.requests.length;
    const r = await cli(["ask", "approve"], env());
    expect(r.code).toBe(0);
    expect(r.err).toContain("Sentinel is asking for approval. Approve or deny it in the app; the terminal never approves anything.");
    expect(r.out).toBe("Not done.\n");
    const made = hub.requests.slice(before);
    expect(made.filter((x) => /\/approve|\/feed\/settle|\/passkey/.test(x))).toEqual([]);
    // The card closed by itself, as not answered, and it was the hub that closed it.
    expect(hub.rows().some((x) => x.status === "expired" && x.device === "hub")).toBe(true);
  });

  test("open approval and question cards in the feed are named in one notice", () => {
    const feed = { items: [{ kind: "approval" }, { kind: "question" }, { kind: "reply" }, { kind: "approval" }] };
    const c = H.waitingCards(feed);
    expect(c).toEqual({ approvals: 2, questions: 1 });
    expect(H.cardsNotice(c)).toBe("2 approvals and 1 question waiting in the app. Settle them there; the terminal never approves anything.");
    expect(H.cardsNotice({ approvals: 0, questions: 0 })).toBeNull();
  });
});

describe("talking", () => {
  test("the conversation prints recent turns, sends each line, and leaves on /quit", async () => {
    const p = Bun.spawn([process.execPath, CLI], { env: { ...ENV, ...env() }, stdout: "pipe", stderr: "pipe", stdin: "pipe" });
    p.stdin.write("good morning\n/quit\n");
    p.stdin.end();
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(code).toBe(0);
    expect(out).toContain("Sentinel · hub · "); // history first
    expect(out).toContain("re: good morning");
    expect(hub.rows().filter((x) => x.text === "good morning")).toHaveLength(1);
  });

  test("Ctrl-C during a reply stops the run on the hub and returns to the prompt; Ctrl-D leaves", async () => {
    const p = Bun.spawn([process.execPath, CLI], { env: { ...ENV, ...env() }, stdout: "pipe", stderr: "pipe", stdin: "pipe" });
    let out = "", err = "";
    const pump = async (s: ReadableStream<Uint8Array>, add: (t: string) => void) => { const d = new TextDecoder(); for await (const c of s) add(d.decode(c, { stream: true })); };
    const reading = Promise.all([pump(p.stdout, (t) => { out += t; }), pump(p.stderr, (t) => { err += t; })]);
    const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(50); expect(ok()).toBe(true); };
    p.stdin.write("slow\n"); p.stdin.flush();
    await until(() => out.includes("Working on it"));
    p.kill("SIGINT");
    await until(() => err.includes("[Stopped.]"));
    p.stdin.write("after the stop\n"); p.stdin.flush();
    await until(() => out.includes("re: after the stop"));
    p.stdin.end();
    expect(await p.exited).toBe(0);
    await reading;
    expect(hub.requests).toContain("POST /stop");
    expect(hub.rows().some((x) => x.status === "stopped" && x.device === H.DEVICE)).toBe(true);
  }, 15_000);
});

describe("the hub is found by what the tailnet assigns, never by a name a device gives itself", () => {
  const real = { HostName: "hub", DNSName: "hub.example.ts.net.", UserID: 7, TailscaleIPs: ["100.64.0.7"], Online: true };
  const net = (peers: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    H.parseTailnet(JSON.stringify({ BackendState: "Running", MagicDNSSuffix: "example.ts.net", Self: { UserID: 7 }, Peer: peers, ...extra }), "hub").hub;

  test("the real hub is found", () => { expect(net({ a: real })).toEqual({ ip: "100.64.0.7", online: true }); });
  test("a device that only calls itself hub is not the hub", () => {
    expect(net({ a: { HostName: "hub", DNSName: "hub-1.example.ts.net.", UserID: 7, TailscaleIPs: ["100.64.0.9"], Online: true } })).toBeNull();
    expect(net({ a: { HostName: "HUB", UserID: 7, TailscaleIPs: ["100.64.0.9"], Online: true } })).toBeNull();
  });
  test("a hub-named device of another user, or shared in from another tailnet, is not the hub", () => {
    expect(net({ a: { ...real, UserID: 8 } })).toBeNull();
    expect(net({ a: { ...real, ShareeNode: true } })).toBeNull();
    expect(net({ a: { ...real, DNSName: "hub.other.ts.net." } })).toBeNull();
  });
  test("an impostor listed beside the real hub does not win, and two full matches mean none", () => {
    expect(net({ a: { HostName: "hub", DNSName: "hub-1.example.ts.net.", UserID: 7, TailscaleIPs: ["100.64.0.9"], Online: true }, b: real })).toEqual({ ip: "100.64.0.7", online: true });
    expect(net({ a: real, b: { ...real, TailscaleIPs: ["100.64.0.8"] } })).toBeNull();
  });
  test("an address outside the tailnet range is refused", () => {
    expect(net({ a: { ...real, TailscaleIPs: ["192.168.1.10"] } })).toBeNull();
    expect(net({ a: { ...real, TailscaleIPs: ["100.128.0.1"] } })).toBeNull();
    expect(net({ a: { ...real, TailscaleIPs: ["fd7a:115c:a1e0::7"] } })).toBeNull();
  });
  test("without this tailnet's suffix or this Mac's user there is no hub", () => {
    expect(H.parseTailnet(JSON.stringify({ BackendState: "Running", Self: { UserID: 7 }, Peer: { a: real } }), "hub").hub).toBeNull();
    expect(H.parseTailnet(JSON.stringify({ BackendState: "Running", MagicDNSSuffix: "example.ts.net", Peer: { a: real } }), "hub").hub).toBeNull();
    expect(H.parseTailnet(JSON.stringify({ BackendState: "Running", MagicDNSSuffix: "example.ts.net", Self: { UserID: 7 }, Peer: { a: real } }), "hub.evil").hub).toBeNull();
  });
});
