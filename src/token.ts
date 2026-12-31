import type { ServerConfig } from "./config.ts";
import { OAuth } from "./oauth.ts";
import { runProcess, StillRunningError } from "./targets/process.ts";

/** How long a token command may take. Tests shorten it. */
export const tokenLimits = { commandMs: 30_000 };

/** Which OAuth sign-in a server has now. It changes when the person signs out and in again. */
export function signInOf(name: string, server: ServerConfig, stateDir: string): string | undefined {
  return server.auth === "oauth" ? new OAuth(name, server.url, stateDir, server.authOrigins).signIn() : undefined;
}

const SIGN_INS = "MCP_EVENT_PROXY_SIGN_INS";

/** Tells the `headers` command, when the agent runs it, which sign-ins this run began with. */
export function withSignIns(env: NodeJS.ProcessEnv, signIns: Map<string, string | null>): NodeJS.ProcessEnv {
  return { ...env, [SIGN_INS]: JSON.stringify(Object.fromEntries(signIns)) };
}

/**
 * Undefined outside a run: then any sign-in will do. A run gets only what it
 * began with, also when somebody adds a server to the config meanwhile.
 */
export function signInOfRun(name: string, env: NodeJS.ProcessEnv = process.env): string | null | undefined {
  if (env[SIGN_INS] === undefined) return undefined;
  const all = JSON.parse(env[SIGN_INS]) as Record<string, string | null>;
  if (!Object.hasOwn(all, name)) throw new Error(`this run began without a sign-in for ${name}; start the proxy again to use it`);
  return all[name];
}

/**
 * Tokens come from a sign-in, the environment or a program, never from the
 * config file. `rejected` is a token the server just refused, `signIn` the
 * OAuth sign-in it must come from, `signal` says to stop waiting.
 */
export async function readToken(
  name: string, server: ServerConfig, stateDir: string,
  { rejected, signIn, signal }: { rejected?: string; signIn?: string | null; signal?: AbortSignal } = {},
): Promise<string | undefined> {
  if (server.auth === "oauth") return new OAuth(name, server.url, stateDir, server.authOrigins).token(rejected, signIn, signal);
  if (server.tokenEnv) {
    const value = process.env[server.tokenEnv];
    if (!value) throw new Error(`${name}: ${server.tokenEnv} is not set`);
    return value;
  }
  if (server.tokenCommand) {
    const [program, ...args] = server.tokenCommand;
    const timeout = AbortSignal.timeout(tokenLimits.commandMs);
    try {
      const { code, stdout } = await runProcess(program!, args, {
        cwd: server.tokenCommandCwd ?? process.cwd(), input: "", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (code === 0 && stdout.trim()) return stdout.trim();
    } catch (err) {
      if (err instanceof StillRunningError) throw err;
      // Its error text could contain the secret.
    }
    throw new Error(`${name}: the token command did not print a token`);
  }
  return undefined;
}
