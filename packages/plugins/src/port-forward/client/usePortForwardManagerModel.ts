/**
 * Data / action / drawer-routing state for the `builtin:port-forward` manager screen.
 * Pure `.ts` hook module (Fast Refresh friendly).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { HelmxLocale, HostNodesSlice, ScreenProps } from '@helmx/protocol/browser'
import {
  useHostNodes,
  usePluginAction,
  usePluginConfig,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  useScreenDrawer,
  type UsePluginActionResult,
} from '@helmx/plugin-client'
import {
  PF_RULES_DOC,
  PF_RUNTIME_DOC,
  countRulesByStatus,
  createEmptyDraft,
  filterMappingRows,
  parseRulesDoc,
  parseRuntimeDoc,
  ruleToDraft,
  synthesizeMappingRow,
  validateDraftForm,
  type PortForwardDraftForm,
  type PortForwardRule,
  type PortForwardStatusCounts,
  type StatusFilter,
  type SynthesizedPortForwardRow,
} from './models.ts'
import {
  pfActionFailed,
  pfPausedRuntimeNotice,
  pfRuleCreatedNotice,
  pfRuleDeletedNotice,
  pfRuleStartedNotice,
  pfRuleStoppedNotice,
  pfRuleUpdatedNotice,
  pfStoppedAllNotice,
  pfValidationErrorMessage,
} from './copy.ts'

export type PortForwardManagerScreenProps = ScreenProps & { inlineDrawer?: boolean }
export type PortForwardBulkConfirm = 'pause' | 'stop_all'

export interface PortForwardManagerModel {
  loading: boolean
  locale: HelmxLocale
  nodes: HostNodesSlice | undefined
  allowPublicBind: boolean
  rules: PortForwardRule[]
  rows: SynthesizedPortForwardRow[]
  counts: PortForwardStatusCounts
  nodeFilter: string
  query: string
  statusFilter: StatusFilter
  filteredRows: SynthesizedPortForwardRow[]
  setQuery: (query: string) => void
  setStatusFilter: (filter: StatusFilter) => void
  resetFilters: () => void
  clearNodeFilter: () => void
  drawerOpen: boolean
  creating: boolean
  editingId: string | undefined
  editingRule: PortForwardRule | undefined
  editingRow: SynthesizedPortForwardRow | undefined
  openCreateDrawer: () => void
  openEditDrawer: (ruleId: string) => void
  closeDrawer: () => void
  draft: PortForwardDraftForm
  patchDraft: (patch: Partial<PortForwardDraftForm>) => void
  formError: string | null
  draftDirty: boolean
  canSave: boolean
  submitDraft: () => Promise<void>
  actions: UsePluginActionResult
  toggleRule: (row: SynthesizedPortForwardRow, nextEnabled: boolean) => void
  pendingDelete: SynthesizedPortForwardRow | null
  requestDelete: (row: SynthesizedPortForwardRow | null) => void
  confirmDelete: () => void
  pendingBulkConfirm: PortForwardBulkConfirm | null
  requestBulkConfirm: (kind: PortForwardBulkConfirm | null) => void
  confirmBulk: () => void
}

export function usePortForwardManagerModel(props: PortForwardManagerScreenProps): PortForwardManagerModel {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const rawRules = usePluginDoc(PF_RULES_DOC)
  const rawRuntime = usePluginDoc(PF_RUNTIME_DOC)
  const nodes = useHostNodes()
  const allowPublicBind = usePluginConfig<{ allowPublicBind?: boolean }>().allowPublicBind === true

  const actions = usePluginAction({ notifyError: true, formatError: (err) => pfActionFailed(err, locale) })

  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [pendingDelete, setPendingDelete] = useState<SynthesizedPortForwardRow | null>(null)
  const [pendingBulkConfirm, setPendingBulkConfirm] = useState<PortForwardBulkConfirm | null>(null)

  const nodeFilter = props.params['node'] ?? ''
  const drawer = useScreenDrawer({ param: 'edit', createParam: 'create', scope: props })
  const { itemId: editingId, creating, open: drawerOpen } = drawer

  const rules = useMemo(() => parseRulesDoc(rawRules), [rawRules])
  const runtimeById = useMemo(() => parseRuntimeDoc(rawRuntime), [rawRuntime])
  const rows = useMemo(() => rules.map((rule) => synthesizeMappingRow(rule, runtimeById, nodes)), [rules, runtimeById, nodes])
  const counts = useMemo(() => countRulesByStatus(rows), [rows])
  const filteredRows = useMemo(() => filterMappingRows(rows, { query, statusFilter, nodeFilter }), [rows, query, statusFilter, nodeFilter])
  const editingRule = useMemo(() => (editingId ? rules.find((r) => r.id === editingId) : undefined), [rules, editingId])
  const editingRow = useMemo(() => (editingId ? rows.find((r) => r.id === editingId) : undefined), [rows, editingId])

  const [draft, setDraft] = useState<PortForwardDraftForm>(() => createEmptyDraft(nodeFilter || 'local'))
  const [formError, setFormError] = useState<string | null>(null)
  const hydratedKeyRef = useRef<string | null>(null)

  const drawerTargetKey = creating
    ? `create:${nodeFilter}`
    : editingId !== undefined
      ? `edit:${editingId}:${editingRule ? 'ready' : 'missing'}`
      : 'closed'

  useEffect(() => {
    if (!drawerOpen) {
      if (hydratedKeyRef.current !== null) setPendingDelete(null)
      hydratedKeyRef.current = null
      setFormError(null)
      return
    }
    if (hydratedKeyRef.current === drawerTargetKey) return
    hydratedKeyRef.current = drawerTargetKey
    setFormError(null)
    if (creating) setDraft(createEmptyDraft(nodeFilter || 'local'))
    else if (editingRule) setDraft(ruleToDraft(editingRule))
  }, [drawerOpen, drawerTargetKey, creating, editingRule, nodeFilter])

  const closeDrawer = (): void => {
    setFormError(null)
    drawer.close()
  }
  const openCreateDrawer = (): void => {
    setFormError(null)
    setDraft(createEmptyDraft(nodeFilter || 'local'))
    drawer.openCreate()
  }
  const openEditDrawer = (ruleId: string): void => {
    setFormError(null)
    drawer.openItem(ruleId)
  }
  const clearNodeFilter = (): void => props.setParams({ node: undefined })
  const resetFilters = (): void => {
    setQuery('')
    setStatusFilter('all')
    if (nodeFilter !== '') clearNodeFilter()
  }

  const toggleRule = (row: SynthesizedPortForwardRow, nextEnabled: boolean): void => {
    actions.clearError()
    void actions.run(nextEnabled ? 'start' : 'stop', { id: row.id }, {
      key: `toggle:${row.id}`,
      onSuccess: () => ctx.notify((nextEnabled ? pfRuleStartedNotice : pfRuleStoppedNotice)(row.name, locale)),
    })
  }

  const submitDraft = async (): Promise<void> => {
    setFormError(null)
    actions.clearError()
    const checked = validateDraftForm(draft, allowPublicBind)
    if (!checked.ok) {
      setFormError(pfValidationErrorMessage(checked.errorCode, locale))
      return
    }
    if (creating) {
      await actions.run('create', checked.payload, {
        key: 'save-drawer',
        onSuccess: (res) => {
          const name = (res as { item?: { name?: string } } | undefined)?.item?.name ?? checked.payload.name ?? checked.payload.nodeId
          ctx.notify(pfRuleCreatedNotice(name, locale))
          closeDrawer()
        },
      })
      return
    }
    if (!editingRule) return
    await actions.run('update', { id: editingRule.id, ...checked.payload }, {
      key: 'save-drawer',
      onSuccess: (res) => {
        const name = (res as { item?: { name?: string } } | undefined)?.item?.name ?? editingRule.name
        ctx.notify(pfRuleUpdatedNotice(name, locale))
        closeDrawer()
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
        ctx.notify(pfRuleDeletedNotice(target.name, locale))
        if (editingId === target.id) closeDrawer()
      },
    })
  }

  const confirmBulk = (): void => {
    const kind = pendingBulkConfirm
    if (!kind) return
    setPendingBulkConfirm(null)
    if (kind === 'pause') {
      void actions.run('pause_runtime', {}, {
        key: 'pause_runtime',
        onSuccess: (res) => {
          const out = (res as { stoppedListeners?: number; closedConnections?: number } | undefined) ?? {}
          ctx.notify(pfPausedRuntimeNotice(out.stoppedListeners ?? 0, out.closedConnections ?? 0, locale))
        },
      })
      return
    }
    void actions.run('stop_all', {}, {
      key: 'stop_all',
      onSuccess: (res) => {
        ctx.notify(pfStoppedAllNotice((res as { stopped?: number } | undefined)?.stopped ?? 0, locale))
      },
    })
  }

  const baselineDraft = editingRule ? ruleToDraft(editingRule) : undefined
  const draftDirty =
    baselineDraft !== undefined &&
    (['name', 'nodeId', 'listenHost', 'listenPort', 'targetHost', 'targetPort', 'enabled'] as const).some(
      (k) => draft[k] !== baselineDraft[k],
    )

  return {
    loading: rawRules === undefined,
    locale,
    nodes,
    allowPublicBind,
    rules,
    rows,
    counts,
    nodeFilter,
    query,
    statusFilter,
    filteredRows,
    setQuery,
    setStatusFilter,
    resetFilters,
    clearNodeFilter,
    drawerOpen,
    creating,
    editingId,
    editingRule,
    editingRow,
    openCreateDrawer,
    openEditDrawer,
    closeDrawer,
    draft,
    patchDraft: (patch) => setDraft((prev) => ({ ...prev, ...patch })),
    formError,
    draftDirty,
    canSave: !actions.pending && (creating || (editingRule !== undefined && draftDirty)),
    submitDraft,
    actions,
    toggleRule,
    pendingDelete,
    requestDelete: setPendingDelete,
    confirmDelete,
    pendingBulkConfirm,
    requestBulkConfirm: setPendingBulkConfirm,
    confirmBulk,
  }
}
