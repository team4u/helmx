---
name: projects
description: Use when organizing Helmx projects, choosing a main conversation, searching project history, finding project artifacts, or reading shared resources.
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

## Organize conversations

Use `run_action({ actionId, describe: true })` to inspect schemas before editing resources or settings.

- `builtin:projects.create` only requires a unique `name`. For `builtin:projects.update`, send the latest `expectedUpdatedAt`. Supply the entire `resources` list when replacing it. Use `null` to clear optional defaults.
- `builtin:projects.attach` takes `projectId` and `conversationId` for a top-level conversation. Moving requires `fromProjectId` and makes the history searchable in the new project. `builtin:projects.detach` removes membership. Let active work settle before moving a conversation.
- `builtin:projects.set_main` selects a member to open when the user enters the project, or accepts `conversationId: null` to clear the optional main conversation. Pass `expectedMainConversationId: null` to assign only when no main conversation exists, or an ID to conditionally replace it. The first or most recent conversation does not automatically become main.
- `builtin:projects.archive` hides a project and `builtin:projects.restore` reopens it. `builtin:projects.delete` erases project data including project memory, preserving conversations, follow-ups and external resources.
