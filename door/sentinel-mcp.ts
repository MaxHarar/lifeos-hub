#!/usr/bin/env bun
/**
 * sentinel-mcp.ts: the two tools a run may use to shape Max's app (native PLAN A10 and A11).
 *
 * Claude Code starts this as the `sentinel` tool server for one run, only while the door has HUB_SENTINEL_UI
 * on. Like approve-mcp.ts it holds no judgment of its own: it forwards each call to the door over a private
 * socket with the run's secret, and hands the door's words back. The door checks every field, counts the
 * caps, and stamps what the card says about where it came from. If the door cannot be reached, the call
 * fails and nothing was done.
 *
 * Env: HUB_SENTINEL_SOCK (the door's socket), HUB_RUN_SECRET (this run's secret).
 * Protocol with Claude Code: MCP over stdio, one JSON-RPC message per line. A refused call is a tool result
 * with isError true, so the model reads why and can correct itself (MCP 2025-06-18, Tools, Error Handling).
 */
import { connect } from "node:net";

const SOCK = process.env.HUB_SENTINEL_SOCK ?? "", SECRET = process.env.HUB_RUN_SECRET ?? "";
/** The door answers at once; a door that has not answered by now is treated as unreachable. */
const ANSWER_MS = 15_000;
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");

export const TOOLS = [
  {
    name: "focus",
    description:
      "Name the one task Max's app should offer to open with your reply: an open card in his feed, or a row of the conversation, by id. " +
      "At most once per turn. The app opens it only while he is looking at the conversation he started this turn from; otherwise it shows an Open chip. " +
      "Use it when your reply is about that card or row; otherwise do not call it.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["card", "row"], description: "card for an open feed card, row for a row of the conversation." },
        id: { type: "integer", minimum: 1, description: "The card's or the row's id." },
      },
      required: ["target", "id"],
      additionalProperties: false,
    },
  },
  {
    name: "raise_question",
    description:
      "Put a decision to Max as a \"Your call\" card in his feed: pick one of two plans, confirm a fact, choose a time. " +
      "It is never an approval. Choosing an option runs nothing; his answer arrives as a new message in the conversation, and any gated action after it still needs its own approval. " +
      "Labels may not read as approve, allow, authorize or confirm, in any spelling. At most 3 cards a turn and 10 an hour; past that a card is held back and he is not shown it.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 280, description: "The question, in plain words." },
        options: {
          type: "array", minItems: 2, maxItems: 4,
          items: {
            type: "object",
            properties: {
              value: { type: "string", pattern: "^[a-z0-9_]{1,24}$", description: "What you receive when he chooses this option." },
              label: { type: "string", minLength: 1, maxLength: 40, description: "What he reads on the chip. One line." },
            },
            required: ["value", "label"],
            additionalProperties: false,
          },
        },
        words: { type: "boolean", description: "Whether he may answer in his own words instead of choosing." },
        expires: { type: "string", format: "date-time", description: "When the question stops being useful, with its zone; at most 7 days out." },
      },
      required: ["prompt", "options", "words", "expires"],
      additionalProperties: false,
    },
  },
] as const;

interface DoorReply { ok: boolean; text: string }
const failed = (text: string): DoorReply => ({ ok: false, text });

/** One call to the door. Resolves with the door's reply, or a refusal that says the door was not reached. */
function forward(tool: string, input: unknown): Promise<DoorReply> {
  return new Promise((resolve) => {
    if (!SOCK || !SECRET) { resolve(failed("The door's channel is not configured, so nothing was done.")); return; }
    const parts: Buffer[] = [];
    let done = false;
    const finish = (r: DoorReply) => { if (!done) { done = true; clearTimeout(timer); sock.destroy(); resolve(r); } };
    const sock = connect(SOCK);
    const timer = setTimeout(() => finish(failed("The door did not answer in time, so nothing was done.")), ANSWER_MS);
    sock.on("connect", () => sock.write(JSON.stringify({ secret: SECRET, tool, input }) + "\n"));
    // Decoded once it is whole, so a character split across two reads is never mangled.
    sock.on("data", (c: Buffer) => { parts.push(c); });
    sock.on("error", () => finish(failed("The door could not be reached, so nothing was done.")));
    sock.on("close", () => {
      try {
        const r = JSON.parse(Buffer.concat(parts).toString("utf8").trim()) as { ok?: unknown; text?: unknown };
        finish(typeof r.ok === "boolean" && typeof r.text === "string" ? { ok: r.ok, text: r.text } : failed("The door gave no clear answer, so nothing was done."));
      } catch { finish(failed("The door gave no clear answer, so nothing was done.")); }
    });
  });
}

type Message = { id?: unknown; method?: string; params?: { protocolVersion?: string; name?: unknown; arguments?: unknown } };

/** One JSON-RPC message from Claude Code. Notifications (no id) get no answer. */
export async function handle(m: Message, reply: (o: unknown) => void): Promise<void> {
  if (m.method === "initialize") reply({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "hub-sentinel", version: "1" } } });
  else if (m.method === "tools/list") reply({ jsonrpc: "2.0", id: m.id, result: { tools: TOOLS } });
  else if (m.method === "tools/call") {
    const name = typeof m.params?.name === "string" ? m.params.name : "";
    if (!TOOLS.some((t) => t.name === name)) { reply({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: `Unknown tool: ${name}` } }); return; }
    const r = await forward(name, m.params?.arguments ?? {});
    reply({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: r.text }], isError: !r.ok } });
  } else if (m.method === "ping") reply({ jsonrpc: "2.0", id: m.id, result: {} });
  else if (m.id !== undefined) reply({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
}

if (import.meta.main) {
  let buf = "";
  // A streaming decoder holds back the first bytes of a character split across two reads, so a prompt is never mangled.
  const utf8 = new TextDecoder("utf-8");
  process.stdin.on("data", (chunk: Buffer) => {
    buf += utf8.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let m: Message;
      try { m = JSON.parse(line); } catch { continue; }
      void handle(m, send);
    }
  });
}
