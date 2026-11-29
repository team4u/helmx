/**
 * Data / action / drawer-routing state for the `builtin:port-forward` manager screen.
 * Owns rules+runtime doc parsing and row synthesis, status / search / `params.node` filtering,
 * `useScreenDrawer` routing with draft hydration, validation-gated submit, and the
 * toggle / delete / bulk actions behind the pending-confirm dialogs. Pure `.ts` hook module
 * (Fast Refresh friendly); rendering lives in `manager.tsx` (shell), `list.tsx` and `form.tsx`.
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
  /** Rules doc has not arrived yet (the screen renders its loading state). */
  loading: boolean
  locale: HelmxLocale
  nodes: HostNodesSlice | undefined
  allowPublicBind: boolean
  rules: PortForwardRule[]
  rows: SynthesizedPortForwardRow[]
  counts: PortForwardStatusCounts
  /** URL `params.node` filter (empty string when unset). */
  nodeFilter: string
  query: string
  statusFilter: StatusFilter
  filteredRows: SynthesizedPortForwardRow[]
  setQuery: (query: string) => void
  setStatusFilter: (filter: StatusFilter) => void
  /** Clears search, status filter and the URL `node` param together. */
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
  /** Stage a row for the delete `ConfirmDialog` (`null` dismisses it). */
  requestDelete: (row: SynthesizedPortForwardRow | null) => void
  confirmDelete: () => void
  pendingBulkConfirm: PortForwardBulkConfirm | null
  /** Stage a bulk action for its `ConfirmDialog` (`null` dismisses it). */
  requestBulkConfirm: (kind: PortForwardBulkConfirm | null) => void
  confirmBulk: () => void
}

export function usePortForwardManagerModel(
  props: PortForwardManagerScreenProps,
): PortForwardManagerModel {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const rawRules = usePluginDoc(PF_RULES_DOC)
  const rawRuntime = usePluginDoc(PF_RUNTIME_DOC)
  const nodes = useHostNodes()
  const config = usePluginConfig<{ allowPublicBind?: boolean }>()
  const allowPublicBind = config.allowPublicBind === true

  const actions = usePluginAction({
    notifyError: true,
    formatError: (err) => pfActionFailed(err, locale),
  })

  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [pendingDelete, setPendingDelete] = useState<SynthesizedPortForwardRow | null>(null)
  const [pendingBulkConfirm, setPendingBulkConfirm] = useState<PortForwardBulkConfirm | null>(null)

  const nodeFilter = props.params['node'] ?? ''
  const drawer = useScreenDrawer({ param: 'edit', createParam: 'create', scope: props })
  const editingId = drawer.itemId
  const creating = drawer.creating
  const drawerOpen = drawer.open

  const rules = useMemo(() => parseRulesDoc(rawRules), [rawRules])
  const runtimeById = useMemo(() => parseRuntimeDoc(rawRuntime), [rawRuntime])
  const rows = useMemo(
    () => rules.map((rule) => synthesizeMappingRow(rule, runtimeById, nodes)),
    [rules, runtimeById, nodes],
  )
  const counts = useMemo(() => countRulesByStatus(rows), [rows])
  const filteredRows = useMemo(
    () => filterMappingRows(rows, { query, statusFilter, nodeFilter }),
    [rows, query, statusFilter, nodeFilter],
  )

  const editingRule = useMemo(
    () => (editingId !== undefined ? rules.find((r) => r.id === editingId) : undefined),
    [rules, editingId],
  )
  const editingRow = useMemo(
    () => (editingId !== undefined ? rows.find((r) => r.id === editingId) : undefined),
    [rows, editingId],
  )

  const [draft, setDraft] = useState<PortForwardDraftForm>(() => createEmptyDraft(nodeFilter || 'local'))
  const [formError, setFormError] = useState<string | null>(null)
  const hydratedKeyRef = useRef<string | null>(null)

  const hasEditingRule = editingRule !== undefined
  const drawerTargetKey = creating
    ? `create:${nodeFilter}`
    : editingId !== undefined
      ? `edit:${editingId}:${hasEditingRule ? 'ready' : 'missing'}`
      : 'closed'

  // Drawer target changed (open / switch / node filter while creating): re-hydrate the draft once per target.
  useEffect(() => {
    if (!drawerOpen) {
      if (hydratedKeyRef.current !== null) {
        setPendingDelete(null)
      }
      hydratedKeyRef.current = null
      setFormError(null)
      return
    }
    if (hydratedKeyRef.current === drawerTargetKey) return
    hydratedKeyRef.current = drawerTargetKey
    setFormError(null)
    if (creating) {
      setDraft(createEmptyDraft(nodeFilter || 'local'))
    } else if (editingRule !== undefined) {
      setDraft(ruleToDraft(editingRule))
    }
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

  const clearNodeFilter = (): void => {
    props.setParams({ node: undefined })
  }

  const resetFilters = (): void => {
    setQuery('')
    setStatusFilter('all')
    if (nodeFilter !== '') clearNodeFilter()
  }

  const patchDraft = (patch: Partial<PortForwardDraftForm>): void => {
    setDraft((prev) => ({ ...prev, ...patch }))
  }

  const toggleRule = (row: SynthesizedPortForwardRow, nextEnabled: boolean): void => {
    actions.clearError()
    const actionId = nextEnabled ? 'start' : 'stop'
    void actions.run(
      actionId,
      { id: row.id },
      {
        key: `toggle:${row.id}`,
        onSuccess: () => {
          ctx.notify(
            nextEnabled ? pfRuleStartedNotice(row.name, locale) : pfRuleStoppedNotice(row.name, locale),
          )
        },
      },
    )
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
          const item = (res as { item?: { name?: string } } | undefined)?.item
          ctx.notify(pfRuleCreatedNotice(item?.name ?? checked.payload.name ?? checked.payload.nodeId, locale))
          closeDrawer()
        },
      })
      return
    }
    if (editingRule === undefined) return
    await actions.run(
      'update',
      { id: editingRule.id, ...checked.payload },
      {
        key: 'save-drawer',
        onSuccess: (res) => {
          const item = (res as { item?: { name?: string } } | undefined)?.item
          ctx.notify(pfRuleUpdatedNotice(item?.name ?? editingRule.name, locale))
          closeDrawer()
        },
      },
    )
  }

  const confirmDelete = (): void => {
    const target = pendingDelete
    if (target === null) return
    setPendingDelete(null)
    void actions.run(
      'delete',
      { id: target.id },
      {
        key: `delete:${target.id}`,
        onSuccess: () => {
          ctx.notify(pfRuleDeletedNotice(target.name, locale))
          if (editingId === target.id) closeDrawer()
        },
      },
    )
  }

  const confirmBulk = (): void => {
    const kind = pendingBulkConfirm
    if (kind === null) return
    setPendingBulkConfirm(null)
    if (kind === 'pause') {
      void actions.run(
        'pause_runtime',
        {},
        {
          key: 'pause_runtime',
          onSuccess: (res) => {
            const out = (res as { stoppedListeners?: number; closedConnections?: number } | undefined) ?? {}
            ctx.notify(
              pfPausedRuntimeNotice(out.stoppedListeners ?? 0, out.closedConnections ?? 0, locale),
            )
          },
        },
      )
      return
    }
    void actions.run(
      'stop_all',
      {},
      {
        key: 'stop_all',
        onSuccess: (res) => {
          const out = (res as { stopped?: number } | undefined) ?? {}
          ctx.notify(pfStoppedAllNotice(out.stopped ?? 0, locale))
        },
      },
    )
  }

  const baselineDraft = editingRule !== undefined ? ruleToDraft(editingRule) : undefined
  const draftDirty =
    baselineDraft !== undefined &&
    (draft.name !== baselineDraft.name ||
      draft.nodeId !== baselineDraft.nodeId ||
      draft.listenHost !== baselineDraft.listenHost ||
      draft.listenPort !== baselineDraft.listenPort ||
      draft.targetHost !== baselineDraft.targetHost ||
      draft.targetPort !== baselineDraft.targetPort ||
      draft.enabled !== baselineDraft.enabled)
  const canSave = !actions.pending && (creating || (editingRule !== undefined && draftDirty))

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
    patchDraft,
    formError,
    draftDirty,
    canSave,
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
