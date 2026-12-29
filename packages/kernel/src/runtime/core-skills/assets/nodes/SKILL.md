---
name: nodes
description: Use when inspecting remote compute nodes, checking or running node upgrades, enrolling or removing nodes, managing one-shot foreground node forwards, or running cross-node env exec via core:nodes.* actions and CLI.
managedByPlugin: core:nodes
---

# Compute Nodes & Cross-Node Execution

Use this skill whenever inspecting registered compute nodes (`local` or remote `@helmx/node` daemons), enrolling a new node, checking or applying node upgrades, troubleshooting node connectivity, running one-shot foreground TCP forwards, or executing commands across nodes.

## Golden Rule: Action-First Inside Agent Turns

Inside Agent turns, ALWAYS call `core:nodes.*` via `run_action({ actionId: "core:nodes.<id>", input })` instead of shelling out to `helmx nodes ...` in `bash`:
- Inspect exact schemas read-only via `run_action({ actionId: "core:nodes.<id>", describe: true })`.
- Reserve `bash` strictly for CLI-only node operations without an action: `helmx nodes forward` and `helmx env exec`.
- **Honest failure (never fall back to `local`)**: if a target node is offline (`409 node_offline`) or draining (`node_draining`), report the failure and diagnostics directly instead of substituting the Hub host.

## Read-Only Node Actions (`core:nodes.*`)

- `core:nodes.list` (`{}`) — list all registered compute nodes with online status, platform, version, auto-upgrade state, and health metrics.
- `core:nodes.endpoints` (`{}`) — inspect Hub listen summary and reachable enrollment URLs for joining new nodes.
- `core:nodes.dirs` (`{ id, path?, includeFiles? }`) — list immediate subdirectories (and optionally regular files) of a directory on an online compute node (defaults to node home directory; enforces `Profile.restrictToCwd` when enabled).
- `core:nodes.upgrade_check` (`{ id?, registryUrl? }`) — check available `@helmx/node` updates for a remote node (omitting `id` defaults to the current conversation's bound node).
- `core:nodes.forwards` (`{}`) — list active one-shot foreground TCP port-forwarding sessions.
- `core:nodes.forward_inspect` (`{ id }`) — inspect one active foreground TCP port-forwarding session by `forwardId`.

## Mutating Node Actions (`core:nodes.*`)

- `core:nodes.issue` (`{ nodeId, tokenDigest }`) registers a device-prepared identity. Use the output of `helmx-node prepare` from the intended machine verbatim. A different digest replaces the old binding and disconnects the previous node. The same digest returns `changed: false` without disconnecting it.
- `core:nodes.upgrade` (`{ id, targetVersion?, registryUrl? }`) — execute a self-upgrade on an online registered remote node.
- `core:nodes.auto_upgrade_retry` (`{ id }`) — immediately retry Hub-managed automatic version-follow upgrade for an eligible online remote node (ignores cooldown).
- `core:nodes.remove` (`{ id }`) — remove a registered remote BYOM node and disconnect it immediately.
- `core:nodes.forward_stop` (`{ id }`) — stop an active one-shot foreground TCP port-forwarding session (closes Hub listener and node tunnels).

## Enrollment and CLI operations

1. **Enroll a remote machine**
   - Choose a reachable Hub URL with `core:nodes.endpoints`. On the target device run `helmx-node prepare <nodeId> --hub <url> --json`. The device retains its local token. Only pass the two output fields to `core:nodes.issue`. Never invent a digest or request the device's token. Start with `helmx-node start -d` or `helmx-node service install`, then verify online status with `core:nodes.list`.
   - For manual enrollment the Web console and `helmx nodes issue <nodeId> [--hub <url>]` display a new token once. Do not combine the two procedures, as issuing a new token replaces the previous binding.
   - For manual enrollment only, install `npm install -g @helmx/node` on the target machine and start the persistent OS service `helmx-node service install --hub <url> --token <nodeId>:<secret>` (pre-verifies registration without storing plaintext tokens in service unit files and auto-enables Linux user `linger` when permitted) or run standalone `helmx-node start -d --hub <url> --token <nodeId>:<secret>`.
2. **One-shot foreground TCP forward vs persistent rules**:
   - Ephemeral terminal forward (closes on Ctrl-C): `helmx nodes forward [<nodeId> | --current] <[listenHost:]listenPort> <[targetHost:]targetPort>` (bare `listenPort` binds `127.0.0.1` on the Hub host).
   - For **durable** Hub-managed port forwarding rules that survive Hub restarts, check `<available_skills>` for an installed persistent port forwarding skill instead of leaving foreground processes running. Both share the Hub host's listen ports and must not collide.
3. **Direct cross-node command execution & directory browsing**:
   - `helmx env exec [--node <id>] [--cwd <dir>] [--timeout <ms>] [--stream] [--current] -- <command...>` executes directly on the target node (timeout is in milliseconds).
   - `helmx nodes dirs <nodeId> [--path <dir>] [--include-files]` lists immediate subdirectories (and optionally regular files) on the target node (equivalent to `core:nodes.dirs`).
