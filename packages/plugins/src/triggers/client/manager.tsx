/**
 * builtin:triggers fullscreen manager surface (component exports only, Fast Refresh contract).
 */
import './styles.css'
import type { ReactNode } from 'react'
import { Callout, ConfirmDialog, Screen, ScreenToolbar, SearchBox, SegmentedControl, TabCount } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { TriggerCronList, TriggerWebhookList } from './list.tsx'
import { TriggerDetailDrawer } from './drawer.tsx'
import { useTriggersManagerModel, type TriggersManagerScreenProps } from './useTriggersManagerModel.ts'
import { TRIGGERS_COPY, triggersConfirmDeleteBody } from './copy.ts'

/** Trigger manager fullscreen view (single-bar segmented toolbar + Hairline Roster Lists + right-side DetailDrawer). */
export function TriggersManagerScreen(props: TriggersManagerScreenProps): ReactNode {
  const model = useTriggersManagerModel(props)
  const t = usePluginTranslator()
  const { actions, locale } = model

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
      {actions.error !== undefined ? <Callout tone="err"><span className="callout-text">{actions.error}</span></Callout> : null}

      {model.activeTab === 'cron' ? (
        <TriggerCronList
          loading={model.cronsLoading} jobs={model.jobs} filteredJobs={model.filteredJobs}
          conversations={model.conversations} selectedId={model.selectedCron?.id}
          busy={actions.pending} pendingKey={actions.pendingKey}
          onTrigger={model.triggerNow} onRequestDelete={(job) => model.requestDelete({ kind: 'cron', id: job.id })}
          onOpen={model.openCron} onResetQuery={() => model.setQuery('')}
        />
      ) : (
        <TriggerWebhookList
          loading={model.webhooksLoading} hooks={model.hooks} filteredHooks={model.filteredHooks}
          conversations={model.conversations} selectedId={model.selectedWebhook?.id}
          busy={actions.pending} pendingKey={actions.pendingKey}
          onRequestDelete={(hook) => model.requestDelete({ kind: 'webhook', id: hook.id })}
          onOpen={model.openWebhook} onResetQuery={() => model.setQuery('')}
        />
      )}

      {model.drawerVisible && (
        <TriggerDetailDrawer
          cronJob={model.selectedCron} webhook={model.selectedWebhook} conversations={model.conversations}
          inline={props.inlineDrawer} busy={actions.pending} pendingKey={actions.pendingKey} error={actions.error}
          onTrigger={model.triggerNow} onClose={model.closeDrawer} onRequestDelete={model.requestDelete}
        />
      )}

      <ConfirmDialog
        open={model.pendingDelete !== null}
        onOpenChange={(open) => { if (!open) model.requestDelete(null) }}
        title={t(model.pendingDelete?.kind === 'webhook' ? TRIGGERS_COPY.confirmDeleteWebhookTitle : TRIGGERS_COPY.confirmDeleteCronTitle)}
        description={model.pendingDelete !== null ? triggersConfirmDeleteBody(model.pendingDelete.kind, model.pendingDelete.id, locale) : ''}
        confirmText={t(TRIGGERS_COPY.delete)} cancelText={t(TRIGGERS_COPY.cancel)} danger inline={props.inlineDrawer}
        onConfirm={model.confirmDelete} onCancel={() => model.requestDelete(null)}
      />
    </Screen>
  )
}
