import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export interface Rpc { method: string; params: Record<string, any>; headers: IncomingHttpHeaders }
export type Reply = { result: unknown } | { error: { code: number; message: string } } | { status: number };

export async function fakeServer(t: TestContext, answer: (rpc: Rpc) => Reply, sse = false) {
  const calls: Rpc[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => { text += c; });
    req.on("end", () => {
      const message = JSON.parse(text);
      const rpc: Rpc = { method: message.method, params: message.params, headers: req.headers };
      calls.push(rpc);
      const reply = answer(rpc);
      if ("status" in reply) { res.writeHead(reply.status).end(); return; }
      const body = JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply });
      res.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/json" });
      res.end(sse ? `event: message\ndata: ${body}\n\n` : body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, calls };
}

/** An event feed with cursors, like a real server's. */
export function feed(nextPollMs = 5) {
  const events: { eventId: string; name: string; timestamp: string; data: unknown }[] = [];
  return {
    add(eventId: string, data: unknown = {}) { events.push({ eventId, name: "thing.changed", timestamp: new Date().toISOString(), data }); },
    answer(rpc: Rpc): Reply {
      if (rpc.method !== "events/poll") return { error: { code: -32601, message: "no such method" } };
      const from = rpc.params.cursor === null ? events.length : Number(rpc.params.cursor);
      return { result: { resultType: "complete", events: events.slice(from), cursor: String(events.length), truncated: false, hasMore: false, nextPollMs } };
    },
  };
}

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-event-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function script(dir: string, name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!${process.execPath}\n${source}`);
  chmodSync(file, 0o755);
  return file;
}

export async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
