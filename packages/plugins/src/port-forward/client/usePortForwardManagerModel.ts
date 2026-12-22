/**
 * Data / action / dialog routing state for `builtin:port-forward` manager screen (Fast Refresh friendly).
 */
import { useMemo, useState } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  useHostNodes, usePluginAction, usePluginConfig, usePluginContext, usePluginDoc, usePluginLocale, useScreenDialog,
} from '@helmx/plugin-client'
import {
  PF_RULES_DOC, PF_RUNTIME_DOC, countRulesByStatus, createEmptyDraft, filterMappingRows,
  parseRulesDoc, parseRuntimeDoc, ruleToDraft, synthesizeMappingRow, validateDraftForm,
  type PortForwardDraftForm, type StatusFilter, type SynthesizedPortForwardRow,
} from './models.ts'
import { pfActionFailed, pfPausedRuntimeNotice, pfRuleNotice, pfStoppedAllNotice, pfValidationErrorMessage } from './copy.ts'

export type PortForwardManagerScreenProps = ScreenProps & { inlineDialog?: boolean }
export type PortForwardBulkConfirm = 'pause' | 'stop_all'
export type PortForwardManagerModel = ReturnType<typeof usePortForwardManagerModel>

const DRAFT_KEYS = ['name', 'nodeId', 'listenHost', 'listenPort', 'targetHost', 'targetPort', 'enabled'] as const

export function usePortForwardManagerModel(props: PortForwardManagerScreenProps) {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const rawRules = usePluginDoc(PF_RULES_DOC)
  const rawRuntime = usePluginDoc(PF_RUNTIME_DOC)
  const nodes = useHostNodes()
  const allowPublicBind = usePluginConfig<{ allowPublicBind?: boolean }>().allowPublicBind === true
  const actions = usePluginAction({ formatError: (err) => pfActionFailed(err, locale) })

  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [pendingDelete, setPendingDelete] = useState<SynthesizedPortForwardRow | null>(null)
  const [pendingBulkConfirm, setPendingBulkConfirm] = useState<PortForwardBulkConfirm | null>(null)

  const nodeFilter = props.params['node'] ?? ''
  const dialog = useScreenDialog({ param: 'edit', createParam: 'create', scope: props })
  const { itemId: editingId, creating, open: dialogOpen } = dialog

  const rules = useMemo(() => parseRulesDoc(rawRules), [rawRules])
  const runtimeById = useMemo(() => parseRuntimeDoc(rawRuntime), [rawRuntime])
  const rows = useMemo(() => rules.map((r) => synthesizeMappingRow(r, runtimeById, nodes)), [rules, runtimeById, nodes])
  const counts = useMemo(() => countRulesByStatus(rows), [rows])
  const filteredRows = useMemo(() => filterMappingRows(rows, { query, statusFilter, nodeFilter }), [rows, query, statusFilter, nodeFilter])
  const editingRule = useMemo(() => (editingId ? rules.find((r) => r.id === editingId) : undefined), [rules, editingId])
  const editingRow = useMemo(() => (editingId ? rows.find((r) => r.id === editingId) : undefined), [rows, editingId])

  const baselineDraft = editingRule ? ruleToDraft(editingRule) : undefined
  const initialDraft = () => baselineDraft ?? createEmptyDraft(nodeFilter || 'local')
  const dialogTargetKey = creating ? `create:${nodeFilter}` : editingId !== undefined ? `edit:${editingId}:${editingRule ? 'ready' : 'missing'}` : 'closed'
  const [form, setForm] = useState(() => ({ target: dialogTargetKey, draft: initialDraft(), error: null as string | null }))
  if (form.target !== dialogTargetKey) {
    setForm({ target: dialogTargetKey, draft: initialDraft(), error: null })
    if (!dialogOpen) setPendingDelete(null)
  }
  const { draft, error: formError } = form
  const setFormError = (error: string | null): void => setForm((current) => ({ ...current, error }))
  const closeDialog = (): void => { setFormError(null); dialog.close() }
  const openCreateDialog = (): void => {
    if (creating) setForm({ ...form, draft: initialDraft(), error: null })
    dialog.openCreate()
  }
  const openEditDialog = (ruleId: string): void => { setFormError(null); dialog.openItem(ruleId) }
  const clearNodeFilter = (): void => props.setParams({ node: undefined })
  const resetFilters = (): void => { setQuery(''); setStatusFilter('all'); if (nodeFilter !== '') clearNodeFilter() }

  const toggleRule = (row: SynthesizedPortForwardRow, nextEnabled: boolean): void => {
    actions.clearError()
    void actions.run(nextEnabled ? 'start' : 'stop', { id: row.id }, {
      key: `toggle:${row.id}`,
      onSuccess: () => ctx.notify(pfRuleNotice(nextEnabled ? 'started' : 'stopped', row.name, locale), 'success'),
    })
  }

  const submitDraft = async (): Promise<void> => {
    setFormError(null)
    actions.clearError()
    const checked = validateDraftForm(draft, allowPublicBind)
    if (!checked.ok) { setFormError(pfValidationErrorMessage(checked.errorCode, locale)); return }
    if (!creating && !editingRule) return
    const payload = editingRule ? { id: editingRule.id, ...checked.payload } : checked.payload
    const fallbackName = editingRule?.name ?? checked.payload.name ?? checked.payload.nodeId
    await actions.run(creating ? 'create' : 'update', payload, {
      key: 'save-drawer',
      onSuccess: (res) => {
        const name = (res as { item?: { name?: string } } | undefined)?.item?.name ?? fallbackName
        ctx.notify(pfRuleNotice(creating ? 'created' : 'updated', name, locale), 'success')
        closeDialog()
      },
    })
  }

  const confirmDelete = (): void => {
    const target = pendingDelete
    if (!target) return
    setPendingDelete(null)
    void actions.run('delete', { id: target.id }, {
      key: `delete:${target.id}`,
      onSuccess: () => {
        ctx.notify(pfRuleNotice('deleted', target.name, locale), 'success')
        if (editingId === target.id) closeDialog()
      },
    })
  }

  const confirmBulk = (): void => {
    const kind = pendingBulkConfirm
    if (!kind) return
    setPendingBulkConfirm(null)
    const isPause = kind === 'pause'
    const actionId = isPause ? 'pause_runtime' : 'stop_all'
    void actions.run(actionId, {}, {
      key: actionId,
      onSuccess: (res) => {
        if (isPause) {
          const out = (res as { stoppedListeners?: number; closedConnections?: number } | undefined) ?? {}
          ctx.notify(pfPausedRuntimeNotice(out.stoppedListeners ?? 0, out.closedConnections ?? 0, locale), 'success')
        } else {
          ctx.notify(pfStoppedAllNotice((res as { stopped?: number } | undefined)?.stopped ?? 0, locale), 'success')
        }
      },
    })
  }

  const draftDirty = baselineDraft !== undefined && DRAFT_KEYS.some((k) => draft[k] !== baselineDraft[k])

  return {
    loading: rawRules === undefined,
    locale, nodes, allowPublicBind, rules, rows, counts, nodeFilter, query, statusFilter, filteredRows,
    setQuery, setStatusFilter, resetFilters, clearNodeFilter,
    dialogOpen, creating, editingId, editingRule, editingRow, openCreateDialog, openEditDialog, closeDialog,
    draft, patchDraft: (patch: Partial<PortForwardDraftForm>) => setForm((current) => ({ ...current, draft: { ...current.draft, ...patch } })),
    formError, draftDirty,
    canSave: !actions.pending && (creating || (editingRule !== undefined && draftDirty)),
    submitDraft, actions, toggleRule,
    pendingDelete, requestDelete: setPendingDelete, confirmDelete,
    pendingBulkConfirm, requestBulkConfirm: setPendingBulkConfirm, confirmBulk,
  }
}
