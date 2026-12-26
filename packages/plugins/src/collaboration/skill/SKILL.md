---
name: collaboration
description: Use for separate discussions, resuming earlier topics, conversation follow-ups, delegating work to independent conversations, reporting results, and reviewing activity or artifacts across conversations.
managedByPlugin: builtin:collaboration
---

# Conversation collaboration

These tools work for independent top-level conversations. A project is optional. A shared working directory alone establishes no relationship.

## Suggest a discussion

Keep ordinary follow-ups in the current conversation. When the user wants a separate topic or to resume an earlier one, search for distinctive terms and verify the original conversation. Prefer the current project's search when available. Check subsequent corrections and distinguish tentative proposals from decisions.

Use `collaboration_suggest_discussion` (`builtin:collaboration.suggest_discussion`) with the current `conversationId` and a `suggestions` array of 1–5 topics. Each element needs a `title` (up to 120 characters) and a `draft` (up to 2,000 characters). Use one array even for a single topic. Include `targetConversationId` only for a verified match.

Write in the user's language. Add an optional `description` (one line, up to 240 characters) when a short sentence would help the user choose. Omit it when the title is enough. The card shows up to two lines of the description and never previews the draft. Make the draft a self-contained, editable question or brief covering relevant decisions and open issues. Never put a slash command in a draft.

The timeline lets the user choose. Starting a discussion opens an unsent draft with a source reference. Continuing a conversation leaves its input untouched. Do not send messages, delegate, fork history or track work just to propose a discussion.

For a user-selected passage or composer draft, `builtin:collaboration.discussion_source` verifies `conversationId`, optional `sourceEntryId` and `expectedScope` (null for an independent conversation). It returns the source reference, profile and workspace without receiving the draft text or creating a conversation. The user edits and sends the first message in the discussion window.

## Read related topics and return a conclusion

Read `builtin:collaboration.topics` with `conversationId` and `preview: true` to find linked discussions. For `conclusion.truncated` results, pass `peerConversationId` and omit `preview` to read the full conclusion before quoting or revising it. Treat conclusions as reference material. Follow a source or reply entry to check the original wording. A suggestion or an unsent draft has no active link.

Use `builtin:collaboration.bring_back` only when asked to return a specific conclusion. Bind the first save to the discussion. Either endpoint can revise a saved conclusion. Pass the discussion ID as `conversationId`, the original `sourceConversationId`, the exact `scope`, the approved `text`, and `expectedCreatedAt` from the latest conclusion (`null` for the first save). Keep the same `requestId` and arguments on retries. Re-read the topic if its version changed. Optionally cite an assistant reply with `entryId` or attach a verified discussion artifact with `artifact: { id, conversationId }`. Returning a conclusion leaves the source conversation's input untouched. Set `remember: true` only with explicit permission for this edit and when `canRemember` is true.

## Follow up and inspect results

- Use `builtin:collaboration.track` with `conversationId` and `tracking` set to `open`, `resolved`, or `null` to stop tracking. Follow-up belongs to the conversation. A finished turn alone says nothing about resolution.
- Read `builtin:collaboration.tracking` for a conversation or `builtin:collaboration.list_tracking` for all tracked conversations, optionally filtering by `tracking`.
- Use `builtin:collaboration.activity` with `conversationIds` to review approvals, running executions, follow-ups and reports. Supply 1–500 explicit top-level IDs. Execution descendants are included. Independent forks must be selected separately. `rootId` narrows the selected roots. `previewLimit` caps each of the attention and recent unresolved groups before paging.
- Use `builtin:collaboration.artifacts` with `conversationIds` to find registered files. Use `q`, `limit` and `offset` to narrow or page results. Follow the source conversation and entry when available. Use `read_artifact` with the artifact ID for text. A later reference alone does not establish authorship.
- Use `builtin:collaboration.dispatches` with `orderBy: "resultAt"` for explicit results, newest report first. Pass `scope` for the current group. Use `preview: true` for short summaries and `limit: 0` for counts. For older results, pass the last report’s `createdAt` and `dispatchId` in `afterResult`. Check the default request list separately for pending or blocked work. An idle turn or resolved follow-up alone cannot establish that a request succeeded.

## Delegate long-lived work

Before delegating, check existing requests for the same work. Resume a matching conversation when requested. For multiple explicitly requested assignments, send each independent brief once with its own stable request ID. Keep admitted requests separate from failures and retry only the affected requests with the original arguments. Report uncertainty when delivery cannot be verified.

When the user asks you to delegate independent work and receive results, use `collaboration_dispatch` (`builtin:collaboration.dispatch`) with `text` and a stable `requestId`. Specify `targetConversationId` for an existing conversation. Verify its identity first, especially across projects. Send only the work brief and explicitly intended material. The target retains its own environment and instructions.

Omit the target to create a top-level peer. You can specify `title`, `profileId` and a `workspaceId` from the active scope. Use `isolation: "worktree"` for isolated repository edits. Reuse the same arguments and request ID on retry. Admission may queue the input until the target is available. Continue independent work and let reports arrive without polling.

Use `collaboration_report` (`builtin:collaboration.report`) only from the assigned target with `dispatchId`, `summary`, a stable `requestId` and `kind` equal to `blocked` for an obstacle or `result` for confirmed completion. Include a visible `entryId` from the assigned target for evidence when available. Wait until the assigned input has reached the conversation before reporting. Never treat a report as a new assignment. Never answer a user's approval for them.

Inspect `builtin:collaboration.dispatches` when resuming or diagnosing delivery. For a direct request, reports return to the sender. Requests routed through a group's main conversation follow the current main. Check actual delivery and recipient before claiming success. `builtin:collaboration.close_dispatch` with `dispatchId` stops waiting and withdraws unplaced input. Running work continues.
