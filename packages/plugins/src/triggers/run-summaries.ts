import { CONVERSATION_STATUSES, SCHEMA_PRIMITIVES, pickDefinedFields, s, type ConversationSummary, type HelmxPluginContext, type Infer } from '@helmx/protocol'
import { DEFAULT_TRIGGER_PROFILE_ID, triggerSourceTag, type NormalizedTriggerTarget, type TriggerKind } from './contracts.js'

const RUN_SUMMARY = s.object({
  tag: s.string(),
  latest: s.object({
    id: SCHEMA_PRIMITIVES.safePositiveInt,
    createdAt: SCHEMA_PRIMITIVES.safeNonNegativeInt,
    status: s.enum(CONVERSATION_STATUSES),
    lastError: s.optional(s.string()),
  }),
  alerting: s.optional(s.enum(['error', 'blocked', 'working'] as const)),
})

export type TriggerRunSummary = Infer<typeof RUN_SUMMARY>
export type AlertingRunStatus = NonNullable<TriggerRunSummary['alerting']>

function alertingStatus(runs: readonly ConversationSummary[]): AlertingRunStatus | undefined {
  let status: AlertingRunStatus | undefined
  for (const run of runs) {
    if (run.status === 'error') return 'error'
    if (run.status === 'blocked' || run.pendingAskCount > 0) status = 'blocked'
    else if (run.status === 'working') status ??= 'working'
  }
  return status
}

type ConfiguredTrigger = NormalizedTriggerTarget & { id: string }

export function registerTriggerRunSummaries(ctx: HelmxPluginContext, sources: Record<TriggerKind, () => ConfiguredTrigger[]>): void {
  ctx.action({
    id: 'run_summaries',
    description: 'Read the latest tagged conversation run and strongest alert for each configured conversation trigger, optionally scoped to automated triggers bound to a profile. Includes archived runs.',
    inputSchema: s.object({ profileId: s.optional(s.string({ pattern: '^\\S+$', maxLength: 64 })) }),
    outputSchema: s.object({ summaries: s.array(RUN_SUMMARY) }),
    idempotent: true,
    readOnly: true,
    exposeToPrompt: false,
    handler: ({ profileId }) => {
      const summaries: TriggerRunSummary[] = []
      for (const kind of ['cron', 'webhook'] as const) {
        for (const trigger of sources[kind]()) {
          if (trigger.workflowPresetId !== undefined) continue
          if (profileId !== undefined && (trigger.mode === undefined || (trigger.profileId ?? DEFAULT_TRIGGER_PROFILE_ID) !== profileId)) continue
          const tag = triggerSourceTag(kind, trigger.id)
          // Use the same tagged roots, including archived runs, as the paged dialog.
          const runs = ctx.host.listConversations({ tag, level: 'top', sort: 'createdAt' })
          const latest = runs[0]
          if (!latest) continue
          const { id, createdAt, status } = latest
          const alerting = alertingStatus(runs)
          summaries.push({
            tag,
            latest: { id, createdAt, status, ...pickDefinedFields(latest, 'lastError') },
            ...(alerting !== undefined && { alerting }),
          })
        }
      }
      return { summaries }
    },
  })
}
