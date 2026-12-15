/**
 * Rule roster for `builtin:port-forward` (`PortForwardRuleList`).
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import { useCallback, useEffect, useMemo, type ReactNode } from 'react'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import {
  Badge, Button, DropdownMenuItem, DropdownMenuSeparator, EmptyState, HelmxIcon, IconButton,
  List, ListRow, PointDropdownMenu, Stack, StatusLight, Switch, useContextMenuTrigger,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import type { SynthesizedPortForwardRow } from './models.ts'
import { PF_COPY as C, pfCardConnectionsLabel, pfStatusLabel } from './copy.ts'

export interface PortForwardRuleListProps {
  rows: ReadonlyArray<SynthesizedPortForwardRow>
  hasRules: boolean
  nodes: HostNodesSlice | undefined
  editingId: string | undefined
  busy: boolean
  pendingKey: string | undefined
  inlineMenu?: boolean
  onResetFilters: () => void
  onToggle: (row: SynthesizedPortForwardRow, nextEnabled: boolean) => void
  onRequestDelete: (row: SynthesizedPortForwardRow) => void
  onSelect: (ruleId: string) => void
}

export function PortForwardRuleList({
  rows, hasRules, nodes, editingId, busy, pendingKey, inlineMenu = false,
  onResetFilters, onToggle, onRequestDelete, onSelect,
}: PortForwardRuleListProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const contextMenu = useContextMenuTrigger<string>({ returnFocusSelector: '.helmx-list-row-trigger' })
  const closeContextMenu = contextMenu.close

  const contextTargetRow = useMemo(
    () => (contextMenu.target !== null ? (rows.find((row) => row.id === contextMenu.target) ?? null) : null),
    [rows, contextMenu.target],
  )

  useEffect(() => {
    if (contextMenu.open && contextTargetRow === null) closeContextMenu()
  }, [contextMenu.open, contextTargetRow, closeContextMenu])

  const renderContextMenuItems = useCallback(
    (row: SynthesizedPortForwardRow, closeMenu: () => void): ReactNode => (
      <>
        <DropdownMenuItem icon="edit-3" onSelect={() => { closeMenu(); onSelect(row.id) }}>{t(C.edit)}</DropdownMenuItem>
        <DropdownMenuItem icon={row.enabled ? 'square' : 'play'} disabled={busy} onSelect={() => { closeMenu(); onToggle(row, !row.enabled) }}>
          {t(row.enabled ? C.stop : C.start)}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem icon="trash-2" danger disabled={busy} onSelect={() => { closeMenu(); onRequestDelete(row) }}>
          {t(C.delete)}
        </DropdownMenuItem>
      </>
    ),
    [busy, onSelect, onToggle, onRequestDelete, t],
  )

  if (!hasRules) return <EmptyState prominent icon="network" title={t(C.emptyTitle)} hint={t(C.emptyHint)} hintSubtle />
  if (rows.length === 0) {
    return (
      <EmptyState
        prominent
        icon="search"
        title={t(C.filterEmpty)}
        action={<Button variant="secondary" size="sm" icon="rotate-ccw" onClick={onResetFilters}>{t(C.resetFilters)}</Button>}
      />
    )
  }

  return (
    <>
      <List label={t(C.screenTitle)}>
        {rows.map((row) => (
          <ListRow
            key={row.id}
            className={row.enabled ? 'pf-rule-row' : 'pf-rule-row pf-row-stopped'}
            data-rule-id={row.id}
            {...contextMenu.getTriggerProps(row.id)}
            selected={editingId === row.id}
            tone={row.statusKind === 'error' ? 'danger' : row.statusKind === 'waiting_node' ? 'warn' : 'default'}
            title={row.name}
            meta={
              <>
                <span className="pf-route-box flex-wrap min-w-0">
                  <code className="pf-route-listen mono text-sm font-medium nowrap">{row.listenAddr}</code>
                  <HelmxIcon name="arrow-right" size={12} className="pf-route-arrow shrink-0" />
                  <code className="pf-route-target mono text-sm truncate" title={row.targetAddr}>{row.targetAddr}</code>
                </span>
                <span className="pf-node-meta flex-wrap min-w-0">
                  <HelmxIcon name={row.nodeId === 'local' ? 'laptop' : 'server'} size={11} />
                  <span className="mono">{row.nodeId}</span>
                  {nodes !== undefined && row.nodeKnown === false && <Badge tone="warn">{t(C.nodeUnknown)}</Badge>}
                  {nodes !== undefined && row.nodeKnown === true && row.nodeOnline === false && <Badge tone="warn">{t(C.nodeOffline)}</Badge>}
                </span>
              </>
            }
            description={row.lastError ? <span className="pf-error-text" title={row.lastError}>{row.lastError}</span> : undefined}
            trailing={
              <Stack direction="horizontal" align="center" gap="sm">
                <span className="pf-row-conns nowrap tabular-nums">
                  {pfCardConnectionsLabel(row.activeConnections, row.totalConnections, locale)}
                </span>
                <Switch
                  checked={row.enabled}
                  disabled={busy}
                  aria-label={`${t(C.toggleEnable)}: ${row.name}`}
                  onChange={(checked) => onToggle(row, checked)}
                />
              </Stack>
            }
            status={<StatusLight tone={row.displayTone} label={pfStatusLabel(row.statusKind, locale)} />}
            actions={
              <IconButton
                icon="trash-2"
                size="xs"
                variant="ghost"
                className="pf-row-delete-btn"
                label={t(C.delete)}
                disabled={busy}
                pending={pendingKey === `delete:${row.id}`}
                onClick={() => onRequestDelete(row)}
              />
            }
            onSelect={() => onSelect(row.id)}
          />
        ))}
      </List>
      <PointDropdownMenu {...contextMenu.menuProps} inline={inlineMenu} aria-label={t(C.moreActions)}>
        {contextTargetRow !== null ? renderContextMenuItems(contextTargetRow, closeContextMenu) : null}
      </PointDropdownMenu>
    </>
  )
}
