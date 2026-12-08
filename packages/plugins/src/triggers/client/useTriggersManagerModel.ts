/**
 * Data / action / routing state for the `builtin:triggers` manager screen.
 * Pure `.ts` hook module (Fast Refresh friendly).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ConversationSummary, HelmxLocale, ScreenProps } from '@helmx/protocol/browser'
import {
  useConversations,
  usePluginAction,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  useScreenDrawer,
  type UsePluginActionResult,
} from '@helmx/plugin-client'
import {
  encodeTriggerSelection,
  filterCronJobs,
  filterWebhooks,
  parseCronJobs,
  parseTriggerSelection,
  parseWebhooks,
  type CronJobRow,
  type TriggerDetailSelection,
  type TriggersManagerTab,
  type WebhookRow,
} from './models.ts'
import {
  triggersActionFailed,
  triggersCronDeletedNotice,
  triggersCronTriggeredNotice,
  triggersWebhookDeletedNotice,
} from './copy.ts'

export type TriggersManagerScreenProps = ScreenProps & { inlineDrawer?: boolean }

export interface TriggersManagerModel {
  actions: UsePluginActionResult
  locale: HelmxLocale
  cronsLoading: boolean
  webhooksLoading: boolean
  jobs: CronJobRow[]
  hooks: WebhookRow[]
  conversations: ReadonlyArray<ConversationSummary>
  activeTab: TriggersManagerTab
  setActiveTab: (tab: TriggersManagerTab) => void
  query: string
  setQuery: (query: string) => void
  filteredJobs: CronJobRow[]
  filteredHooks: WebhookRow[]
  selectedCron: CronJobRow | undefined
  selectedWebhook: WebhookRow | undefined
  drawerVisible: boolean
  openCron: (jobId: string) => void
  openWebhook: (hookId: string) => void
  closeDrawer: () => void
  triggerNow: (jobId: string) => void
  pendingDelete: TriggerDetailSelection | null
  requestDelete: (target: TriggerDetailSelection | null) => void
  confirmDelete: () => void
}

export function useTriggersManagerModel(props: TriggersManagerScreenProps): TriggersManagerModel {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const actions = usePluginAction({
    formatError: (err, actionId) =>
      triggersActionFailed(actionId, err instanceof Error ? err.message : String(err), locale),
  })
  const crons = usePluginDoc<{ jobs?: unknown }>('crons')
  const webhooks = usePluginDoc<{ webhooks?: unknown }>('webhooks')
  const conversations = useConversations()
  const jobs = useMemo(() => parseCronJobs(crons), [crons])
  const hooks = useMemo(() => parseWebhooks(webhooks), [webhooks])
  const docsLoading = crons === undefined && webhooks === undefined

  const [activeTab, setActiveTabState] = useState<TriggersManagerTab>(() =>
    props.params?.['tab'] === 'webhook' ? 'webhook' : 'cron',
  )
  const urlTab = props.params?.['tab']
  useEffect(() => {
    if (urlTab === 'webhook' || urlTab === 'cron') setActiveTabState(urlTab)
  }, [urlTab])

  const setActiveTab = (next: TriggersManagerTab): void => {
    setActiveTabState(next)
    props.setParams?.({ tab: next === 'cron' ? undefined : next })
  }

  const [query, setQuery] = useState('')
  const filteredJobs = useMemo(() => filterCronJobs(jobs, query), [jobs, query])
  const filteredHooks = useMemo(() => filterWebhooks(hooks, query), [hooks, query])

  const drawer = useScreenDrawer({
    param: 'trigger',
    hasItem: (raw) => {
      if (docsLoading) return true
      const parsed = parseTriggerSelection(raw)
      if (!parsed) return false
      return parsed.kind === 'cron'
        ? jobs.some((job) => job.id === parsed.id)
        : hooks.some((hook) => hook.id === parsed.id)
    },
    scope: props,
  })
  const selection = parseTriggerSelection(drawer.itemId)
  const selectionRef = useRef(selection)
  selectionRef.current = selection
  const [pendingDelete, setPendingDelete] = useState<TriggerDetailSelection | null>(null)

  const selectedCron = selection?.kind === 'cron' ? jobs.find((job) => job.id === selection.id) : undefined
  const selectedWebhook = selection?.kind === 'webhook' ? hooks.find((hook) => hook.id === selection.id) : undefined
  const drawerVisible = selectedCron !== undefined || selectedWebhook !== undefined

  const wasDrawerVisibleRef = useRef(false)
  useEffect(() => {
    if (wasDrawerVisibleRef.current && !drawerVisible) setPendingDelete(null)
    wasDrawerVisibleRef.current = drawerVisible
  }, [drawerVisible])

  const triggerNow = (jobId: string): void => {
    void actions.run('cron_trigger', { id: jobId }, {
      key: `trigger:${jobId}`,
      onSuccess: () => ctx.notify(triggersCronTriggeredNotice(jobId, locale)),
    })
  }

  const confirmDelete = (): void => {
    const target = pendingDelete
    if (!target) return
    setPendingDelete(null)
    const isCron = target.kind === 'cron'
    void actions.run(
      isCron ? 'cron_delete' : 'webhook_delete',
      { id: target.id },
      {
        key: `${isCron ? 'delete' : 'webhook-delete'}:${target.id}`,
        onSuccess: () => {
          ctx.notify((isCron ? triggersCronDeletedNotice : triggersWebhookDeletedNotice)(target.id, locale))
          if (selectionRef.current?.kind === target.kind && selectionRef.current.id === target.id) drawer.close()
        },
      },
    )
  }

  return {
    actions,
    locale,
    cronsLoading: crons === undefined,
    webhooksLoading: webhooks === undefined,
    jobs,
    hooks,
    conversations,
    activeTab,
    setActiveTab,
    query,
    setQuery,
    filteredJobs,
    filteredHooks,
    selectedCron,
    selectedWebhook,
    drawerVisible,
    openCron: (jobId) => drawer.openItem(encodeTriggerSelection({ kind: 'cron', id: jobId })),
    openWebhook: (hookId) => drawer.openItem(encodeTriggerSelection({ kind: 'webhook', id: hookId })),
    closeDrawer: () => drawer.close(),
    triggerNow,
    pendingDelete,
    requestDelete: setPendingDelete,
    confirmDelete,
  }
}
