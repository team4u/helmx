/**
 * Data / action / routing state for the `builtin:triggers` manager screen (Fast Refresh friendly).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import { useScreenDialog } from '@helmx/plugin-client'
import {
  encodeTriggerSelection, filterCronJobs, filterWebhooks, parseTriggerSelection, triggerDeleteKey,
  type TriggerDetailSelection, type TriggersManagerTab,
} from './models.ts'
import { useTriggerData } from './useTriggerData.ts'
import { triggersCronDeletedNotice, triggersCronTriggeredNotice, triggersWebhookDeletedNotice } from './copy.ts'

export type TriggersManagerScreenProps = ScreenProps & { inlineDialog?: boolean }

export function useTriggersManagerModel(props: TriggersManagerScreenProps) {
  const { ctx, locale, actions, jobs, hooks, conversations, runs, trigger, cronsLoading, webhooksLoading } = useTriggerData()
  const docsLoading = cronsLoading && webhooksLoading

  const hosted = typeof props.setParams === 'function'
  const [localTab, setLocalTab] = useState<TriggersManagerTab>('cron')
  const activeTab = hosted ? (props.params['tab'] === 'webhook' ? 'webhook' : 'cron') : localTab
  const setActiveTab = (next: TriggersManagerTab): void => {
    if (hosted) props.setParams({ tab: next === 'cron' ? undefined : next })
    else setLocalTab(next)
  }

  const [query, setQuery] = useState('')
  const filteredJobs = useMemo(() => filterCronJobs(jobs, query), [jobs, query])
  const filteredHooks = useMemo(() => filterWebhooks(hooks, query), [hooks, query])

  const dialog = useScreenDialog({
    param: 'trigger',
    hasItem: (raw) => {
      if (docsLoading) return true
      const parsed = parseTriggerSelection(raw)
      if (!parsed) return false
      return parsed.kind === 'cron' ? jobs.some((job) => job.id === parsed.id) : hooks.some((hook) => hook.id === parsed.id)
    },
    scope: props,
  })
  const selection = parseTriggerSelection(dialog.itemId)
  const selectionRef = useRef(selection)
  selectionRef.current = selection
  const [triggeredJob, setTriggeredJob] = useState<string | undefined>(undefined)
  const [pendingDelete, setPendingDelete] = useState<TriggerDetailSelection | null>(null)

  const selectedCron = selection?.kind === 'cron' ? jobs.find((job) => job.id === selection.id) : undefined
  const selectedWebhook = selection?.kind === 'webhook' ? hooks.find((hook) => hook.id === selection.id) : undefined
  const dialogVisible = selectedCron !== undefined || selectedWebhook !== undefined

  const wasDialogVisibleRef = useRef(false)
  useEffect(() => {
    if (wasDialogVisibleRef.current && !dialogVisible) setPendingDelete(null)
    wasDialogVisibleRef.current = dialogVisible
  }, [dialogVisible])

  useEffect(() => { setTriggeredJob(undefined) }, [selection?.kind, selection?.id])

  const triggerNow = (jobId: string, fromDetail = false): void => {
    if (fromDetail) setTriggeredJob(undefined)
    trigger(jobId, () => {
      if (fromDetail && selectionRef.current?.kind === 'cron' && selectionRef.current.id === jobId) setTriggeredJob(jobId)
      else ctx.notify(triggersCronTriggeredNotice(jobId, locale), 'info')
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
        key: triggerDeleteKey(target),
        onSuccess: () => {
          ctx.notify((isCron ? triggersCronDeletedNotice : triggersWebhookDeletedNotice)(target.id, locale), 'success')
          if (selectionRef.current?.kind === target.kind && selectionRef.current.id === target.id) dialog.close()
        },
      },
    )
  }

  return {
    actions, locale, cronsLoading, webhooksLoading,
    jobs, hooks, conversations, runs, activeTab, setActiveTab, query, setQuery, filteredJobs, filteredHooks,
    selectedCron, selectedWebhook, dialogVisible, selectedRuns: dialog.itemId ? runs.get(dialog.itemId) : undefined,
    openTrigger: (target: TriggerDetailSelection) => dialog.openItem(encodeTriggerSelection(target)),
    closeDialog: () => dialog.close(),
    triggerNotice: triggeredJob !== undefined && triggeredJob === selectedCron?.id ? triggersCronTriggeredNotice(triggeredJob, locale) : undefined,
    triggerNow, pendingDelete, requestDelete: setPendingDelete, confirmDelete,
  }
}

export type TriggersManagerModel = ReturnType<typeof useTriggersManagerModel>
