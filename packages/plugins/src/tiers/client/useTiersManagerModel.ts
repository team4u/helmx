/** State, dialog routing, and actions model for the `builtin:tiers` manager screen (Fast Refresh friendly). */
import { useModelDisplay } from '@helmx/ui'
import { useMemo, useState } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  useHostModels, usePluginAction, usePluginContext, usePluginDoc, usePluginLocale,
  usePluginQuery, usePluginTranslator, useScreenDialog,
} from '@helmx/plugin-client'
import {
  createEmptyTierDraft, filterTierItems, getStarterTierPresets, isTierDraftDirty,
  parseTiersStateDoc, synthesizeTierItems, tierSpecToDraft, validateTierDraft,
  type StarterTierPreset, type TierFormDraft, type TierItemView, type TierTemplateView, type TiersManagerTab,
} from './models.ts'
import {
  TIERS_COPY as C, buildTiersPickerCopy, tiersActionFailed, tiersTemplateAppliedNotice,
  tiersTemplateDeletedNotice, tiersTemplateSavedNotice, tiersTierDeletedNotice, tiersTierSavedNotice,
} from './copy.ts'

export type TiersManagerScreenProps = Partial<ScreenProps> & { inlineDialog?: boolean }
export type TiersManagerModel = ReturnType<typeof useTiersManagerModel>

const VALIDATION_ERROR_COPY = { id_required: C.errIdRequired, duplicate_id: C.errDuplicateId, model_required: C.errModelRequired } as const

export function useTiersManagerModel(props: TiersManagerScreenProps) {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const { data, error: loadError } = usePluginQuery(
    'list', {}, { revision: usePluginDoc<{ rev: number }>('meta')?.rev },
  )
  const displayModel = useModelDisplay()
  const hostModels = useHostModels()
  const parsed = useMemo(() => parseTiersStateDoc(data), [data])
  const pickerCopy = useMemo(() => buildTiersPickerCopy(locale), [locale])
  const starterPresets = useMemo(() => getStarterTierPresets(locale), [locale])
  const models = hostModels?.models ?? []

  const actions = usePluginAction({ formatError: (err) => tiersActionFailed(err, locale) })
  const dialog = useScreenDialog({ param: 'edit', createParam: 'create', scope: props })
  const hasHostParams = typeof props.setParams === 'function'
  const [localTab, setLocalTab] = useState<TiersManagerTab>('tiers')
  const activeTab: TiersManagerTab = hasHostParams ? (props.params?.['tab'] === 'templates' ? 'templates' : 'tiers') : localTab
  const { itemId: editingId, creating, open: dialogOpen } = dialog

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
  const filteredItems = useMemo(() => filterTierItems(tierItems, { query, displayModel }), [tierItems, query, displayModel])
  const existingIds = useMemo(() => new Set(Object.keys(parsed.tiers)), [parsed.tiers])
  const editingItem = useMemo(() => (editingId !== undefined ? tierItems.find((item) => item.id === editingId) : undefined), [tierItems, editingId])
  const dialogTargetKey = creating ? `create:${pendingPreset?.id ?? ''}` : editingId !== undefined ? `edit:${editingId}` : 'closed'

  const current = editingItem ? tierSpecToDraft(editingItem.id, editingItem.spec) : createEmptyTierDraft(creating ? pendingPreset : undefined)
  const initialForm = { target: dialogTargetKey, item: editingItem, baseline: current, draft: current, error: null as string | null }
  const [form, setForm] = useState(initialForm)
  const changed = creating ? JSON.stringify(form.draft) !== JSON.stringify(form.baseline)
    : !!form.item && isTierDraftDirty(form.draft, form.item.id, form.item.spec)
  const stale = form.item?.id !== editingItem?.id || JSON.stringify(form.item?.spec) !== JSON.stringify(editingItem?.spec)
  if (form.target !== dialogTargetKey || (stale && !changed)) {
    setForm(initialForm)
    if (!dialogOpen) {
      setPendingPreset(undefined)
      setPendingDeleteTier(null)
    }
  }
  const { draft, error: formError } = form
  const setFormError = (error: string | null): void => setForm((current) => ({ ...current, error }))
  const patchDraft = (patch: Partial<TierFormDraft>): void => {
    setForm((current) => ({ ...current, draft: { ...current.draft, ...patch }, error: null }))
  }
  const closeDialog = (): void => { setFormError(null); setPendingPreset(undefined); dialog.close() }

  return {
    loading: data === undefined, loadError,
    locale,
    actions,
    parsed,
    tierItems,
    filteredItems,
    existingIds,
    starterPresets,
    pickerCopy,
    hostModels, displayModel,
    activeTab,
    setActiveTab,
    query,
    setQuery,
    dialogOpen,
    creating,
    editingId,
    editingItem: editingItem ?? form.item, stale,
    selectedStarterId: creating ? pendingPreset?.id : undefined,
    openCreateDialog: (preset?: StarterTierPreset): void => {
      actions.clearError()
      setPendingPreset(preset)
      if (creating) {
        const draft = createEmptyTierDraft(preset)
        setForm({ ...form, draft, baseline: draft, error: null })
      }
      dialog.openCreate()
    },
    openEditDialog: (tierId: string): void => {
      actions.clearError(); setFormError(null); setPendingPreset(undefined); dialog.openItem(tierId)
    },
    closeDialog,
    draft,
    patchDraft,
    applyPreset: ({ id, suggestedThinkingLevel, description }: StarterTierPreset) => patchDraft({ id, suggestedThinkingLevel, description }),
    dirty: changed,
    formError,
    saveTier: async (): Promise<void> => {
      if (actions.pending || stale || (!creating && !changed)) return
      setFormError(null)
      const checked = validateTierDraft(draft, { mode: creating ? 'create' : 'edit', existingIds })
      if (!checked.ok) { actions.clearError(); setFormError(t(VALIDATION_ERROR_COPY[checked.code])); return }
      await actions.run('set', checked.payload, {
        key: 'save-tier', onError: setFormError,
        onSuccess: () => {
          ctx.notify(tiersTierSavedNotice(checked.payload.id, locale), 'success')
          setPendingPreset(undefined)
          if (creating && !hasHostParams) setLocalTab('tiers')
          dialog.close(creating ? { tab: undefined } : undefined)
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
          ctx.notify(tiersTierDeletedNotice(target.id, locale), 'success')
          if (editingId === target.id) closeDialog()
        },
        onError: (msg) => { if (dialogOpen) setFormError(msg) },
      })
    },
    applyTemplate: (tpl: TierTemplateView): void => {
      void actions.run('apply_template', { id: tpl.id }, {
        key: `apply-tpl:${tpl.id}`, onSuccess: () => ctx.notify(tiersTemplateAppliedNotice(tpl.name, locale), 'success'),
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
          ctx.notify(tiersTemplateSavedNotice(payload.name, locale), 'success')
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
        key: `delete-tpl:${target.id}`, onSuccess: () => ctx.notify(tiersTemplateDeletedNotice(target.name, locale), 'success'),
      })
    },
  }
}
