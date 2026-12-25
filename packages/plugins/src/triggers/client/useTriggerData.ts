import { useMemo } from 'react'
import { useConversations, usePluginAction, usePluginContext, usePluginDoc, usePluginLocale } from '@helmx/plugin-client'
import { indexTriggerRuns, parseCronJobs, parseWebhooks } from './models.ts'
import { triggersActionFailed } from './copy.ts'

export function useTriggerData() {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const actions = usePluginAction({
    formatError: (err, actionId) => triggersActionFailed(actionId, err instanceof Error ? err.message : String(err), locale),
  })
  const crons = usePluginDoc<{ jobs?: unknown }>('crons')
  const webhooks = usePluginDoc<{ webhooks?: unknown }>('webhooks')
  const conversations = useConversations()
  const jobs = useMemo(() => parseCronJobs(crons), [crons])
  const hooks = useMemo(() => parseWebhooks(webhooks), [webhooks])
  const runs = useMemo(() => indexTriggerRuns(conversations), [conversations])
  const trigger = (id: string, onSuccess: () => void) => {
    void actions.run('cron_trigger', { id }, { key: `trigger:${id}`, onSuccess })
  }
  return { ctx, locale, actions, jobs, hooks, conversations, runs, trigger, cronsLoading: crons === undefined, webhooksLoading: webhooks === undefined }
}
