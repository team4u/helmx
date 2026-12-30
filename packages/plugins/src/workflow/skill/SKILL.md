---
name: workflow
description: Use when delegating one subtask (subagent) or running a deterministic JS graph (SubagentWorkflow) with schemas, gates, worktrees, or replay. Not for open-ended peer negotiation.
managedByPlugin: builtin:workflow
---

# Workflow Orchestration

Use `builtin:workflow` for focused task delegation and deterministic multi-agent pipelines where the execution graph is known up front and branches pass structured results rather than negotiating peer-to-peer. The plugin owns the tools, actions, run ledger, background reports, and recovery semantics described here; when `isolation: "worktree"` is used and the sibling `builtin:worktree` plugin is enabled, load the `worktree` skill via `load_skill` for worktree inspection and cleanup.

## Choose the execution surface

- **Work directly in the current turn** by default. Delegate only when the user explicitly asks for delegation or multi-agent collaboration, independent subtasks clearly benefit from parallel execution, or a fresh context clearly improves the result (blind review, or unrelated code that would bloat this conversation); do not delegate just because a task is large, multi-step, or splittable. Needing an isolated worktree or branch is a workspace requirement, not a delegation reason: take a managed worktree for the current conversation itself (its attach action, when available) instead of delegating merely to obtain one. Background non-blocking is a delegation reason only in human conversations (`ownedBy="human"`), where delegated runs report back automatically; automation-owned sessions run `subagent` calls synchronously, so do not delegate there to keep the conversation responsive.
- **Use `subagent`** for **one** self-contained delegated task (focused research, blind review, or an isolated slice with a `gate`). It returns one business result plus independent execution metadata without script or board overhead. A blind review runs in a fresh context (no `fork`) with a self-contained brief carrying only the minimal evidence (diff or commit range, failing command with exit code and trimmed output, constraints) — see `references/subagents.md`; whether a review or consultation is worth starting at all is a routing decision, covered by the `model-tiers` skill when it is in `<available_skills>`.
- **Use `SubagentWorkflow`** when the topology can be written as a deterministic JavaScript graph up front **and** it genuinely needs parallel branches, staged `pipeline` gates, reusable saved definitions, or `resumeFromRunId` checkpoint replay; a fixed sequence of steps alone is not a reason—do the steps in the current turn. Use the native tool for the current conversation and `run_action` for explicit targets. Reserve CLI commands for terminals and scripts.
- **Prefer peer blackboard collaboration (`swarm`, if available in `<available_skills>`)** instead of `SubagentWorkflow` in a top-level human conversation when peers must hand off work back and forth across multiple review/fix rounds, negotiate cross-slice boundaries live, or reshape the squad mid-flight. Keep each board assignment with its team and avoid duplicate delegation.
- **Managed worktrees (`worktree`, if available in `<available_skills>`)**: when using `isolation: "worktree"`, load the `worktree` skill via `load_skill` for managed worktree inspection, merge checks, and safe cleanup rules; never invent a path, branch, or completion result. When the current conversation itself needs an isolated worktree (and no delegation is warranted), use the `worktree` plugin's attach action for this conversation instead of `subagent({ isolation: "worktree" })`.
- Use `run_action({ actionId, describe: true })` to inspect schemas. Never shell out to `helmx workflows` from an agent turn. Use `builtin:workflow.steer` / `workflow_steer` for guidance and `builtin:workflow.switch_model` / `workflow_switch_model` to switch a running native agent's model. Only single subagents support `restart: true` under the same `runId`.

## Selecting a target

- `builtin:workflow.run` and `builtin:workflow.save` use the current conversation by default. Set `conversationId` to choose another, or `standalone: true` for an independent run or file read. Any of `nodeId`, `cwd`, `profileId` selects standalone and excludes `conversationId`. Use `standalone: true` for presets with their own target. When overriding a preset or prior run’s node, supply an absolute `cwd` for the new node. Keep referenced launches conversation-bound for approval.
- Match results to `runId` and `source` in `builtin:workflow.inspect`. A late result belongs to its original input. Independent requests may run alongside an active board. Use distinct labels for intentional identical parallel calls within one request.
- `builtin:workflow.subagent` and `builtin:workflow.run_graph` accept a target parent `conversationId`. Background reports go there. Scoped tokens, directory restrictions, spawn limits, Plan Mode and self-mutation guards still apply.

## Workflows referenced in conversation

- An `@` workflow is a reference. Explain, compare, or discuss changes as requested. For a bare reference, offer help or clarify the user's goal. Read source only when needed via `builtin:workflow.get`.
- To run a referenced workflow at the user's request, pass `reference: "<saved name>"` and any known `args` to native `SubagentWorkflow`, `builtin:workflow.run_graph`, or `builtin:workflow.run`. This also applies to references from earlier messages. The approval card displays the execution target and lets the user edit the proposed arguments and fill in missing fields. After refusal, cancellation, expiry, or interruption, stop and wait for a new human request.

## Operating rules

- Load `references/dsl.md` before writing a non-trivial workflow script. It is the plugin-owned reference for the injected DSL, deterministic restrictions, schemas, and failure handling.
- When authoring reusable or parameterized workflows (`builtin:workflow.save` or runnable scripts), declare `meta.inputSchema` (`type: "object"`) with `default` values where sensible (engine auto-fills defaults uniformly on entry and skips `inPlaceResume`); the Workflow Library renders it as a form automatically. Prefer the rich controls listed in `references/dsl.md` (`format` pickers, enums, ranges, conditional fields) over flat free-text parameters.
- For date windows that move with the launch day (today, last week, last month, last N days), do not hard-code dates or read the clock inside the deterministic script: pass `dateRules` to `preset_save`, `run`, or `SubagentWorkflow`, and the Hub fills the declared `format: "date"` endpoints at launch (reruns and resumes reuse the recorded dates). Shape and rules: `references/dsl.md`.
- For a one-off inline script, set `meta.name` or pass a short `label` so the run is identifiable in the task panel.
- A human-owned conversation defaults workflow and subagent starts to background. The returned handle is **started, not completed**: continue any independent work, and once further progress depends on the result, briefly update the user and **end your turn** — never keep a turn open by polling, sleeping, or blocking on status/resume calls. When a background run settles, the host automatically delivers the report (waking an idle conversation, or steering/queuing it if busy).
- An automation-owned conversation defaults to synchronous execution. Do not request `background: true` there; it is rejected to prevent early settlement.
- In human-owned conversations, omit `background` for all `isolation: "worktree"` code edits, shell gates, or multi-step work (completion automatically steers results back to the parent for inspection, merging, or summarization); reserve `background: false` strictly for quick seconds-long read-only lookups.
- Concurrent identical `subagent` calls in the same parent conversation are rejected (`duplicate_subagent_call`); pass distinct `label` values when intentionally running multiple parallel attempts.
- Treat a returned run handle as started, not completed: never claim success before the terminal-state report arrives.
- Batch results may contain `null` after a branch failure. Check every result and report partial failure explicitly.
- Keep prompts and results JSON-serializable. Do not pass secrets into scripts or claim that a failed or uncertain execution succeeded.

## Worktrees and gates

- Where a change lives is a workspace requirement, not a reason to delegate: when this conversation should make the change itself but it must land in an isolated worktree or branch, take a managed worktree for the current conversation (the `worktree` plugin's attach action, if available) rather than spawning a subagent merely to obtain a worktree; detach when done.
- Give code-writing agents `isolation: "worktree"` and non-overlapping ownership—never pre-create a manual `git worktree add` and pass `cwd` to bypass managed allocation, and do not guess or hardcode worktree paths in prompts (`<worktree_context>` injects the allocated path and branch automatically). Keep the worktree until its diff has been inspected and merged or deliberately retained.
- Use `gate` for a real verification command in the agent's effective workspace. A non-zero exit is a failed node, not a reason to fabricate a pass. Deterministic constraints (tests, typecheck, lint) belong in `gate`, not in extra reviewer agents: add a reviewer only when an independent read of a specific risk materially reduces it, never one per convention category.

## Saved definitions and recovery (`run_action`)

Inside Agent turns, manage saved definitions and runs via `run_action({ actionId, input })` — do not shell out to `helmx workflows` via `bash`:

- **Save, list, read, or delete reusable definitions** (cross-conversation assets; duplicate names refuse unless `overwrite: true`):
  - `builtin:workflow.save` takes one source. Use inline `script`, `scriptPath` relative to the target directory, or `skill: { skillId, path }` subject to profile visibility. `name` defaults to `meta.name`. Offline remote reads fail. Find reference candidates with `builtin:workflow.complete_workflows` and optional `query`.
  - `builtin:workflow.list` (`{}`), `builtin:workflow.get` (`{ name }`), and `builtin:workflow.delete` (`{ name }`) — list, inspect source/metadata, or remove saved definitions. (CLI for terminals/scripts: `helmx workflows list --json`, `helmx workflows get <name> --json`, `helmx workflows delete <name>`)
- **Manage and run quick launch presets** (cross-device saved target + args bundles):
  - `builtin:workflow.preset_list` (`{}`), `builtin:workflow.preset_save` (`{ name, workflowName?, args?, dateRules?, notify?, id?, overwrite?, fromRunId? }`), and `builtin:workflow.preset_delete` (`{ id }`) — manage named launch presets; `fromRunId` clones target and unredacted args from an existing workflow run (redacted args are refused explicitly with `409 redacted_args_cannot_replay`). Launch a preset via `builtin:workflow.run` with `{ preset: "<id>", args?, dateRules?, notify? }` — explicit `args` merge onto the preset's saved args: nested objects declared in `meta.inputSchema.properties` merge recursively, while arrays, undeclared keys, and `null` replace wholesale, then defaults are completed and validated. Omitted `dateRules` inherit the preset's rules; passing them replaces the whole list (`[]` clears), and explicit `args` for a rule's endpoints must give both dates. (CLI: `helmx workflows presets`, `helmx workflows preset-save ... --date-rules <json>`, `helmx workflows preset-delete <id>`, `helmx workflows run --preset <id>`). Saved summaries expose `canRunWithoutArgs` (server-side, same path as an empty-args launch) to decide whether a definition can be run with no args; do not re-derive it from `required`/`default`.
  - `notify` controls standalone runs only. Set it on `preset_save` or override it once on a standalone `run`. Use `always` for all results and manual starts, `auto` for failures, aborts and successful results with `{ notify: true, message?: string }`, or `never` for silent runs. Approvals still notify. Without a preset policy, manual runs default to `always` and triggers to `auto`. Reruns, resumes and `fromRunId` inherit the recorded policy. Omit `notify` for conversation-bound runs.
- **Run Skill companion workflows directly without repeating script source**:
  - Pass `skill: { skillId, path }` directly to `SubagentWorkflow` or `builtin:workflow.run` (and nested `workflow({ skill: { skillId, path } }, args)` inside DSL scripts) to execute a Skill's companion `.js` workflow directly with full `meta.inputSchema` validation and resumable run snapshots, instead of copying hundreds of lines of JS into inline `script`.
- **Inspect, abort, fresh re-run, or checkpoint-replay runs**:
  - `builtin:workflow.runs` and `builtin:workflow.resume_failed` default to the current conversation. Choose one of `conversationId`, `standalone: true` or `all: true` to override it. Filter history with `status`, `q`, `savedName`, `presetId` or trigger fields. Check `skipped` after batch recovery. Use `builtin:workflow.inspect` or `builtin:workflow.abort` by `runId` across conversations. `builtin:workflow.mark_read` clears standalone notifications by `runId` or `all: true`.
  - Use `builtin:workflow.task_page` to read the task tree of a conversation (`{ conversationId?, before?, focusRunId? }`). The first page includes active tasks. Pass `nextCursor` as `before` for older finished tasks.
  - Use `builtin:workflow.child_links` with `{ conversationId?, pairs: [{ parentConversationId, parentToolCallId }] }` to look up child conversations for exact tool calls in that tree. Each result is `none`, `unique` (with `conversationId`), or `multiple`, in input order.
  - Use `rerunFromRunId` on `builtin:workflow.run` (`helmx workflows run --rerun-from-run-id <runId>`) for a **fresh re-run** copying the source script/definition, target, and unredacted args with a clean ledger (repeatable unlimited times; refuses redacted args unless `args` is explicitly supplied).
  - Use `resumeFromRunId` (on `SubagentWorkflow` or `builtin:workflow.run`) for ledger checkpoint replay. Completed actions require read access for delivery. Resume after restoring access to reuse the receipt. An unknown outcome blocks replay.
  - `agent(..., { resume })` continues an existing agent conversation. It is different from `resumeFromRunId` and should not be described as ledger replay.
  - Inspect failed runs before resuming. Do not double-trigger an automatic recovery or claim recovery when the underlying execution is unavailable.

## References

- `references/dsl.md`: injected JavaScript APIs, `meta.inputSchema` form controls and relative date rules, examples, determinism rules, limits, and replay behavior.
- `references/subagents.md`: `subagent` options, lifecycle defaults, external runtimes, worktree cleanup, and terminal/script CLI reference.
