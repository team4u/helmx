import { useMemo } from 'react'
import { asRecord, readNonEmptyString, useConversations, usePluginAction, usePluginContext, usePluginDoc, usePluginLocale } from '@helmx/plugin-client'
import { indexTriggerRuns, parseCronJobs, parseWebhooks } from './models.ts'
import { resolveLocalizedText } from '@helmx/ui'
import { TRIGGERS_COPY, triggersActionFailed } from './copy.ts'

export function useTriggerData() {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const actions = usePluginAction({
    // A validation or transport error may contain the secret-bearing request body.
    formatError: (err, actionId) => actionId === 'webhook_create'
      ? resolveLocalizedText(TRIGGERS_COPY.webhookCreateFailed, locale)
      : triggersActionFailed(actionId, err instanceof Error ? err.message : String(err), locale),
  })
  const crons = usePluginDoc<{ jobs?: unknown }>('crons')
  const webhooks = usePluginDoc<{ webhooks?: unknown }>('webhooks')
  // Tagged roots supply history and the highest-priority status across all runs.
  const conversations = useConversations()
  const jobs = useMemo(() => parseCronJobs(crons), [crons])
  const hooks = useMemo(() => parseWebhooks(webhooks), [webhooks])
  const runs = useMemo(() => indexTriggerRuns(conversations), [conversations])
  const trigger = (id: string, onSuccess: (runId: string | undefined) => void) => {
    void actions.run('cron_trigger', { id }, {
      key: `trigger:${id}`,
      onSuccess: (raw) => {
        const result = asRecord(raw)
        onSuccess(result?.['triggered'] === true ? readNonEmptyString(result, 'runId') : undefined)
      },
    })
  }
  return { ctx, locale, actions, jobs, hooks, runs, trigger, cronsLoading: crons === undefined, webhooksLoading: webhooks === undefined }
}
