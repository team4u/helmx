/**
 * Full-screen ACP agents configuration UI (`AcpAgentsScreen`).
 * Fast Refresh safe: exports only components and types.
 */
import type { ReactNode } from 'react'
import './styles.css'
import { Badge, Button, Callout, ConfirmDialog, LoadingState, Screen, ScreenToolbar, SearchBox, TabCount, Tabs, TabsList, TabsTrigger } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { AcpFilter } from './models.ts'
import { AcpAgentDialog } from './agent-dialog.tsx'
import { AcpAgentList } from './list.tsx'
import { useAcpAgentsModel, type AcpAgentsScreenProps } from './useAcpAgentsModel.ts'
import {
  ACP_ADD_AGENT, ACP_CANCEL, ACP_CONFIRM_DELETE_DESC, ACP_CONFIRM_DELETE_TITLE, ACP_DELETE,
  ACP_FILTER_ALL, ACP_FILTER_DISABLED, ACP_FILTER_ENABLED, ACP_LOADING, ACP_PARK_IDLE, ACP_SEARCH_PLACEHOLDER, ACP_TITLE,
} from './copy.ts'

export type { AcpAgentsScreenProps }

export function AcpAgentsScreen(props: AcpAgentsScreenProps): ReactNode {
  const model = useAcpAgentsModel(props)
  const t = usePluginTranslator()

  if (model.loading) {
    return (
      <Screen layout="contained" title={t(ACP_TITLE)}>
        <LoadingState label={t(ACP_LOADING)} />
      </Screen>
    )
  }

  const { counts, actions } = model
  const filterTabs: Array<[AcpFilter, typeof ACP_FILTER_ALL, number]> = [
    ['all', ACP_FILTER_ALL, counts.all],
    ['enabled', ACP_FILTER_ENABLED, counts.enabled],
    ['disabled', ACP_FILTER_DISABLED, counts.disabled],
  ]

  return (
    <Screen
      layout="contained"
      title={t(ACP_TITLE)}
      actions={
        <>
          <Button variant="secondary" size="sm" icon="rotate-ccw" pending={actions.pendingKey === 'park'} disabled={actions.pending || counts.warmIdleProcesses === 0} onClick={() => void model.parkIdle()}>
            <span className="pane-action-label">{t(ACP_PARK_IDLE)}</span>
          </Button>
          <Button variant="primary" size="sm" icon="plus" disabled={actions.pending} onClick={() => model.openCreateDialog()}>
            <span className="pane-action-label">{t(ACP_ADD_AGENT)}</span>
          </Button>
        </>
      }
      toolbar={
        <ScreenToolbar
          label={t(ACP_SEARCH_PLACEHOLDER)}
          actions={<SearchBox variant="toolbar" size="sm" value={model.query} onChange={model.setQuery} placeholder={t(ACP_SEARCH_PLACEHOLDER)} ariaLabel={t(ACP_SEARCH_PLACEHOLDER)} />}
        >
          <Tabs value={model.filter} onValueChange={(next) => model.setFilter(next as AcpFilter)} variant="pills" size="sm">
            <TabsList aria-label={t(ACP_TITLE)}>
              {filterTabs.map(([val, label, count]) => (
                <TabsTrigger key={val} value={val}>
                  <span>{t(label)}</span>
                  <TabCount>{count}</TabCount>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {counts.activeExecutions > 0 && (
            <Badge tone="accent" icon="activity" className="tabular-nums">
              {counts.activeExecutions}
            </Badge>
          )}
        </ScreenToolbar>
      }
    >
      {actions.error !== undefined && !model.dialogOpen && (
        <Callout tone="err">
          <span>{actions.error}</span>
        </Callout>
      )}

      <AcpAgentList
        rows={model.filteredRows}
        hasAgents={model.agents.length > 0}
        editingId={model.editingId}
        busy={actions.pending}
        onSelect={model.openEditDialog}
        onToggleEnabled={(row, next) => void model.toggleEnabled(row, next)}
        onRequestDelete={model.setPendingDelete}
        onCreate={model.openCreateDialog}
        onResetFilters={model.resetFilters}
      />

      <AcpAgentDialog key={model.target} active={model.active} dirty={model.changed} canSave={model.canSave} stale={model.stale}
        open={model.dialogOpen}
        inline={props.inlineDialog}
        creating={model.creating}
        editingAgent={model.editingAgent}
        activePresetId={model.activePresetId}
        onApplyPreset={model.applyPreset}
        draft={model.draft}
        onPatchDraft={model.patchDraft}
        nodes={model.nodes}
        formError={model.formError}
        actionError={actions.error}
        probeResult={model.probeResult}
        probing={actions.pendingKey === 'probe'}
        saving={actions.pendingKey === 'save'}
        busy={actions.pending}
        onProbe={() => void model.runProbe()}
        onSubmit={() => void model.submitDraft()}
        onRequestDelete={() => {
          const target = model.rows.find((r) => r.id === model.editingId)
          if (target) model.setPendingDelete(target)
        }}
        onClose={model.closeDialog}
      />

      <ConfirmDialog
        open={model.pendingDelete !== null}
        onOpenChange={(open) => { if (!open) model.setPendingDelete(null) }}
        title={t(ACP_CONFIRM_DELETE_TITLE)}
        description={t(ACP_CONFIRM_DELETE_DESC)}
        confirmText={t(ACP_DELETE)}
        cancelText={t(ACP_CANCEL)}
        danger
        inline={props.inlineDialog}
        onConfirm={() => void model.confirmDelete()}
        onCancel={() => model.setPendingDelete(null)}
      />
    </Screen>
  )
}
