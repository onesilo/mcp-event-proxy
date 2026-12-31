#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type Config, defaultConfigPath, loadConfig, routes } from "./config.ts";
import { acquireLock } from "./lock.ts";
import { McpClient } from "./mcp.ts";
import { Proxy } from "./proxy.ts";
import { OAuth, openBrowser } from "./oauth.ts";
import { State } from "./state.ts";
import { createTarget } from "./targets/index.ts";
import { installService, serviceStatus, uninstallService } from "./service.ts";
import { runService } from "./service-run.ts";
import { readToken, signInOf, signInOfRun } from "./token.ts";

const HELP = `mcp-event-proxy: run a local agent when an MCP event arrives

  mcp-event-proxy run              poll the servers and run the targets
  mcp-event-proxy events <server>  list the events a server offers
  mcp-event-proxy login <server>   sign in with the browser
  mcp-event-proxy logout <server>  end that sign-in
  mcp-event-proxy headers <server> print the sign-in as JSON headers, for the agent's own MCP config
  mcp-event-proxy status           show subscriptions, waiting and failed events
  mcp-event-proxy retry            queue the failed events again (stop "run" first)
                                   --adopt includes those from before a settings change
  mcp-event-proxy service install  install and load the macOS login service
                                   --adopt allows changed pinned programs/folders
  mcp-event-proxy service uninstall  stop and remove the login service
  mcp-event-proxy service status   show whether the macOS service is loaded

  --config <file>   default: ${defaultConfigPath()}
`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { config: { type: "string" }, manifest: { type: "string" }, adopt: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  const [command, argument] = positionals;
  if (values.help || !command) { process.stdout.write(HELP); return; }
  if (command === "service-run") {
    // Internal daemon entry. Never print exception details to launchd.
    try { await runService(values.manifest); } catch { process.stderr.write("mcp-event-proxy: background service failed\n"); process.exitCode = 1; }
    return;
  }
  if (command === "service") {
    if (argument === "install") {
      const result = installService(values.config ?? defaultConfigPath(), undefined, values.adopt);
      console.log(result.changed ? "Service installed and loaded." : "Service is already installed.");
      if (result.environmentWarning) console.log("The login service does not inherit shell secrets; make sure tokenEnv, tokenCommandEnv and webhook secretEnv credentials are available at login.");
    } else if (argument === "uninstall") {
      console.log(await uninstallService() ? "Service stopped and removed. Event state and logs kept." : "Service is not installed.");
    } else if (argument === "status") {
      const status = serviceStatus();
      console.log(`Service: ${status.installed ? "installed" : "not installed"}; ${status.loaded ? (status.running ? "running" : "loaded") : "not loaded"}.`);
    } else throw new Error("Use service install, service uninstall or service status.");
    return;
  }
  const config = loadConfig(values.config ?? defaultConfigPath());
  const stateFile = join(config.stateDir, "state.json");

  const signIn = (name: string) => signInOf(name, config.servers[name]!, config.stateDir);
  const server = (): string => {
    if (!argument || !Object.hasOwn(config.servers, argument)) throw new Error(`name a server: ${Object.keys(config.servers).join(", ")}`);
    return argument;
  };
  const oauth = (): OAuth => {
    const name = server();
    if (config.servers[name]!.auth !== "oauth") throw new Error(`servers.${name} needs "auth": "oauth" for this`);
    return new OAuth(name, config.servers[name]!.url, config.stateDir, config.servers[name]!.authOrigins);
  };

  switch (command) {
    case "run": {
      const release = acquireLock(config.stateDir);
      const stop = new AbortController();
      for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => stop.abort());
      try {
        log("info", `watching ${config.subscriptions.length} subscription(s)`);
        await new Proxy({
          config, state: new State(stateFile), log, signIn,
          client: (name, began) => client(config, name, began),
          target: (_name, target) => createTarget(target),
        }).run(stop.signal);
      } finally { release(); }
      return;
    }
    case "events": {
      const mcp = client(config, server());
      if (!(await mcp.supportsEvents())) throw new Error(`${argument} does not offer MCP Events to this client`);
      for (const event of await mcp.listEvents()) {
        const poll = event.delivery?.includes("poll") ? "" : "  (cannot be polled, so not usable here)";
        console.log(`${event.name}${poll}\n  ${event.description ?? ""}\n  arguments: ${JSON.stringify(event.inputSchema ?? {})}\n`);
      }
      return;
    }
    case "login": {
      await oauth().login((url) => {
        console.log(`Opening your browser to sign in. If it does not open, go to:\n\n${url}\n`);
        openBrowser(url);
      });
      console.log('Signed in. Events from an earlier sign-in are set aside; "retry --adopt" queues them again.');
      return;
    }
    case "logout": {
      const told = await oauth().logout();
      console.log(told ? "Signed out." : "Signed out here. The server could not be told, so also remove this app in your account there.");
      return;
    }
    case "headers": {
      // Only a sign-in: another way to get a token must not replace the one a run began with.
      const auth = oauth();
      // Claude Code stops waiting after 10 seconds. A refresh token works once,
      // so finish and save the new one anyway: the next try finds it.
      const stop = new AbortController();
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stop.abort());
      const token = await auth.checkedToken(signInOfRun(server()), stop.signal);
      process.stdout.write(`${JSON.stringify({ Authorization: `Bearer ${token}` })}\n`);
      return;
    }
    case "status": {
      const data = new State(stateFile).snapshot();
      for (const s of config.subscriptions) {
        const known = data.subscriptions[s.id];
        console.log(`${s.id} -> ${s.target}: ${known?.stopped ? `STOPPED (${known.stopped})` : known?.lastPollAt ? `last saved ${known.lastPollAt}` : "not polled yet"}`);
      }
      console.log(`waiting: ${data.queue.length}, failed: ${data.dead.length}`);
      for (const e of data.dead) console.log(`  failed ${e.subscription} ${e.event.name} (${e.event.eventId}) after ${e.attempts} tries: ${e.lastError}`);
      return;
    }
    case "retry": {
      const release = acquireLock(config.stateDir);
      try {
        const { queued, kept } = new State(stateFile).retryDead(routes(config, signIn), values.adopt);
        console.log(`queued again: ${queued}${kept ? `, kept aside because the settings changed: ${kept}` : ""}`);
      } finally { release(); }
      return;
    }
    default: throw new Error(`unknown command "${command}"\n\n${HELP}`);
  }
}

function client(config: Config, name: string, signIn?: string | null): McpClient {
  const server = config.servers[name]!;
  return new McpClient({ url: server.url, token: (rejected, signal) => readToken(name, server, config.stateDir, { rejected, signIn, signal }) });
}

function log(level: string, message: string): void {
  process.stderr.write(`${new Date().toISOString()} ${level} ${message.replace(/[\r\n]+/g, " ")}\n`);
}

main().catch((err: Error) => { process.stderr.write(`mcp-event-proxy: ${err.message}\n`); process.exitCode = 1; });
