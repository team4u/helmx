---
name: swarm
description: Use for open-ended multi-round peer collaboration on a shared blackboard, or to manage Swarm groups and workers across conversations.
managedByPlugin: builtin:swarm
---

# Swarm Multi-Agent Peer Collaboration

## 1. Activation

- Start a `builtin:swarm` group only in a top-level human conversation. Use it when peers need to share findings, review each other's work over several rounds or adapt roles as the task evolves.
- Handle small or sequential work directly. For a single independent task or a fixed pipeline, consider `subagent` or `SubagentWorkflow` respectively when available. For workspace isolation alone, use this conversation's managed worktree.
- `/skill:swarm <task>` or `/skill:swarm` activates or reuses the group and unlocks its tools in the same turn. For natural-language requests, call `swarm_create_group` first if no group is active. Set `objective` to share goals and constraints in wakeups and reports.
- Use the available `swarm_*` tools in agent turns. To change the active group's title or objective as coordinator, use `run_action({ actionId: "builtin:swarm.update_group", input: { title: "API review", objective: "Verify client and server changes" } })`. Omit unchanged fields. To list groups across conversations, use `run_action({ actionId: "builtin:swarm.list_groups", input: { status: "active" } })`. External agents use the corresponding MCP tools when available. Reserve `helmx swarm update-group` and `helmx swarm list-groups` for terminals and scripts.

### Managing another group

- Discover public actions with `run_action({ discover: true, pluginId: "builtin:swarm" })`. Native tool visibility follows your role. Omit selectors for the current group. Set `conversationId` on `builtin:swarm.create_group` to choose a top-level human coordinator. Use `builtin:swarm.complete_board_members` with `conversationId` and optional `query` for mention candidates.
- Get `groupId` from `builtin:swarm.list_groups`. Pass it to `board_read`, `board_status`, `board_post`, `update_group`, `dispatch_worker` or `close_group`. Address one worker by `workerConversationId` or `groupId` plus `name`. Check group and worker identity before changing state.
- External posts and briefs carry the actual source conversation. Never supply `from`. Scoped callers retain their assigned roles. Directory restrictions and Plan Mode apply. You cannot abort, restart or archive your own worker, including through group closure.

## 2. Coordinator responsibilities

- Recruit board peers through `swarm_dispatch_worker`. Independent requests may use subagents or workflows while the board is active. Avoid duplicate assignments and overlapping edits. Use board actions for existing members, including standby workers.
- You may make small edits, resolve conflicts and run necessary integration checks yourself. Use your own managed worktree when isolation is needed. Agree on file ownership before editing and avoid concurrent edits to the same files as workers.
- Prefer workers for time-consuming implementation, research, builds and tests so you can respond to users and unblock peers. For an independent review, give a `readonly` worker a self-contained brief without inherited history.

## 3. Assigning work

- Choose the number and roles of workers from the task and file boundaries. Respect `maxWorkersPerGroup` (default `12`, shown as `maxWorkers` in `<active_swarm_group>`). Work in batches and use `swarm_archive_worker` to free finished slots.
- Non-forked workers start without your chat history. In each `swarm_dispatch_worker` brief, list owned and off-limits files, essential context, acceptance checks and who should act next. Briefs are visible on `swarm_board_read`. Keep secrets out. Wakeups include the active peer roster.
- Dispatch starts a background turn by default. Use `wake: false` to put a reviewer on standby. The first wakeup includes the brief. For writers who depend on earlier merges, wait to allocate their worktree until the base is ready.
- Give authors and integration workers `access: 'readwrite', isolation: 'worktree'`. Use the assigned `<worktree_context>`. Never invent paths or bypass allocation with manual `git worktree add` and `cwd`.
- Reviewers may use `access: 'readonly', isolation: 'inherit'`. Readonly is a task convention. Inspect the author's `[worktree]` branch or path because your own base may lack their changes. Report issues to the author without editing files.
- Override `profileId`, `model`, `effort`, or `forkFrom` / `forkEntryId` as needed. Workers share the coordinator’s project. The environment defaults to the coordinator or fork source unless the runtime supplies a target. `local` selects the Hub. When switching nodes, supply an absolute `cwd` on the target node or use a matching runtime default. Keep writers on the same node for local merging.

## 4. Handoffs and reports

- Use `swarm_board_post` with `refs: [seq]` and cite `#seq` in the body. Avoid copying diffs or logs. For isolated workers, `handoff` and `done` attach a `worktreeSnapshot` with the branch, worktree ID and change summary.
- `wake: true` wakes everyone in `to`. Include only the next actors, without copying the coordinator or bystanders. Busy recipients receive coalesced wakeups after their turn. Skip empty acknowledgments.
- Assign tasks with `brief`. In a review loop the writer sends `handoff` to the reviewer. The reviewer sends `review` to the writer for fixes or `done` to `coordinator` on approval, citing the handoff `#seq`.
- Ask questions with `kind: 'comment', wake: true`. Passive `comment` defaults to `wake: false`. Escalate blockers with `kind: 'blocker'`. Only the system posts `stall`.
- `<swarm_board_report>` arrives immediately on `blocker` (including worker failures) or group-wide `stall` regardless of audience or wake. Posts to `coordinator` with `wake: true` also report immediately, except `done`, which waits for its sender's turn to settle. Review completed work while other peers run. If a report listed active workers who then finished passively, expect a catch-up report once all are idle.
- Peer handoffs, passive comments, intentional stops and pending approvals alone do not wake the coordinator. Use `swarm_board_status` for members, alerts and cursors, `swarm_board_read` for messages and `swarm_inspect_worker` for a member’s timeline and artifacts. When waiting for workers, update the user and end your turn without sleeping or polling.

## 5. Recovery and closure

- `swarm_switch_worker_model` accepts `name`, `model` (including `tier/<id>`), optional `effort`, `restart` and `prompt`. It preserves history and worktree holds. By default the next model request uses the new model without interrupting tools. Pending approval returns `409 ask_pending`. `restart: true` aborts the current turn and resumes immediately on the new model.
- Failed turns pause pending wakeups. Send a new `brief` or include `prompt` when switching models to resume with unread posts. `swarm_abort_worker` stops a worker and reports `settled` and `pausedWakeupCount`. Send a corrective `brief` with `wake: true` to resume or archive the idle worker.
- Archive finished idle workers after merging their work. Never close with `activeWorkingMembers` unless intentionally stopping the whole group with `abortRunning: true`. Once failures are handled, pass `acknowledgeError: true` when archiving or `acknowledgeWorkerErrors: true` when closing.
- Integrate and verify branches in your managed worktree or assign a worker for lengthy integration. Merge the verified result into the target before `swarm_close_group()` for automatic cleanup. To release holds and preserve modified branches for later merging, use `swarm_close_group({ keepWorktree: true })` and check `retainedWorktrees`.
- Where process scanning is unavailable, clean worktrees remain in `uncleanedWorktrees`. Use `allowUnverifiedUsage: true` only after confirming no process uses the directory. `force: true` discards uncommitted or unmerged work. Occupancy, ownership and lock checks still apply.
