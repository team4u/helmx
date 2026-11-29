/**
 * Data / action / drawer-routing state for the `builtin:tiers` manager screen: state-doc parsing and
 * tier synthesis against the host model catalog, URL-backed tab (`params.tab`, local fallback without
 * a host), search filtering, `useScreenDrawer` routing with draft hydration and starter presets,
 * validation-gated save, template save / apply / delete, and the delete actions behind the
 * pending-confirm dialogs. Pure `.ts` hook module (Fast Refresh friendly); rendering lives in
 * `manager.tsx` (shell), `list.tsx` (rosters), `TierDetailDrawer.tsx` and `SaveTemplateDialog.tsx`.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { HelmxLocale, HostModelsSlice, ScreenProps } from '@helmx/protocol/browser'
import {
  useHostModels,
  usePluginAction,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  usePluginTranslator,
  useScreenDrawer,
  type ModelPickerControlCopy,
  type UsePluginActionResult,
} from '@helmx/plugin-client'
import {
  TIERS_STATE_DOC,
  createEmptyTierDraft,
  filterTierItems,
  getStarterTierPresets,
  isTierDraftDirty,
  parseTiersStateDoc,
  synthesizeTierItems,
  tierSpecToDraft,
  validateTierDraft,
  type ParsedTiersDoc,
  type StarterTierPreset,
  type TierFormDraft,
  type TierItemView,
  type TierTemplateView,
  type TiersManagerTab,
} from './models.ts'
import {
  TIERS_COPY as C,
  buildTiersPickerCopy,
  tiersActionFailed,
  tiersTemplateAppliedNotice,
  tiersTemplateDeletedNotice,
  tiersTemplateSavedNotice,
  tiersTierDeletedNotice,
  tiersTierSavedNotice,
} from './copy.ts'

export type TiersManagerScreenProps = Partial<ScreenProps> & { inlineDrawer?: boolean }

export interface TiersManagerModel {
  /** State doc has not arrived yet (the screen renders its loading state). */
  loading: boolean
  locale: HelmxLocale
  actions: UsePluginActionResult
  /** Host toast bridge for model-picker notices raised inside the drawer. */
  notify: (message: string, tone?: 'info' | 'warning' | 'error') => void
  parsed: ParsedTiersDoc
  tierItems: TierItemView[]
  filteredItems: TierItemView[]
  existingIds: ReadonlySet<string>
  starterPresets: ReadonlyArray<StarterTierPreset>
  pickerCopy: Partial<ModelPickerControlCopy>
  hostModels: HostModelsSlice | undefined
  activeTab: TiersManagerTab
  setActiveTab: (tab: TiersManagerTab) => void
  query: string
  setQuery: (query: string) => void
  drawerOpen: boolean
  creating: boolean
  editingId: string | undefined
  editingItem: TierItemView | undefined
  /** Starter preset currently pre-filled in an open create drawer (`undefined` otherwise). */
  selectedStarterId: string | undefined
  openCreateDrawer: (preset?: StarterTierPreset) => void
  openEditDrawer: (tierId: string) => void
  closeDrawer: () => void
  draft: TierFormDraft
  patchDraft: (patch: Partial<TierFormDraft>) => void
  applyPreset: (preset: StarterTierPreset) => void
  dirty: boolean
  formError: string | null
  saveTier: () => Promise<void>
  pendingDeleteTier: TierItemView | null
  /** Stage a tier for its delete `ConfirmDialog` (`null` dismisses it). */
  requestDeleteTier: (item: TierItemView | null) => void
  confirmDeleteTier: () => void
  applyTemplate: (template: TierTemplateView) => void
  saveTemplateOpen: boolean
  openSaveTemplate: () => void
  closeSaveTemplate: () => void
  templateSaveError: string | null
  saveTemplate: (payload: { id: string; name: string; description?: string }) => void
  pendingDeleteTemplate: TierTemplateView | null
  /** Stage a template for its delete `ConfirmDialog` (`null` dismisses it). */
  requestDeleteTemplate: (template: TierTemplateView | null) => void
  confirmDeleteTemplate: () => void
}

const VALIDATION_ERROR_COPY = {
  id_required: C.errIdRequired,
  duplicate_id: C.errDuplicateId,
  model_required: C.errModelRequired,
} as const

export function useTiersManagerModel(props: TiersManagerScreenProps): TiersManagerModel {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const rawDoc = usePluginDoc(TIERS_STATE_DOC)
  const hostModels = useHostModels()
  const parsed = useMemo(() => parseTiersStateDoc(rawDoc), [rawDoc])
  const pickerCopy = useMemo(() => buildTiersPickerCopy(locale), [locale])
  const starterPresets = useMemo(() => getStarterTierPresets(locale), [locale])
  const models = hostModels?.models ?? []

  const actions = usePluginAction({
    formatError: (err) => tiersActionFailed(err, locale),
  })

  const drawer = useScreenDrawer({ param: 'edit', createParam: 'create', scope: props })
  const hasHostParams = typeof props.setParams === 'function'
  const [localTab, setLocalTab] = useState<TiersManagerTab>('tiers')

  const activeTab: TiersManagerTab = hasHostParams
    ? (props.params?.['tab'] === 'templates' ? 'templates' : 'tiers')
    : localTab
  const editingId = drawer.itemId
  const creating = drawer.creating
  const drawerOpen = drawer.open

  const setActiveTab = (tab: TiersManagerTab): void => {
    if (hasHostParams) {
      props.setParams?.({ tab: tab === 'tiers' ? undefined : tab })
      return
    }
    setLocalTab(tab)
  }

  const [query, setQuery] = useState('')
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false)
  const [templateSaveError, setTemplateSaveError] = useState<string | null>(null)
  const [pendingDeleteTier, setPendingDeleteTier] = useState<TierItemView | null>(null)
  const [pendingDeleteTemplate, setPendingDeleteTemplate] = useState<TierTemplateView | null>(null)

  const [pendingPreset, setPendingPreset] = useState<StarterTierPreset | undefined>(undefined)
  const [draft, setDraft] = useState<TierFormDraft>(() => createEmptyTierDraft())
  const [formError, setFormError] = useState<string | null>(null)
  const hydratedKeyRef = useRef<string | null>(null)

  const tierItems = useMemo(() => synthesizeTierItems(parsed.tiers, models), [parsed.tiers, models])
  const filteredItems = useMemo(
    () => filterTierItems(tierItems, { query }),
    [tierItems, query],
  )
  const existingIds = useMemo(() => new Set(Object.keys(parsed.tiers)), [parsed.tiers])
  const editingItem = useMemo(
    () => (editingId !== undefined ? tierItems.find((item) => item.id === editingId) : undefined),
    [tierItems, editingId],
  )

  const hasEditingItem = editingItem !== undefined
  const drawerTargetKey = creating
    ? `create:${pendingPreset?.id ?? ''}`
    : editingId !== undefined
      ? `edit:${editingId}:${hasEditingItem ? 'ready' : 'missing'}`
      : 'closed'

  // Drawer target changed (open / switch / preset while creating): re-hydrate the draft once per target;
  // closing the drawer drops the preset, form error and any stale delete confirmation.
  useEffect(() => {
    if (!drawerOpen) {
      if (hydratedKeyRef.current !== null) {
        hydratedKeyRef.current = null
        setPendingPreset(undefined)
        setFormError(null)
        setPendingDeleteTier(null)
      }
      return
    }
    if (hydratedKeyRef.current === drawerTargetKey) return
    hydratedKeyRef.current = drawerTargetKey
    setFormError(null)
    if (creating) {
      setDraft(createEmptyTierDraft(pendingPreset))
    } else if (editingItem !== undefined) {
      setDraft(tierSpecToDraft(editingItem.id, editingItem.spec))
    }
  }, [drawerOpen, drawerTargetKey, creating, pendingPreset, editingItem])

  const openCreateDrawer = (preset?: StarterTierPreset): void => {
    actions.clearError()
    setFormError(null)
    setPendingPreset(preset)
    setDraft(createEmptyTierDraft(preset))
    drawer.openCreate()
  }

  const openEditDrawer = (tierId: string): void => {
    actions.clearError()
    setFormError(null)
    setPendingPreset(undefined)
    drawer.openItem(tierId)
  }

  const closeDrawer = (): void => {
    setFormError(null)
    setPendingPreset(undefined)
    drawer.close()
  }

  const patchDraft = (patch: Partial<TierFormDraft>): void => {
    setFormError(null)
    setDraft((prev) => ({ ...prev, ...patch }))
  }

  const applyPreset = (preset: StarterTierPreset): void => {
    setFormError(null)
    setDraft((prev) => ({
      ...prev,
      id: preset.id,
      suggestedThinkingLevel: preset.suggestedThinkingLevel,
      description: preset.description,
    }))
  }

  const dirty = creating
    ? true
    : editingItem !== undefined && isTierDraftDirty(draft, editingItem.id, editingItem.spec)

  const saveTier = async (): Promise<void> => {
    setFormError(null)
    actions.clearError()
    const mode: 'create' | 'edit' = creating ? 'create' : 'edit'
    const checked = validateTierDraft(draft, { mode, existingIds })
    if (!checked.ok) {
      setFormError(t(VALIDATION_ERROR_COPY[checked.code]))
      return
    }
    await actions.run('set', checked.payload, {
      key: 'save-tier',
      onSuccess: () => {
        ctx.notify(tiersTierSavedNotice(checked.payload.id, locale))
        setPendingPreset(undefined)
        if (creating && !hasHostParams) setLocalTab('tiers')
        drawer.close(creating ? { tab: undefined } : undefined)
      },
      onError: (msg) => {
        setFormError(msg)
      },
    })
  }

  const confirmDeleteTier = (): void => {
    const target = pendingDeleteTier
    if (target === null) return
    setPendingDeleteTier(null)
    actions.clearError()
    void actions.run(
      'remove',
      { id: target.id },
      {
        key: `remove:${target.id}`,
        onSuccess: () => {
          ctx.notify(tiersTierDeletedNotice(target.id, locale))
          if (editingId === target.id) closeDrawer()
        },
        onError: (msg) => {
          if (drawerOpen) setFormError(msg)
        },
      },
    )
  }

  const saveTemplate = (payload: { id: string; name: string; description?: string }): void => {
    setTemplateSaveError(null)
    actions.clearError()
    void actions.run('save_template', payload, {
      key: 'save-template',
      onSuccess: () => {
        setSaveTemplateOpen(false)
        ctx.notify(tiersTemplateSavedNotice(payload.name, locale))
      },
      onError: (msg) => {
        setTemplateSaveError(msg)
      },
    })
  }

  const applyTemplate = (tpl: TierTemplateView): void => {
    actions.clearError()
    void actions.run(
      'apply_template',
      { id: tpl.id },
      {
        key: `apply-tpl:${tpl.id}`,
        onSuccess: () => {
          ctx.notify(tiersTemplateAppliedNotice(tpl.name, locale))
        },
      },
    )
  }

  const confirmDeleteTemplate = (): void => {
    const target = pendingDeleteTemplate
    if (target === null) return
    setPendingDeleteTemplate(null)
    actions.clearError()
    void actions.run(
      'delete_template',
      { id: target.id },
      {
        key: `delete-tpl:${target.id}`,
        onSuccess: () => {
          ctx.notify(tiersTemplateDeletedNotice(target.name, locale))
        },
      },
    )
  }

  return {
    loading: rawDoc === undefined,
    locale,
    actions,
    notify: (message, tone) => ctx.notify(message, tone),
    parsed,
    tierItems,
    filteredItems,
    existingIds,
    starterPresets,
    pickerCopy,
    hostModels,
    activeTab,
    setActiveTab,
    query,
    setQuery,
    drawerOpen,
    creating,
    editingId,
    editingItem,
    selectedStarterId: creating ? pendingPreset?.id : undefined,
    openCreateDrawer,
    openEditDrawer,
    closeDrawer,
    draft,
    patchDraft,
    applyPreset,
    dirty,
    formError,
    saveTier,
    pendingDeleteTier,
    requestDeleteTier: setPendingDeleteTier,
    confirmDeleteTier,
    applyTemplate,
    saveTemplateOpen,
    openSaveTemplate: () => {
      setTemplateSaveError(null)
      setSaveTemplateOpen(true)
    },
    closeSaveTemplate: () => setSaveTemplateOpen(false),
    templateSaveError,
    saveTemplate,
    pendingDeleteTemplate,
    requestDeleteTemplate: setPendingDeleteTemplate,
    confirmDeleteTemplate,
  }
}
