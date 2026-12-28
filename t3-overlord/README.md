# T3 Overlord

Overlord is a persistent local Agent Relay coordinator. Send its Relay identity a `/t3` direct message to delegate work to T3 Code, send a follow-up, read a thread, or maintain project context. Overlord sends a receipt and follows up when each run settles. It uses the paired T3 host's `/mcp` endpoint.

## Run beside the paired T3 server

1. Use Node.js 24 or later on macOS or Linux and run `npm ci` from the agents repository.
2. Provision a dedicated Relay **agent** named `t3-overlord`. Reuse its agent token across restarts. Copy the immutable Relay IDs of the operators you want to authorize. Each operator can access all projects tracked by this instance.
3. Pair an external MCP client session with the local T3 environment. The T3 server must advertise `t3_environment_read`, `t3_thread_launch`, `t3_thread_send`, `t3_thread_read`, and `t3_thread_wait`.
4. Set these environment variables in the service environment, then run `npm run start:t3-overlord`. Use a local service supervisor for automatic restart after a crash or machine reboot.

| Variable | Value |
| --- | --- |
| `T3_OVERLORD_RELAY_TOKEN` | Dedicated Relay agent token |
| `T3_OVERLORD_RELAY_URL` | Optional Relaycast HTTPS origin. Default `https://cast.agentrelay.com` |
| `T3_OVERLORD_OPERATORS` | Comma-separated authorized Relay sender IDs |
| `T3_OVERLORD_MCP_URL` | Paired T3 endpoint, for example `http://127.0.0.1:PORT/mcp` |
| `T3_OVERLORD_MCP_TOKEN` | T3-issued MCP bearer from the external pairing |
| `T3_OVERLORD_STATE_DIR` | Absolute path to a private directory on persistent local storage, mode 0700 |

The state file is `$T3_OVERLORD_STATE_DIR/overlord.sqlite`. It contains the inbox dedupe ledger, project notes, T3 thread and run IDs, bounded result excerpts, and pending Relay replies. It excludes the MCP and Relay tokens. Stop the service before taking or restoring a filesystem backup. Use one process per database and one database per Relay/T3 pairing.

## Relay commands

Send each example as a single DM. Replace the project and thread IDs with the IDs from T3.

```text
/t3 {"action":"remember","projectId":"library","key":"checks","value":"Run the unit tests before proposing changes."}
/t3 {"action":"launch","tasks":[{"projectId":"library","title":"Review docs","message":"List outdated onboarding steps."},{"projectId":"site","title":"Review help page","message":"Find broken links."}]}
/t3 {"action":"send","threadId":"T3_THREAD_ID","message":"Include reproduction steps for each finding."}
/t3 {"action":"read","threadId":"T3_THREAD_ID"}
/t3 {"action":"recall","projectId":"library"}
/t3 {"action":"status"}
```

- `launch` accepts up to eight independent tasks. Launches use T3’s approval-required mode. They include a bounded set of notes and prior result excerpts from the matching project as reference data. Choose separate checkouts in T3 when tasks might edit the same project.
- `send` queues a follow-up on an Overlord-owned thread. `read` returns a recent bounded page of that thread's messages and accepts `before` from `earlierPosition` to page back.
- `remember` updates the note at that project and key. Omit `projectId` from `recall` or `status` for a cross-project view. Use their `next` values as `after` or `before`, respectively, to page through the results.
- When T3 supplies a terminal result, Overlord wakes immediately and records it against the originating run. It uses the event-backed `t3_thread_wait` tool and renews the wait when the server hold times out. Reopening the same database reattaches outstanding waits. If T3 confirms a run is missing, Overlord reports it as `unavailable`. Resolve permission prompts in T3.
- An `in_doubt` receipt means the operation was reserved and T3 may have accepted it. Check T3 before issuing a new command. The coordinator will never resend that mutation automatically, including across pairing changes. Pending Relay replies use a stable idempotency key. Replies still ambiguous after their retry window remain in the database for operator reconciliation.
- The Relay inbox accepts opt-in `/t3` commands from allowlisted direct senders. Self messages, group DMs, and ordinary replies are ignored. Before sending a direct reply, Overlord checks the original conversation for the same sender ID and uses the name returned by Relay’s conversation API. The direct-send API addresses recipients by name, so keep operator names assigned to their original identities. Thread result text is read as data and cannot issue a new coordinator command.

AgentWorkforce/agents owns this service and persona. Relay's T3 pairing and adapter are tracked in [relay#2363](https://github.com/AgentWorkforce/relay/pull/2363) and [relay#2582](https://github.com/AgentWorkforce/relay/pull/2582). The persona is local and stays out of the hosted deploy catalog.
