---
name: projects
description: Use when organizing Helmx project conversations, resuming shared work, searching project history, reading project resources, or delegating and reporting across long-lived project conversations.
managedByPlugin: builtin:projects
---

# Helmx projects

## Resume shared work

Use `run_action({ actionId: "builtin:projects.current", input: {} })` to resolve the current conversation. A child inherits its root's project and has no direct membership. A shared working directory alone establishes no membership.

- Use `builtin:projects.list` to find a project by name. Pass `includeArchived: true` to include archives. Use `builtin:projects.get` with `projectId` to inspect instructions, defaults and resource IDs.
- Review `builtin:projects.activity` or `builtin:projects.conversations` with `projectId`. Check approvals, running work, follow-ups and recent reports. Idle work may still need a result.
- Search with `builtin:projects.search` and `{ projectId, q }`. Verify decisions in the original entries, including later corrections. For files and notes call `builtin:projects.read_resource` with `{ projectId, resourceId }` and pass `nextOffset` as `offset` to continue. A directory reference does not change the execution environment.

## Organize conversations

Use `run_action({ actionId, describe: true })` to inspect schemas before editing resources or settings.

- `builtin:projects.create` only requires a unique `name`. For `builtin:projects.update`, send the latest `expectedUpdatedAt`. Supply the entire `resources` list when replacing it. Use `null` to clear optional defaults.
- `builtin:projects.attach` takes `projectId` and `conversationId` for a top-level conversation. Moving requires `fromProjectId` and makes the history searchable in the new project. `builtin:projects.detach` removes membership. Let active work settle before moving a conversation.
- `builtin:projects.set_main` selects a member or accepts `conversationId: null` to clear the optional main conversation. `builtin:projects.track` takes `tracking` equal to `open`, `resolved` or `null` to stop tracking.
- `builtin:projects.archive` hides a project and `builtin:projects.restore` reopens it. `builtin:projects.delete` erases project data including project memory and dispatch history, preserving conversations and external resources.

## Coordinate long-lived work

For an independent conversation that will need future follow-ups, use `projects_dispatch` (`builtin:projects.dispatch`) from a project member. Include `projectId`, `text` and a stable `requestId`. Specify `targetConversationId` to continue a member or omit it to create one with optional `title`, `profileId` and `workspaceId`. Use `isolation: "worktree"` for isolated repository edits. Reuse the same arguments and request ID for retries. Admission starts the work. Continue independent work and let reports arrive without polling.

Use `projects_report` (`builtin:projects.report`) from the assigned target with `dispatchId`, `summary`, a stable `requestId` and `kind` equal to `blocked` for a concrete obstacle or `result` for completion. Include `entryId` for the evidence when available. A report does not create another assignment.

Inspect `builtin:projects.dispatches` when resuming or diagnosing delivery. Reports for a main conversation follow the current main. Other reports return to their source. Pending delivery can survive a busy, missing or approval-blocked recipient. `builtin:projects.close_dispatch` with `projectId` and `dispatchId` stops waiting and withdraws unplaced input. Running work continues.
