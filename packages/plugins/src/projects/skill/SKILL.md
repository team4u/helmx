---
name: projects
description: Use when organizing Helmx projects, coordinating project work, summarizing progress, verifying earlier decisions, searching project history, finding project artifacts, or reading shared resources.
managedByPlugin: builtin:projects
---

# Helmx projects

## Find a project from any conversation

- Resolve an explicit `@` project by `provider: "builtin:projects"` and its `id`. For a name or domain, use the short directory when present and `builtin:projects.complete_projects` with `query` to find an active project. Match confirmed facts and existing work. Ask once when multiple targets fit. Keep personal and unrelated requests in the current conversation.
- A reference may be one of several. It supplies context only. It never changes membership, cwd, memory ownership or launch approval. A request to compare projects authorizes a comparison only.
- For facts use the scoped queries below. When collaboration is available use its skill for professional opinions, joint decisions, delegations and editable handoffs. Use `{ "pluginId": "builtin:projects", "id": "<projectId>" }` as `targetScope`. A `messages` query with `range: "project"` and `scope` covers incoming and outgoing messages. Consultations run in a fresh temporary conversation. Naming an existing conversation selects its environment and a source for lookup. Validate results against the project and version that produced them.
- Leave durable decisions in the relevant project. When the user asks to remember a project rule, use the explicit project ID and confirm the write. Never put a project rule in personal memory because project storage is unavailable.

## Coordinate project work

- For a progress question, read project activity without `previewLimit`. Page with `limit` and `offset` as needed. Lead with decisions or approvals the user needs to handle, then unread results and running work. Link each item to its conversation or original entry. Use `targetConversationId` to locate an approval in a child. Mention incomplete coverage and unavailable execution sources. A status check never wakes peers or answers approvals.
- Use the collaboration skill when available. Look up requests with `scope` set to `{ "pluginId": "builtin:projects", "id": "<projectId>" }`. Recent results can include several requests from a single conversation. Check delivery, source entries and artifacts before claiming a test, merge or acceptance. Keep unresolved blockers visible even if another request succeeded.
- For an earlier decision, search distinctive terms, read the matching messages and check later corrections in the same project. Cite the deciding entry and distinguish an open proposal from an agreed decision. If several topics match, offer the verified choices. Leave existing drafts intact when continuing a discussion.
- Answer questions without starting work. A request to implement here authorizes work here. Before explicit delegation, check for outstanding requests and verify the target and environment. For a project spanning directories, check skills only in relevant environments, respecting directory restrictions. Confirm availability in the target conversation before relying on a skill.

## Resume shared work

Use `run_action({ actionId: "builtin:projects.current", input: {} })` to resolve the current conversation. A child inherits its root's project and has no direct membership. A shared working directory alone establishes no membership.

- Use `builtin:projects.list` to find a project by name. Pass `includeArchived: true` to include archives and `includeActivity: true` for counts and the latest conversation and approval targets. Use `builtin:projects.get` with `projectId` to inspect instructions, defaults and resource IDs.
- Review `builtin:projects.activity` or `builtin:projects.conversations` with `projectId`. Use `rootId` for one member. Activity order is `needs_attention`, `unread_done`, `running`, `idle`. Archived roots come last. `previewLimit` caps unarchived attention items and other unarchived topics separately before pagination. Quiet runs count as running. Check messages for outstanding replies. Temporary consultations stay out of history search and routine activity. Check pending questions and approvals even during a consultation.
- Search with `builtin:projects.search` and `{ projectId, q }`. Verify decisions in the original entries, including later corrections. For files and notes call `builtin:projects.read_resource` with `{ projectId, resourceId }` and pass `nextOffset` as `offset` to continue. To resolve a reference outside a conversation, supply an explicit `conversationId`. A directory reference does not change the execution environment.
- Use `builtin:projects.artifacts` with `{ projectId, q?, limit?, offset? }` to find registered artifacts from project conversations and their execution descendants. Follow the source conversation and entry when available. Use `read_artifact` with the artifact ID to inspect text.
- Use `builtin:projects.file_conversation` with `{ projectId, resourceId }` to find the preferred same-node conversation for a registered project file. A `null` conversation ID means no eligible member was found.
- A `noteScope` resource tracks a whole Notes vault (`folder` is empty) or one folder and its descendants. Use `builtin:projects.read_resource` with `projectId` and `resourceId` to list current entries. Add `query` to search only that scope, or `path` to read one Markdown note using its full vault-relative path. If `truncated` is true without `nextOffset`, follow `readMoreHint` to narrow the search. Never expand a failed or unavailable scope into an unscoped search. A scope counts as one resource, including future notes. When adding a scope, discover an active vault listing with `run_action({ discover: true, query: "vaults" })`. Use the selected vault’s `id`, `bindingId`, `nodeId`, `path` as `vault`, `bindingId`, `nodeId`, `vaultPath`. If that provider is unavailable, stop and report it.

## Organize conversations

Use `run_action({ actionId, describe: true })` to inspect schemas before editing resources or settings.

- `builtin:projects.create` only requires a unique `name`. For `builtin:projects.update`, send the latest `expectedUpdatedAt`. Supply the entire `resources` list when replacing it. Use `null` to clear optional defaults.
- Every top-level conversation belongs to one project. Pass `scope` with the project’s `pluginId` and `id` when creating it. Omitting `scope` selects `personal`. Choose `workspaceId` or explicit coordinates (`nodeId`, `cwd`). A fork inherits its source project and environment.
- Use `builtin:projects.move_candidates` with the destination `projectId` and optional `q` to find top-level conversations by title, ID, profile or directory. Pass `next` as `after` with the same search to continue.
- For `builtin:projects.move`, pass `conversationId`, the candidate’s current `projectId` as `fromProjectId`, and the destination `projectId`. Let work, queued inputs, approvals and delegations settle first. The destination gains searchable access to the whole tree’s history. Future turns use its instructions and memory. The execution environment stays unchanged.
- All project conversations are peers. For a new topic, check the project’s default profile and workspace. To resume a topic, verify the existing conversation and its project membership before opening it. Keep the source reference to bring back a conclusion.
- `builtin:projects.archive` hides a project and `builtin:projects.restore` reopens it. Before deletion, check the root count in `list` with `includeActivity: true` and `includeArchived: true`. `builtin:projects.delete` moves all conversations and their searchable history to `personal`, erases project data including memory, and preserves external resources. The default project can be renamed but cannot be archived or deleted.
