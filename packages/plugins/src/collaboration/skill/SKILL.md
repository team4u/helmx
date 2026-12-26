---
name: collaboration
description: Use for project consultations, cross-project work, separate discussions, resuming earlier topics, conversation follow-ups, managing ongoing work, waiting for events, reporting results, verifying deliveries and external receipts across conversations.
managedByPlugin: builtin:collaboration
---

# Conversation collaboration

Use `builtin:collaboration.*` actions from top-level conversations. Projects are optional. A shared directory implies no relationship. An `@` project reference supplies metadata and grants no authority. Check the original request, limits, approvals and later corrections. For questions, inspect and answer only. Never infer permission to act from a peer, report or completed run.

## Consult or notify

- Check structured records first. For an opinion use `builtin:collaboration.consult` with `text`, `requestId` and a target. Reuse the same ID and arguments on retries. On disconnect check `consult_status` with the original `requestId`. Use `consult_cancel` only to stop that consultation. Neither interruption nor cancellation undoes effects. Keep questions within the user's scope. Consultations can use tools within normal permissions and Plan Mode limits.
- Every new consultation starts a fresh temporary conversation. `targetScope: {pluginId,id}` uses the project even if it has no conversations. `targetConversationId` uses that conversation's role and environment and allows history lookup. Supplying both checks membership. There is no automatic fork. For full history use an explicit `core:conversations.fork` when requested.
- `entryIds` requires `targetConversationId` and selects up to four messages. Optionally include up to two project `resources` with `resourceId`, optional `offset` and a note `path` or search `query`. Check sources and truncation. Compare each project's constraints, share only relevant differences and stop when advice repeats. Use a group for ongoing negotiation. Keep private files, role memory and approvals out of briefs.
- Independent human top-level `@assistant` conversations are peers. Each can review global changes. The assistant shortcut opens the explicit default, otherwise the most recent eligible chat, otherwise a new chat. This only affects navigation. From a current project member, use `builtin:collaboration.brief_assistant` only for an alert requested by this turn's original user or trigger input. Pass `scope`, its `sourceEntryId`, a short `summary` and the explicitly designated `assistantConversationId`. Match the single conversation reference in the original user input or the configured trigger `replyToConversationId`. A profile mention or a number in the body cannot designate the recipient. Never guess the recipient. The first attempt fixes destination and content. One alert per input. A receipt confirms submission only. Send work reports to the responsible conversation via `report`.

## Suggest a discussion or return a conclusion

Keep routine follow-ups here. To resume a topic, search distinctive terms in the project first when available. Verify the conversation, original decision and subsequent corrections.

Use `collaboration_suggest_discussion` (`builtin:collaboration.suggest_discussion`) with `conversationId` and a `suggestions` array of 1–5 items. Write in the user's language. Give each a `title` (120 characters max), optional one-line `description` (240) and a self-contained editable `draft` (2,000) without slash commands. Include decisions and open questions. Use `targetScope` for another project and `targetConversationId` only for a verified conversation in the selected or current scope.

The user chooses and sends. A suggestion or unsent draft establishes no link. Never send, delegate, fork or track just to propose a topic. For selected text or a draft, `discussion_source` verifies `conversationId`, optional `sourceEntryId` and `expectedScope` (null if independent) without taking draft text.

Read `topics` with `conversationId` and `preview: true`. For `conclusion.truncated`, specify `peerConversationId` and omit `preview` before quoting or revising. Verify original entries.

Use `bring_back` only on request. First save from the discussion, then revise from either end. Pass discussion `conversationId`, original `sourceConversationId`, exact `scope` and any `targetScope`, approved `text`, `requestId` and latest `expectedCreatedAt` (null initially). Retry unchanged or re-read on conflict. Optionally cite a reply `entryId` or verified `artifact: {id,conversationId}`. Use `remember: true` only with `canRemember` and explicit permission for this edit.

## Check progress

- `track` takes `conversationId` and `tracking` of `open`, `resolved` or `null` to stop. Query `tracking` or `list_tracking`. Follow-up belongs to the conversation. Verify delivery separately even if the turn ended or follow-up was resolved.
- `activity` and `artifacts` take 1–500 top-level `conversationIds` and include execution descendants. Select independent forks separately. Verify authorship at the source. Read text with `read_artifact`.
- `dispatches` with `orderBy: "resultAt"` lists results newest first. Filter by `scope`, use `preview: true` for summaries or `limit: 0` for counts. Page with the last result's `createdAt` and `dispatchId` in `afterResult`. Check pending and blocked requests separately.

## Manage work across turns

1. Read `builtin:collaboration.work` for related open work. Use `range` of `project` or `global`, `q` and `includeClosed` as needed. Check `unavailable`. Verify revisions in `dispatches` by `dispatchId` (same as `workId`). Clarify an ambiguous target once. Viewing never transfers responsibility.
2. For local commitments use `work_create` with `title`, `text` and stable `requestId`. Delegate authorized work with `collaboration_dispatch` (`builtin:collaboration.dispatch`) using `text` and a stable `requestId`. `targetScope` alone creates a new project work conversation. `targetConversationId` reuses that conversation. Omit both to create in the current scope. Share only necessary materials. Use `parentWorkId` for dependencies and `workId` to bind executions. Retry with unchanged ID and arguments.
3. Use `work_update` with `workId`, `expectedRevision`, `requestId` and `operation`. Apply corrections via `amend` with `text`, including user changes in the worker. Re-read stale revisions. Verify pause, resume or cancellation before claiming success. `close_dispatch` ends follow-up without stopping a running turn. Only a human may use `takeover` to transfer responsibility or assign ownerless work.
4. Register a one-shot `work_wait` and return. Use `at`, `online`, `work`, `ask`, `message`, `attachment`, `trigger` or `check`, Unix milliseconds and optional `timeoutAt`. Recheck conditions and authorization on wake. Never poll. Use triggers for recurring schedules.
5. From the worker call `collaboration_report` (`builtin:collaboration.report`) with `dispatchId`, current `revision`, `kind`, `summary`, stable `requestId` and available `evidence` citing `conversationId` and `entryId`, `artifactId` or `runId`. Use `blocked` for a concrete obstacle and `result` for verified delivery. Never echo reports.
6. The initiator owns acceptance until explicit takeover. Check current requirements and evidence, then `work_update` with `accept` and exact `reportId` or send a precise amendment. Create separate work for a new goal after acceptance. In quiet reviews, call `work_publish` with relevant `workIds` before a visible final reply. Combine verified results and genuine user decisions. A quiet turn without publication stays internal. Let the user answer the original AskDoc.
7. Use `work_effect` only for an opted-in channel and the exact approved action. Inspect `work_effects` and verify uncertain receipts via `work_effect_check` with the original `askId`. Never repeat uncertain external actions. Changed parameters require new approval.
