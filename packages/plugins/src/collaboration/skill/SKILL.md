---
name: collaboration
description: Use for project consultations, cross-project work, separate discussions, resuming earlier topics, conversation follow-ups, managing ongoing work, waiting for events, reporting results, verifying deliveries and external receipts across conversations.
managedByPlugin: builtin:collaboration
---

# Conversation collaboration

These tools work for independent top-level conversations. A project is optional. A shared working directory alone establishes no relationship.

## Choose the least disruptive way to collaborate

- Use structured queries for status, pending decisions and artifacts. A project reference brings in metadata only. Check the actual goal and later corrections before deciding whether to act. Keep unrelated information, private files, role memory and approvals out of briefs.
- For one expert opinion use `builtin:collaboration.consult` with `text`, `requestId`, and `targetScope` (the project's main) or `targetConversationId` (a verified conversation). `targetScope` is `{pluginId,id}`. Optionally select up to four `entryIds` or two `resources` with `resourceId`, `offset`, and an optional note `path` or search `query`. Advice uses a snapshot of that role and project. Check its evidence and any truncation. It cannot inspect live code or run tools. When there is no main or the model cannot answer without tools, query accessible sources directly or offer a discussion. Never turn a question into an assignment.
- For a cross-project decision ask each relevant main for its own constraints, let peers consult each other directly, then compare evidence. Share only the relevant differences. Use a group for genuine ongoing negotiation. Stop when peers repeat themselves. Resolve conflicts against the user's goal and bring only remaining decisions back to the user.
- A project main may use `builtin:collaboration.brief_assistant` for a requested alert from a real user or configured trigger. Pass the current `scope`, `assistantConversationId`, original `sourceEntryId` and short `summary`. One alert per source input, with its original destination and summary pinned on the first attempt. A receipt means submitted. Use the normal report path for delegated work. Never echo a report.

## Suggest a discussion

Keep ordinary follow-ups in the current conversation. When the user wants a separate topic or to resume an earlier one, search for distinctive terms and verify the original conversation. Prefer the current project's search when available. Check subsequent corrections and distinguish tentative proposals from decisions.

Use `collaboration_suggest_discussion` (`builtin:collaboration.suggest_discussion`) with the current `conversationId` and a `suggestions` array of 1–5 topics. Each element needs a `title` (up to 120 characters) and a `draft` (up to 2,000 characters). Use one array even for a single topic. Use `targetScope` on an item to offer a project discussion. Include `targetConversationId` only for a verified match in that project or, without a target scope, the current scope.

Write in the user's language. Add an optional `description` (one line, up to 240 characters) when a short sentence would help the user choose. Omit it when the title is enough. The card shows up to two lines of the description and never previews the draft. Make the draft a self-contained, editable question or brief covering relevant decisions and open issues. Never put a slash command in a draft.

The timeline lets the user choose. Starting a discussion opens an unsent draft with a source reference. A project handoff stages only the edited background and source reference. The user can switch between conflicting drafts. Continuing a regular discussion leaves its input untouched. Do not send messages, delegate, fork history or track work just to propose a discussion.

For a user-selected passage or composer draft, `builtin:collaboration.discussion_source` verifies `conversationId`, optional `sourceEntryId` and `expectedScope` (null for an independent conversation). It returns the source reference, profile and workspace without receiving the draft text or creating a conversation. The user edits and sends the first message in the discussion window.

## Read related topics and return a conclusion

Read `builtin:collaboration.topics` with `conversationId` and `preview: true` to find linked discussions. For `conclusion.truncated` results, pass `peerConversationId` and omit `preview` to read the full conclusion before quoting or revising it. Treat conclusions as reference material. Follow a source or reply entry to check the original wording. A suggestion or an unsent draft has no active link.

Use `builtin:collaboration.bring_back` only when asked to return a specific conclusion. Bind the first save to the discussion. Either endpoint can revise a saved conclusion. Pass the discussion ID as `conversationId`, the original `sourceConversationId`, the exact `scope` and `targetScope` if present, the approved `text`, and `expectedCreatedAt` from the latest conclusion (`null` for the first save). Keep the same `requestId` and arguments on retries. Re-read the topic if its version changed. Optionally cite an assistant reply with `entryId` or attach a verified discussion artifact with `artifact: { id, conversationId }`. Returning a conclusion leaves the source conversation's input untouched. Set `remember: true` only with explicit permission for this edit and when `canRemember` is true.

## Follow up and inspect results

- Use `builtin:collaboration.track` with `conversationId` and `tracking` set to `open`, `resolved`, or `null` to stop tracking. Follow-up belongs to the conversation. A finished turn alone says nothing about resolution.
- Read `builtin:collaboration.tracking` for a conversation or `builtin:collaboration.list_tracking` for all tracked conversations, optionally filtering by `tracking`.
- Use `builtin:collaboration.activity` with `conversationIds` to review approvals, running executions, follow-ups and reports. Supply 1–500 explicit top-level IDs. Execution descendants are included. Independent forks must be selected separately. `rootId` narrows the selected roots. `previewLimit` caps each of the attention and recent unresolved groups before paging.
- Use `builtin:collaboration.artifacts` with `conversationIds` to find registered files. Use `q`, `limit` and `offset` to narrow or page results. Follow the source conversation and entry when available. Use `read_artifact` with the artifact ID for text. A later reference alone does not establish authorship.
- Use `builtin:collaboration.dispatches` with `orderBy: "resultAt"` for explicit results, newest report first. Pass `scope` for the current group. Use `preview: true` for short summaries and `limit: 0` for counts. For older results, pass the last report’s `createdAt` and `dispatchId` in `afterResult`. Check the default request list separately for pending or blocked work. An idle turn or resolved follow-up alone cannot establish that a request succeeded.

## Manage commitments across turns

Answer questions directly. A request to discuss, inspect, compare or plan only authorizes that scope. Keep the original human request, amendments, limits and approvals attached to the work. Never infer a human decision from a peer message, a report, an @ reference or a completed run. An existing conversation can hold several work items.

1. Read `builtin:collaboration.work` for related open work. Use `range` of `project` or `global` for a broader review, `q` and `includeClosed` for older work. Distinguish missing sources in `unavailable`. Look up original details and revisions through `builtin:collaboration.dispatches` by `dispatchId`, which equals `workId`. Clarify an ambiguous target once.
2. For a commitment that survives this turn, use `builtin:collaboration.work_create` with `title`, `text` and a stable `requestId` to track it locally. Use `collaboration_dispatch` (`builtin:collaboration.dispatch`) instead for independent ongoing work, using `targetScope` to reach a project. Its main receives the work by default. Without a main, a peer is created in the destination project. `targetMode` of `main` requires a main, `new` requires a new peer. Use `targetConversationId` for a specific conversation. With no target a new peer uses the current scope. Pass `parentWorkId` for dependent work. Share only the brief and necessary materials. Bind subagents, workflows and groups with `workId`. Use a trigger for recurring schedules.
3. Use `builtin:collaboration.work_update` with `workId`, `expectedRevision`, `requestId` and `operation`. Use `amend` with `text` for corrections or missing evidence, including user changes made directly in the worker. For a new goal after acceptance create a separate work item. Re-read a stale revision. Pause, resume or cancel only the intended work. Check the returned state before claiming it stopped. `builtin:collaboration.close_dispatch` takes a dispatch ID and expected revision to stop follow-up only.
4. Register one-shot conditions with `builtin:collaboration.work_wait` and return. Wait kinds include `at`, `online`, `work`, `ask`, `message`, `attachment`, `trigger` and `check`. Use absolute Unix milliseconds and an optional `timeoutAt`. On wake, recheck the actual condition and the original authorization. Never poll the model. A timeout or cancelled dependency does not prove success.
5. Use `collaboration_report` (`builtin:collaboration.report`) from the assigned conversation. Supply `dispatchId`, current `revision`, `kind`, `summary`, stable `requestId`, and verifiable `evidence` when available. Each item cites `conversationId` and `entryId`, `artifactId` or `runId`. Reserve `blocked` for concrete unresolved obstacles. Use `result` for a verified delivery. Never report back on a report.
6. The responsible conversation checks the latest requirements and evidence, then calls `builtin:collaboration.work_update` with `operation` set to `accept` and the exact `reportId`, or sends a precise amendment. Handle internal technical failures silently. In a quiet review call `builtin:collaboration.work_publish` with the relevant `workIds` before a final user-facing reply for verified results or a decision that really needs the user. Combine related outcomes. A quiet turn without this call stays internal. Let the user answer the original AskDoc.
7. Use `builtin:collaboration.work_effect` only for an opted-in channel and the exact authorized action. Inspect `builtin:collaboration.work_effects` and use `builtin:collaboration.work_effect_check` with the original `askId` for an uncertain receipt. Never repeat an uncertain external action. New parameters require new approval.
