---
name: triggers
description: Use when managing periodic cron schedules or inbound webhook endpoints via run_action (builtin:triggers actions).
managedByPlugin: builtin:triggers
---

# Triggers (Cron & Webhook)

Use `builtin:triggers` to schedule recurring prompts or directly run saved workflow presets (`cron_*`), or inspect/update/delete inbound HMAC-signed webhooks (`webhook_*`). Inside Agent turns, always call actions via `run_action({ actionId, input })` (or `run_action({ actionId, describe: true })` to inspect full schemas) — do not shell out to `helmx` via `bash`. Equivalent `helmx cron` / `helmx webhook` CLI commands are strictly for human terminals or external scripts (except `webhook_create`, which is intentionally CLI / HTTP / UI-only).

## Direct workflow targets

- Use `workflowPresetId` for a standalone run of a saved workflow preset. Load the `workflow` skill for preset discovery. Pick a preset with an absolute working directory and startup confirmation disabled. Check its execution target and arguments. Omit conversation settings and cron `text`.
- `notify` defaults to `inherit` on creation. This follows the preset and uses `auto` if the preset has no policy. Override with `always` for every result, `auto` for failures, aborts and successes with `notify: true`, or `never` for silent runs. Pending approvals still notify. On update, omit `notify` to keep the setting or set `inherit` to clear the override. Change notifications without resubmitting `workflowPresetId`.
- Set `passPayload: true` on a webhook only when the workflow declares `meta.inputSchema.properties.webhook`; its signed JSON becomes `args.webhook`.
- To guard against concurrent edits, pass the `rev` from the list action as `expectedRev` on updates. A `trigger_revision_conflict` means the trigger changed. Read the new configuration before editing again.
- Resubmitting `workflowPresetId` binds the current executable definition and preset settings. Review execution changes with the user before rebinding an existing schedule or endpoint.
- `cron_trigger` returns `runId` for a workflow target. Load the `workflow` skill for run history and inspection. Filter the workflow run list by `triggerKind` and `triggerId`, and inspect an individual run by `runId`. A successful trigger starts the run. The run status records its final outcome.

## Session isolation & delivery modes

For conversation targets, triggers default to **automated sessions** (`ownedBy: 'helmx'`, tagged `trigger` + `cron:<id>` / `webhook:<id>` + `trigger:isolated` / `trigger:dedicated`) so scheduled runs never interrupt or clutter human conversations:

- **`mode: "isolated"` (default)**: creates a fresh automated conversation per run under `profileId` (default `assistant`) and automatically prunes older settled runs beyond `keepLast` (default `10`, range `1..100`; active, blocked, and errored runs are never auto-deleted).
- **`mode: "dedicated"`**: reuses one persistent automated conversation dedicated to that trigger (`whenBusy: "followUp"`), ideal for stateful monitoring that remembers prior checks.
- **`targetConversationId: <id>`**: mutually exclusive with `mode` / `profileId` / `keepLast`; delivers into an explicit existing conversation with `whenBusy: "followUp"` (never interrupts an active turn with `steer`; fails loudly if deleted).

For requested project alerts, specify the user-designated return address as `replyToConversationId` alongside `targetConversationId`. Submit the target alone to remove the address. Webhook text cannot set this field.

When the user wants delivery to an existing conversation, specify its `targetConversationId`. A profile only selects the role for automated runs. The conversation opened by default and recent activity do not identify a recipient.

Scheduled cron ticks in automated modes (`isolated` / `dedicated`) skip overlapping fires while a previous run for that job is still `working` or `blocked` (recorded in `lastSkippedAt` / `lastSkipReason`).

## Cron actions (`run_action`)

Inside Agent turns, always call these actions via `run_action({ actionId, input })` — never shell out to `helmx cron` via `bash`:

- `builtin:triggers.cron_list` (`{}`) — list all cron jobs with `mode`, `nextRunAt`, `lastRunAt`, `lastError`, and `lastSkippedAt`. (CLI for terminals/scripts: `helmx cron list --json`)
- `builtin:triggers.cron_create` (`{ id, schedule, text?, workflowPresetId?, notify?, timezone?, description?, enabled?, catchUp?, mode?, profileId?, keepLast?, targetConversationId?, replyToConversationId? }`) — create a periodic cron job. (CLI for terminals/scripts: `helmx cron create`)
- `builtin:triggers.cron_update` (`{ id, expectedRev?, description?, schedule?, timezone?, text?, workflowPresetId?, notify?, enabled?, catchUp?, mode?, profileId?, keepLast?, targetConversationId?, replyToConversationId? }`) — update an existing cron job (at least one field besides `id` required; `description: ""` clears description; recomputes `nextRunAt` and reschedules timer while preserving run history). (CLI for terminals/scripts: `helmx cron update`)
- `builtin:triggers.cron_delete` (`{ id }`) — delete a cron job. (CLI for terminals/scripts: `helmx cron delete`)
- `builtin:triggers.cron_trigger` (`{ id }`) — manually deliver one trigger immediately (returns `{ triggered, conversationId }` or `{ triggered, runId }`). (CLI for terminals/scripts: `helmx cron trigger`)

- `builtin:triggers.run_summaries` (`{ profileId? }`) — read the latest tagged top-level conversation run and highest alert (`error`, `blocked`, `working`) for each configured conversation trigger with runs. Includes archived runs. Pass `profileId` to scope to automated triggers assigned to that profile. For conversation run history, call `core:conversations.list` with the trigger tag, `level: "top"`, `sort: "createdAt"`, and a bounded `limit`. Pass `nextCursor` as `cursor` for older runs.

### Cron authoring rules

- `schedule` is a standard 5-field periodic cron (`min hour day month weekday`, e.g. `"*/30 * * * *"`), not an arbitrary shell timer: each conversation delivery wraps `text` in `<external_event>`.
- `timezone` takes an IANA timezone name (e.g. `Asia/Shanghai`; defaults to `UTC`).
- `targetConversationId` is mutually exclusive with `mode`, `profileId`, and `keepLast`; `keepLast` is only valid in `isolated` mode.
- Make `text` self-contained (explicit task, paths, and conditions) because isolated runs start with a clean context.

## Webhook actions (`run_action`; `webhook_create` is CLI / HTTP / UI-only)

Inside Agent turns, call `webhook_list`, `webhook_update`, and `webhook_delete` via `run_action({ actionId, input })` — do not shell out to `helmx webhook` via `bash`:

- `builtin:triggers.webhook_list` (`{}`) — list configured webhook endpoints (metadata only, no secrets). (CLI for terminals/scripts: `helmx webhook list --json`)
- `builtin:triggers.webhook_update` (`{ id, expectedRev?, description?, workflowPresetId?, notify?, passPayload?, mode?, profileId?, keepLast?, targetConversationId?, replyToConversationId? }`) — update webhook metadata or delivery target without touching its stored secret (at least one field besides `id` required; `description: ""` clears description; `secret` cannot be passed; safe to call via `run_action`). (CLI for terminals/scripts: `helmx webhook update`)
- `builtin:triggers.webhook_delete` (`{ id }`) — delete a webhook endpoint and its stored secret. (CLI for terminals/scripts: `helmx webhook delete`)
- **Creating webhooks (`builtin:triggers.webhook_create`) is CLI / HTTP / UI-only**: its scope excludes all conversation contexts (`403`) so HMAC secrets never enter model conversation history. Ask the user to run `helmx webhook create` in their own terminal (or use the Web UI / HTTP API; supports `--mode isolated|dedicated`, `--profile-id`, `--keep-last`, or `--target-conversation-id`), then share the inbound endpoint URL and required signing headers: `x-helmx-signature: sha256=<hex>`, `x-helmx-timestamp: <unix-seconds>` (within ±300s), and `x-helmx-delivery-id: <1..128-id>` (`[A-Za-z0-9._:-]`), computing HMAC-SHA256 over `${timestamp}.${deliveryId}.${rawBody}` (exact raw request body bytes).
