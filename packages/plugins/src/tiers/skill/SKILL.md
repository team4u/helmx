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

Use tiers to choose model capability and cost. These patterns are conditional, not a default workflow. Only create another agent when the task independently warrants delegation (the threshold in the opening paragraph), then select a tier that fits that agent's task. A second opinion beyond what the task itself needs — a consultation, or an extra review round — pays off only for a stuck loop, a consequential trade-off, or a high-risk change. Never make review a mandatory stage for every task, never run one reviewer per convention category (generic "check performance / security" prompts review shallowly), and never add a `consult` tool: reuse `subagent`, Swarm, and `gate`.

| Situation | Handle with | Tier fit |
| :--- | :--- | :--- |
| Routine question or implementation | Main agent, current turn | Whatever fits the task |
| One self-contained investigation | One `subagent` | Fast / high-quota tier |
| Consequential architecture trade-off | Independent consultation | Strong reasoning tier |
| Repeated failures or a local rut | Fresh-context analysis, told what was already tried | Strong reasoning tier |
| High-risk change before merge | Focused read-only review of that risk and diff | Review tier, only when an independent read materially reduces risk |
| Deterministic quality constraint | Automated tests and workflow `gate`, not a reviewer | — |
| Multi-round write ↔ review ↔ fix | Swarm writer / verifier loop | Implementation tier for writers, review tier for the verifier |

- **Fork or fresh context**: `fork: true` gives the child the parent's completed context — use it when judging needs the whole discussion; the child inherits the parent's framing and blind spots, so a fork is not a blind review. Without `fork` the child starts from zero history — use it for blind review or for escaping a rut, with a self-contained brief.
- **Minimal evidence brief**: state the decision or question, hard constraints, the smallest evidence that bears on it (commit range or diff, failing command with exit code and trimmed output, file paths — never whole logs), what was tried and failed when stuck, and the required output: a decision, the evidence behind it, and what remains unverified. Example: `subagent({ model: "tier/<architect>", prompt: "Decide whether <question>. Constraints: <...>. Evidence: git diff <sha>..<sha> in <path>. Tried: <...>. Return: decision, assumptions to verify." })` A consultation is an opinion, not evidence: check its claims against the code before acting.
- **Inside an active Swarm group** (`swarm` skill available): keep consultation on the board — the coordinator dispatches a `readonly` consultant via `swarm_dispatch_worker` (add `forkFrom: 'coordinator'` only when it needs the discussion context); a worker posts `review` / `blocker` to `coordinator` citing `#seq` with the evidence instead of spawning its own consultant. `readonly` is a task convention, not a sandbox: consultants report, the owner fixes.
- **Escalation after evidence**:
  - **Deterministic workflows**: use a workflow only when a fixed graph genuinely needs parallel branches, staged gates, reusable runs, or checkpoint replay; start on a suitable tier and escalate on a real gate failure using the diagnostics.
  - **Peer Swarm**: to unstick a worker, switch it to a stronger configured tier with `swarm_switch_worker_model`, preserving its context.

## Managing Tiers & Preset Templates (`run_action`)

Inside Agent turns, always call tier management actions via `run_action({ actionId, input })` (or `run_action({ actionId, describe: true })` to inspect full schemas) — do not shell out to `helmx` via `bash`. Equivalent `helmx tiers ...` CLI commands are strictly for human terminals or external scripts:

- `builtin:tiers.list` (`{}`) — list active tiers (with live availability), saved preset templates, and catalog injection state. (CLI for terminals/scripts: `helmx tiers list --json`)
- `builtin:tiers.replace` (`{ tiers, force? }`) — replace the whole active tier table atomically. Use `set` to change one binding.
- `builtin:tiers.set` (`{ id, model, thinkingLevel?, description? }`) — create or update one tier binding (`model` is a concrete `provider/model`; `thinkingLevel` accepts `"" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`). (CLI for terminals/scripts: `helmx tiers set --id <id> --model <provider/model> [--thinking-level <level>] [--description "..."]`)
- `builtin:tiers.remove` (`{ id, force? }`) — delete a tier binding (blocks with `409 model_tier_in_use` if referenced by defaults/profiles unless `force: true`). (CLI for terminals/scripts: `helmx tiers remove --id <id> [--force]`)
- `builtin:tiers.save_template` (`{ id, name, description?, tiers? }`) — save active tiers as a reusable preset template (omitting `tiers` snapshots the currently active tiers). (CLI for terminals/scripts: `helmx tiers save-template --id <tpl-id> --name "<title>" [--description "..."]`)
- `builtin:tiers.apply_template` (`{ id, force? }`) — switch the entire active tier roster to a saved preset template in one step (pass `force: true` to bypass in-use reference blocks). (CLI for terminals/scripts: `helmx tiers apply-template --id <tpl-id> [--force]`)
- `builtin:tiers.delete_template` (`{ id }`) — delete a saved preset template (does not affect currently active tiers). (CLI for terminals/scripts: `helmx tiers delete-template --id <tpl-id>`)
