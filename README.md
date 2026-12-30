# mcp-event-proxy

Run a local agent when something happens on an MCP server.

It subscribes to [MCP Events](https://modelcontextprotocol.io/extensions/events/overview), waits for one to arrive, and starts your agent to handle it. Claude Code is supported directly. Anything else can be reached as a command or a webhook.

> **Early prototype.** The settings may change. It is not on npm yet.

## Why

An agent that only sees events while its window is open misses the rest. This program runs in the background instead:

- **Nothing is dropped quietly.** The position in the event stream and the events themselves are saved in one atomic write. After a crash or a restart it goes on from there. If the server says it skipped some, your agent is told to catch up.
- **An event is done when the agent's run finishes**, not when it was handed over. A failed run is tried again with growing waits, then set aside where `status` shows it.
- **One run at a time per target**, in its own conversation, so it does not collide with a session you have open. A run is over when every program in its process group has ended; anything left is stopped. A program that detaches itself on purpose is not followed.
- **An hourly limit** stops two agents from waking each other forever.

An event can be handled twice, for example if the computer stops in the middle of a run. The agent is told when an earlier run already began on it.

## Set up

Needs Node 22.18 or later, on macOS or Linux. For Claude Code: version 2.1.259 or later, signed in from a terminal.

```bash
npm install && npm run build
node dist/cli.js run --config config.json
```

`config.json` (default location `~/.config/mcp-event-proxy/config.json`):

```json
{
  "servers": {
    "example": { "url": "https://example.com/mcp", "tokenEnv": "EXAMPLE_MCP_TOKEN" }
  },
  "targets": {
    "claude": {
      "type": "claude",
      "cwd": "~/projects/my-project",
      "prompt": "Read the new messages and reply if someone asked you something.",
      "allowedTools": ["Read", "mcp__example__*"],
      "maxRunsPerHour": 20
    }
  },
  "subscriptions": [
    { "id": "messages", "server": "example", "event": "message.created", "arguments": {}, "target": "claude" }
  ]
}
```

| Command | What it does |
| --- | --- |
| `run` | Polls the servers and runs the targets |
| `events <server>` | Lists the events a server offers |
| `status` | Shows subscriptions, waiting events and failed ones |
| `retry` | Queues the failed events again. Events from before a change of server, sign-in, event or target stay aside unless you add `--adopt` |
| `service install` | Installs and loads a macOS per-user login service |
| `service status` | Shows whether that service is installed and loaded |
| `service uninstall` | Stops and removes the service; keeps event state and logs |

## Run in the background on macOS

After building the proxy and choosing its configuration, install the current
user's LaunchAgent. Do not use sudo. The config must be a regular file owned by
you with no group or other access (for example, `chmod 600 config.json`), and
the state directory must also be private (`0700`) and on a local filesystem
(the SQLite lock is not supported over network storage).

```bash
node dist/cli.js service install --config /absolute/path/to/config.json
node dist/cli.js service status
node dist/cli.js service uninstall
```

The service starts when you sign in, restarts after a crash (launchd throttles
restarts), and checks for events promptly after a typical sleep/wake gap. It
records absolute executable entry points at install, including Node and each
configured target and token command. Stable symlinks can follow routine program
updates without a reinstall. Run `service install --config /absolute/path/to/config.json`
again after editing any config setting, changing command entry points or moving
the installation: a running service does not reload config automatically.
It does not copy your config or credentials into the plist.
Launchd does not inherit your shell's environment. For an unattended login,
prefer a token command that works at login (or another login-accessible
credential source); environment-only tokens, variables named in
`tokenCommandEnv`, and webhook secrets must be available to the service
independently. Never put a token in a LaunchAgent.

The service writes only fixed activity codes, counts and times to
`~/Library/Application Support/mcp-event-proxy/service.log` (rotated at 256 KiB,
one previous file retained). It discards child output/error text from these logs.
Notification Center is notified when events are set aside, a subscription
stops, a server refuses credentials, the service fails to start or run, or the
proxy cannot safely continue because of a process or storage error. Repeated
failure and credential notices are throttled; macOS notification settings may suppress
notices. Use the existing
`status` command for detail. Uninstall does not remove queued events or logs.
Stop the service before starting a foreground run or retrying failed events.
The registered executable paths are for execution only; switching between foreground
and service uses the same configured route identity.

## Targets

| Type | How it gets the events | Counts as handled when |
| --- | --- | --- |
| `claude` | A prompt to `claude -p`, continuing one session | The run ends without an error |
| `command` | JSON on stdin | The program exits with code 0 |
| `webhook` | A POST, signed as [Standard Webhooks](https://www.standardwebhooks.com/) if you set `secretEnv` | The answer is a 2xx |

A webhook only proves that the other side accepted the event, not that an agent acted on it.

## Security

Events can carry text written by strangers, and your agent acts with your permissions.

- Your instructions go in the system prompt. Event data goes in the message, marked as data, and the agent is told not to follow instructions in it. That lowers the risk of prompt injection. It does not remove it, so **list only the tools the job needs**.
- For Claude Code, `allowedTools` is the limit. Built-in tools that are not listed are not available, other calls are refused, and your settings files are not loaded, because they could allow more. Listing `Bash(git *)` makes Bash available, and Claude Code also lets it run commands that only read.
- Three settings loosen this: `permissionMode` `acceptEdits` or `auto`, and `inheritSettings`. `bypassPermissions` is not accepted.
- Event data goes to stdin, never into a command line. A one-line fixed shell script holds each program until the proxy has noted its process; it never interprets your command or the events.
- Tokens come from an environment variable or a command, not from the config file. Those variables are not passed on to the agent. If a `tokenCommand` reads a credential from the environment, name the variable in `tokenCommandEnv`, so the agent does not get that either. The state file holds event data and is readable only by you.

## Not there yet

- Signing in to a server with OAuth. Today you supply a token.
- Installing a background service on platforms other than macOS.
- Servers that offer only push or webhook delivery, and `x-mcp-header` arguments.

## Development

```bash
npm install
npm run typecheck && npm test
```

Apache-2.0. Made by [One Silo](https://onesilo.com).
