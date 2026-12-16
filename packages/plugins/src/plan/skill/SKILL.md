---
name: plan
description: Use for read-only Plan Mode (/plan, Ctrl+.) OR handing off / transferring a conversation or plan to another profile around a goal (/handoff [@<profileId>] <goal>, builtin:plan.handoff_draft + builtin:plan.handoff)—covers planning tools, self-contained drafts, AskDoc approval, goal-driven handoff drafts, and builtin:plan actions.
managedByPlugin: builtin:plan
---

# Plan Mode

Use `builtin:plan` for controlled read-only codebase exploration, structured requirement clarification, self-contained plan drafting, human AskDoc approval, artifact archival (`plan-v<N>.md`), and optional fresh-context / execution-model handoff.

## Eligibility & Entrypoints

- **Strict scope**: Plan Mode supports **top-level conversations** (`parentConversationId === undefined`, both `human` and `helmx`). Subagents reject `toggle`, `set_mode`, and `update_draft` with `400 plan_unsupported_conversation` (`get` returns `{ mode: "normal", awaitingApproval: false }`).
- **User entrypoints**: `/plan` or `/plan <task>` in Composer, `+` menu -> Plan Mode, `Ctrl+.`, or `run_action` with `builtin:plan.toggle` / `builtin:plan.set_mode` in normal mode (CLI for terminals/scripts: `helmx plan toggle --current` / `helmx plan set_mode --current --input '{"mode":"planning"}'`).

## Read-Only Planning Sandbox & Tools

While `mode === "planning"`, `before_turn` enforces a strict tool whitelist of **8 tools only**: `read`, `read_artifact`, `load_skill`, `ask_user`, `bash`, `run_action`, `plan_save`, and `plan_propose` (`update_steps` is NOT included in `/plan` mode). All file-editing and delegation tools (`write`, `edit`, `register_artifact`, `subagent`, `SubagentWorkflow`, `cleanup_worktree`, `update_memory`, `swarm_*`) are stripped until approval or exit.

1. **`bash` & `run_action` (model-level read-only planning constraints)**:
   - Native `bash` and `run_action` remain available during planning under model-level read-only constraints (no static shell validator).
   - Use `bash` strictly for read-only inspection, builds, typechecks, and tests (e.g. `rg`, `git status`/`log`/`diff`, test/build checks) — never modify workspace files, redirect output into files, create commits, or mutate external/host state.
   - Use `run_action` strictly for read-only queries (`discover: true`, `describe: true`, and read-only `list`/`get` status/inspection actions such as `builtin:plan.get`, `core:models.list`, `core:conversations.list`) — never invoke state-mutating actions during planning, and never shell out to `helmx` via `bash`.
2. **`ask_user({ title?, questions })`**:
   - Kernel built-in structured prompt tool (available in both normal and planning modes for top-level human conversations) to ask `1–4` clarifying questions (`single_select`, `multi_select`, `text`, or `confirm`).
   - Resolve blocking ambiguity in requirements, scope, or architecture tradeoffs via `ask_user` before calling `plan_propose` rather than leaving open questions inside the plan; for minor details, state your recommended default clearly under `User Review Required`.
3. **`plan_save({ title, markdown })`**:
   - Save or revise the conversation's plan draft (`title`: `1–120` chars; `markdown`: `1–98,304` UTF-8 bytes; redacted). Saving identical `title` and `markdown` (after redaction) is idempotent and leaves `draft.version` and the diff baseline unchanged; changing either increments `draft.version` and keeps `previousDraft` (anchored to `lastProposedVersion` across multiple pre-proposal edits after a `plan_propose`).
   - **Author self-contained, review-friendly drafts**: if the user approves with fresh-context handoff, prior exploration turns and file reads are cleared and the executor receives ONLY this Markdown. Include exact file paths, key symbol/API names, concrete step-by-step changes, edge cases/constraints, and exact verification commands, and structure clearly (omitting irrelevant sections for small tasks):
     - `## Goal`: concise problem statement, context, and expected outcome.
     - `## User Review Required`: highlight breaking changes, high-risk tradeoffs, or default assumptions using GitHub alerts (`> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`).
     - `## Proposed Changes`: group by package/component in dependency order and tag files with `[MODIFY]`, `[NEW]`, or `[DELETE]`. Link existing `[MODIFY]`/`[DELETE]` files as `[basename](repo/relative/path#L10-L20)` (full repo-relative path in the href); for `[NEW]` files that do not exist yet, use inline code with the full repo-relative path (never a file link). Add concise signature/`diff` snippets or a `mermaid` diagram when helpful.
     - `## Verification Plan`: split into `### Automated Tests` and `### Manual Verification` (when applicable).
   - **Do not duplicate the plan in chat**: the saved draft is already visible in the Plan workbench panel and composer tray; only highlight key tradeoffs or decisions needing user attention.
4. **`plan_propose({ summary })`**:
   - Submit the saved draft for human approval via `AskDoc` CAS (`summary`: `1–300` plain-text chars; triple-backtick code fences are rejected). Requires an existing saved draft and no other pending plan ask. Avoid repeating the full plan body in your chat reply.

## Approval Outcomes, Archival & Handoff

The `plan_propose` approval card offers `decision`, optional `executionProfileId` (active profiles, defaulting to the current conversation's profile), optional `executionModel` (+ `executionThinkingLevel`, preselected from plugin config `executionModel` when set), and optional `feedback`:

- **`approve_handoff` (default)**:
  - **Same profile** (unset or equal to the current conversation's profile): switches conversation model if `executionModel` is chosen, archives the latest draft as conversation artifact `plan-v<N>.md`, exits to `normal`, and returns `control.handoff` (up to 128 KiB) so the kernel records `pi.reset` and starts execution immediately in a fresh context.
  - **Different profile**: validates the target profile (exists & active), resolves `(nodeId, sourceCwd)` via `resolveSpawnTarget` (failing fast with `409 node_offline` if offline), validates `executionModel` / `executionThinkingLevel`, archives `plan-v<N>.md` on the source conversation, creates a fresh top-level `ownedBy: 'human'` conversation under the target profile, submits the self-contained handoff prompt, exits `planning` mode on the source conversation (without resetting it), and records `handoffConversationId` on `approved`.
- **`approve`**: switches conversation model if chosen, archives `plan-v<N>.md`, and exits to `normal` in the current context.
- **`revise` / `cancelled` / `superseded`**: stays in `planning` (unless the user explicitly exited plan mode) and creates no artifact. Sending a new human message while an ask is pending automatically supersedes the ask while keeping `planning` active.
- **Honest failure**: if target profile validation, node resolution (`409 node_offline`), or model switching (`409 model_disabled`, `404 model_tier_not_found`) fails, `plan_propose` returns an error, stays in `planning`, creates no artifact, and never falls back silently.
- **Human draft edits**: users can edit the draft directly in the Plan workbench panel (`update_draft`); approving archives the latest edited version.

## Goal-Driven Cross-Profile Handoff (`builtin:plan.handoff_draft` + `builtin:plan.handoff` & `/handoff`)

Use these whenever the user asks to **hand off / transfer** the current conversation or plan to another profile (default: the source conversation's own profile) so that profile takes over in a **new top-level `ownedBy: "human"` conversation**:

- **Never substitute `subagent` for a full-conversation handoff**: `subagent` spawns a child task that reports back to the current conversation and stays bound to the parent conversation's `Profile.restrictToCwd` boundary; `builtin:plan.handoff` hands the plan, a goal-focused briefing, or the bounded neutral `<upstream_context>` to an independent top-level conversation under the target profile (resolving its `(nodeId, cwd)` automatically—do not pass a manual `cwd`).
- **Arguments**: `/handoff [@<profileId>] <goal>` == `{ args }` or `{ profileId?, goal? }`. Only a leading `@token` names a profile; `@` inside the goal text stays text. `note` no longer exists—use `goal`.
- **Two-step when the user gives a goal** (a new goal always yields an editable draft, even when a plan already exists):
  1. `run_action({ actionId: "builtin:plan.handoff_draft", input: { args?: "@<profileId> <goal>", profileId?, goal? } })` (idempotent, read-only; allowed in planning mode) → `{ kind, goal, title, draft, profileId, nodeId, cwd, sources, ... }`. With a goal `kind === "goal"`: `draft` is a model-distilled briefing around the goal (early decisions, later corrections/reversals with the current state, verification evidence or an explicit "Unknown", inline `conversation:<id>#<entryId>` citations). An existing plan is only a bounded excerpt inside that briefing; read it in full via `read_artifact` / `builtin:plan.get` if the taker needs it.
  2. Show `draft` to the user (edit if they ask), then `run_action({ actionId: "builtin:plan.handoff", input: { profileId, draft, title, expectedNodeId: nodeId, expectedCwd: cwd } })`. The draft is sent verbatim; `expectedNodeId`/`expectedCwd` (from the draft output) are required and a changed target fails with `409 handoff_target_changed`—regenerate the draft instead of redirecting confirmed content. CLI parity: `helmx plan handoff_draft --current --goal "..." --json` then `helmx plan handoff --current --profile-id <id> --draft "..." --expected-node-id <id> --expected-cwd <dir>`.
- **No goal** (`/handoff @<profileId>` or `/handoff`): one call `run_action({ actionId: "builtin:plan.handoff", input: { profileId?, args? } })` hands off the existing plan verbatim or the neutral `<upstream_context>` excerpt without any model call; the same action without `draft` also works for a goal (one distillation on the server) when no human confirmation step is needed.
- **Honest failures**: `completeText` errors, an empty briefing, or citations outside the evidence fail with `502 handoff_distill_failed` before any conversation is created; offline target nodes fail with `409 node_offline`; a source without plan, turns, and goal fails with `400`. Never fabricate a briefing yourself or retry via `subagent`.
- **In `planning` mode**: `handoff_draft` is read-only and allowed; `handoff` is non-idempotent and blocked by the read-only planning guard (`403 action_read_only_violation`)—finish with `plan_save` + `plan_propose` (the user picks `executionProfileId` and approves `approve_handoff`) or ask the user to run `/handoff [@<profileId>] <goal>` directly in the composer.
- **Restricted source conversations (`Profile.restrictToCwd`)**: if `run_action("builtin:plan.handoff")` fails with `403 path_outside_workspace`, do **not** retry via `subagent` or workarounds—tell the user clearly and ask them to run `/handoff @<profileId> <goal>` directly in the composer.
- **After `builtin:plan.handoff` succeeds**: unlike composer `/handoff`, `run_action` does not auto-switch the user's screen while the new target conversation immediately starts executing. **Stop this turn without duplicating the handed-off work**, report the new conversation `#<conversationId>` (clickable in Web UI), target `profileId`, and `cwd`.

## Public Actions (`run_action`)

Inside Agent turns, always call actions via `run_action({ actionId, input })` (or `run_action({ actionId, describe: true })` to inspect schemas) — do not shell out to `helmx` via `bash`. During `planning` mode, `run_action` is reachable for read-only `builtin:plan.get`; state-mutating actions (`toggle`, `set_mode`, `update_draft`, `handoff`) are for `normal` mode, human UI, or external terminals/scripts. `conversationId` defaults to the current conversation (`--current` in CLI); passing a conflicting `conversationId` fails with `400 validation_error`:

- `builtin:plan.get` (`{ conversationId? }`) — read `PlanSessionView` (`mode`, `awaitingApproval`, `draft?`, `previousDraft?`, `approved?`); read-only and safe via `run_action` in both `normal` and `planning` modes. (CLI for terminals/scripts: `helmx plan get --current --json`)
- `builtin:plan.toggle` (`{ conversationId? }`) — toggle between `normal` and `planning` (exiting to `normal` cancels any pending plan ask; normal mode / human UI / external CLI only). (CLI for terminals/scripts: `helmx plan toggle --current`)
- `builtin:plan.set_mode` (`{ conversationId?, mode: "normal" | "planning" }`) — set mode explicitly (normal mode / human UI / external CLI only). (CLI for terminals/scripts: `helmx plan set_mode --current --input '{"mode":"planning"}'`)
- `builtin:plan.update_draft` (`{ conversationId?, title, markdown, expectedVersion? }`) — update draft title and markdown with optional optimistic concurrency check (`expectedVersion`; mismatch fails with `409 plan_draft_conflict`). Requires either `mode === "planning"` or an existing draft (normal mode / human UI / external CLI; inside planning turns use `plan_save`). (CLI for terminals/scripts: `helmx plan update_draft --current --input '{"title":"...","markdown":"..."}'`)
- `builtin:plan.handoff_draft` (`{ conversationId?, profileId?, goal?, args? }`, `idempotent: true`) — prepare the opening handoff message without creating anything: `kind: "goal"` (model-distilled briefing around the goal, always when a goal is given), `"plan"` (no goal, plan verbatim), or `"context"` (no goal, neutral excerpt). Returns the exact `draft`, suggested `title`, resolved `profileId` / `nodeId` / `cwd`, and `sources`. (CLI: `helmx plan handoff_draft --current [--profile-id <id>] [--goal "..."] [--args "..."] --json`)
- `builtin:plan.handoff` (`{ conversationId?, profileId?, goal?, args?, draft?, title?, expectedNodeId?, expectedCwd?, model?, thinkingLevel? }`) — create the target profile's new top-level `ownedBy: "human"` conversation and send either the confirmed `draft` verbatim (requires `expectedNodeId` + `expectedCwd` from `handoff_draft`; mismatch → `409 handoff_target_changed`) or the server-prepared opening (goal briefing → plan verbatim → neutral `<upstream_context>`). The target profile defaults to the source conversation's profile. Also exposed in Composer as `/handoff [@<profileId>] <goal>`. (CLI: `helmx plan handoff --current [--profile-id <id>] [--goal "..."] [--draft "..."] [--title <t>] [--expected-node-id <id>] [--expected-cwd <dir>] [--model <ref>] [--thinking-level <level>]`)
