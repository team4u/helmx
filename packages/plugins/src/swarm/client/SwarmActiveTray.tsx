/**
 * builtin:swarm composer activity tray (COMPOSER_DOCK_SLOT, coordinator-only, Fast Refresh compliant).
 */
import { useMemo, useState, type ReactNode } from 'react'
import type { ComposerScopeProps } from '@helmx/protocol/browser'
import { Badge, Button, DockTray, DockTrayRow, Tooltip, resolveLocalizedText } from '@helmx/ui'
import { ConversationActivityLine, useConversationPreview, usePluginContext, usePluginDoc, usePluginLocale, usePluginSessionDoc } from '@helmx/plugin-client'
import { SWARM_WORKBENCH_PANEL_ID, type SwarmIndexDoc } from './models.ts'
import { buildSwarmTraySummary, type SwarmTrayItem } from './model-tray.ts'
import { resolveGroupTimingView, resolveTrayMemberTimingView } from './model-timing.ts'
import { parseBoardView, resolveConversationBoardLink, type BoardStateDoc } from './board-model.ts'
import { useBoardMemberSummaries, useElapsedNowMs } from './hooks.ts'
import * as C from './copy.ts'

function SwarmTrayRow({ item, nowMs }: { item: SwarmTrayItem; nowMs: number | undefined }): ReactNode {
  const preview = useConversationPreview(), locale = usePluginLocale(), rowTiming = resolveTrayMemberTimingView(item, nowMs, locale)
  return (
    <DockTrayRow
      classPrefix="sw-tray" status={item.isBlocked ? 'blocked' : 'running'}
      statusLabel={C.memberLiveStateLabel(item.isBlocked ? 'blocked' : 'working', locale)} title={`@${item.name}`}
      elapsed={rowTiming ? <Tooltip content={rowTiming.tooltip} className="sw-timing-tooltip"><span className={`dock-tray-elapsed sw-tray-row-elapsed shrink-0 nowrap tabular-nums${rowTiming.isWarn ? ' sw-tray-row-elapsed-warn' : ''}`}>{rowTiming.label}</span></Tooltip> : undefined}
      live={<ConversationActivityLine conversationId={item.conversationId} status={item.isBlocked ? 'blocked' : 'working'} className="dock-tray-row-live sw-tray-row-live" />}
      onOpen={() => preview(item.conversationId)} openAriaLabel={`@${item.name} — ${C.trayRowOpenLabel(item.name, locale)}`}
    />
  )
}

function SwarmCoordinatorTray({ conversationId, groupId }: { conversationId: number; groupId: string }): ReactNode {
  const ctx = usePluginContext(), locale = usePluginLocale(), [expanded, setExpanded] = useState(false)
  const rawBoard = usePluginSessionDoc<BoardStateDoc | null>('board-state', { conversationId })
  const board = useMemo(() => {
    const parsed = rawBoard !== undefined ? parseBoardView(rawBoard) : undefined
    return parsed && parsed.group.id === groupId && parsed.group.coordinatorConversationId === conversationId && parsed.group.status === 'active' ? parsed : undefined
  }, [rawBoard, conversationId, groupId])
  const conversations = useBoardMemberSummaries(board)
  const summary = useMemo(() => (board ? buildSwarmTraySummary(board, conversations) : undefined), [board, conversations])
  const nowMs = useElapsedNowMs(Boolean(summary && summary.items.length > 0))
  if (!summary || summary.items.length === 0 || !board) return null

  const hasBlocked = summary.blockedCount > 0, countText = C.trayCount(summary.blockedCount, summary.workingCount, locale)
  const headlineItem = summary.items.find((i) => i.isBlocked) ?? summary.items[0]
  const groupTiming = resolveGroupTimingView(board.group, summary.members, nowMs, locale)
  const baseTitle = resolveLocalizedText(expanded ? C.TRAY_COLLAPSE : C.TRAY_EXPAND, locale)
  const workbenchLabel = resolveLocalizedText(C.TRAY_WORKBENCH, locale)

  return (
    <DockTray
      classPrefix="sw-tray" warn={hasBlocked} regionLabel={resolveLocalizedText(C.TRAY_REGION_ARIA, locale)}
      expanded={expanded} onToggle={() => setExpanded((v) => !v)}
      toggleLabel={C.trayToggleLabel(expanded, countText, locale)} toggleTitle={groupTiming ? `${baseTitle}\n${groupTiming.tooltip}` : baseTitle}
      status={hasBlocked ? 'blocked' : 'running'} statusLabel={countText}
      badge={<Badge tone="neutral" className="dock-tray-badge sw-tray-badge tabular-nums">{C.trayProgress(summary.doneCount, summary.activeCount, locale)}</Badge>}
      count={summary.items.length > 1 || expanded ? countText : undefined}
      frontline={headlineItem ? <ConversationActivityLine conversationId={headlineItem.conversationId} status={headlineItem.isBlocked ? 'blocked' : 'working'} className="dock-tray-frontline sw-tray-frontline" /> : undefined}
      elapsed={groupTiming?.label}
      barAction={<Button variant="secondary" size="xs" icon="network" className="dock-tray-workbench sw-tray-workbench" title={workbenchLabel} aria-label={workbenchLabel} onClick={() => ctx.openWorkbench(SWARM_WORKBENCH_PANEL_ID, { groupId: board.group.id })}><span className="dock-tray-action-label">{workbenchLabel}</span></Button>}
    >
      {summary.items.map((item) => <SwarmTrayRow key={item.key} item={item} nowMs={nowMs} />)}
    </DockTray>
  )
}

export function SwarmActiveTray(props?: Partial<ComposerScopeProps>): ReactNode {
  const ctx = usePluginContext(), conversationId = props?.conversation?.id ?? ctx.conversationId
  const index = usePluginDoc<SwarmIndexDoc>('index')
  const link = useMemo(() => resolveConversationBoardLink(conversationId, index), [conversationId, index])
  if (conversationId === undefined || !link || link.coordinatorConversationId !== conversationId) return null
  return <SwarmCoordinatorTray key={conversationId} conversationId={conversationId} groupId={link.groupId} />
}
