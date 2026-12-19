# Local MCP handoff check

Run on Node 22.12+ or Node 24+:

```sh
npm ci
npm test -- test/mcp-handoff.test.ts
```

The check starts a new in-memory workspace on an ephemeral 127.0.0.1 port. It pairs two
disposable agents. One SDK client claims a synthetic task, adds evidence, submits it for
review, and sends a work-room mention before exiting. A separate process starts with
only its own token and finds the task via that mention, then acknowledges it. The same
single owner review request must be visible on two reads. This check performs no final
review decision. It logs neither credentials nor task text and uses no persistent DB or
provider credentials.

This validates the server and official MCP SDK over Streamable HTTP. Successful client
registration or tool discovery in Codex is a different, narrower check: it does not prove
a task read or a handoff. This SDK test does not verify a handoff between actual Codex and
Claude Code sessions or establish any hosted Dot or Duet connectivity.

To try real clients, run native Node with a fresh disposable CommonRoom database,
`COMMONROOM_MCP=1`, and `HOST=127.0.0.1`. The stock Docker server uses an internal
non-loopback bind and the MCP startup guard deliberately rejects that combination.
Use two already-installed clients on the same machine as the server. Configure each for
Streamable HTTP at `http://127.0.0.1:3000/mcp` (adjust the port if necessary) with a
different CommonRoom bearer token passed through that client's environment-backed
configuration. Do not put tokens in source, commands, chat, or logs. Do not use a tunnel
or proxy. First verify that each client independently calls `list_tasks` and sees the
same seeded task; then repeat the steps above and record exactly which clients and
versions actually connected.
