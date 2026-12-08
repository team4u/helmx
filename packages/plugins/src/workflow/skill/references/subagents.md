# Subagent and Runtime Reference

## `subagent`

Use the `subagent` tool for **one** self-contained delegated task (use `SubagentWorkflow` for fixed graphs that genuinely need parallelism, gates, reuse, or checkpoint replay; check `<available_skills>` when open-ended multi-round peer collaboration is needed, and never mix `subagent` with an active peer collaboration group). Required input is `prompt`; useful options include `label`, `agentType`, `fork`, `nodeId`, `cwd`, `isolation: "worktree"`, `model`, `effort`, `gate`, `schema`, `attachments`, `maxSubagentDepth`, `resume`, and `background`.

- **Work directly in the current turn by default.** Delegate only when the user explicitly asks for delegation or multi-agent collaboration, independent subtasks clearly benefit from parallel execution, a fresh isolated context clearly improves the result (blind review, or unrelated code that would bloat this conversation), or the change must land in an isolated worktree or branch (`isolation: "worktree"`); do not delegate just because a task is large, multi-step, or splittable.

- Use a short `label` so the task card and child conversation are identifiable.
- Human-owned conversations default to background. Keep working and wait for the automatic steer report; do not poll or sleep. The returned background handle is **started, not completed**—its text says so explicitly; wait for the automatic report instead of polling the run or calling `resume`.
- Automation-owned conversations default to synchronous execution. Explicit `background: true` is rejected for those callers; do not delegate there just to keep the conversation responsive, because the call blocks until the result returns.
- In human-owned conversations, omit `background` for all `isolation: "worktree"` edits, gates, and multi-step research even when the parent will later review, merge, or summarize the result (completion automatically steers results back); reserve `background: false` strictly for seconds-long lightweight read-only calls.
- Concurrent identical `subagent` calls within the same parent conversation are rejected (`duplicate_subagent_call`); pass distinct `label` values when intentionally launching multiple independent parallel attempts.
- `agentType` selects the child runtime: either a native Profile ID (lowercase `a-z`, `0-9`, hyphen from `<available_profiles>`, defaulting to `assistant` or inheriting the parent on `fork: true`) or a plugin-claimed external runtime `<namespace>:<kind>` (e.g. `herdr:agy`). Never pass a model tier (`tier/<id>`) or `provider/model` in `agentType`.
- `model` and `effort` override the native session model and reasoning effort: `model` accepts a configured semantic tier `tier/<id>` (see `<available_model_tiers>`) or a concrete `provider/model`; omit `effort` when passing `tier/<id>` to inherit the tier's preset thinking level, or pass an explicit `effort` (`off | minimal | low | medium | high | xhigh | max`) to override it. External CLI runtimes manage their own models—do not pass `model` to them.
- `fork: true` creates a native child from the parent's completed context. It cannot be combined with `resume` and is unsupported for external runtimes. By default, a forked child runs as a leaf (`maxSubagentDepth` equals its own child depth, stripping dispatch tools and injecting a `<forked_subagent_context>` boundary so inherited parent delegation instructions are not repeated); pass an explicit `maxSubagentDepth` within the inherited ceiling only when further nesting is intentionally needed.
- `maxSubagentDepth`: subtree spawn-depth ceiling (`1..5`, defaults to `1` so level-1 subagents are leaves by default and cannot spawn further subagents or workflows unless plugin config or explicit `maxSubagentDepth` `2..5` grants deeper nesting; subagents cannot raise their inherited ceiling).
- `nodeId` targets a specific compute node (overrides Profile/parent node; explicit `"local"` switches back to the Hub host; remote nodes require `cwd` or a compatible Profile `cwd`; mutually exclusive with `resume`).
- `isolation: "worktree"` allocates a managed Git worktree, injects `<worktree_context>`, and keeps the child branch and worktree after the run for inspection and merge before cleanup. Always use this for isolated code edits instead of manually running `git worktree add` and passing `cwd`.
- `resume` continues a finished subagent execution context using its `runId` (`wf_*`), `execution.conversationId`, or `executionId` (it is not the same as DSL workflow ledger replay). Never call `resume` on a still-running subagent — wait for its automatic steer report, or use `workflow_steer` on native subagents when mid-run guidance is needed.

The business result and execution metadata are separate. Preserve `conversationId`, `effectiveCwd`, and `worktree` when later inspection or cleanup needs them.

## Background control

Inside Agent turns, always use the dynamic `workflow_steer` model tool (exposed automatically while the current task tree has running background subagents) or `run_action({ actionId: "builtin:workflow.steer", input: { runId, text } })` — do not shell out to `helmx` via `bash` (CLI for terminals/scripts: `helmx workflows steer <runId> --text <guidance>`). Only target a running background subagent that belongs to the current task tree. The operation is guarded by ownership and the current execution watermark. A successful delivery means the guidance was sent, not that it has already been executed.

## Worktree inspection & cleanup

When `isolation: "worktree"` is used and the `worktree` skill is available in `<available_skills>`, load `worktree` via `load_skill({ skillId: "worktree" })` before inspecting, merging, or cleaning up managed worktrees — never delete a managed worktree with `rm -rf` or raw `git worktree remove`, and never shell out to `helmx` via `bash` inside Agent turns. Preserve `execution.worktree.id` from subagent execution metadata so you pass the authoritative `worktreeId` to the worktree inspection/cleanup actions or `cleanup_worktree` tool.

For ordinary conversation workspaces, use `git status`/`git diff` in `bash`, or discover read-only workspace inspection actions via `run_action({ discover: true, query: "workspace" })` when enabled.
