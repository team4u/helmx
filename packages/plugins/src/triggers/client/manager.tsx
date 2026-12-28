/**
 * builtin:triggers fullscreen manager surface (component exports only, Fast Refresh contract).
 */
import './styles.css'
import type { ReactNode } from 'react'
import { Button, Callout, ConfirmDialog, Screen, ScreenToolbar, SearchBox, SegmentedControl, TabCount } from '@helmx/ui'
import { PluginQueryState, usePluginTranslator } from '@helmx/plugin-client'
import { TriggerRoster } from './list.tsx'
import { TriggerDetailDialog } from './detail-dialog.tsx'
import { useTriggersManagerModel, type TriggersManagerScreenProps } from './useTriggersManagerModel.ts'
import { WorkflowTriggerEditorDialog } from './workflow-editor.tsx'
import { parseTriggerPresets, useWorkflowQuery, useWorkflowRunsSignal, workflowPresetLabel } from './workflow-data.ts'
import { TRIGGERS_COPY, triggersConfirmDeleteBody } from './copy.ts'

/** Trigger manager fullscreen view (single-bar segmented toolbar + Hairline Roster Lists + detail dialog). */
export function TriggersManagerScreen(props: TriggersManagerScreenProps): ReactNode {
  const model = useTriggersManagerModel(props)
  const t = usePluginTranslator()
  const { actions, locale } = model
  const isCron = model.activeTab === 'cron'
  const config = isCron ? model.crons : model.webhooks
  const signal = useWorkflowRunsSignal()
  const hasWorkflowBindings = [...model.jobs, ...model.hooks].some(item => item.workflowPresetId !== undefined)
  const presets = useWorkflowQuery('preset_list', hasWorkflowBindings || model.editor ? {} : undefined, `${signal?.rev ?? ''}:${model.editor ? model.editorKey : ''}`, parseTriggerPresets)
  const presetLabels = new Map(presets.data?.map(preset => [preset.id, workflowPresetLabel(preset)]))
  const createLabel = t(isCron ? TRIGGERS_COPY.newCron : TRIGGERS_COPY.newWebhook)

  return (
    <Screen
      title={t(TRIGGERS_COPY.screenTitle)}
      actions={(
        <Button size="sm" variant="primary" icon="plus" aria-label={createLabel} title={createLabel} disabled={actions.pending}
          onClick={() => model.openEditor(model.activeTab)}>
          <span className="pane-action-label">{createLabel}</span>
        </Button>
      )}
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
      {!model.dialogVisible && !model.editor && actions.error !== undefined ? <Callout tone="err"><span className="callout-text">{actions.error}</span></Callout> : null}

      {model.hasConversationTriggers && <PluginQueryState query={model.summaryQuery} />}
      {config.status === 'error' ? <PluginQueryState query={config} /> : (
        <TriggerRoster
          {...(isCron
            ? { kind: 'cron', rows: model.filteredJobs, hasItems: !!model.jobs.length, selectedId: model.selectedCron?.id }
            : { kind: 'webhook', rows: model.filteredHooks, hasItems: !!model.hooks.length, selectedId: model.selectedWebhook?.id })}
          loading={config.data === undefined} summaries={model.summaries} summariesReady={model.summaryQuery.data !== undefined}
          busy={actions.pending} pendingKey={actions.pendingKey} presetLabels={presetLabels}
          onTrigger={model.triggerNow} onRequestDelete={model.requestDelete}
          onOpen={model.openTrigger} onResetQuery={() => model.setQuery('')}
        />
      )}

      {model.dialogVisible && (
        <TriggerDetailDialog
          cronJob={model.selectedCron} webhook={model.selectedWebhook} manualRevision={model.manualRevision}
          inline={props.inlineDialog} busy={actions.pending} pendingKey={actions.pendingKey} error={actions.error}
          notice={model.triggerNotice} triggeredRunId={model.triggeredRunId} presetLabels={presetLabels}
          onTrigger={(id) => model.triggerNow(id, true)} onToggleCron={model.toggleCron} onEdit={model.editTrigger}
          onClose={model.closeDialog} onRequestDelete={model.requestDelete}
        />
      )}

      {model.editor && (
        <WorkflowTriggerEditorDialog key={model.editorKey} editor={model.editor} inline={props.inlineDialog} actions={actions}
          presets={presets} revision={signal?.rev} onClose={model.closeEditor} onSaved={(creating) => {
            model.closeEditor()
            if (creating) model.ctx.notify(t(TRIGGERS_COPY.created), 'success')
          }} />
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
