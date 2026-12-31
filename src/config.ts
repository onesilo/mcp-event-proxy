import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Route } from "./types.ts";

export interface ServerConfig {
  url: string;
  /** Name of the environment variable that holds the bearer token. */
  tokenEnv?: string;
  /** Program that prints the bearer token, e.g. a password manager's CLI. */
  tokenCommand?: string[];
  /** Sign in with `mcp-event-proxy login <server>`. */
  auth?: "oauth";
  /** Other origins that may take part in signing in. Only the server's own origin may without this. */
  authOrigins?: string[];
  /** Environment variables that `tokenCommand` reads its own credentials from. The agent does not get them. */
  tokenCommandEnv?: string[];
  /** Not a setting: where the background service runs `tokenCommand`, the folder it was installed from. */
  tokenCommandCwd?: string;
}

export interface SubscriptionConfig {
  id: string;
  server: string;
  event: string;
  arguments: Record<string, unknown>;
  target: string;
  /** After a long time offline, skip events older than this. */
  maxAgeMinutes?: number;
}

interface CommonTarget {
  /** Most runs in any hour. Stops two agents from waking each other forever. */
  maxRunsPerHour: number;
  /** Wait this long after an event, so a burst becomes one run. */
  batchSeconds: number;
  maxBatch: number;
  timeoutMinutes: number;
  maxAttempts: number;
}
export interface ClaudeTargetConfig extends CommonTarget {
  type: "claude";
  prompt: string;
  cwd: string;
  command: string;
  permissionMode: string;
  /** The only tools it can use. */
  allowedTools: string[];
  disallowedTools: string[];
  model?: string;
  mcpConfig?: string;
  maxBudgetUsd?: number;
  /** Also load Claude Code's settings files, which can allow more tools and run hooks. */
  inheritSettings: boolean;
  /** Continue one conversation across events. */
  keepSession: boolean;
}
export interface CommandTargetConfig extends CommonTarget {
  type: "command";
  command: string[];
  cwd: string;
}
export interface WebhookTargetConfig extends CommonTarget {
  type: "webhook";
  url: string;
  /** Environment variable with a Standard Webhooks secret (`whsec_...`). */
  secretEnv?: string;
}
export type TargetConfig = ClaudeTargetConfig | CommandTargetConfig | WebhookTargetConfig;

export interface Config {
  stateDir: string;
  servers: Record<string, ServerConfig>;
  targets: Record<string, TargetConfig>;
  subscriptions: SubscriptionConfig[];
}

/** The environment for the programs we start, without the credentials we use ourselves. */
export function targetEnv(config: Config, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const s of Object.values(config.servers)) {
    for (const name of [s.tokenEnv, ...(s.tokenCommandEnv ?? [])]) if (name) delete clean[name];
  }
  for (const t of Object.values(config.targets)) if (t.type === "webhook" && t.secretEnv) delete clean[t.secretEnv];
  return clean;
}

// Digests, because a URL, a command or an inline MCP config can hold a secret.
const identity = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/**
 * Where each subscription's events come from and go to, including whose sign-in
 * is used: another account is another source or destination. Prompts, models
 * and limits can change freely. `signIn` names the current OAuth sign-in of a
 * server. An agent we start gets all of them, so it belongs to all of them.
 * Without OAuth nothing is added, so those identities stay what they were.
 */
export function routes(config: Config, signIn: (server: string) => string | undefined = () => undefined): Map<string, Route> {
  const oauth = Object.keys(config.servers).filter((name) => config.servers[name]!.auth === "oauth")
    .sort().map((name) => [name, signIn(name) ?? null]);
  const signIns = oauth.length ? [oauth] : [];
  return new Map(config.subscriptions.map((s) => {
    const t = config.targets[s.target]!;
    const from = config.servers[s.server]!;
    const destination = t.type === "webhook" ? [t.type, t.url, t.secretEnv ?? null]
      : t.type === "command" ? [t.type, t.cwd, t.command, ...signIns]
        : [t.type, t.cwd, t.command, t.mcpConfig ?? null, ...signIns];
    return [s.id, {
      target: s.target,
      source: identity([from.url, from.tokenEnv ?? null, from.tokenCommand ?? null, from.tokenCommandEnv ?? null, s.event, s.arguments,
        ...(from.auth ? [from.auth, signIn(s.server) ?? null] : [])]),
      destination: identity(destination),
    }];
  }));
}

export class ConfigError extends Error {}

export function defaultConfigPath(): string {
  return process.env.MCP_EVENT_PROXY_CONFIG
    ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "mcp-event-proxy", "config.json");
}

export function loadConfig(file: string): Config {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); }
  catch (err) { throw new ConfigError(`cannot read ${file}: ${(err as Error).message}`); }
  return parseConfig(raw);
}

type Obj = Record<string, unknown>;

export function parseConfig(raw: unknown): Config {
  const root = obj(raw, "config");
  known(root, ["$schema", "stateDir", "servers", "targets", "subscriptions"], "config");

  const servers: Config["servers"] = {};
  distinctNames(Object.keys(obj(root.servers, "servers")), "servers");
  for (const [name, value] of Object.entries(obj(root.servers, "servers"))) {
    const at = `servers.${name}`;
    plainName(name, at);
    const s = obj(value, at);
    known(s, ["url", "auth", "authOrigins", "tokenEnv", "tokenCommand", "tokenCommandEnv"], at);
    const url = httpUrl(s.url, `${at}.url`);
    if ([s.auth, s.tokenEnv, s.tokenCommand].filter((v) => v !== undefined).length > 1) fail(`${at}: use one of auth, tokenEnv and tokenCommand`);
    if (s.auth !== undefined && s.auth !== "oauth") fail(`${at}.auth must be "oauth"`);
    if (s.authOrigins !== undefined && s.auth === undefined) fail(`${at}.authOrigins needs "auth": "oauth"`);
    if (s.tokenCommandEnv !== undefined && s.tokenCommand === undefined) fail(`${at}.tokenCommandEnv needs tokenCommand`);
    servers[name] = {
      url,
      auth: s.auth as "oauth" | undefined,
      authOrigins: optional(s.authOrigins, (v) => list(v, `${at}.authOrigins`).map((o) => {
        if (new URL(httpUrl(o, `${at}.authOrigins`)).origin !== o) fail(`${at}.authOrigins: write only the origin, like https://login.example.com`);
        return o;
      })),
      tokenEnv: optional(s.tokenEnv, (v) => str(v, `${at}.tokenEnv`)),
      tokenCommand: optional(s.tokenCommand, (v) => argv(v, `${at}.tokenCommand`)),
      tokenCommandEnv: optional(s.tokenCommandEnv, (v) => list(v, `${at}.tokenCommandEnv`)),
    };
  }

  const targets: Config["targets"] = {};
  distinctNames(Object.keys(obj(root.targets, "targets")), "targets");
  for (const [name, value] of Object.entries(obj(root.targets, "targets"))) {
    plainName(name, `targets.${name}`);
    targets[name] = target(value, `targets.${name}`);
  }

  if (!Array.isArray(root.subscriptions) || root.subscriptions.length === 0) fail("subscriptions must be a list with at least one entry");
  const ids = new Set<string>();
  const subscriptions = (root.subscriptions as unknown[]).map((value, i): SubscriptionConfig => {
    const at = `subscriptions[${i}]`;
    const s = obj(value, at);
    known(s, ["id", "server", "event", "arguments", "target", "maxAgeMinutes"], at);
    const id = str(s.id, `${at}.id`);
    plainName(id, `${at}.id`);
    if (ids.has(id)) fail(`${at}.id "${id}" is used twice`);
    ids.add(id);
    const server = str(s.server, `${at}.server`);
    if (!Object.hasOwn(servers, server)) fail(`${at}.server "${server}" is not in servers`);
    const to = str(s.target, `${at}.target`);
    if (!Object.hasOwn(targets, to)) fail(`${at}.target "${to}" is not in targets`);
    return {
      id, server, target: to, event: str(s.event, `${at}.event`),
      arguments: s.arguments === undefined ? {} : obj(s.arguments, `${at}.arguments`),
      maxAgeMinutes: optional(s.maxAgeMinutes, (v) => num(v, `${at}.maxAgeMinutes`, 1)),
    };
  });

  return {
    stateDir: path(root.stateDir ?? join(process.env.XDG_STATE_HOME ?? "~/.local/state", "mcp-event-proxy"), "stateDir"),
    servers, targets, subscriptions,
  };
}

const COMMON = ["type", "maxRunsPerHour", "batchSeconds", "maxBatch", "timeoutMinutes", "maxAttempts"];

function target(value: unknown, at: string): TargetConfig {
  const t = obj(value, at);
  const common: CommonTarget = {
    maxRunsPerHour: int(t.maxRunsPerHour ?? 20, `${at}.maxRunsPerHour`, 1),
    batchSeconds: num(t.batchSeconds ?? 2, `${at}.batchSeconds`, 0, 3600),
    maxBatch: int(t.maxBatch ?? 25, `${at}.maxBatch`, 1),
    timeoutMinutes: num(t.timeoutMinutes ?? 60, `${at}.timeoutMinutes`, 0.01, 1440),
    maxAttempts: int(t.maxAttempts ?? 5, `${at}.maxAttempts`, 1),
  };
  switch (t.type) {
    case "claude":
      known(t, [...COMMON, "prompt", "cwd", "command", "permissionMode", "allowedTools", "disallowedTools",
        "model", "mcpConfig", "maxBudgetUsd", "inheritSettings", "keepSession"], at);
      return {
        ...common, type: "claude",
        prompt: instructions(t.prompt, `${at}.prompt`),
        cwd: path(t.cwd, `${at}.cwd`),
        command: t.command === undefined ? "claude" : program(t.command, `${at}.command`),
        permissionMode: permissionMode(t.permissionMode ?? "dontAsk", `${at}.permissionMode`),
        allowedTools: list(t.allowedTools ?? [], `${at}.allowedTools`),
        disallowedTools: list(t.disallowedTools ?? [], `${at}.disallowedTools`),
        model: optional(t.model, (v) => str(v, `${at}.model`)),
        mcpConfig: optional(t.mcpConfig, (v) => path(v, `${at}.mcpConfig`)),
        maxBudgetUsd: optional(t.maxBudgetUsd, (v) => num(v, `${at}.maxBudgetUsd`, 0.01)),
        inheritSettings: bool(t.inheritSettings ?? false, `${at}.inheritSettings`),
        keepSession: bool(t.keepSession ?? true, `${at}.keepSession`),
      };
    case "command":
      known(t, [...COMMON, "command", "cwd"], at);
      return { ...common, type: "command", command: argv(t.command, `${at}.command`), cwd: path(t.cwd ?? "~", `${at}.cwd`) };
    case "webhook":
      known(t, [...COMMON, "url", "secretEnv"], at);
      return {
        ...common, type: "webhook", url: httpUrl(t.url, `${at}.url`),
        secretEnv: optional(t.secretEnv, (v) => str(v, `${at}.secretEnv`)),
      };
    default:
      return fail(`${at}.type must be "claude", "command" or "webhook"`);
  }
}

/** Keep instructions bounded even though they are sent through a private file. */
function instructions(v: unknown, at: string): string {
  const s = str(v, at);
  if (Buffer.byteLength(s) > 100_000) fail(`${at} is longer than 100 kB; put the details in a file in the target's folder and tell the agent to read it`);
  return s;
}

/** Names are keys of plain objects, where "__proto__" and "constructor" already mean something. */
function plainName(name: string, at: string): void { if (name in {}) fail(`${at}: "${name}" cannot be used as a name`); }

/** Sign-ins and run notes are files named after servers and targets, and a Mac's disk usually ignores case. */
function distinctNames(names: string[], at: string): void {
  const seen = new Map<string, string>();
  for (const name of names) {
    const other = seen.get(name.toLowerCase());
    if (other !== undefined) fail(`${at}: "${other}" and "${name}" differ only by upper and lower case. Rename one`);
    seen.set(name.toLowerCase(), name);
  }
}

function fail(message: string): never { throw new ConfigError(message); }
function optional<T>(v: unknown, parse: (v: unknown) => T): T | undefined { return v === undefined ? undefined : parse(v); }
function obj(v: unknown, at: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(`${at} must be an object`);
  return v as Obj;
}
function known(o: Obj, keys: string[], at: string): void {
  for (const key of Object.keys(o)) if (!keys.includes(key)) fail(`${at} has an unknown setting "${key}"`);
}
function str(v: unknown, at: string): string {
  if (typeof v !== "string" || !v.trim()) fail(`${at} must be text`);
  return v as string;
}
function num(v: unknown, at: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
    fail(`${at} must be a number of at least ${min}${max < Number.MAX_SAFE_INTEGER ? ` and at most ${max}` : ""}`);
  }
  return v as number;
}
function int(v: unknown, at: string, min: number): number {
  if (!Number.isSafeInteger(num(v, at, min))) fail(`${at} must be a whole number`);
  return v as number;
}
function bool(v: unknown, at: string): boolean {
  if (typeof v !== "boolean") fail(`${at} must be true or false`);
  return v as boolean;
}
function list(v: unknown, at: string): string[] {
  if (!Array.isArray(v)) fail(`${at} must be a list`);
  return (v as unknown[]).map((x, i) => str(x, `${at}[${i}]`));
}
function argv(v: unknown, at: string): string[] {
  const parts = list(v, at);
  if (!parts.length) fail(`${at} must name a program`);
  return [program(parts[0], `${at}[0]`), ...parts.slice(1)];
}
function program(v: unknown, at: string): string { const s = str(v, at); return s.startsWith("~/") ? homedir() + "/" + s.slice(2) : s; }
function path(v: unknown, at: string): string {
  const s = str(v, at);
  const full = s === "~" ? homedir() : s.startsWith("~/") ? join(homedir(), s.slice(2)) : s;
  if (!isAbsolute(full)) fail(`${at} must be a full path`);
  return resolve(full);
}
function httpUrl(v: unknown, at: string): string {
  const s = str(v, at);
  let url: URL;
  try { url = new URL(s); } catch { return fail(`${at} is not a URL`); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) fail(`${at} must use https`);
  if (url.username || url.password) fail(`${at} must not contain a password`);
  return s;
}
function permissionMode(v: unknown, at: string): string {
  const mode = str(v, at);
  if (mode === "bypassPermissions") fail(`${at}: bypassPermissions is refused, because events carry text written by other people`);
  if (!["dontAsk", "acceptEdits", "auto"].includes(mode)) fail(`${at} "${mode}" must be dontAsk, acceptEdits or auto`);
  return mode;
}
