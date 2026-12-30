import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ServerConfig } from "./config.ts";
import { OAuth } from "./oauth.ts";

const run = promisify(execFile);

/** Which OAuth sign-in a server has now. It changes when the person signs out and in again. */
export function signInOf(name: string, server: ServerConfig, stateDir: string): string | undefined {
  return server.auth === "oauth" ? new OAuth(name, server.url, stateDir, server.authOrigins).signIn() : undefined;
}

/**
 * Tokens come from a sign-in, the environment or a program, never from the
 * config file. `rejected` is a token the server just refused.
 */
export async function readToken(
  name: string, server: ServerConfig, stateDir: string, rejected?: string,
): Promise<string | undefined> {
  if (server.auth === "oauth") return new OAuth(name, server.url, stateDir, server.authOrigins).token(rejected);
  if (server.tokenEnv) {
    const value = process.env[server.tokenEnv];
    if (!value) throw new Error(`${name}: ${server.tokenEnv} is not set`);
    return value;
  }
  if (server.tokenCommand) {
    const [program, ...args] = server.tokenCommand;
    try {
      const { stdout } = await run(program!, args, { timeout: 30_000 });
      if (stdout.trim()) return stdout.trim();
    } catch { /* its error text could contain the secret */ }
    throw new Error(`${name}: the token command did not print a token`);
  }
  return undefined;
}
