/**
 * native-hash-parity.test.ts: the door's own canonical(), actionHash(), visible() and describe(), run over a fixed
 * corpus and a seeded random one, written as a fixture the native app's Swift tests must reproduce byte for byte
 * (native PLAN § 2.6, § 15). The Swift side (SentinelKitTests/ParityTests.swift) re-derives the canonical text from
 * the raw JSON, the hash from the canonical text, the visible form of each text, and the coverage of each card the
 * door describes, so the two implementations cannot drift without a test failing.
 *
 * The corpus is deterministic (seed below), so rerunning rewrites the same bytes.
 */
import { describe as group, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { actionHash, canonical, describe as describeAction, visible } from "../door/approvals";

const FIXTURES = join(import.meta.dir, "..", "native", "SentinelKit", "Tests", "SentinelKitTests", "Fixtures");
const SEED = 20261206;

/** mulberry32: a small seeded generator, so the corpus is the same on every run. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = generator(SEED);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

const KEYS = [
  "a", "b", "A", "Z", "z", "_", "-", "é", "e", "😀", "𐀀", "\uffff", "", "key with space", "line\nbreak", "quote\"", "back\\slash",
  "tab\t", "\u2028", "\u202e", "command", "description", "file_path", "content", "old_string", "new_string", "replace_all",
  "url", "prompt", "query", "timeout", "run_in_background", "x".repeat(70),
] as const;
const NUMBERS = [
  0, -0, 1, -1, 7, 100, 0.1, 0.2, 0.30000000000000004, 1 / 3, 2 / 3, 4.35, 0.5, 12345.678, 1e16, 1e21, 1e-7, 1.5e-7, 0.000001,
  123456789012345680000, 2 ** 53, 2 ** 53 + 2, -(2 ** 31), 5e-324, 1.7976931348623157e308, 1e300, -1e-300, 9007199254740993,
] as const;
const STRINGS = [
  "", "ls", "touch /tmp/x", "rm -rf ~/Library", "a\"b", "back\\slash", "line1\nline2", "tab\tsep", "\u0000\u0001\u001f", "\u007f\u0080\u009f",
  "\u2028\u2029", "\u202e\u2066\u2069", "\u200b\u200d\u2060", "\ufeff", "\u00ad؜", "👍🏽", "👨\u200d👩\u200d👧", "𝔘𝔫𝔦", "é", "\u{e0041}\u{e0042}",
  "</script><script>alert(1)</script>", "javascript:alert(1)", "", "\ufe0f", "a".repeat(300), "\n\n\n\nfive blank\n\n\n",
] as const;

function randomNumber(): number {
  const r = rand();
  if (r < 0.35) return pick(NUMBERS);
  if (r < 0.65) return Math.floor((rand() - 0.5) * 2 ** Math.floor(rand() * 54));
  return (rand() - 0.5) * 10 ** Math.floor(rand() * 44 - 22);
}

function randomString(): string {
  if (rand() < 0.5) return pick(STRINGS);
  const n = Math.floor(rand() * 24);
  let s = "";
  for (let i = 0; i < n; i++) {
    const r = rand();
    let cp: number;
    if (r < 0.55) cp = 0x20 + Math.floor(rand() * 0x5f);
    else if (r < 0.65) cp = Math.floor(rand() * 0x20);
    else if (r < 0.8) cp = 0xa0 + Math.floor(rand() * 0x2000);
    else if (r < 0.9) cp = pick([0x2028, 0x2029, 0x202e, 0x2066, 0x200b, 0xfeff, 0xfe0f, 0x0a, 0x09, 0x7f]);
    else cp = 0x10000 + Math.floor(rand() * 0x2000);
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0x41;
    s += String.fromCodePoint(cp);
  }
  return s;
}

function randomValue(depth: number): unknown {
  const r = rand();
  if (depth < 4 && r < 0.18) return randomObject(depth + 1, 4);
  if (depth < 4 && r < 0.3) return Array.from({ length: Math.floor(rand() * 4) }, () => randomValue(depth + 1));
  if (r < 0.6) return randomString();
  if (r < 0.85) return randomNumber();
  if (r < 0.95) return rand() < 0.5;
  return null;
}

function randomObject(depth: number, max: number): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  const n = Math.floor(rand() * (max + 1));
  for (let i = 0; i < n; i++) o[rand() < 0.7 ? pick(KEYS) : randomString()] = randomValue(depth);
  return o;
}

/** A tool call the way the model sends one: the tool's own keys most of the time, extra or mistyped keys sometimes. */
function randomCall(): [string, Record<string, unknown>] {
  const tool = pick(["Bash", "Write", "Edit", "WebFetch", "WebSearch", "Read", "mcp__srv__do_thing", "Task"] as const);
  const own: Record<string, () => unknown> = {
    Bash: () => ({ command: randomString(), ...(rand() < 0.4 ? { description: randomString() } : {}) }),
    Write: () => ({ file_path: randomString(), content: randomString() }),
    Edit: () => ({ file_path: randomString(), old_string: randomString(), new_string: randomString(), ...(rand() < 0.5 ? { replace_all: rand() < 0.5 } : {}) }),
    WebFetch: () => ({ url: randomString(), prompt: randomString() }),
    WebSearch: () => ({ query: randomString() }),
  };
  const base = (own[tool]?.() ?? {}) as Record<string, unknown>;
  if (rand() < 0.35) Object.assign(base, randomObject(1, 3));
  if (rand() < 0.1 && Object.keys(base).length) base[Object.keys(base)[0]!] = randomValue(1);
  return [tool, base];
}

const FIXED: [string, unknown][] = [
  ["Bash", { command: "touch /tmp/dev-approved" }],
  ["Bash", { command: "ls -la", description: "List the folder" }],
  ["Bash", { command: "echo hi", timeout: 120000, run_in_background: true }],
  ["Bash", { command: 5 }],
  ["Bash", { description: "Only words, no command" }],
  ["Write", { file_path: "/tmp/a.txt", content: "line1\nline2\ttab" }],
  ["Edit", { file_path: "/tmp/a", old_string: "a", new_string: "b", replace_all: true }],
  ["Edit", { file_path: "/tmp/a", old_string: "a", new_string: "b", replace_all: "true" }],
  ["WebFetch", { url: "https://example.com/?q=1&b=2", prompt: "Summarize" }],
  ["WebSearch", { query: "weather" }],
  ["mcp__x__y", { nested: { b: 1, a: [1, 2, { z: null, y: false }] }, s: "t", e: {}, l: [] }],
  ["Read", { file_path: "/etc/hosts", limit: 10 }],
  ["Bash", { command: "ls", "key with space": 1, "line\nbreak": "x", "quote\"": true }],
  ["mcp__x__y", Object.fromEntries(NUMBERS.map((n, i) => [`n${String(i).padStart(2, "0")}`, n]))],
  ["mcp__x__y", Object.fromEntries(STRINGS.map((s, i) => [`s${String(i).padStart(2, "0")}`, s]))],
  ["mcp__x__y", { b: 1, a: 2, A: 3, "é": 4, e: 5, "😀": 6, "\uffff": 7, "𐀀": 8, "": 9, "\u2028": 10 }],
  ["Task", [1, "two", { three: 3 }]],
  ["Task", "a bare string"],
  ["Task", null],
  ["Task", 1e21],
];

interface Case { tool: string; raw: string; canonical: string; hash: string; detail: string | null }

const cases: Case[] = [];
for (const [tool, input] of [...FIXED, ...Array.from({ length: 400 }, randomCall)]) {
  const d = describeAction(tool, input);
  cases.push({ tool, raw: JSON.stringify(input), canonical: canonical(input), hash: actionHash(tool, input), detail: d.ok ? d.detail : null });
}
const texts = [...STRINGS, ...Array.from({ length: 200 }, randomString), "a\n\n\n\nb", "a\n \t\n\n\nb\n\n", "\n\n\n", "x\n\n\ny"];
const visibles = texts.map((text) => ({ text, visible: visible(text) }));

group("native hash parity fixture (native PLAN § 2.6)", () => {
  test("canonical text is a fixed point and parses back to the same value", () => {
    for (const c of cases) {
      expect(canonical(JSON.parse(c.canonical))).toBe(c.canonical);
      expect(canonical(JSON.parse(c.raw))).toBe(c.canonical);
    }
  });

  test("every hash is 64 lowercase hex digits of the tool and canonical text", () => {
    for (const c of cases) expect(c.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("most cards fit the detail limit, and every fitted detail is free of hidden characters", () => {
    const fitted = cases.filter((c) => c.detail !== null);
    expect(fitted.length).toBeGreaterThan(cases.length * 0.9);
    for (const c of fitted) expect(visible(c.detail!)).toBe(c.detail!);
  });

  test("writes the fixture the Swift tests read", () => {
    mkdirSync(FIXTURES, { recursive: true });
    const body = JSON.stringify({ generated_by: "HUB/test/native-hash-parity.test.ts", seed: SEED, cases, visible: visibles });
    writeFileSync(join(FIXTURES, "hash-parity.json"), body);
    expect(body.length).toBeGreaterThan(10_000);
  });
});
