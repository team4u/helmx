---
name: model-tiers
description: Use when selecting or configuring semantic model tiers (tier/<id>), or when multi-model collaboration is independently warranted—routing, escalation, blind review, fork consultation, and templates.
managedByPlugin: builtin:tiers
---

# Model Tiers

Model tiers decouple **semantic capability tiers** (`tier/<id>`) from **concrete model IDs** (`provider/model`). A tier describes model capability and cost; it does not decide who owns or performs a task. First decide whether delegation has a clear benefit (the user explicitly requests collaboration, independent subtasks materially benefit from parallel execution, or a fresh context materially improves review). Otherwise, choose a suitable tier for the current conversation and do the work here. Do not delegate solely because another tier is a better fit or because an isolated worktree is required; use `worktree_attach_current` for the current conversation when available.

You can define your own tier names and save multiple switchable preset templates without modifying workflows, profiles, or prompts.

## Core Mechanics

1. **Symbolic in configuration & scripts, frozen on live instances**:
   - Saved workflow scripts, `Profile.model`, global `defaultModel`, and `compactionModel` may store `tier/<id>` references symbolically so switching a tier binding or applying a preset template upgrades future runs immediately.
   - When a conversation, subagent, or worker is created (or explicitly switched to a tier), Helmx resolves `tier/<id>` once and freezes the concrete `provider/model` + preset `thinkingLevel` onto that instance. This protects Prompt Cache hit rates and guarantees deterministic resume/reattach.
2. **Honest failure (never silent fallback)**:
   - If a referenced tier is missing or its underlying concrete model is disabled, execution fails explicitly (`404 model_tier_not_found` / `409 model_disabled`) instead of silently falling back to an unintended default model.
3. **Native runtimes only**:
   - `tier/<id>` works everywhere a native session model is accepted (subagent dispatch, workflow `agent()`, Swarm worker creation and `switch_worker_model`, `Profile.model`, global defaults, CLI).
   - Always pass `tier/<id>` via the **`model`** parameter—never in `agentType` or `profileId` (which select Profiles or external runtimes, not model tiers).
   - External CLI runtimes (e.g. `herdr:*`) manage their own models—never pass `model` to them.

## Discovering Active Tiers

- When auto-injection is enabled, active usable tiers appear directly in `<available_model_tiers>` with their `tier/<id>`, preset effort, and routing guidance.
- Otherwise (or to inspect saved templates and disabled/unavailable entries), query the live roster via `run_action({ actionId: "builtin:tiers.list", input: {} })` — do not shell out to `helmx` via `bash` (CLI for terminals/scripts: `helmx tiers list --json`).
- Always match tasks against the **actually configured tiers** rather than assuming fixed tier names exist.

## Tier Selection and Collaboration

Treat the following as conditional patterns, not a default workflow. Use tiers to choose model capability and cost. Only create another agent when the task independently warrants delegation; then select a tier that fits that agent's task.

### 1. Parallel Work and Independent Review
Use multiple tiers only when independent subtasks materially benefit from parallel execution, or a fresh context is important for a blind review. For example:
- Use a fast / high-quota tier when a delegated read-only reconnaissance task is worthwhile.
- Use a stronger reasoning tier when a delegated architecture analysis or difficult root-cause investigation is worthwhile.
- Use an implementation tier for a delegated, independently owned code slice; code isolation alone is not a reason to delegate because the current conversation can use `worktree_attach_current`.
- Use a separate review tier only when independent review materially reduces risk; do not add a reviewer by default.

### 2. Expert Consultation
When a consequential architecture decision genuinely benefits from an independent opinion, use a fresh context on a suitable reasoning tier. Otherwise, continue the analysis in the current conversation. Example:
- `subagent({ fork: true, model: "tier/<architect>", prompt: "Review the context and decide the cleanest architecture contract..." })`
- When coordinating an active Swarm group (when the `swarm` skill is available), use `swarm_dispatch_worker({ name: "architect", access: "readonly", forkFrom: "coordinator", model: "tier/<architect>", prompt: "Review the context and decide the cleanest architecture contract..." })` instead of `subagent`.
- Bring the concise decision back into the main session for implementation.

### 3. Escalation After Evidence
- **Deterministic workflows**: Use a workflow only when a fixed graph genuinely needs parallel branches, staged gates, reusable runs, or checkpoint replay. Start with a suitable tier and escalate on a real gate failure, using the diagnostics; a fixed sequence alone does not justify a workflow.
- **Peer Swarm**: Use Swarm only for open-ended multi-round collaboration. If a worker encounters a complex blocker, switch that worker to a stronger configured tier while preserving its context.

## Managing Tiers & Preset Templates (`run_action`)

Inside Agent turns, always call tier management actions via `run_action({ actionId, input })` (or `run_action({ actionId, describe: true })` to inspect full schemas) — do not shell out to `helmx` via `bash`. Equivalent `helmx tiers ...` CLI commands are strictly for human terminals or external scripts:

- `builtin:tiers.list` (`{}`) — list active tiers (with live availability), saved preset templates, and catalog injection state. (CLI for terminals/scripts: `helmx tiers list --json`)
- `builtin:tiers.set` (`{ id, model, thinkingLevel?, description? }`) — create or update one tier binding (`model` is a concrete `provider/model`; `thinkingLevel` accepts `"" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`). (CLI for terminals/scripts: `helmx tiers set --id <id> --model <provider/model> [--thinking-level <level>] [--description "..."]`)
- `builtin:tiers.remove` (`{ id, force? }`) — delete a tier binding (blocks with `409 model_tier_in_use` if referenced by defaults/profiles unless `force: true`). (CLI for terminals/scripts: `helmx tiers remove --id <id> [--force]`)
- `builtin:tiers.save_template` (`{ id, name, description?, tiers? }`) — save active tiers as a reusable preset template (omitting `tiers` snapshots the currently active tiers). (CLI for terminals/scripts: `helmx tiers save-template --id <tpl-id> --name "<title>" [--description "..."]`)
- `builtin:tiers.apply_template` (`{ id, force? }`) — switch the entire active tier roster to a saved preset template in one step (pass `force: true` to bypass in-use reference blocks). (CLI for terminals/scripts: `helmx tiers apply-template --id <tpl-id> [--force]`)
- `builtin:tiers.delete_template` (`{ id }`) — delete a saved preset template (does not affect currently active tiers). (CLI for terminals/scripts: `helmx tiers delete-template --id <tpl-id>`)
