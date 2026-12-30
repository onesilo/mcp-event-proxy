import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient } from "./mcp.ts";
import { Proxy } from "./proxy.ts";
import { WakeMonitor } from "./service-activity.ts";
import { configuredService, notifyDesktop, paths, readManifest, serviceEnvironment } from "./service.ts";
import { ServiceLog, reporter, type Diagnostic } from "./service-log.ts";
import { acquireLock, LockHeldError } from "./lock.ts";
import { SignInChangedError } from "./oauth.ts";
import { State, StorageError } from "./state.ts";
import { StillRunningError } from "./targets/process.ts";
import { createTarget } from "./targets/index.ts";
import { readToken, signInOf } from "./token.ts";

/** Reduce fatal errors to fixed metadata; do not expose their messages or paths. */
export function serviceFailure(error: unknown): Diagnostic {
  if (error instanceof StillRunningError) return { kind: "service-blocked", reason: "process" };
  if (error instanceof StorageError) return { kind: "service-blocked", reason: "storage" };
  return { kind: "service-failed" };
}

/** Fixed startup categories, never the error text or path. */
export function startupFailure(phase: "config" | "lock", error: unknown): Diagnostic {
  if (phase === "config") return { kind: "service-config-failed" };
  return error instanceof LockHeldError ? { kind: "service-lock-held" } : serviceFailure(error);
}

/** Internal entry point used by the logged-in user's LaunchAgent. */
export async function runService(file?: string): Promise<void> {
  const e = serviceEnvironment();
  const p = paths(e.home);
  const report = reporter(new ServiceLog(p.log, e.uid), notifyDesktop, new ServiceLog(join(tmpdir(), "mcp-event-proxy", "service.log"), e.uid));
  let service, release: () => void;
  try { service = configuredService(readManifest(e, file), e); }
  catch (error) {
    report(startupFailure("config", error));
    throw new Error("Background service could not start.");
  }
  try { release = acquireLock(service.config.stateDir); }
  catch (error) {
    report(startupFailure("lock", error));
    throw new Error("Background service could not start.");
  }
  const { config, written } = service;
  const stop = new AbortController();
  const abort = () => stop.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  const wake = new WakeMonitor();
  const stopWake = wake.start();
  report({ kind: "service-started" });
  try {
    await new Proxy({
      config,
      state: new State(join(config.stateDir, "state.json")),
      signIn: (name) => signInOf(name, config.servers[name]!, config.stateDir),
      client(name, began) {
        const server = config.servers[name]!;
        return new McpClient({ url: server.url, token: (rejected, signal) => readToken(name, server, config.stateDir, { rejected, signIn: began, signal }) });
      },
      target: (_name, target) => createTarget(target),
      log() { /* Never persist the normal CLI's potentially content-bearing strings. */ },
      activity: report,
      pollWake: wake,
      routeConfig: written,
    }).run(stop.signal);
    report({ kind: "service-stopped" });
  } catch (error) {
    // Not a failure: launchd starts it again, with the new sign-in.
    if (error instanceof SignInChangedError) { report({ kind: "service-stopped" }); return; }
    report(serviceFailure(error));
    // launchd will restart the program; do not print the error's content.
    throw new Error("Background service stopped unexpectedly.");
  } finally {
    stopWake();
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
    release();
  }
}
