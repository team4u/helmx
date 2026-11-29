/**
 * Full-screen management UI for `builtin:port-forward` (`PortForwardManagerScreen`): screen shell
 * (header bulk actions + filter toolbar + confirm dialogs) composed from `usePortForwardManagerModel`
 * with roster / drawer rendering in `list.tsx` and `form.tsx`.
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import { type ReactNode } from 'react'
import './styles.css'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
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
import type { StatusFilter } from './models.ts'
import { PortForwardRuleDrawer } from './form.tsx'
import { PortForwardRuleList } from './list.tsx'
import {
  usePortForwardManagerModel,
  type PortForwardManagerScreenProps,
} from './usePortForwardManagerModel.ts'
import {
  PF_CANCEL,
  PF_CLEAR_NODE_FILTER,
  PF_COL_STATUS,
  PF_CONFIRM_DELETE_TITLE,
  PF_CONFIRM_PAUSE_BODY,
  PF_CONFIRM_PAUSE_TITLE,
  PF_CONFIRM_STOP_ALL_BODY,
  PF_CONFIRM_STOP_ALL_TITLE,
  PF_DELETE,
  PF_DISCONNECT_ALL,
  PF_FILTER_ACTIVE,
  PF_FILTER_ALL,
  PF_FILTER_ERROR,
  PF_FILTER_STOPPED,
  PF_LOADING,
  PF_MORE_ACTIONS,
  PF_NEW_MAPPING,
  PF_SCREEN_TITLE,
  PF_SEARCH_PLACEHOLDER,
  PF_STOP_ALL,
  pfActiveConnsPill,
  pfConfirmDeleteBody,
  pfNodeFilterLabel,
} from './copy.ts'

export function PortForwardManagerScreen(props: PortForwardManagerScreenProps): ReactNode {
  const model = usePortForwardManagerModel(props)
  const t = usePluginTranslator()
  const { actions, locale } = model

  if (model.loading) {
    return (
      <Screen layout="contained" title={t(PF_SCREEN_TITLE)}>
        <LoadingState label={t(PF_LOADING)} />
      </Screen>
    )
  }

  const { counts, pendingDelete, pendingBulkConfirm } = model
  const statusTabs: Array<{ value: StatusFilter; label: string; count: number }> = [
    { value: 'all', label: t(PF_FILTER_ALL), count: counts.all },
    { value: 'active', label: t(PF_FILTER_ACTIVE), count: counts.active },
    { value: 'stopped', label: t(PF_FILTER_STOPPED), count: counts.stopped },
    { value: 'error', label: t(PF_FILTER_ERROR), count: counts.error },
  ]

  return (
    <Screen
      layout="contained"
      title={t(PF_SCREEN_TITLE)}
      actions={
        <>
          {model.rules.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  variant="secondary"
                  size="sm"
                  icon="more-horizontal"
                  label={t(PF_MORE_ACTIONS)}
                  disabled={actions.pending}
                  pending={actions.pendingKey === 'pause_runtime' || actions.pendingKey === 'stop_all'}
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent portalled inline={props.inlineDrawer} align="end">
                <DropdownMenuItem
                  icon="rotate-ccw"
                  disabled={actions.pending || (counts.active === 0 && counts.activeConnections === 0)}
                  onSelect={() => model.requestBulkConfirm('pause')}
                >
                  {t(PF_DISCONNECT_ALL)}
                </DropdownMenuItem>
                <DropdownMenuItem
                  icon="square"
                  danger
                  disabled={actions.pending || (counts.enabled === 0 && counts.active === 0)}
                  onSelect={() => model.requestBulkConfirm('stop_all')}
                >
                  {t(PF_STOP_ALL)}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {/* 页头主动作：窄屏经 .pane-action-label 收敛为纯图标，与各管理中心页头一致 */}
          <Button
            variant="primary"
            size="sm"
            icon="plus"
            aria-label={t(PF_NEW_MAPPING)}
            title={t(PF_NEW_MAPPING)}
            disabled={actions.pending}
            onClick={model.openCreateDrawer}
          >
            <span className="pane-action-label">{t(PF_NEW_MAPPING)}</span>
          </Button>
        </>
      }
      toolbar={
        <ScreenToolbar
          label={t(PF_SEARCH_PLACEHOLDER)}
          actions={
            <SearchBox
              variant="toolbar"
              size="sm"
              value={model.query}
              onChange={model.setQuery}
              placeholder={t(PF_SEARCH_PLACEHOLDER)}
              ariaLabel={t(PF_SEARCH_PLACEHOLDER)}
            />
          }
        >
          <Tabs
            value={model.statusFilter}
            onValueChange={(nextValue) => model.setStatusFilter(nextValue as StatusFilter)}
            variant="pills"
            size="sm"
          >
            <TabsList aria-label={t(PF_COL_STATUS)}>
              {statusTabs.map((pill) => (
                <TabsTrigger key={pill.value} value={pill.value}>
                  <span>{pill.label}</span>
                  <TabCount>{pill.count}</TabCount>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {model.nodeFilter !== '' && (
            <Badge tone="accent" icon="server">
              <span>{pfNodeFilterLabel(model.nodeFilter, locale)}</span>
              <IconButton
                icon="x"
                size="xs"
                variant="ghost"
                label={t(PF_CLEAR_NODE_FILTER)}
                onClick={model.clearNodeFilter}
              />
            </Badge>
          )}
          {counts.activeConnections > 0 && (
            <Badge tone="accent" icon="activity" className="tabular-nums">
              {pfActiveConnsPill(counts.activeConnections, locale)}
            </Badge>
          )}
        </ScreenToolbar>
      }
    >
      {actions.error !== undefined && !model.drawerOpen && (
        <Callout tone="err">
          <span>{actions.error}</span>
        </Callout>
      )}

      <PortForwardRuleList
        rows={model.filteredRows}
        hasRules={model.rules.length > 0}
        nodes={model.nodes}
        editingId={model.editingId}
        busy={actions.pending}
        pendingKey={actions.pendingKey}
        onResetFilters={model.resetFilters}
        onToggle={model.toggleRule}
        onRequestDelete={model.requestDelete}
        onSelect={model.openEditDrawer}
      />

      <PortForwardRuleDrawer
        open={model.drawerOpen}
        inline={props.inlineDrawer}
        creating={model.creating}
        editingRule={model.editingRule}
        editingRow={model.editingRow}
        draft={model.draft}
        onDraftChange={model.patchDraft}
        formError={model.formError}
        actionError={actions.error}
        allowPublicBind={model.allowPublicBind}
        nodes={model.nodes}
        canSave={model.canSave}
        busy={actions.pending}
        saving={actions.pendingKey === 'save-drawer'}
        onRequestDelete={() => {
          const matched = model.rows.find((r) => r.id === model.editingId)
          if (matched !== undefined) model.requestDelete(matched)
        }}
        onClose={model.closeDrawer}
        onSubmit={() => void model.submitDraft()}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) model.requestDelete(null)
        }}
        title={t(PF_CONFIRM_DELETE_TITLE)}
        description={
          pendingDelete !== null
            ? pfConfirmDeleteBody(pendingDelete.name, pendingDelete.listenAddr, locale)
            : ''
        }
        confirmText={t(PF_DELETE)}
        cancelText={t(PF_CANCEL)}
        danger
        inline={props.inlineDrawer}
        onConfirm={model.confirmDelete}
        onCancel={() => model.requestDelete(null)}
      />

      <ConfirmDialog
        open={pendingBulkConfirm !== null}
        onOpenChange={(open) => {
          if (!open) model.requestBulkConfirm(null)
        }}
        title={
          pendingBulkConfirm === 'pause'
            ? t(PF_CONFIRM_PAUSE_TITLE)
            : t(PF_CONFIRM_STOP_ALL_TITLE)
        }
        description={
          pendingBulkConfirm === 'pause'
            ? t(PF_CONFIRM_PAUSE_BODY)
            : t(PF_CONFIRM_STOP_ALL_BODY)
        }
        confirmText={
          pendingBulkConfirm === 'pause' ? t(PF_DISCONNECT_ALL) : t(PF_STOP_ALL)
        }
        cancelText={t(PF_CANCEL)}
        danger={pendingBulkConfirm === 'stop_all'}
        inline={props.inlineDrawer}
        onConfirm={model.confirmBulk}
        onCancel={() => model.requestBulkConfirm(null)}
      />
    </Screen>
  )
}
