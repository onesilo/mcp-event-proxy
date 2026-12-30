import type { ServerConfig } from "./config.ts";
import { runProcess, StillRunningError } from "./targets/process.ts";

/** How long a token command may take. Tests shorten it. */
export const tokenLimits = { commandMs: 30_000 };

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
      const { code, stdout } = await runProcess(program!, args, { cwd: process.cwd(), input: "", signal: AbortSignal.timeout(tokenLimits.commandMs) });
      if (code === 0 && stdout.trim()) return stdout.trim();
    } catch (err) {
      if (err instanceof StillRunningError) throw err;
      // Its error text could contain the secret.
    }
    throw new Error(`${name}: the token command did not print a token`);
  }
  return undefined;
}
