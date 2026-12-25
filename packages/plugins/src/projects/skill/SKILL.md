---
name: projects
description: Use when organizing Helmx project conversations, suggesting or resuming independent discussions, searching project history, finding project artifacts, reading shared resources, or delegating and reporting across long-lived project conversations.
managedByPlugin: builtin:projects
---

# Helmx projects

## Resume shared work

Use `run_action({ actionId: "builtin:projects.current", input: {} })` to resolve the current conversation. A child inherits its root's project and has no direct membership. A shared working directory alone establishes no membership.

- Use `builtin:projects.list` to find a project by name. Pass `includeArchived: true` to include archives. Use `builtin:projects.get` with `projectId` to inspect instructions, defaults and resource IDs.
- Review `builtin:projects.activity` or `builtin:projects.conversations` with `projectId`. Use `rootId` for one member or `previewLimit` to bound each of the attention and recent unresolved lists. Check approvals, running work, follow-ups and recent reports. Idle work may still need a result.
- Search with `builtin:projects.search` and `{ projectId, q }`. Verify decisions in the original entries, including later corrections. For files and notes call `builtin:projects.read_resource` with `{ projectId, resourceId }` and pass `nextOffset` as `offset` to continue. A directory reference does not change the execution environment.
- Use `builtin:projects.artifacts` with `{ projectId, q?, limit?, offset? }` to find registered artifacts from project conversations and their execution descendants. Follow the source conversation and entry when available. Use `read_artifact` with the artifact ID to inspect text.
- A `noteScope` resource tracks a whole Notes vault (`folder` is empty) or one folder and its descendants. Use `builtin:projects.read_resource` with `projectId` and `resourceId` to list current entries. Add `query` to search only that scope, or `path` to read one Markdown note using its full vault-relative path. If `truncated` is true without `nextOffset`, follow `readMoreHint` to narrow the search. Never expand a failed or unavailable scope into an unscoped search. A scope counts as one resource, including future notes. When adding a scope, discover an active vault listing with `run_action({ discover: true, query: "vaults" })`. Use the selected vault’s `id`, `nodeId`, `path` as `vault`, `nodeId`, `vaultPath`. If that provider is unavailable, stop and report it.

## Suggest a discussion

Keep ordinary follow-ups in the current conversation. If a topic deserves a separate discussion or the user wants to resume an earlier one, search with `builtin:projects.search` using a few distinctive terms. Use `builtin:projects.activity` to verify the matching top-level conversation and check recent decisions. A child execution, a shared path or a vague title match alone is insufficient.

Use `projects_suggest_discussion` (`builtin:projects.suggest_discussion`) once with `projectId`, the current `conversationId` and a `suggestions` array of 1–5 distinct topics. Each element needs a `title` (up to 120 characters) and a `draft` (up to 2,000 characters). Include `targetConversationId` only for a verified existing conversation. Use a one-element array for a single topic. The draft should be a short, editable question in the user's language with only the relevant constraints and open issues. Keep proposals distinct from confirmed decisions. Never invent authorization to implement anything.

The Helmx timeline offers the user a choice. Starting a discussion opens an unsent draft with a source reference. Continuing an existing discussion opens it without modifying its draft. Do not substitute a direct link for this choice. The user may have moved either conversation since the proposal. Do not send, dispatch, track, fork history or wait for a report just to start a discussion.

## Organize conversations

Use `run_action({ actionId, describe: true })` to inspect schemas before editing resources or settings.

- `builtin:projects.create` only requires a unique `name`. For `builtin:projects.update`, send the latest `expectedUpdatedAt`. Supply the entire `resources` list when replacing it. Use `null` to clear optional defaults.
- `builtin:projects.attach` takes `projectId` and `conversationId` for a top-level conversation. Moving requires `fromProjectId` and makes the history searchable in the new project. `builtin:projects.detach` removes membership. Let active work settle before moving a conversation.
- `builtin:projects.set_main` selects a member to open when the user enters the project, or accepts `conversationId: null` to clear the optional main conversation. `builtin:projects.track` takes `tracking` equal to `open`, `resolved` or `null` to stop tracking.
- `builtin:projects.archive` hides a project and `builtin:projects.restore` reopens it. `builtin:projects.delete` erases project data including project memory and dispatch history, preserving conversations and external resources.

## Coordinate long-lived work

When the user asks you to delegate independent work and obtain a result, use `projects_dispatch` (`builtin:projects.dispatch`) from a project member. Include `projectId`, `text` and a stable `requestId`. Specify `targetConversationId` to continue a member or omit it to create one with optional `title`, `profileId` and `workspaceId`. Use `isolation: "worktree"` for isolated repository edits. Reuse the same arguments and request ID for retries. Admission starts the work. Continue independent work and let reports arrive without polling.

Use `projects_report` (`builtin:projects.report`) from the assigned target with `dispatchId`, `summary`, a stable `requestId` and `kind` equal to `blocked` for a concrete obstacle or `result` for completion. Include `entryId` for the evidence when available. A report does not create another assignment.

Inspect `builtin:projects.dispatches` when resuming or diagnosing delivery. Reports for a main conversation follow the current main. Other reports return to their source. Pending delivery can survive a busy, missing or approval-blocked recipient. `builtin:projects.close_dispatch` with `projectId` and `dispatchId` stops waiting and withdraws unplaced input. Running work continues.
