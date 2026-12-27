import { Fragment, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, IconButton, TimelineRow, TimelineRowAction, useIsomorphicLayoutEffect, type OpenTimelineDetail } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { formatDurationMs } from '../lib/format.js'
import { appliedDiffTotals } from './turn-touched-files.js'
import { isProcessStep, summarizeProcess, type ProcessSummary, type TurnBlock, type AssistantTurnPresentation } from './turn-presentation.js'
import { commandProgress, recentProcessRows, stepActivity, thinkingLinePresentation, type ActivityRow } from './conversation-activity-model.js'
import { ActivityItem, ConversationActivityFeed } from './ConversationActivityLine.js'
import { ProcessPageAction } from './ProcessPageAction.js'
import { processRecordMatches } from './process-window.js'
import type { ProcessPages } from './use-process-pages.js'
import { TraceRow } from './TimelineRows.js'
import { useStepGroupScroll } from './use-step-group-scroll.js'

const PROCESS_TITLES = {
  running: 'conv.turn.processRunning', blocked: 'status.awaitingApproval',
  interrupted: 'conv.turn.stopped', settled: 'conv.turn.process',
} as const
const PREVIEW_LINES = 4

interface TurnProcessProps {
  pages: ProcessPages
  presentation: AssistantTurnPresentation
  conversationId: number
  elapsed?: ReactNode
  showShortcutHint?: boolean
  onInspect?: () => void
  renderBlock: (block: TurnBlock, open: OpenTimelineDetail) => ReactNode
  onOpenDetail: OpenTimelineDetail
}

function renderDiffStatsBadge(added: number | undefined, removed: number | undefined, title: string): ReactNode {
  if (added === undefined && removed === undefined) return undefined
  return (
    <span className="trace-row-stats" title={title}>
      {removed !== undefined && removed > 0 ? <span className="trace-row-stats-remove">−{removed}</span> : null}
      {added !== undefined && added > 0 ? <span className="trace-row-stats-add">+{added}</span> : null}
    </span>
  )
}

function buildStepTimingTooltip(
  s: Pick<ProcessSummary, 'modelDurationMs' | 'toolDurationMs' | 'toolWallDurationMs'>,
  shortcutHint: string | undefined,
  t: WebMessageTranslator,
): string | undefined {
  const effTool = s.toolWallDurationMs ?? s.toolDurationMs
  const overlap = s.toolWallDurationMs !== undefined && s.toolDurationMs !== undefined && s.toolDurationMs > s.toolWallDurationMs
  const details = [
    s.modelDurationMs !== undefined ? t('conv.turn.modelDuration', { duration: formatDurationMs(s.modelDurationMs) }) : undefined,
    overlap
      ? t('conv.thinking.toolsWallWithCumulative', { wall: formatDurationMs(s.toolWallDurationMs), cumulative: formatDurationMs(s.toolDurationMs) })
      : effTool !== undefined ? t('conv.turn.toolsWallDuration', { duration: formatDurationMs(effTool) }) : undefined,
    s.toolWallDurationMs === undefined && s.toolDurationMs !== undefined ? t('conv.thinking.totalTimeTitle') : undefined,
  ].filter(Boolean).join('\n')
  return details && shortcutHint ? `${details}\n${shortcutHint}` : details || shortcutHint
}

export function TurnProcess({ pages, presentation, conversationId, elapsed, showShortcutHint, onInspect, renderBlock, onOpenDetail }: TurnProcessProps) {
  const { process: records, processState: state } = presentation
  const { t } = useWebLocale()
  const bodyId = useId()
  const { open, records: visible, older, newer, target } = pages
  const targetRef = useRef<HTMLDivElement>(null)
  const [full, setFull] = useState(false)
  const live = state === 'running' || state === 'blocked'
  const scroll = useStepGroupScroll({ enabled: open && !full, live, records: visible, onInspect: () => onInspect?.() })
  const selected = target === undefined ? undefined : visible.find(record => processRecordMatches(record, target))?.key
  useIsomorphicLayoutEffect(() => {
    const node = targetRef.current
    const viewport = scroll.viewportRef.current
    if (!node || !viewport || !selected) return
    scroll.inspect()
    if (full) node.scrollIntoView({ block: 'nearest' })
    else viewport.scrollTop += node.getBoundingClientRect().top - viewport.getBoundingClientRect().top - viewport.clientHeight / 3
  }, [target, selected])
  const summary = useMemo(() => summarizeProcess(records), [records])
  const stats = useMemo(() => !open && !live ? appliedDiffTotals(records.flatMap(step => step.kind === 'tool' && isProcessStep(step) ? [step.tool] : [])) : undefined, [open, live, records])
  const timing = buildStepTimingTooltip(summary, showShortcutHint ? t('conv.thinking.toggleShortcutHint') : undefined, t)
  // Only the expanded reader needs a height floor while it loads archived steps.
  const initialRequest = open && !pages.request?.direction ? pages.request : undefined
  const [reserved, reserve] = useState(0)
  const show = live || reserved > 0
  const rows = useMemo(() => show ? recentProcessRows(records, PREVIEW_LINES) : undefined, [records, show])
  if (live && rows && reserved < rows.length) reserve(rows.length)
  // Without tool time anchors, the cumulative duration may double-count parallel work.
  const historyDuration = summary.toolWallDurationMs === undefined ? undefined
    : formatDurationMs((summary.modelDurationMs ?? 0) + summary.toolWallDurationMs)
  const count = show || pages.hasRanges ? summary.toolCount : 0
  const counts = [count ? t('conv.turn.toolCount', { count }) : '',
    pages.hasRanges && summary.thinkingCount ? t('conv.exec.thinkingCount', { count: summary.thinkingCount }) : ''].filter(Boolean).join(' · ')
  const title = t(PROCESS_TITLES[state])
  const inspect = (key: string, trigger: HTMLButtonElement) => onOpenDetail(key, trigger, open ? scroll.inspect : onInspect)
  const renderRow = (row: ActivityRow) => {
    if (row.kind === 'tool') return <TraceRow tool={row.tool} placement={row.placement} conversationId={conversationId} onOpenDetail={inspect}
      activity={open ? 'expanded' : 'compact'} />
    if (row.kind === 'thinking') {
      const line = thinkingLinePresentation(row, t)
      return <TimelineRow {...line} detail={{ label: line.title, onOpen: trigger => inspect(row.key, trigger) }} />
    }
    if (row.kind === 'output' || row.kind === 'note') {
      const output = row.kind === 'output'
      const label = t(output ? 'conv.tool.output' : 'conv.exec.note')
      return <TimelineRow title={label} hideTitle icon={output ? 'corner-down-right' : 'message-square'} summary={row.text}
        detail={{ label, onOpen: trigger => inspect(output ? row.toolKey : row.key, trigger) }} />
    }
    return null
  }
  const item = (row: ActivityRow) => <ActivityItem key={row.key} row={row} interactive>{renderRow(row)}</ActivityItem>
  const actionsAt = (index: number) => <>
    {older?.index === index && <ProcessPageAction pages={pages} request={older.request} onInspect={scroll.inspect} />}
    {newer?.index === index && <ProcessPageAction pages={pages} request={newer.request} onInspect={scroll.inspect} />}
  </>
  return records.length > 0 && (
    <div className="msg-ai-process trace-process-group">
      <TimelineRow data-process-toggle="shell" title={title} tooltip={timing}
        trailing={show || pages.hasRanges ? elapsed : historyDuration}
        status={counts || stats ? <>
          {counts && <span className="conv-activity-count tabular-nums">{counts}</span>}
          {stats && renderDiffStatsBadge(stats.diffAddedLines, stats.diffRemovedLines, t('conv.stats.appliedDiff'))}
        </> : undefined}
        disclosure={{ open, controls: bodyId, label: t(open ? 'conv.turn.processCollapse' : 'conv.turn.processExpand'), onToggle: () => {
          if (!open) onInspect?.()
          pages.toggle()
        } }}
        actions={open ? <TimelineRowAction>
          <IconButton size="xs" icon={full ? 'minimize' : 'maximize'} label={t(full ? 'conv.exec.limitHeight' : 'conv.exec.fullHeight')}
            aria-controls={bodyId} onClick={() => { scroll.inspect(); setFull(!full) }} />
        </TimelineRowAction> : undefined}
      />
      {!open && rows && <ConversationActivityFeed rows={rows} renderRow={renderRow} />}
      <div id={bodyId} className={open && !full ? 'msg-ai-process-body trace-process-body trace-process-limited' : 'msg-ai-process-body trace-process-body'}
        hidden={!open} ref={scroll.viewportRef} role={open && !full ? 'region' : undefined}
        aria-label={open && !full ? title : undefined} tabIndex={open && !full ? 0 : undefined}
        onScroll={scroll.onScroll} onWheel={scroll.onWheel} onTouchStart={scroll.onTouchStart} onTouchMove={scroll.onTouchMove}>
        <div className="trace-group-steps" ref={scroll.contentRef}
          style={initialRequest && pages.error === undefined && reserved ? { minBlockSize: `calc(${reserved} * var(--activity-row-height))` } : undefined}>
          {initialRequest && <ProcessPageAction pages={pages} request={initialRequest} />}
          {visible.map((block, index) => {
            // Only inline notes and retry notices have persistent outline targets. The page window is empty when closed.
            if (!open) return block.kind === 'text' || block.kind === 'failure' ? renderBlock(block, inspect) : null
            const body = !isProcessStep(block) ? renderBlock(block, inspect) : <>
              {item(stepActivity(block))}
              {block.kind === 'tool' && commandProgress(block.tool, 2).map(line => item(line))}
            </>
            return <Fragment key={block.key}>
              {actionsAt(index)}
              {block.key === selected ? <div className="trace-process-target" data-process-entry-id={target} ref={targetRef}>{body}</div> : body}
            </Fragment>
          })}
          {open && actionsAt(visible.length)}
        </div>
      </div>
      {open && !full && scroll.showLatest && <div className="trace-process-latest">
        <Button size="xs" variant="ghost" icon="arrow-down" onClick={scroll.followLatest}>{t('conv.exec.latest')}</Button>
      </div>}
    </div>
  )
}
