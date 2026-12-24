/**
 * builtin:triggers fullscreen manager surface (component exports only, Fast Refresh contract).
 */
import './styles.css'
import type { ReactNode } from 'react'
import { Callout, ConfirmDialog, Screen, ScreenToolbar, SearchBox, SegmentedControl, TabCount } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { TriggerRoster } from './list.tsx'
import { TriggerDetailDialog } from './detail-dialog.tsx'
import { useTriggersManagerModel, type TriggersManagerScreenProps } from './useTriggersManagerModel.ts'
import { TRIGGERS_COPY, triggersConfirmDeleteBody } from './copy.ts'

/** Trigger manager fullscreen view (single-bar segmented toolbar + Hairline Roster Lists + detail dialog). */
export function TriggersManagerScreen(props: TriggersManagerScreenProps): ReactNode {
  const model = useTriggersManagerModel(props)
  const t = usePluginTranslator()
  const { actions, locale } = model
  const isCron = model.activeTab === 'cron'

  return (
    <Screen
      title={t(TRIGGERS_COPY.screenTitle)}
      toolbar={
        <ScreenToolbar
          label={t(TRIGGERS_COPY.screenTitle)}
          actions={
            <SearchBox
              variant="toolbar" size="sm" value={model.query} onChange={model.setQuery}
              placeholder={t(TRIGGERS_COPY.searchPlaceholder)} ariaLabel={t(TRIGGERS_COPY.searchPlaceholder)}
            />
          }
        >
          <SegmentedControl
            size="sm" aria-label={t(TRIGGERS_COPY.screenTitle)} value={model.activeTab}
            onValueChange={(next) => model.setActiveTab(next === 'webhook' ? 'webhook' : 'cron')}
            items={[
              { value: 'cron', label: t(TRIGGERS_COPY.cronSection), badge: <TabCount>{model.jobs.length}</TabCount> },
              { value: 'webhook', label: t(TRIGGERS_COPY.webhookSection), badge: <TabCount>{model.hooks.length}</TabCount> },
            ]}
          />
        </ScreenToolbar>
      }
    >
      {!model.dialogVisible && actions.error !== undefined ? <Callout tone="err"><span className="callout-text">{actions.error}</span></Callout> : null}

      <TriggerRoster
        kind={model.activeTab} loading={isCron ? model.cronsLoading : model.webhooksLoading}
        hasItems={(isCron ? model.jobs : model.hooks).length > 0}
        rows={isCron
          ? model.filteredJobs.map((job) => ({ kind: 'cron', job }))
          : model.filteredHooks.map((hook) => ({ kind: 'webhook', hook }))}
        runs={model.runs} selectedId={isCron ? model.selectedCron?.id : model.selectedWebhook?.id}
        busy={actions.pending} pendingKey={actions.pendingKey}
        onTrigger={model.triggerNow} onRequestDelete={model.requestDelete}
        onOpen={model.openTrigger} onResetQuery={() => model.setQuery('')}
      />

      {model.dialogVisible && (
        <TriggerDetailDialog
          cronJob={model.selectedCron} webhook={model.selectedWebhook} conversations={model.conversations} runs={model.selectedRuns}
          inline={props.inlineDialog} busy={actions.pending} pendingKey={actions.pendingKey} error={actions.error}
          notice={model.triggerNotice} onTrigger={(id) => model.triggerNow(id, true)} onClose={model.closeDialog} onRequestDelete={model.requestDelete}
        />
      )}

      <ConfirmDialog
        open={model.pendingDelete !== null}
        onOpenChange={(open) => { if (!open) model.requestDelete(null) }}
        title={t(model.pendingDelete?.kind === 'webhook' ? TRIGGERS_COPY.confirmDeleteWebhookTitle : TRIGGERS_COPY.confirmDeleteCronTitle)}
        description={model.pendingDelete !== null ? triggersConfirmDeleteBody(model.pendingDelete.kind, model.pendingDelete.id, locale) : ''}
        confirmText={t(TRIGGERS_COPY.delete)} cancelText={t(TRIGGERS_COPY.cancel)} danger inline={props.inlineDialog}
        onConfirm={model.confirmDelete} onCancel={() => model.requestDelete(null)}
      />
    </Screen>
  )
}
