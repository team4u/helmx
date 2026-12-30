import { CONVERSATION_STATUSES, SCHEMA_PRIMITIVES, pickDefinedFields, s, type ConversationSummary, type HelmxPluginContext, type Infer } from '@helmx/protocol'
import { canAccess } from '../resource-access.js'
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
      const byTag = new Map<string, TriggerRunSummary | undefined>()
      for (const kind of ['cron', 'webhook'] as const) {
        for (const trigger of sources[kind]()) {
          if (trigger.workflowPresetId !== undefined) continue
          if (profileId !== undefined && (trigger.mode === undefined || (trigger.profileId ?? DEFAULT_TRIGGER_PROFILE_ID) !== profileId)) continue
          byTag.set(triggerSourceTag(kind, trigger.id), undefined)
        }
      }
      // First match in history order is latest. Older (including archived) runs can still raise the alert.
      let remaining = byTag.size
      if (remaining) ctx.host.visitConversations({ level: 'top', sort: 'createdAt', visit({ id, tags, createdAt }) {
        let run: ConversationSummary | undefined
        for (const tag of tags) {
          let summary = byTag.get(tag)
          if (summary?.alerting === 'error' || !byTag.has(tag)) continue
          if (!run && !canAccess(() => { ctx.host.guardConversationAccess(id, 'read') })) break
          run ??= ctx.host.getConversation(id)
          const { status, pendingAskCount } = run
          if (!summary) {
            summary = { tag, latest: { id, createdAt, status, ...pickDefinedFields(run, 'lastError') } }
            byTag.set(tag, summary)
          }
          if (status === 'error') {
            summary.alerting = 'error'
            if (--remaining === 0) return false
          } else if (status === 'blocked' || pendingAskCount > 0) summary.alerting = 'blocked'
          else if (status === 'working') summary.alerting ??= 'working'
        }
      } })
      return { summaries: [...byTag.values()].filter(summary => summary !== undefined) }
    },
  })
}
