/**
 * Data / action / routing state for the `builtin:triggers` manager screen (Fast Refresh friendly).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import { useScreenDialog } from '@helmx/plugin-client'
import {
  encodeTriggerSelection, filterCronJobs, filterWebhooks, parseTriggerSelection, triggerDeleteKey,
  type CronJobRow, type TriggerDetailSelection, type TriggersManagerTab, type WebhookRow,
} from './models.ts'
import { useTriggerData } from './useTriggerData.ts'
import { triggersCronDeletedNotice, triggersCronTriggeredNotice, triggersWebhookDeletedNotice } from './copy.ts'

export type WorkflowTriggerEditor = { kind: 'cron'; job?: CronJobRow } | { kind: 'webhook'; webhook?: WebhookRow }

export type TriggersManagerScreenProps = ScreenProps & { inlineDialog?: boolean }

export function useTriggersManagerModel(props: TriggersManagerScreenProps) {
  const { ctx, locale, actions, jobs, hooks, crons, webhooks, summaries, summaryQuery, hasConversationTriggers, manualRevision, trigger } = useTriggerData()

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
      if (raw === 'new-cron' || raw === 'new-webhook') return true
      const parsed = parseTriggerSelection(raw.startsWith('edit:') ? raw.slice(5) : raw)
      if (!parsed) return false
      return parsed.kind === 'cron'
        ? crons.data === undefined || jobs.some((job) => job.id === parsed.id)
        : webhooks.data === undefined || hooks.some((hook) => hook.id === parsed.id)
    },
    scope: props,
  })
  const editing = dialog.itemId?.startsWith('edit:') === true
  const selection = parseTriggerSelection(editing ? dialog.itemId?.slice(5) : dialog.itemId)
  const selectionRef = useRef(selection)
  selectionRef.current = selection
  const itemIdRef = useRef(dialog.itemId)
  itemIdRef.current = dialog.itemId
  const [triggered, setTriggered] = useState<{ jobId: string; runId?: string }>()
  const [pendingDelete, setPendingDelete] = useState<TriggerDetailSelection | null>(null)

  const selectedCron = selection?.kind === 'cron' ? jobs.find((job) => job.id === selection.id) : undefined
  const selectedWebhook = selection?.kind === 'webhook' ? hooks.find((hook) => hook.id === selection.id) : undefined
  const dialogVisible = !editing && (selectedCron !== undefined || selectedWebhook !== undefined)
  const [openedEditor, setOpenedEditor] = useState<string>()
  const editor: WorkflowTriggerEditor | undefined = dialog.itemId === 'new-cron' ? { kind: 'cron' }
    : dialog.itemId === 'new-webhook' ? { kind: 'webhook' }
      : editing && selectedCron?.workflowPresetId ? { kind: 'cron', job: selectedCron }
        : editing && selectedWebhook?.workflowPresetId ? { kind: 'webhook', webhook: selectedWebhook }
          : editing && openedEditor === dialog.itemId && selection ? { kind: selection.kind } : undefined
  // Keep the mounted editor and its original revision if a live update removes the binding.
  if (openedEditor !== dialog.itemId && (editor || openedEditor)) setOpenedEditor(editor ? dialog.itemId : undefined)

  const openItem = (key: string) => {
    actions.clearError()
    dialog.openItem(key)
  }
  const closeEditor = () => {
    if (itemIdRef.current !== dialog.itemId) return
    actions.clearError()
    if (editing && selection) dialog.openItem(encodeTriggerSelection(selection))
    else dialog.close()
  }

  const wasDialogVisibleRef = useRef(false)
  useEffect(() => {
    if (wasDialogVisibleRef.current && !dialogVisible) setPendingDelete(null)
    wasDialogVisibleRef.current = dialogVisible
  }, [dialogVisible])

  useEffect(() => { setTriggered(undefined) }, [dialog.itemId])

  const triggerNow = (jobId: string, fromDetail = false): void => {
    if (fromDetail) setTriggered(undefined)
    trigger(jobId, (runId) => {
      if (fromDetail && itemIdRef.current === `cron:${jobId}`) setTriggered({ jobId, runId })
      else if (runId === undefined) ctx.notify(triggersCronTriggeredNotice(jobId, locale), 'info')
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
    ctx, actions, locale, crons, webhooks,
    jobs, hooks, summaries, summaryQuery, hasConversationTriggers, manualRevision, activeTab, setActiveTab, query, setQuery, filteredJobs, filteredHooks,
    selectedCron, selectedWebhook, dialogVisible,
    editor, editorKey: dialog.itemId,
    openEditor: (kind: TriggersManagerTab) => openItem(`new-${kind}`),
    editTrigger: (target: TriggerDetailSelection) => openItem(`edit:${encodeTriggerSelection(target)}`),
    closeEditor,
    openTrigger: (target: TriggerDetailSelection) => openItem(encodeTriggerSelection(target)),
    closeDialog: () => dialog.close(),
    toggleCron: (job: CronJobRow) => { void actions.run('cron_update', { id: job.id, enabled: !job.enabled }, { key: `schedule:${job.id}` }) },
    triggerNotice: triggered && triggered.jobId === selectedCron?.id ? triggersCronTriggeredNotice(triggered.jobId, locale) : undefined,
    triggeredRunId: triggered?.jobId === selectedCron?.id ? triggered?.runId : undefined,
    triggerNow, pendingDelete, requestDelete: setPendingDelete, confirmDelete,
  }
}

export type TriggersManagerModel = ReturnType<typeof useTriggersManagerModel>
