import { useMemo, useReducer } from 'react'
import { asRecord, readNonEmptyString, usePluginAction, usePluginContext, usePluginDocState, usePluginLocale, usePluginQuery } from '@helmx/plugin-client'
import type { TriggerRunSummary } from '../run-summaries.js'
import { encodeTriggerSelection, parseCronJobs, parseWebhooks, selectByProfile } from './models.ts'
import { useTriggerRunRevision } from './run-data.ts'
import { resolveLocalizedText } from '@helmx/ui'
import { TRIGGERS_COPY, triggersActionFailed } from './copy.ts'

function useTriggerList<T>(name: 'crons' | 'webhooks', action: 'cron_list' | 'webhook_list') {
  const signal = usePluginDocState<number>(`${name}_revision`)
  const query = usePluginQuery<T>(action, {}, { revision: signal.data, enabled: signal.status === 'ready' })
  const error = signal.error ?? query.error
  return {
    data: query.data, error,
    status: error !== undefined ? 'error' : query.data === undefined ? 'loading' : 'ready',
    retry: signal.error !== undefined ? signal.retry : query.retry,
  }
}

export function useTriggerData(profileId?: string) {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const actions = usePluginAction({
    // A validation or transport error may contain the secret-bearing request body.
    formatError: (err, actionId) => actionId === 'webhook_create'
      ? resolveLocalizedText(TRIGGERS_COPY.webhookCreateFailed, locale)
      : triggersActionFailed(actionId, err instanceof Error ? err.message : String(err), locale),
  })
  const crons = useTriggerList<{ jobs: unknown[] }>('crons', 'cron_list')
  const webhooks = useTriggerList<{ webhooks: unknown[] }>('webhooks', 'webhook_list')
  const jobs = useMemo(() => {
    const rows = parseCronJobs(crons.data)
    return profileId === undefined ? rows : selectByProfile(rows, profileId)
  }, [crons.data, profileId])
  const hooks = useMemo(() => {
    const rows = parseWebhooks(webhooks.data)
    return profileId === undefined ? rows : selectByProfile(rows, profileId)
  }, [webhooks.data, profileId])
  const scope = useMemo(() => {
    const tags = new Set<string>()
    const revisions: string[] = []
    for (const [kind, rows] of [['cron', jobs], ['webhook', hooks]] as const) {
      for (const row of rows) {
        if (row.workflowPresetId !== undefined) continue
        tags.add(encodeTriggerSelection({ kind, id: row.id }))
        revisions.push(row.rev)
      }
    }
    return { tags, revision: JSON.stringify([[...tags], revisions]) }
  }, [jobs, hooks])
  const liveRevision = useTriggerRunRevision(scope.tags)
  const [manualRevision, refreshRuns] = useReducer(n => n + 1, 0)
  const summaryResponse = usePluginQuery<{ summaries: TriggerRunSummary[] }>('run_summaries', { profileId }, {
    enabled: scope.tags.size > 0,
    revision: `${scope.revision}:${liveRevision}:${manualRevision}`,
    retainData: true,
  })
  const entries = summaryResponse.data?.summaries
  const data = Array.isArray(entries) ? entries : undefined
  const summaryQuery = {
    data,
    error: summaryResponse.error ?? (summaryResponse.ready && data === undefined ? resolveLocalizedText(TRIGGERS_COPY.summariesError, locale) : undefined),
    retry: summaryResponse.retry,
  }
  const summaries = useMemo(() => new Map(data?.map(summary => [summary.tag, summary])), [data])
  const trigger = (id: string, onSuccess: (runId: string | undefined) => void) => {
    void actions.run('cron_trigger', { id }, {
      key: `trigger:${id}`,
      onSuccess: (raw) => {
        const result = asRecord(raw)
        if (result?.['conversationId'] !== undefined) refreshRuns()
        onSuccess(result?.['triggered'] === true ? readNonEmptyString(result, 'runId') : undefined)
      },
    })
  }
  return { ctx, locale, actions, jobs, hooks, crons, webhooks, summaries, summaryQuery, hasConversationTriggers: scope.tags.size > 0, manualRevision, trigger }
}
