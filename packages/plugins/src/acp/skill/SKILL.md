---
name: acp
description: Use when delegating tasks to configured external ACP coding agents (agentType "acp:<id>") via subagent or SubagentWorkflow, or when inspecting/managing ACP agent configurations and warm process pools via builtin:acp actions.
managedByPlugin: builtin:acp
---

# External ACP Coding Agents (`builtin:acp`)

`builtin:acp` integrates standard ACP (Agent Client Protocol) coding CLIs (Claude Code, Codex, Antigravity, or any standard stdio ACP CLI) directly into Helmx's existing `subagent`, `SubagentWorkflow`, `isolation: 'worktree'`, `gate`, `schema`, and Swarm collaboration pipelines.

## Dispatching External ACP Agents

Do NOT look for separate `acp.run` or `acp.send` actions — always dispatch through existing orchestration tools:

- **Single delegation**: call `subagent({ agentType: "acp:<id>", model: "<whitelisted-model-id>", effort?, nodeId?, cwd?, isolation?: "worktree", gate?, schema?, prompt })`.
- **Node & working directory (`defaultNodeId` / `defaultCwd`)**: when `nodeId` is omitted, the agent's `defaultNodeId` is used. When `cwd` is omitted and the target node matches `defaultNodeId`, the agent's optional `defaultCwd` is used (overridden by explicit `cwd`, and never leaked across nodes). If targeting a remote node without a `defaultCwd` from another node, pass `cwd` explicitly.
- **Follow-up / cold resume**: call `subagent({ resume: "<executionId>", agentType: "acp:<id>", prompt })`. Do not change `nodeId` or `cwd` on resume (`409 resume_cwd_conflict`).
- **Model selection**: pass an exact model ID listed in `<available_acp_agents>`. Never pass Helmx `tier/*` references to ACP agents (`400 acp_model_not_allowed`).
- **Heterogeneous Swarm workers**: pass `agentType: "acp:<id>"` (with optional `nodeId` / `cwd` when overriding defaults) when recruiting an external worker into a Swarm collaboration group (requires the target ACP agent to advertise HTTP MCP `mcpCapabilities.http: true`).
- **Automatic Helmx MCP (`/api/mcp`) & `helmx_action`**: both `subagent` and Swarm automatically mount Helmx's `/api/mcp` server with a scoped in-memory `hxr~` token whenever the target ACP agent supports HTTP MCP and a reachable Hub URL exists. Permitted actions are synthesized from the parent/member `Profile.skills` (`undefined` = all active business/third-party plugins such as `builtin:notes`, `[]` = none, `[...]` = explicit allowlist; orchestration/governance plugins and Plan Mode write violations are excluded). When permitted actions exceed 12, non-`exposeAsTool` actions fold into the `helmx_action` meta-tool (its description lists the permitted plugins): call `{ discover: true, pluginId?, query? }` -> `{ actionId, describe: true }` (optional) -> `{ actionId, input }`.

## Public Actions (`run_action`, Action-First)

Inside Agent turns, call `run_action({ actionId, input })` (never shell out to `helmx acp` via `bash`):

- `builtin:acp.list` (`{}`) — list configured ACP agents (secrets omitted, only `secretEnvKeys`), `activeExecutions`, and `warmIdleProcesses`.
- `builtin:acp.probe` (`{ id?, nodeId?, cwd?, command?, args?, env? }`) — probe an ACP CLI on a target node to discover version, `resumable`, `loadable`, `supportsImages`, and `availableModels`.
- `builtin:acp.save` (`{ id, name, defaultNodeId?, defaultCwd?, command, args?, selectedModels, ... }`) — create or update an ACP agent configuration and its model whitelist.
- `builtin:acp.remove` (`{ id }`) — remove an agent configuration and close its warm idle processes (`409 acp_agent_busy` if executions are active).
- `builtin:acp.park` (`{ agentId?, nodeId? }`) — gracefully close warm idle ACP processes without interrupting running executions.
- `builtin:acp.inspect` (`{ executionId }`) — inspect live/persisted ACP tool calls, thought summary, output preview, and token usage.

## Security & Operational Guardrails

- **No plaintext secrets in conversation context**: `builtin:acp.save` and `builtin:acp.probe` reject non-empty `secretEnv` when called from a conversation (`403 acp_secret_context_forbidden`). Users must enter secret environment variables via the Web UI (`ACP Agents` screen) or terminal CLI (`helmx acp save`).
- **No `fork: true`**: external ACP runtimes cannot fork a native Helmx conversation (`400 unsupported_runtime`).
- **Honest node errors**: offline or draining remote nodes fail explicitly (`409 node_offline` / `503 node_draining`) and never fall back to `local`.
- **Interactive questions**: ACP `elicitation` and `interaction_*` questions always prompt the user via parent `AskDoc`, even when `approvalMode` is `'auto'`.
