/**
 * Full-screen management UI for `builtin:port-forward` (`PortForwardManagerScreen`).
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import type { ReactNode } from 'react'
import './styles.css'
import {
  Badge, Button, Callout, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
  IconButton, LoadingState, Screen, ScreenToolbar, SearchBox, TabCount, Tabs, TabsList, TabsTrigger,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { StatusFilter } from './models.ts'
import { PortForwardRuleDialog } from './form.tsx'
import { PortForwardRuleList } from './list.tsx'
import { usePortForwardManagerModel, type PortForwardManagerScreenProps } from './usePortForwardManagerModel.ts'
import { PF_COPY as C, pfActiveConnsPill, pfConfirmDeleteBody, pfNodeFilterLabel } from './copy.ts'

export function PortForwardManagerScreen(props: PortForwardManagerScreenProps): ReactNode {
  const model = usePortForwardManagerModel(props)
  const t = usePluginTranslator()
  const { actions, locale, counts, pendingDelete, pendingBulkConfirm } = model

  if (model.loading) {
    return <Screen layout="contained" title={t(C.screenTitle)}><LoadingState label={t(C.loading)} /></Screen>
  }

  const statusTabs: Array<{ value: StatusFilter; label: string; count: number }> = [
    { value: 'all', label: t(C.filterAll), count: counts.all },
    { value: 'active', label: t(C.filterActive), count: counts.active },
    { value: 'stopped', label: t(C.filterStopped), count: counts.stopped },
    { value: 'error', label: t(C.filterError), count: counts.error },
  ]

  const confirm = pendingDelete !== null
    ? {
        title: t(C.confirmDeleteTitle),
        description: pfConfirmDeleteBody(pendingDelete.name, pendingDelete.listenAddr, locale),
        confirmText: t(C.delete), danger: true,
        onConfirm: model.confirmDelete, onClose: () => model.requestDelete(null),
      }
    : pendingBulkConfirm !== null
      ? {
          title: t(pendingBulkConfirm === 'pause' ? C.confirmPauseTitle : C.confirmStopAllTitle),
          description: t(pendingBulkConfirm === 'pause' ? C.confirmPauseBody : C.confirmStopAllBody),
          confirmText: t(pendingBulkConfirm === 'pause' ? C.disconnectAll : C.stopAll),
          danger: pendingBulkConfirm === 'stop_all',
          onConfirm: model.confirmBulk, onClose: () => model.requestBulkConfirm(null),
        }
      : null

  return (
    <Screen
      layout="contained"
      title={t(C.screenTitle)}
      actions={
        <>
          {model.rules.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  variant="secondary" size="sm" icon="more-horizontal" label={t(C.moreActions)}
                  disabled={actions.pending} pending={actions.pendingKey === 'pause_runtime' || actions.pendingKey === 'stop_all'}
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent portalled inline={props.inlineDialog} align="end">
                <DropdownMenuItem icon="rotate-ccw" disabled={actions.pending || (counts.active === 0 && counts.activeConnections === 0)} onSelect={() => model.requestBulkConfirm('pause')}>
                  {t(C.disconnectAll)}
                </DropdownMenuItem>
                <DropdownMenuItem icon="square" danger disabled={actions.pending || (counts.enabled === 0 && counts.active === 0)} onSelect={() => model.requestBulkConfirm('stop_all')}>
                  {t(C.stopAll)}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Button variant="primary" size="sm" icon="plus" aria-label={t(C.newMapping)} title={t(C.newMapping)} disabled={actions.pending} onClick={model.openCreateDialog}>
            <span className="pane-action-label">{t(C.newMapping)}</span>
          </Button>
        </>
      }
      toolbar={
        <ScreenToolbar
          label={t(C.searchPlaceholder)}
          actions={<SearchBox variant="toolbar" size="sm" value={model.query} onChange={model.setQuery} placeholder={t(C.searchPlaceholder)} ariaLabel={t(C.searchPlaceholder)} />}
        >
          <Tabs value={model.statusFilter} onValueChange={(next) => model.setStatusFilter(next as StatusFilter)} variant="pills" size="sm">
            <TabsList aria-label={t(C.colStatus)}>
              {statusTabs.map((pill) => (
                <TabsTrigger key={pill.value} value={pill.value}><span>{pill.label}</span><TabCount>{pill.count}</TabCount></TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {model.nodeFilter !== '' && (
            <Badge tone="accent" icon="server">
              <span>{pfNodeFilterLabel(model.nodeFilter, locale)}</span>
              <IconButton icon="x" size="xs" variant="ghost" label={t(C.clearNodeFilter)} onClick={model.clearNodeFilter} />
            </Badge>
          )}
          {counts.activeConnections > 0 && (
            <Badge tone="accent" icon="activity" className="tabular-nums">{pfActiveConnsPill(counts.activeConnections, locale)}</Badge>
          )}
        </ScreenToolbar>
      }
    >
      {actions.error !== undefined && !model.dialogOpen && <Callout tone="err"><span>{actions.error}</span></Callout>}

      <PortForwardRuleList
        rows={model.filteredRows} hasRules={model.rules.length > 0} nodes={model.nodes} editingId={model.editingId}
        busy={actions.pending} pendingKey={actions.pendingKey} inlineMenu={props.inlineDialog}
        onResetFilters={model.resetFilters} onToggle={model.toggleRule} onRequestDelete={model.requestDelete} onSelect={model.openEditDialog}
      />

      <PortForwardRuleDialog
        key={model.creating ? 'create' : `edit:${model.editingId ?? ''}`}
        open={model.dialogOpen} inline={props.inlineDialog} creating={model.creating} dirty={model.draftDirty} stale={model.stale}
        editingRule={model.editingRule} editingRow={model.editingRow} draft={model.draft} onDraftChange={model.patchDraft}
        formError={model.formError} actionError={actions.error} allowPublicBind={model.allowPublicBind}
        nodes={model.nodes} canSave={model.canSave} busy={actions.pending} saving={actions.pendingKey === 'save-drawer'}
        onRequestDelete={() => { if (model.editingRow) model.requestDelete(model.editingRow) }}
        onClose={model.closeDialog} onSubmit={() => void model.submitDraft()}
      />

      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => { if (!open) confirm?.onClose() }}
        title={confirm?.title ?? ''}
        description={confirm?.description ?? ''}
        confirmText={confirm?.confirmText ?? t(C.delete)}
        cancelText={t(C.cancel)}
        danger={confirm?.danger ?? false}
        inline={props.inlineDialog}
        onConfirm={() => confirm?.onConfirm()}
        onCancel={() => confirm?.onClose()}
      />
    </Screen>
  )
}
