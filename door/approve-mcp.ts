#!/usr/bin/env bun
/**
 * approve-mcp.ts: the approval tool Claude Code calls when a tool call needs permission.
 *
 * Claude Code starts this as a tool server for one run (`--permission-prompt-tool mcp__hub__approve`). It
 * holds no judgment of its own: it forwards the exact tool call to the door over a private socket, waits
 * for the door's answer, and hands that answer back. If the door cannot be reached or says anything
 * unexpected, the answer is deny.
 *
 * Env: HUB_APPROVE_SOCK (the door's socket), HUB_RUN_SECRET (this run's secret).
 * Protocol with Claude Code: MCP over stdio, one JSON-RPC message per line.
 */
import { connect } from "node:net";

const SOCK = process.env.HUB_APPROVE_SOCK ?? "", SECRET = process.env.HUB_RUN_SECRET ?? "";
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const deny = (message: string) => ({ behavior: "deny", message });

/** tool_use_id lets the door check that the call really appeared in the run's own output (ISA ISC-86). */
function ask(tool_name: unknown, input: unknown, tool_use_id: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    if (!SOCK || !SECRET) { resolve(deny("The approval channel is not configured, so this was not allowed.")); return; }
    let buf = "", done = false;
    const finish = (r: unknown) => { if (!done) { done = true; resolve(r); } };
    const sock = connect(SOCK);
    sock.on("connect", () => sock.write(JSON.stringify({ secret: SECRET, tool_name, input, tool_use_id }) + "\n"));
    sock.on("data", (c: Buffer) => { buf += c.toString("utf8"); });
    sock.on("error", () => finish(deny("The approval channel could not be reached, so this was not allowed.")));
    sock.on("close", () => {
      try {
        const r = JSON.parse(buf.trim()) as { behavior?: string };
        finish(r.behavior === "allow" || r.behavior === "deny" ? r : deny("The approval channel gave no clear answer, so this was not allowed."));
      } catch { finish(deny("The approval channel gave no clear answer, so this was not allowed.")); }
    });
  });
}

let buf = "";
process.stdin.on("data", (chunk: Buffer) => {
  buf += chunk.toString("utf8");
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let m: { id?: unknown; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: { tool_name?: unknown; input?: unknown; tool_use_id?: unknown } } };
    try { m = JSON.parse(line); } catch { continue; }
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "hub-approve", version: "1" } } });
    else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "approve", description: "Ask Max to approve one tool call. Returns allow or deny.", inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } }, required: ["tool_name", "input"] } }] } });
    else if (m.method === "tools/call") {
      const id = m.id, args = m.params?.arguments ?? {};
      void ask(args.tool_name, args.input, args.tool_use_id).then((reply) => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(reply) }] } }));
    } else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
});
