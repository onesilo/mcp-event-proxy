import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ServerConfig } from "./config.ts";

const run = promisify(execFile);

/** Tokens come from the environment or a program, never from the config file. */
export async function readToken(name: string, server: ServerConfig): Promise<string | undefined> {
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
