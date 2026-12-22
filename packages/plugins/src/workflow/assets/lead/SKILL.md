---
name: lead
description: Use only for /skill:lead or an explicit request for the current assistant to plan and verify a task while one subagent implements it. Ordinary requests to delegate a subtask or hand off a conversation do not trigger this skill.
managedByPlugin: builtin:workflow
---

# Lead one implementation

Keep the current model. You own planning, decisions and final verification. Apply this arrangement only to the requested task and its corrections. The user continues working with you.

## Plan

- If the user supplied only the command, ask for the task. Answer questions and design requests directly. Respect read-only mode, pending approval and active peer collaboration. Do not start a worker in those cases.
- Check for an existing worker on this task before dispatch. Reuse it for changes. If the link is unclear, check the run history and workspace first.
- Inspect the relevant context, resolve consequential ambiguities and state the intended result and acceptance criteria. Consult the `workflow` skill and its `references/subagents.md` when available. If `subagent` is unavailable, explain the limitation. Proceed yourself only if the user allows direct execution.

## Choose the worker model

- Honor an explicit worker model or tier. If unavailable, explain why and obtain consent before substituting another.
- Otherwise match the work remaining after planning to the descriptions in `<available_model_tiers>`. Account for risk, independent judgment and user preferences. Among capable options, weigh speed and cost when supported by evidence. Never infer rank or price from names. A single suitable tier is enough, even if it uses your model.
- If the catalog is missing or insufficient, use the `model-tiers` skill when available to check live tiers. If none fit, use `core:models.list` and ask once about concrete choices for this task. Offer direct execution only when delegation is optional. Report unavailable options honestly. Leave saved settings unchanged.
- Briefly explain your choice. Set the `model` parameter of `subagent` to `tier/<id>` or the concrete model. Inherit the tier's preset effort unless the user specifies otherwise.

## Delegate and verify

- Dispatch one worker in a fresh context. Give it the objective, relevant facts, allowed scope, verification commands and conditions for reporting blockers. Require changes, test results and open issues in its report. Prohibit further delegation. Use a managed worktree for isolated edits.
- Keep the run ID, child conversation and working directory. A background handle only confirms startup. Finish independent work, then end the turn so the host can deliver the result. Do not poll or edit the worker's files concurrently.
- Send new instructions to a running native worker with `workflow_steer`. For corrections after settlement, call `subagent` with `resume` set to the latest settled run ID and only the new evidence and requested fixes. Keep the same workspace.
- Diagnose requirements, plan and environment before attributing a failure to the model. Reconsider it only with evidence. Get approval before changing a user-selected model or tier, materially changing cost or switching on uncertain grounds. Follow the workflow reference for in-place switches. Report failures explicitly.
- Inspect the actual changes and verification evidence yourself. Run missing checks. If blocked repeatedly without new evidence, explain the decision needed. Report results, remaining risks and where the work lives. Respect existing merge and release permissions.
