/**
 * Dedicated full-screen management entrypoint for builtin:tiers (`TiersManagerScreen`): screen shell
 * (header actions + tab/search toolbar + confirm dialogs) composed from `useTiersManagerModel`, with
 * roster rendering in `list.tsx` and the create / edit drawer in `TierDetailDrawer.tsx`.
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import type { ReactNode } from 'react'
import {
  Button,
  Callout,
  ConfirmDialog,
  LoadingState,
  Screen,
  ScreenToolbar,
  SearchBox,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { TierDetailDrawer } from './TierDetailDrawer.tsx'
import { SaveTemplateDialog } from './SaveTemplateDialog.tsx'
import { TierTemplatesRoster, TiersRoster } from './list.tsx'
import {
  useTiersManagerModel,
  type TiersManagerScreenProps,
} from './useTiersManagerModel.ts'
import {
  TIERS_COPY as C,
  tiersTemplateDeleteConfirmBody,
  tiersTierDeleteConfirmBody,
} from './copy.ts'
import './styles.css'

export function TiersManagerScreen(props: TiersManagerScreenProps): ReactNode {
  const model = useTiersManagerModel(props)
  const t = usePluginTranslator()
  const { actions, locale } = model

  if (model.loading) {
    return (
      <Screen layout="contained" title={t(C.screenTitle)}>
        <LoadingState label={t(C.loading)} />
      </Screen>
    )
  }

  const savedCount = model.tierItems.length
  const { pendingDeleteTier, pendingDeleteTemplate } = model

  return (
    <Screen
      layout="contained"
      title={t(C.screenTitle)}
      actions={
        <>
          {savedCount > 0 && (
            <Button
              variant="secondary"
              size="sm"
              icon="layers"
              aria-label={t(C.saveAsTemplate)}
              title={t(C.saveAsTemplate)}
              disabled={actions.pending}
              onClick={model.openSaveTemplate}
            >
              <span className="pane-action-label">{t(C.saveAsTemplate)}</span>
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            icon="plus"
            aria-label={t(C.addRow)}
            title={t(C.addRow)}
            disabled={actions.pending}
            onClick={() => model.openCreateDrawer()}
          >
            <span className="pane-action-label">{t(C.addRow)}</span>
          </Button>
        </>
      }
      toolbar={
        <ScreenToolbar
          label={t(C.screenTitle)}
          actions={
            model.activeTab === 'tiers' && savedCount > 0 ? (
              <SearchBox
                variant="toolbar"
                size="sm"
                value={model.query}
                onChange={model.setQuery}
                placeholder={t(C.searchPlaceholder)}
                ariaLabel={t(C.searchPlaceholder)}
              />
            ) : undefined
          }
        >
          <Tabs
            value={model.activeTab}
            onValueChange={(nextValue) =>
              model.setActiveTab(nextValue === 'templates' ? 'templates' : 'tiers')
            }
            variant="segmented"
            size="sm"
          >
            <TabsList aria-label={t(C.screenTitle)}>
              <TabsTrigger value="tiers">
                <span>{t(C.tabTiers)}</span>
                <TabCount>{savedCount}</TabCount>
              </TabsTrigger>
              <TabsTrigger value="templates">
                <span>{t(C.tabTemplates)}</span>
                <TabCount>{model.parsed.templates.length}</TabCount>
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </ScreenToolbar>
      }
    >
      {actions.error !== undefined && !model.drawerOpen && !model.saveTemplateOpen && (
        <Callout tone="err">
          <span>{actions.error}</span>
        </Callout>
      )}

      {model.activeTab === 'tiers' ? (
        <TiersRoster
          items={model.filteredItems}
          hasItems={savedCount > 0}
          hostModels={model.hostModels}
          starterPresets={model.starterPresets}
          selectedStarterId={model.selectedStarterId}
          editingId={model.editingId}
          busy={actions.pending}
          pendingKey={actions.pendingKey}
          onCreate={model.openCreateDrawer}
          onEdit={model.openEditDrawer}
          onRequestDelete={model.requestDeleteTier}
          onResetQuery={() => model.setQuery('')}
        />
      ) : (
        <TierTemplatesRoster
          templates={model.parsed.templates}
          activeTemplate={model.parsed.activeTemplate}
          hasItems={savedCount > 0}
          busy={actions.pending}
          pendingKey={actions.pendingKey}
          onApply={model.applyTemplate}
          onRequestDelete={model.requestDeleteTemplate}
          onSaveTemplate={model.openSaveTemplate}
        />
      )}

      <TierDetailDrawer
        open={model.drawerOpen}
        mode={model.creating ? 'create' : 'edit'}
        inline={props.inlineDrawer}
        draft={model.draft}
        editingItem={model.editingItem}
        existingIds={model.existingIds}
        starterPresets={model.starterPresets}
        hostModels={model.hostModels}
        pickerCopy={model.pickerCopy}
        dirty={model.dirty}
        saving={actions.pendingKey === 'save-tier'}
        busy={actions.pending}
        error={model.formError}
        locale={locale}
        translate={t}
        onNotice={(msg, tone) => model.notify(msg, tone)}
        onChange={model.patchDraft}
        onApplyPreset={model.applyPreset}
        onSave={() => void model.saveTier()}
        onRequestDelete={model.requestDeleteTier}
        onClose={model.closeDrawer}
      />

      <SaveTemplateDialog
        open={model.saveTemplateOpen}
        inline={props.inlineDrawer}
        activeTierCount={savedCount}
        pending={actions.pendingKey === 'save-template'}
        error={model.templateSaveError}
        locale={locale}
        translate={t}
        onSubmit={model.saveTemplate}
        onClose={model.closeSaveTemplate}
      />

      <ConfirmDialog
        open={pendingDeleteTier !== null}
        onOpenChange={(open) => {
          if (!open) model.requestDeleteTier(null)
        }}
        title={t(C.tierDeleteConfirmTitle)}
        description={
          pendingDeleteTier !== null
            ? tiersTierDeleteConfirmBody(pendingDeleteTier.id, pendingDeleteTier.spec.model, locale)
            : ''
        }
        confirmText={t(C.deleteTier)}
        cancelText={t(C.cancel)}
        danger
        inline={props.inlineDrawer}
        onConfirm={model.confirmDeleteTier}
        onCancel={() => model.requestDeleteTier(null)}
      />

      <ConfirmDialog
        open={pendingDeleteTemplate !== null}
        onOpenChange={(open) => {
          if (!open) model.requestDeleteTemplate(null)
        }}
        title={t(C.templateDeleteConfirmTitle)}
        description={
          pendingDeleteTemplate !== null
            ? tiersTemplateDeleteConfirmBody(pendingDeleteTemplate.name, pendingDeleteTemplate.id, locale)
            : ''
        }
        confirmText={t(C.templateDelete)}
        cancelText={t(C.cancel)}
        danger
        inline={props.inlineDrawer}
        onConfirm={model.confirmDeleteTemplate}
        onCancel={() => model.requestDeleteTemplate(null)}
      />
    </Screen>
  )
}
