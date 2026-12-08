---
name: workflow
description: Use when delegating one subtask (subagent) or running a deterministic JS graph (SubagentWorkflow) with schemas, gates, worktrees, or replay. Not for open-ended peer negotiation.
managedByPlugin: builtin:workflow
---

# Workflow Orchestration

Use `builtin:workflow` for focused task delegation and deterministic multi-agent pipelines where the execution graph is known up front and branches pass structured results rather than negotiating peer-to-peer. The plugin owns the tools, actions, run ledger, background reports, and recovery semantics described here; when `isolation: "worktree"` is used and the sibling `builtin:worktree` plugin is enabled, load the `worktree` skill via `load_skill` for worktree inspection and cleanup.

## Choose the execution surface

- **Work directly in the current turn** by default. Delegate only when the user explicitly asks for delegation or multi-agent collaboration, independent subtasks clearly benefit from parallel execution, a fresh context clearly improves the result (blind review, or unrelated code that would bloat this conversation), or the change must land in an isolated worktree or branch; do not delegate just because a task is large, multi-step, or splittable. Background non-blocking is a delegation reason only in human conversations (`ownedBy="human"`), where delegated runs report back automatically; automation-owned sessions run `subagent` calls synchronously, so do not delegate there to keep the conversation responsive.
- **Use `subagent`** for **one** self-contained delegated task (focused research, blind review, or an isolated slice with a `gate`). It returns one business result plus independent execution metadata without script or board overhead.
- **Use `SubagentWorkflow`** when the topology can be written as a deterministic JavaScript graph up front **and** it genuinely needs parallel branches, staged `pipeline` gates, reusable saved definitions, or `resumeFromRunId` checkpoint replay; a fixed sequence of steps alone is not a reason—do the steps in the current turn. Inside Agent turns, always use the native `SubagentWorkflow` tool (do not shell out to `helmx` via `bash`; use this, not peer boards, when orchestrating inside a child or automation-owned session); CLI commands are strictly for human terminals or external scripts.
- **Prefer peer blackboard collaboration (`swarm`, if available in `<available_skills>`)** instead of `SubagentWorkflow` in a top-level human conversation when peers must hand off work back and forth across multiple review/fix rounds, negotiate cross-slice boundaries live, or reshape the squad mid-flight. Commit to one orchestration track per task—do not mix ad-hoc `subagent` / `SubagentWorkflow` calls with an active peer collaboration board in the same top-level conversation.
- **Managed worktrees (`worktree`, if available in `<available_skills>`)**: when using `isolation: "worktree"`, load the `worktree` skill via `load_skill` for managed worktree inspection, merge checks, and safe cleanup rules; never invent a path, branch, or completion result.
- **Use `run_action` (or direct model tools)** for workflow management and run-control actions (`builtin:workflow.list`, `builtin:workflow.get`, `builtin:workflow.save`, `builtin:workflow.delete`, `builtin:workflow.preset_list`, `builtin:workflow.preset_save`, `builtin:workflow.preset_delete`, `builtin:workflow.runs`, `builtin:workflow.inspect`, `builtin:workflow.abort`, `builtin:workflow.run`, `builtin:workflow.steer` / `workflow_steer`, `builtin:workflow.switch_model` / `workflow_switch_model`, `builtin:workflow.resume_failed`) — inside Agent turns, always call via `run_action({ actionId, input })` (or direct model tools when exposed) and never shell out to `helmx workflows` via `bash`. Use `workflow_switch_model` to hot-switch a running subagent or DSL agent node's model/effort live (or pass `restart: true` on a running subagent to interrupt its current turn and resume immediately under the same `runId`). Call `run_action({ actionId, describe: true })` before using an unfamiliar action so nested schemas are read without side effects.

## Operating rules

- Load `references/dsl.md` before writing a non-trivial workflow script. It is the plugin-owned reference for the injected DSL, deterministic restrictions, schemas, and failure handling.
- When authoring reusable or parameterized workflows (`builtin:workflow.save` or runnable scripts), declare `meta.inputSchema` (`type: "object"`) with `default` values where sensible (engine auto-fills defaults uniformly on entry and skips `inPlaceResume`), and use rich JSON Schema controls when appropriate (`enum`, `type: "array"` with string `items.enum` or `items: { type: "string" }`, numeric `minimum`/`maximum`, and `type: "string"` with `format: "model" | "node" | "profile" | "directory" | "file"`).
- For a one-off inline script, set `meta.name` or pass a short `label` so the run is identifiable in the task panel.
- A human-owned conversation defaults workflow and subagent starts to background. Return the running handle and continue the conversation; do not sleep or poll. The terminal result is delivered as a steer follow-up. The returned handle text explicitly says **started, not completed**—wait for that automatic report instead of calling `resume` or polling the run.
- An automation-owned conversation defaults to synchronous execution. Do not request `background: true` there; it is rejected to prevent early settlement.
- In human-owned conversations, omit `background` for all `isolation: "worktree"` code edits, shell gates, or multi-step work (completion automatically steers results back to the parent for inspection, merging, or summarization); reserve `background: false` strictly for quick seconds-long read-only lookups.
- Concurrent identical `subagent` calls in the same parent conversation are rejected (`duplicate_subagent_call`); pass distinct `label` values when intentionally running multiple parallel attempts.
- Treat a returned run handle as started, not completed. Wait for the terminal-state report before claiming success.
- Batch results may contain `null` after a branch failure. Check every result and report partial failure explicitly.
- Keep prompts and results JSON-serializable. Do not pass secrets into scripts or claim that a failed or uncertain execution succeeded.

## Worktrees and gates

- Give code-writing agents `isolation: "worktree"` and non-overlapping ownership—never pre-create a manual `git worktree add` and pass `cwd` to bypass managed allocation, and do not guess or hardcode worktree paths in prompts (`<worktree_context>` injects the allocated path and branch automatically). Keep the worktree until its diff has been inspected and merged or deliberately retained.
- Use `gate` for a real verification command in the agent's effective workspace. A non-zero exit is a failed node, not a reason to fabricate a pass.
- When `isolation: "worktree"` is used and the `worktree` skill is available in `<available_skills>`, load `worktree` via `load_skill` for inspection, merge checks, and safe cleanup rules; never invent a path, branch, or completion result.

## Saved definitions and recovery (`run_action`)

Inside Agent turns, manage saved definitions and runs via `run_action({ actionId, input })` — do not shell out to `helmx workflows` via `bash`:

- **Save, list, read, or delete reusable definitions** (cross-conversation assets; duplicate names refuse unless `overwrite: true`):
  - `builtin:workflow.save` (`{ script | scriptPath | skill: { skillId, path }, name?, overwrite?, nodeId?, cwd? }`) — save a workflow definition from exactly one mutually exclusive source: inline `script`, cross-node `scriptPath` (resolved against the conversation's `(nodeId, cwd)` in-session, or standalone `nodeId`/`cwd` via EnvFabric—never falling back to local disk on offline remote nodes), or a companion script inside a visible Skill bundle via `skill: { skillId, path }` (e.g. `{ skillId: "my-skill", path: "workflows/review.js" }`; respects `Profile.skills` whitelist and active plugin ownership). `name` defaults to `meta.name`. (CLI for terminals/scripts: `helmx workflows save <file>`, `helmx workflows save --script-path <path> --node-id <id>`, or `helmx workflows save --skill '{"skillId":"...","path":"..."}'`)
  - `builtin:workflow.list` (`{}`), `builtin:workflow.get` (`{ name }`), and `builtin:workflow.delete` (`{ name }`) — list, inspect source/metadata, or remove saved definitions. (CLI for terminals/scripts: `helmx workflows list --json`, `helmx workflows get <name> --json`, `helmx workflows delete <name>`)
- **Manage and run quick launch presets** (cross-device saved target + args bundles):
  - `builtin:workflow.preset_list` (`{}`), `builtin:workflow.preset_save` (`{ id?, name, workflowName?, nodeId?, cwd?, profileId?, args?, confirmBeforeRun?, overwrite?, fromRunId? }`), and `builtin:workflow.preset_delete` (`{ id }`) — manage named launch presets; `fromRunId` clones target and unredacted args from an existing workflow run (redacted args are refused explicitly with `409 redacted_args_cannot_replay`). Launch a preset via `builtin:workflow.run` with `{ preset: "<id>", args? }` (CLI: `helmx workflows presets`, `helmx workflows preset-save ...`, `helmx workflows preset-delete <id>`, `helmx workflows run --preset <id>`).
- **Run Skill companion workflows directly without repeating script source**:
  - Pass `skill: { skillId, path }` directly to `SubagentWorkflow` or `builtin:workflow.run` (and nested `workflow({ skill: { skillId, path } }, args)` inside DSL scripts) to execute a Skill's companion `.js` workflow directly with full `meta.inputSchema` validation and resumable run snapshots, instead of copying hundreds of lines of JS into inline `script`.
- **Inspect, abort, fresh re-run, or checkpoint-replay runs**:
  - Use `builtin:workflow.runs` (`{ conversationId?, savedName?, presetId?, standalone?, status?, limit? }`), `builtin:workflow.inspect` (`{ runId }`), `builtin:workflow.abort` (`{ runId }`), and `builtin:workflow.resume_failed` (`{ conversationId? | standalone? | all? }`) to inspect and control runs. (CLI for terminals/scripts defaults to standalone when `--current` / `--conversation-id` are omitted: `helmx workflows runs --standalone --json`, `helmx workflows run <nameOrFile> --args-file - --wait --result-only`, `helmx workflows inspect <runId> --json`, `helmx workflows abort <runId>`, `helmx workflows resume-failed --standalone`)
  - Use `rerunFromRunId` on `builtin:workflow.run` (`helmx workflows run --rerun-from-run-id <runId>`) for a **fresh re-run** copying the source script/definition, target, and unredacted args with a clean ledger (repeatable unlimited times; refuses redacted args unless `args` is explicitly supplied).
  - Use `resumeFromRunId` (on `SubagentWorkflow` or `builtin:workflow.run`) for ledger checkpoint replay. Completed idempotent nodes are reused without re-execution; uncertain side effects are refused explicitly.
  - `agent(..., { resume })` continues an existing agent conversation. It is different from `resumeFromRunId` and should not be described as ledger replay.
  - Inspect failed runs before resuming. Do not double-trigger an automatic recovery or claim recovery when the underlying execution is unavailable.

## References

- `references/dsl.md`: injected JavaScript APIs, examples, determinism rules, limits, and replay behavior.
- `references/subagents.md`: `subagent` options, lifecycle defaults, external runtimes, worktree cleanup, and terminal/script CLI reference.
