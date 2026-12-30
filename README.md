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
    "example": { "url": "https://example.com/mcp", "auth": "oauth" }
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
| `login <server>` | Signs in with your browser, for a server with `"auth": "oauth"` |
| `logout <server>` | Ends that sign-in |
| `headers <server>` | Prints the sign-in as JSON headers, for the agent's own MCP config |
| `events <server>` | Lists the events a server offers |
| `status` | Shows subscriptions, waiting events and failed ones |
| `retry` | Queues the failed events again. Events from before a change of server, sign-in, event or target stay aside unless you add `--adopt` |

## Signing in

With `"auth": "oauth"`, run `login` once per server. The proxy finds the server's sign-in page, opens it, and from then on renews the sign-in itself. It sends codes and tokens only to the server's own origin. If the server signs people in somewhere else, `login` names that origin, and you can allow it with `"authOrigins": ["https://login.example.com"]`.

The proxy cannot tell which account you used, so every `login` starts afresh: waiting events are set aside, the old conversation is not continued, and events from between the two sign-ins are not fetched. If it was the same account, `retry --adopt` queues those events again. The agent a `claude` or `command` target starts can use every sign-in in the config, so a new one for any of these servers sets the target's waiting events aside, and Claude begins a new conversation. A running proxy stops within seconds when a sign-in changes and needs a new start.

Without OAuth, use `tokenEnv` (the name of an environment variable) or `tokenCommand` (a program that prints the token) instead.

Your agent often needs the same server, for example to read the message an event is about. If the server tells its apps apart, give the agent the proxy's sign-in (`headers` prints the token itself, so do not log it): then a mention of that app wakes it, and what it writes itself does not. For Claude Code, set the target's `mcpConfig` to a file like this:

```json
{
  "mcpServers": {
    "example": {
      "type": "http",
      "url": "https://example.com/mcp",
      "headersHelper": "/path/to/node /path/to/mcp-event-proxy/dist/cli.js headers example"
    }
  }
}
```

Add `--config /path/to/config.json` to that command if your config is not in the default place.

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
- Tokens come from a sign-in, an environment variable or a command, not from the config file. Those variables are not passed on to the agent. If a `tokenCommand` reads a credential from the environment, name the variable in `tokenCommandEnv`, so the agent does not get that either.
- A sign-in is kept in the state directory, in a file only you can read. It is not encrypted, so any program that runs as you can read it, including an agent that may read files or run commands. The state file holds event data and is readable only by you.

## Not there yet

- Installing it as a background service.
- Servers that offer only push or webhook delivery, and `x-mcp-header` arguments.

## Development

```bash
npm install
npm run typecheck && npm test
```

Apache-2.0. Made by [One Silo](https://onesilo.com).
