/** Dedicated full-screen management entrypoint for builtin:tiers (`TiersManagerScreen`, Fast Refresh compliant). */
import { useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Button, Callout, ConfirmDialog, EditorActions, Field, Input, LoadingState, ModalDialog, Screen, ScreenToolbar,
  SearchBox, Stack, TabCount, Tabs, TabsList, TabsTrigger, Textarea, isImeComposingEvent,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { TierDetailDialog } from './TierDetailDialog.tsx'
import { TierTemplatesRoster, TiersRoster } from './list.tsx'
import { validateTemplateForm, type ParsedTiersDoc, type TierTemplateView } from './models.ts'
import { useTiersManagerModel, type TiersManagerScreenProps } from './useTiersManagerModel.ts'
import { TIERS_COPY as C, tiersTemplateCountSummary, tiersTemplateDeleteConfirmBody, tiersTierDeleteConfirmBody } from './copy.ts'
import './styles.css'

const orderedTiers = (tiers: ParsedTiersDoc['tiers']) => Object.keys(tiers).sort().map(id => [id, tiers[id]])
const EMPTY_TEMPLATE_FORM = { id: '', name: '', description: '' }

function SaveTemplateDialog(props: {
  inline?: boolean; doc: ParsedTiersDoc; pending: boolean; error: string | null
  onSubmit: (payload: { id: string; name: string; description?: string }) => void; onClose: () => void
}): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const [form, setForm] = useState(EMPTY_TEMPLATE_FORM)
  const [localError, setLocalError] = useState<string | null>(null)
  const [discard, setDiscard] = useState(false)
  const [overwrite, setOverwrite] = useState<TierTemplateView>()
  const [tiers] = useState(props.doc.tiers)
  const stale = JSON.stringify(orderedTiers(tiers)) !== JSON.stringify(orderedTiers(props.doc.tiers))
  const dirty = !!(form.name || form.id || form.description)
  const requestClose = () => dirty ? setDiscard(true) : props.onClose()

  const submit = (): void => {
    if (props.pending || stale) return
    setLocalError(null)
    const checked = validateTemplateForm(form)
    if (!checked.ok) { setLocalError(t(checked.code === 'template_id_invalid' ? C.errTemplateIdInvalid : C.errTemplateFields)); return }
    const existing = props.doc.templates.find(template => template.id === checked.payload.id)
    if (overwrite && overwrite.updatedAt !== existing?.updatedAt) { setLocalError(t(C.templateChanged)); return }
    if (existing && !overwrite) { setOverwrite(existing); return }
    props.onSubmit(checked.payload)
  }
  const onEnter = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Enter' || isImeComposingEvent(event) || props.pending) return
    if (!(event.target instanceof HTMLInputElement) || event.metaKey || event.ctrlKey) return
    event.preventDefault()
    submit()
  }
  const patch = (p: Partial<typeof form>): void => { setLocalError(null); setForm((prev) => ({ ...prev, ...p })) }
  const err = localError ?? props.error

  return <>
    <ModalDialog
      open inline={props.inline} dirty={dirty} onClose={requestClose} size="md" initialFocus="first-field" onSubmit={submit}
      title={t(C.templateSaveTitle)} description={tiersTemplateCountSummary(Object.keys(tiers).length, locale)}
      closeDisabled={props.pending} closeLabel={t(C.close)}
      footer={
        <EditorActions
          onCancel={requestClose} cancelLabel={t(C.cancel)}
          onSave={submit} saveDisabled={stale} saveLabel={t(props.pending ? C.saving : C.templateSaveBtn)} saving={props.pending}
        />
      }
    >
      <div onKeyDown={onEnter}>
        <Stack gap="md">
          {stale && <Callout tone="warn"><span role="alert">{t(C.tiersChanged)}</span></Callout>}
          {err !== null && <Callout tone="err"><span>{err}</span></Callout>}
          <div className="tiers-form-pair">
            <Field label={t(C.templateIdLabel)} required>
              <Input type="text" mono value={form.id} disabled={props.pending} placeholder={t(C.templateIdPlaceholder)} onChange={(e) => patch({ id: e.target.value })} />
            </Field>
            <Field label={t(C.templateNameLabel)} required>
              <Input type="text" value={form.name} disabled={props.pending} placeholder={t(C.templateNamePlaceholder)} onChange={(e) => patch({ name: e.target.value })} />
            </Field>
          </div>
          <Field label={t(C.templateDescLabel)}>
            <Textarea rows={2} value={form.description} disabled={props.pending} placeholder={t(C.templateDescPlaceholder)} onChange={(e) => patch({ description: e.target.value })} />
          </Field>
        </Stack>
      </div>
    </ModalDialog>
    <ConfirmDialog open={!!overwrite} inline={props.inline} danger onOpenChange={open => { if (!open) setOverwrite(undefined) }}
      title={t(C.overwriteTitle)} description={overwrite && `${overwrite.name} (${overwrite.id})`} confirmText={t(C.overwrite)} onConfirm={submit} />
    <ConfirmDialog open={discard} inline={props.inline} danger onOpenChange={setDiscard} onConfirm={props.onClose}
      title={t(C.discardTitle)} confirmText={t(C.discard)} />
  </>
}

export function TiersManagerScreen(props: TiersManagerScreenProps): ReactNode {
  const model = useTiersManagerModel(props)
  const t = usePluginTranslator()
  const { actions, locale, pendingDeleteTier, pendingDeleteTemplate } = model

  if (model.loadError) {
    return <Screen layout="contained" title={t(C.screenTitle)}><Callout tone="err"><span role="alert">{model.loadError}</span></Callout></Screen>
  }
  if (model.loading) {
    return <Screen layout="contained" title={t(C.screenTitle)}><LoadingState label={t(C.loading)} /></Screen>
  }

  const savedCount = model.tierItems.length
  const deleteConfirm = pendingDeleteTier !== null
    ? {
        title: t(C.tierDeleteConfirmTitle),
        description: tiersTierDeleteConfirmBody(pendingDeleteTier.id, model.displayModel(pendingDeleteTier.spec.model).title, locale),
        confirmText: t(C.deleteTier),
        onConfirm: model.confirmDeleteTier,
        onCancel: () => model.requestDeleteTier(null),
      }
    : pendingDeleteTemplate !== null
      ? {
          title: t(C.templateDeleteConfirmTitle),
          description: tiersTemplateDeleteConfirmBody(pendingDeleteTemplate.name, pendingDeleteTemplate.id, locale),
          confirmText: t(C.templateDelete),
          onConfirm: model.confirmDeleteTemplate,
          onCancel: () => model.requestDeleteTemplate(null),
        }
      : null

  return (
    <Screen
      layout="contained"
      title={t(C.screenTitle)}
      actions={
        <>
          {savedCount > 0 && (
            <Button variant="secondary" size="sm" icon="layers" aria-label={t(C.saveAsTemplate)} title={t(C.saveAsTemplate)} disabled={actions.pending} onClick={model.openSaveTemplate}>
              <span className="pane-action-label">{t(C.saveAsTemplate)}</span>
            </Button>
          )}
          <Button variant="primary" size="sm" icon="plus" aria-label={t(C.addRow)} title={t(C.addRow)} disabled={actions.pending} onClick={() => model.openCreateDialog()}>
            <span className="pane-action-label">{t(C.addRow)}</span>
          </Button>
        </>
      }
      toolbar={
        <ScreenToolbar
          label={t(C.screenTitle)}
          actions={model.activeTab === 'tiers' && savedCount > 0
            ? <SearchBox variant="toolbar" size="sm" value={model.query} onChange={model.setQuery} placeholder={t(C.searchPlaceholder)} ariaLabel={t(C.searchPlaceholder)} />
            : undefined}
        >
          <Tabs value={model.activeTab} onValueChange={(v) => model.setActiveTab(v === 'templates' ? 'templates' : 'tiers')} variant="segmented" size="sm">
            <TabsList aria-label={t(C.screenTitle)}>
              <TabsTrigger value="tiers"><span>{t(C.tabTiers)}</span><TabCount>{savedCount}</TabCount></TabsTrigger>
              <TabsTrigger value="templates"><span>{t(C.tabTemplates)}</span><TabCount>{model.parsed.templates.length}</TabCount></TabsTrigger>
            </TabsList>
          </Tabs>
        </ScreenToolbar>
      }
    >
      {actions.error !== undefined && !model.dialogOpen && !model.saveTemplateOpen && <Callout tone="err"><span>{actions.error}</span></Callout>}

      {model.activeTab === 'tiers' ? (
        <TiersRoster
          items={model.filteredItems} hasItems={savedCount > 0} hostModels={model.hostModels}
          starterPresets={model.starterPresets} selectedStarterId={model.selectedStarterId} editingId={model.editingId}
          busy={actions.pending} pendingKey={actions.pendingKey}
          onCreate={model.openCreateDialog} onEdit={model.openEditDialog} onRequestDelete={model.requestDeleteTier}
          onResetQuery={() => model.setQuery('')}
        />
      ) : (
        <TierTemplatesRoster
          templates={model.parsed.templates} activeTemplate={model.parsed.activeTemplate} hasItems={savedCount > 0}
          busy={actions.pending} pendingKey={actions.pendingKey}
          onApply={model.applyTemplate} onRequestDelete={model.requestDeleteTemplate} onSaveTemplate={model.openSaveTemplate}
        />
      )}

      <TierDetailDialog key={model.creating ? 'create' : `edit:${model.editingId ?? ''}`} stale={model.stale}
        open={model.dialogOpen} mode={model.creating ? 'create' : 'edit'} inline={props.inlineDialog}
        draft={model.draft} editingItem={model.editingItem} existingIds={model.existingIds}
        starterPresets={model.starterPresets} hostModels={model.hostModels} pickerCopy={model.pickerCopy}
        dirty={model.dirty} saving={actions.pendingKey === 'save-tier'} busy={actions.pending}
        error={model.formError} locale={locale} translate={t}
        onChange={model.patchDraft} onApplyPreset={model.applyPreset}
        onSave={() => void model.saveTier()} onRequestDelete={model.requestDeleteTier} onClose={model.closeDialog}
      />

      {model.saveTemplateOpen && <SaveTemplateDialog
        inline={props.inlineDialog} doc={model.parsed}
        pending={actions.pendingKey === 'save-template'} error={model.templateSaveError}
        onSubmit={model.saveTemplate} onClose={model.closeSaveTemplate}
      />}

      <ConfirmDialog
        open={deleteConfirm !== null}
        onOpenChange={(open) => { if (!open) deleteConfirm?.onCancel() }}
        title={deleteConfirm?.title ?? ''}
        description={deleteConfirm?.description ?? ''}
        confirmText={deleteConfirm?.confirmText ?? ''}
        cancelText={t(C.cancel)}
        danger
        inline={props.inlineDialog}
        onConfirm={() => deleteConfirm?.onConfirm()}
        onCancel={() => deleteConfirm?.onCancel()}
      />
    </Screen>
  )
}
