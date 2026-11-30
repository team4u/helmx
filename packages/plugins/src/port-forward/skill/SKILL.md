---
name: port-forward
description: Use when creating, inspecting, updating, starting, stopping, or troubleshooting persistent Hub-to-node TCP port-forward rules via builtin:port-forward actions (not one-shot foreground helmx nodes forward).
managedByPlugin: builtin:port-forward
---

# Persistent Hub-to-Node Port Forwarding

Use `builtin:port-forward` to manage durable TCP port-forwarding rules on the Hub: the Hub binds a local listener and proxies each connection through EnvFabric `openTunnel` to `targetHost:targetPort` from the destination compute node's perspective.

## Persistent Rules vs One-Shot Foreground Forward

- **`builtin:port-forward.*` (this skill)**: persisted on the Hub and automatically restored on Hub boot (`reconcile()`), ideal for long-lived access to remote web apps, APIs, or databases.
- **`helmx nodes forward` (CLI-only, see the `nodes` skill)**: ephemeral foreground CLI listener bound to the terminal session (closes on Ctrl-C). Both share the Hub host's listen-port space, so `listenPort` values must not collide.

## Public Actions (`run_action`, Action-First)

Inside Agent turns, always call `run_action({ actionId, input })` (or `run_action({ actionId, describe: true })` to inspect full JSON Schemas) — never shell out to `helmx port-forward` via `bash`. Equivalent `helmx port-forward <action>` CLI commands are strictly for human terminals or external scripts:

- `builtin:port-forward.list` (`{}`) — list all configured rules merged with live runtime listener state (`listenerState`: `stopped | listening | error`, `activeConnections`, `totalConnections`, `startedAt`, `lastError`, `nodeOnline`) plus `allowPublicBind`. (CLI: `helmx port-forward list --json`)
- `builtin:port-forward.create` (`{ nodeId, listenPort, targetPort, name?, listenHost?, targetHost?, enabled? }`) — create a persistent rule (`listenHost` and `targetHost` default to `127.0.0.1`; `enabled` defaults to `true`, immediately starts listening, and rolls back cleanly on bind failure). (CLI: `helmx port-forward create --node-id <id> --listen-port <port> --target-port <port>`)
- `builtin:port-forward.update` (`{ id, name?, nodeId?, listenHost?, listenPort?, targetHost?, targetPort?, enabled? }`) — update rule fields and reconcile the live listener (restores the previous listener if rebinding fails). (CLI: `helmx port-forward update --id <id> ...`)
- `builtin:port-forward.delete` (`{ id }`) — stop any active listener/tunnels and delete the rule permanently. (CLI: `helmx port-forward delete --id <id>`)
- `builtin:port-forward.start` (`{ id }`) — start listening on a rule and persist `enabled: true`. (CLI: `helmx port-forward start --id <id>`)
- `builtin:port-forward.stop` (`{ id }`) — stop listening, close active tunnels, and persist `enabled: false`. (CLI: `helmx port-forward stop --id <id>`)
- `builtin:port-forward.stop_all` (`{}`) — persistently disable all rules (`enabled: false`) and close all listeners and active tunnels. (CLI: `helmx port-forward stop-all`)
- `builtin:port-forward.pause_runtime` (`{}`) — close all active Hub listeners and forwarded tunnels in memory WITHOUT modifying persisted `enabled` flags (next Hub restart / `reconcile()` restores enabled rules). (CLI: `helmx port-forward pause-runtime`)

## Guardrails & Failure Semantics

- **Rule limit**: at most `200` rules (`400 validation_error`).
- **Reserved Hub ports**: `listenPort` rejects `3000`, `3001`, `3002`, `3101`, `3102`, `3201`, and `3202` (`400 validation_error`); these ports remain valid as `targetPort` on remote nodes.
- **Public bind policy**: non-loopback `listenHost` (e.g. `0.0.0.0`, `::`) fails with `403 public_bind_disabled` unless plugin config `allowPublicBind` is enabled.
- **Listen conflicts**: overlapping endpoints fail with `409 port_forward_conflict`; OS port collisions (`EADDRINUSE`) fail explicitly (`409 port_forward_listen_failed`) without leaving broken ghost rules.
- **Offline target nodes**: Hub keeps enabled listeners bound when the target node disconnects (preventing port hijacking during transient outages) and NEVER falls back to `local`; incoming sockets fail honestly and `lastError` records `node_offline`. Unknown rule IDs fail with `404 not_found`.
