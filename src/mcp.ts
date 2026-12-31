import type { EventOccurrence } from "./types.ts";

export const PROTOCOL_VERSION = "2026-07-28";
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const CLIENT_INFO = { name: "mcp-event-proxy", version: "0.0.1" };
const REQUEST_TIMEOUT_MS = 60_000;

/** Refusals that polling again will not fix. */
const FINAL_CODES = new Set([-32601, -32602, -32023, -32024, -32026]);

export class McpError extends Error {
  readonly code: number;
  /** Stop the subscription instead of trying again. */
  readonly final: boolean;
  readonly unauthorized: boolean;
  constructor(message: string, opts: { code?: number; final?: boolean; unauthorized?: boolean } = {}) {
    super(message);
    this.code = opts.code ?? 0;
    this.final = opts.final ?? false;
    this.unauthorized = opts.unauthorized ?? false;
  }
}

export interface EventType {
  name: string;
  description?: string;
  delivery?: string[];
  inputSchema?: unknown;
}

export interface PollResult {
  events: EventOccurrence[];
  cursor: string | null;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

export interface McpServer {
  url: string;
  /** Called for every request, so a rotated token is picked up. `rejected` is one the server just refused. */
  token(rejected?: string, signal?: AbortSignal): Promise<string | undefined>;
}

export class McpClient {
  private nextId = 1;
  private readonly server: McpServer;
  constructor(server: McpServer) { this.server = server; }

  async supportsEvents(signal?: AbortSignal): Promise<boolean> {
    const result = await this.call("server/discover", {}, undefined, signal);
    const caps = result.capabilities as { extensions?: Record<string, unknown> } | undefined;
    return caps?.extensions?.[EVENTS_EXTENSION] !== undefined;
  }

  async listEvents(signal?: AbortSignal): Promise<EventType[]> {
    const all: EventType[] = [];
    let cursor: unknown;
    for (let page = 0; page < 50; page++) {
      const result = await this.call("events/list", cursor ? { cursor } : {}, undefined, signal);
      if (Array.isArray(result.events)) for (const e of result.events as EventType[]) all.push(e);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return all;
  }

  async poll(params: {
    name: string; arguments: Record<string, unknown>; cursor: string | null; maxAgeMs?: number;
  }, signal?: AbortSignal): Promise<PollResult> {
    const r = await this.call("events/poll", { ...params }, params.name, signal);
    if (!Array.isArray(r.events)) throw new McpError("events/poll answered without an events list");
    const events = r.events as EventOccurrence[];
    if (events.some((e) => typeof e?.eventId !== "string" || !e.eventId)) {
      throw new McpError("events/poll returned an event without an eventId");
    }
    // Reading a missing cursor as null would start again from now and lose events.
    if (typeof r.cursor !== "string" && r.cursor !== null) throw new McpError("events/poll answered without a cursor");
    return {
      events,
      cursor: r.cursor,
      truncated: r.truncated === true,
      hasMore: r.hasMore === true,
      nextPollMs: typeof r.nextPollMs === "number" && r.nextPollMs > 0 ? r.nextPollMs : 30_000,
    };
  }

  private async call(
    method: string, params: Record<string, unknown>, name?: string, signal?: AbortSignal, renewed?: string,
  ): Promise<Record<string, unknown>> {
    const token = renewed ?? await this.server.token(undefined, signal);
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const id = this.nextId++;
    const response = await send(this.server.url, {
      id, method, params, name, token, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 401) {
      // Status is enough: the body could be a stream that never ends.
      void response.body?.cancel().catch(() => {});
      if (token && renewed === undefined) {
        const other = await this.server.token(token, signal);
        if (other && other !== token) return this.call(method, params, name, signal, other);
      }
      throw new McpError("the server refused the token (401)", { unauthorized: true });
    }
    const text = await response.text();
    const message = parseBody(text, response.headers.get("content-type") ?? "", id);
    if (message?.error) {
      const code = Number(message.error.code) || 0;
      throw new McpError(`${method}: ${message.error.message ?? "error"} (${code})`, {
        // An error that does not say which request it is about must not end the subscription.
        code, final: message.id === id && FINAL_CODES.has(code),
      });
    }
    if (!response.ok || !message?.result) throw new McpError(`${method}: unexpected answer (HTTP ${response.status})`);
    return message.result;
  }
}

/** One request as the protocol wants it. */
export function send(url: string, r: {
  id: number; method: string; params?: Record<string, unknown>; name?: string; token?: string; signal: AbortSignal;
}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    // A redirect could carry the token to another host.
    redirect: "error",
    signal: r.signal,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": r.method,
      ...(r.name ? { "mcp-name": r.name } : {}),
      ...(r.token ? { authorization: `Bearer ${r.token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: r.id, method: r.method,
      params: {
        ...r.params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
          "io.modelcontextprotocol/clientCapabilities": { extensions: { [EVENTS_EXTENSION]: {} } },
        },
      },
    }),
  });
}

interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

/** The answer to our own request. A stream may carry other messages first. */
function parseBody(text: string, type: string, id: number): RpcMessage | undefined {
  const stream = type.includes("text/event-stream");
  const bodies = stream
    ? text.split(/\r?\n\r?\n/).map((block) =>
        block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n"))
    : [text];
  for (const body of bodies) {
    if (!body) continue;
    try {
      const message = JSON.parse(body) as RpcMessage;
      const ours = message?.id === id || (!stream && message?.id == null && message?.error);
      if (message?.jsonrpc === "2.0" && ours && (message.result || message.error)) return message;
    } catch { /* not JSON: handled by the caller */ }
  }
  return undefined;
}
