/** State, drawer routing, and actions model for the `builtin:tiers` manager screen (Fast Refresh friendly). */
import { useMemo, useState } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  useHostModels, usePluginAction, usePluginContext, usePluginDoc, usePluginLocale,
  usePluginTranslator, useScreenDrawer,
} from '@helmx/plugin-client'
import {
  TIERS_STATE_DOC, createEmptyTierDraft, filterTierItems, getStarterTierPresets, isTierDraftDirty,
  parseTiersStateDoc, synthesizeTierItems, tierSpecToDraft, validateTierDraft,
  type StarterTierPreset, type TierFormDraft, type TierItemView, type TierTemplateView, type TiersManagerTab,
} from './models.ts'
import {
  TIERS_COPY as C, buildTiersPickerCopy, tiersActionFailed, tiersTemplateAppliedNotice,
  tiersTemplateDeletedNotice, tiersTemplateSavedNotice, tiersTierDeletedNotice, tiersTierSavedNotice,
} from './copy.ts'

export type TiersManagerScreenProps = Partial<ScreenProps> & { inlineDrawer?: boolean }
export type TiersManagerModel = ReturnType<typeof useTiersManagerModel>

const VALIDATION_ERROR_COPY = { id_required: C.errIdRequired, duplicate_id: C.errDuplicateId, model_required: C.errModelRequired } as const

export function useTiersManagerModel(props: TiersManagerScreenProps) {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const rawDoc = usePluginDoc(TIERS_STATE_DOC)
  const hostModels = useHostModels()
  const parsed = useMemo(() => parseTiersStateDoc(rawDoc), [rawDoc])
  const pickerCopy = useMemo(() => buildTiersPickerCopy(locale), [locale])
  const starterPresets = useMemo(() => getStarterTierPresets(locale), [locale])
  const models = hostModels?.models ?? []

  const actions = usePluginAction({ formatError: (err) => tiersActionFailed(err, locale) })
  const drawer = useScreenDrawer({ param: 'edit', createParam: 'create', scope: props })
  const hasHostParams = typeof props.setParams === 'function'
  const [localTab, setLocalTab] = useState<TiersManagerTab>('tiers')
  const activeTab: TiersManagerTab = hasHostParams ? (props.params?.['tab'] === 'templates' ? 'templates' : 'tiers') : localTab
  const { itemId: editingId, creating, open: drawerOpen } = drawer

  const setActiveTab = (tab: TiersManagerTab): void => {
    if (hasHostParams) props.setParams?.({ tab: tab === 'tiers' ? undefined : tab })
    else setLocalTab(tab)
  }

  const [query, setQuery] = useState('')
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false)
  const [templateSaveError, setTemplateSaveError] = useState<string | null>(null)
  const [pendingDeleteTier, setPendingDeleteTier] = useState<TierItemView | null>(null)
  const [pendingDeleteTemplate, setPendingDeleteTemplate] = useState<TierTemplateView | null>(null)
  const [pendingPreset, setPendingPreset] = useState<StarterTierPreset | undefined>(undefined)
  const tierItems = useMemo(() => synthesizeTierItems(parsed.tiers, models), [parsed.tiers, models])
  const filteredItems = useMemo(() => filterTierItems(tierItems, { query }), [tierItems, query])
  const existingIds = useMemo(() => new Set(Object.keys(parsed.tiers)), [parsed.tiers])
  const editingItem = useMemo(() => (editingId !== undefined ? tierItems.find((item) => item.id === editingId) : undefined), [tierItems, editingId])
  const drawerTargetKey = creating ? `create:${pendingPreset?.id ?? ''}` : editingId !== undefined ? `edit:${editingId}:${editingItem ? 'ready' : 'missing'}` : 'closed'

  const initialDraft = () => editingItem ? tierSpecToDraft(editingItem.id, editingItem.spec) : createEmptyTierDraft(creating ? pendingPreset : undefined)
  const [form, setForm] = useState(() => ({ target: drawerTargetKey, draft: initialDraft(), error: null as string | null }))
  if (form.target !== drawerTargetKey) {
    setForm({ target: drawerTargetKey, draft: initialDraft(), error: null })
    if (!drawerOpen) {
      setPendingPreset(undefined)
      setPendingDeleteTier(null)
    }
  }
  const { draft, error: formError } = form
  const setFormError = (error: string | null): void => setForm((current) => ({ ...current, error }))
  const patchDraft = (patch: Partial<TierFormDraft>): void => {
    setForm((current) => ({ ...current, draft: { ...current.draft, ...patch }, error: null }))
  }
  const closeDrawer = (): void => { setFormError(null); setPendingPreset(undefined); drawer.close() }

  return {
    loading: rawDoc === undefined,
    locale,
    actions,
    notify: (message: string, tone?: 'info' | 'warning' | 'error') => ctx.notify(message, tone),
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
    openCreateDrawer: (preset?: StarterTierPreset): void => {
      actions.clearError()
      setPendingPreset(preset)
      if (creating) setForm({ ...form, draft: createEmptyTierDraft(preset), error: null })
      drawer.openCreate()
    },
    openEditDrawer: (tierId: string): void => {
      actions.clearError(); setFormError(null); setPendingPreset(undefined); drawer.openItem(tierId)
    },
    closeDrawer,
    draft,
    patchDraft,
    applyPreset: ({ id, suggestedThinkingLevel, description }: StarterTierPreset) => patchDraft({ id, suggestedThinkingLevel, description }),
    dirty: creating || (editingItem !== undefined && isTierDraftDirty(draft, editingItem.id, editingItem.spec)),
    formError,
    saveTier: async (): Promise<void> => {
      setFormError(null)
      const checked = validateTierDraft(draft, { mode: creating ? 'create' : 'edit', existingIds })
      if (!checked.ok) { actions.clearError(); setFormError(t(VALIDATION_ERROR_COPY[checked.code])); return }
      await actions.run('set', checked.payload, {
        key: 'save-tier', onError: setFormError,
        onSuccess: () => {
          ctx.notify(tiersTierSavedNotice(checked.payload.id, locale))
          setPendingPreset(undefined)
          if (creating && !hasHostParams) setLocalTab('tiers')
          drawer.close(creating ? { tab: undefined } : undefined)
        },
      })
    },
    pendingDeleteTier,
    requestDeleteTier: setPendingDeleteTier,
    confirmDeleteTier: (): void => {
      const target = pendingDeleteTier
      if (target === null) return
      setPendingDeleteTier(null)
      void actions.run('remove', { id: target.id }, {
        key: `remove:${target.id}`,
        onSuccess: () => {
          ctx.notify(tiersTierDeletedNotice(target.id, locale))
          if (editingId === target.id) closeDrawer()
        },
        onError: (msg) => { if (drawerOpen) setFormError(msg) },
      })
    },
    applyTemplate: (tpl: TierTemplateView): void => {
      void actions.run('apply_template', { id: tpl.id }, {
        key: `apply-tpl:${tpl.id}`, onSuccess: () => ctx.notify(tiersTemplateAppliedNotice(tpl.name, locale)),
      })
    },
    saveTemplateOpen,
    openSaveTemplate: (): void => { setTemplateSaveError(null); setSaveTemplateOpen(true) },
    closeSaveTemplate: (): void => setSaveTemplateOpen(false),
    templateSaveError,
    saveTemplate: (payload: { id: string; name: string; description?: string }): void => {
      setTemplateSaveError(null)
      void actions.run('save_template', payload, {
        key: 'save-template', onError: setTemplateSaveError,
        onSuccess: () => {
          setSaveTemplateOpen(false)
          ctx.notify(tiersTemplateSavedNotice(payload.name, locale))
        },
      })
    },
    pendingDeleteTemplate,
    requestDeleteTemplate: setPendingDeleteTemplate,
    confirmDeleteTemplate: (): void => {
      const target = pendingDeleteTemplate
      if (target === null) return
      setPendingDeleteTemplate(null)
      void actions.run('delete_template', { id: target.id }, {
        key: `delete-tpl:${target.id}`, onSuccess: () => ctx.notify(tiersTemplateDeletedNotice(target.name, locale)),
      })
    },
  }
}
