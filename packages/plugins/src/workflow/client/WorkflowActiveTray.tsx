/**
 * Composer-dock in-flight activity HUD (`COMPOSER_DOCK_SLOT`) for builtin:workflow.
 * Returns null (0px) when no tasks are active; isolates 1Hz ticking inside ActiveTrayInner.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ComposerScopeProps } from '@helmx/protocol/browser'
import { Button, DockTray, DockTrayRow, formatStopwatchMs } from '@helmx/ui'
import { useConversationPreview, ConversationActivityLine, usePluginContext, usePluginLocale, useSharedNowMs } from '@helmx/plugin-client'
import { COPY, STATUS_COPY, statusLabel, traceOpenChildLabel, traceOpenWorkbenchRunLabel, trayAwaitingElapsed, trayCountLabel } from './copy.js'
import { ProgressBadge } from './ExecutionPrimitives.js'
import { useConversationsForDiscovery, useT, useWorkflowConversationSummaries, useWorkflowRunsDoc } from './hooks.js'
import { buildActiveTraySummary, buildExecutionTree, canAttachSubagentByCall, executionConversationIds, executionLightStatus, isActiveNode, type ActiveTrayItem, type ActiveTraySummary } from './models.js'

function ActiveTrayLiveLine({ item, inline = false }: { item: ActiveTrayItem; inline?: boolean }): ReactNode {
  const { t } = useT()
  const conversationId = item.activityConversationId ?? item.conversationId
  const className = inline ? 'dock-tray-frontline' : 'dock-tray-row-live'
  if (conversationId === undefined) {
    const status = item.isBlocked ? 'blocked' : 'working'
    return <span className={className}>{t(STATUS_COPY[status])}</span>
  }
  return <ConversationActivityLine conversationId={conversationId} status={item.isBlocked ? 'blocked' : 'working'} className={className} />
}

function ActiveTrayInner({ conversationId, summary }: { conversationId: number; summary: ActiveTraySummary }): ReactNode {
  const preview = useConversationPreview()
  const ctx = usePluginContext(), { locale, t } = useT()
  const [expanded, setExpanded] = useState(false)
  const prevConvId = useRef(conversationId)
  useEffect(() => { if (prevConvId.current !== conversationId) { prevConvId.current = conversationId; setExpanded(false) } }, [conversationId])

  const nowMs = useSharedNowMs(summary.earliestStartedAt !== undefined || summary.earliestPendingAskSince !== undefined)
  const hasBlocked = summary.blockedCount > 0
  const singleItem = summary.items.length === 1 ? summary.items[0] : undefined
  const headline = singleItem ?? summary.items.find((i) => i.isBlocked && i.activityConversationId !== undefined) ?? summary.items.find((i) => i.activityConversationId !== undefined)
  const elapsedOf = (blocked: boolean, pendingSince?: number, startedAt?: number) =>
    blocked && nowMs !== undefined && pendingSince !== undefined
      ? { text: trayAwaitingElapsed(formatStopwatchMs(Math.max(0, nowMs - pendingSince)), locale), waiting: true }
      : { text: nowMs !== undefined && startedAt !== undefined ? formatStopwatchMs(Math.max(0, nowMs - startedAt)) : undefined, waiting: false }

  const countText = trayCountLabel(summary.blockedCount, summary.runningCount, summary.activeCount, locale)
  const trayStatus = hasBlocked ? 'blocked' : 'working'

  const renderRow = (item: ActiveTrayItem): ReactNode => {
    const itemStatus = item.isBlocked ? 'blocked' : 'working'
    const { text: itemElapsed, waiting } = elapsedOf(item.isBlocked, item.pendingAskSince, item.startedAt)
    return (
      <DockTrayRow
        key={item.key}
        status={executionLightStatus(itemStatus)}
        statusLabel={statusLabel(itemStatus, locale)}
        title={item.title}
        badge={item.progress ? <ProgressBadge done={item.progress.done} total={item.progress.total} className="dock-tray-badge tabular-nums" /> : undefined}
        elapsed={waiting && itemElapsed ? <span className="dock-tray-elapsed dock-tray-elapsed-warn tabular-nums">{itemElapsed}</span> : itemElapsed}
        live={<ActiveTrayLiveLine item={item} />}
        onOpen={item.conversationId !== undefined ? () => preview(item.conversationId!) : item.runId !== undefined ? () => ctx.openWorkbench('tasks', { runId: item.runId }) : undefined}
        openAriaLabel={
          item.conversationId !== undefined ? `${item.title} — ${traceOpenChildLabel(item.conversationId, locale)}`
            : item.runId !== undefined ? `${item.title} — ${traceOpenWorkbenchRunLabel(item.runId, locale)}` : item.title
        }
      />
    )
  }

  return (
    <DockTray
      warn={hasBlocked}
      regionLabel={t(COPY.trayRegionAria)}
      expanded={expanded}
      onToggle={() => setExpanded((v) => !v)}
      toggleLabel={`${countText} — ${t(expanded ? COPY.trayCollapse : COPY.trayExpand)}`}
      toggleTitle={t(expanded ? COPY.trayCollapse : COPY.trayExpand)}
      status={executionLightStatus(trayStatus)}
      statusLabel={statusLabel(trayStatus, locale)}
      badge={singleItem?.progress ? <ProgressBadge done={singleItem.progress.done} total={singleItem.progress.total} className="dock-tray-badge tabular-nums" /> : undefined}
      count={expanded || !singleItem ? countText : singleItem.title}
      frontline={headline ? <ActiveTrayLiveLine item={headline} inline /> : undefined}
      elapsed={elapsedOf(hasBlocked, summary.earliestPendingAskSince, summary.earliestStartedAt).text}
      barAction={
        <Button variant="secondary" size="xs" icon="workflow" className="dock-tray-workbench dock-tray-workbench-btn" title={t(COPY.trayWorkbench)} aria-label={t(COPY.trayWorkbench)} onClick={() => ctx.openWorkbench('tasks')}>
          <span className="dock-tray-action-label">{t(COPY.trayWorkbench)}</span>
        </Button>
      }
    >
      {summary.items.map(renderRow)}
    </DockTray>
  )
}

export function WorkflowActiveTray(props: Partial<ComposerScopeProps>): ReactNode {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const conversationId = props.conversation?.id ?? ctx.conversationId
  const { runs } = useWorkflowRunsDoc(conversationId)
  // A settled workflow can surface again when a recorded node needs input. Keep discovery
  // for those runs and unbound native children without cold-reading the entire history.
  const discover = conversationId !== undefined && runs.some(run => canAttachSubagentByCall(run)
    || run.kind !== 'subagent' && run.status !== 'running' && run.resumedByRunId === undefined
    && run.nodes?.some(node => node.conversationId !== undefined && node.status !== 'aborted'))
  const discovery = useConversationsForDiscovery(discover)
  const ids = useMemo(() => conversationId === undefined || discover ? [] : executionConversationIds(
    buildExecutionTree({ rootConversationId: conversationId, conversations: [], runs }).filter(isActiveNode),
  ), [conversationId, discover, runs])
  const summaries = useWorkflowConversationSummaries(ids)
  const summary = useMemo(() => conversationId === undefined ? undefined : buildActiveTraySummary({
    rootConversationId: conversationId, conversations: discover ? discovery : [...summaries.values()], runs,
  }, locale), [conversationId, discover, discovery, summaries, runs, locale])
  return conversationId === undefined || !summary || summary.items.length === 0 ? null : <ActiveTrayInner conversationId={conversationId} summary={summary} />
}
