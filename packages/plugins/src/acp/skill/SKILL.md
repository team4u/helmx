---
name: acp
description: Use when selecting or delegating to configured external ACP coding agents as first-class models (`acp/<agentId>/<modelId>`, `acp/<agentId>/default`, or `tier/<id>`), or when inspecting/managing ACP agent configurations and warm process pools via `builtin:acp` actions.
managedByPlugin: builtin:acp
---

# External ACP Coding Agents (`builtin:acp`)

`builtin:acp` exposes configured external ACP (Agent Client Protocol) coding CLIs (Claude Code, Codex, Antigravity, or any standard stdio ACP CLI) as first-class models under the `acp` provider (`acp/<agentId>/<modelId>`, or `acp/<agentId>/default` when the CLI has no static model list). They work seamlessly in main conversations, Profiles, Templates, `builtin:tiers` (`tier/<id>`), `subagent`, `SubagentWorkflow`, `isolation: 'worktree'`, `gate`, `schema`, and `builtin:swarm`.

## Addressing External ACP Agents

Do NOT use legacy `agentType: "acp:<id>"` or look for separate `acp.run` / `acp.send` actions — always address external ACP agents through the unified model system:

- **Main conversation & Profiles**: select `acp/<agentId>/<modelId>` (or a `tier/<id>` pointing to it) directly as the conversation model, Profile model, or global default model. You can switch freely between ordinary LLMs and ACP models within the same conversation.
- **Single delegation & workflows**: call `subagent({ model: "acp/<agentId>/<modelId>", effort?, nodeId?, cwd?, isolation?: "worktree", gate?, schema?, prompt })` or pass `model: "tier/<id>"`. When `nodeId` is omitted, `onAgentSpawn` (`priority: 250`) resolves the effective model inheritance chain (including `tier/*`) and pre-fills `agent.defaultNodeId` and same-node `agent.defaultCwd` before `builtin:worktree` runs.
- **Existing conversations never drift**: once a conversation exists, ACP turns ALWAYS execute strictly on that conversation's `(nodeId, cwd)` and never drift to `defaultNodeId`/`defaultCwd`.
- **Heterogeneous Swarm workers**: pass `model: "acp/<agentId>/<modelId>"` (or `tier/<id>`) to `swarm_dispatch_worker`. Workers run as standard Helmx conversations with `/api/mcp` board tools (requires the target ACP agent to support HTTP MCP and a reachable Hub URL on remote nodes).
- **Unified `hxr~` `/api/mcp` parity**: top-level conversations (`parentConversationId === undefined`) mount `/api/mcp` with a scoped in-memory `hxr~` token granting `core:*` public actions (minus permanent security denylist) plus `Profile.skills`-permitted business & orchestration plugins (workflow subagent/graph dispatch, swarm, worktree, plan, steps, tiers). Child subagent sessions preserve anti-recursion restrictions (excluding orchestration plugins such as swarm, workflow, acp, plan, worktree), while active Swarm workers receive their scoped blackboard actions via `helmx.external-mcp-extra-actions`. Self-mutation (`409 self_mutation_forbidden`) and Plan Mode write guards (`403`) always apply.
- **Capacity safety & FIFO queue**: human top-level MCP subagent/workflow dispatches default to background async execution so the parent ACP turn releases its pool slot immediately. Synchronous nested spawns targeting the same `agentId` as an active ancestor slot fail fast with `429 acp_nested_capacity_risk` when pool capacity would self-starve. Concurrent async/independent conversations wait in a cancellable FIFO queue per `agentId` until a slot frees up (aborted immediately on cancellation, or `429 acp_pool_capacity_timeout` if an explicit wait limit is configured).

## Public Actions (`run_action`, Action-First)

Inside Agent turns, call `run_action({ actionId, input })` (never shell out to `helmx acp` via `bash`):

- `builtin:acp.list` (`{}`) — list configured ACP agents (secrets omitted, only `secretEnvKeys`), `activeExecutions`, and `warmIdleProcesses`.
- `builtin:acp.probe` (`{ id?, nodeId?, cwd?, command?, args?, env? }`) — probe an ACP CLI on a target node to discover version, `resumable`, `loadable`, `supportsImages`, `supportsMcpHttp`, and `availableModels`.
- `builtin:acp.save` (`{ id, name, defaultNodeId?, defaultCwd?, command, args?, selectedModels, ... }`) — create or update an ACP agent configuration and refresh the `acp` model catalog (`409 acp_agent_busy` while active turns are running).
- `builtin:acp.remove` (`{ id }`) — remove an agent configuration, close warm idle processes, delete secrets, and refresh the `acp` model catalog (`409 acp_agent_busy` if active).
- `builtin:acp.park` (`{ agentId?, nodeId? }`) — gracefully close warm idle ACP processes without interrupting running executions.

## Security & Operational Guardrails

- **No stateless single-shot completion**: `acp/*` models declare `executionMode: 'agent_turn'` and `disableAutoCompaction: true`. Stateless `completeText` / compaction calls reject with `409 acp_stateless_completion_unsupported` (and compaction model config rejects with `400 compaction_model_unsupported`), never spawning an ACP CLI process.
- **No plaintext secrets in conversation context**: `builtin:acp.save` and `builtin:acp.probe` reject non-empty `secretEnv` when called from a conversation (`403 acp_secret_context_forbidden`). Configure secrets via the Web UI (`ACP Agents` screen) or terminal CLI (`helmx acp save`).
- **Side-effect non-replay**: if an ACP process faults after `session/prompt` has already been dispatched, the turn settles immediately to `error` without automatic retry so workspace side effects are never blindly replayed.
- **Honest node & MCP boundaries**: offline or draining remote nodes fail explicitly (`409 node_offline` / `503 node_draining`) and never fall back to `local`; remote nodes without a reported `hubUrl` never fall back to `127.0.0.1` (`mcpStatus: 'hub_url_missing'`).
- **Interactive questions**: ACP `elicitation` and `interaction_*` questions always prompt the user via `AskDoc`, even when `approvalMode` is `'auto'`.
- **In-run steer relay (standard ACP v1)**: mid-turn `steer` inputs (including promoted queued inputs) soft-cancel the active `session/prompt` via standard `session/cancel`, batch rapid steers, continue on the warm slot with a `<= 3 KiB` `<steered_turn_context>` (or transparently fall back to a fresh slot + handoff if cancel drain times out), and keep the same run alive until the final response settles. `followUp` inputs never trigger `session/cancel` and run after the steered turn finishes.
