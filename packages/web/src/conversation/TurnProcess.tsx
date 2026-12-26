import { Fragment, useId, useMemo, useState, type ReactNode } from 'react'
import { Button, IconButton, TimelineDetail, TimelineRow, TimelineRowAction } from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { formatDurationMs, formatStopwatchMs } from '../lib/format.js'
import { useSseConnected } from '../lib/store-context.js'
import { summarizeStepGroup, type StepGroupSummary } from './tool-body-model.js'
import { appliedDiffTotals, type TurnProcessState } from './tool-execution-model.js'
import { commandProgress, isCommand, keepSettledOutput, recentConversationActivity, stepActivity, type ActivityOutput, type ActivityRow } from './conversation-activity-model.js'
import { ActivityItem, ConversationActivityFeed } from './ConversationActivityLine.js'
import { TraceDetails, TraceRow, type DetailSelection } from './TimelineRows.js'
import { useStepGroupScroll } from './use-step-group-scroll.js'
import type { AssistantSegment, FoldableStep } from './timeline-model.js'

const PROCESS_TITLES = {
  running: 'conv.turn.processRunning', blocked: 'status.awaitingApproval',
  interrupted: 'conv.turn.stopped', settled: 'conv.turn.process',
} as const
const PREVIEW_LINES = 4

type Block = Exclude<AssistantSegment, { kind: 'step-group' }>
interface TurnProcessProps {
  records: readonly AssistantSegment[]
  visibleBlocks?: readonly Block[]
  state: TurnProcessState
  conversationId: number
  elapsed?: string
  showShortcutHint?: boolean
  onInspect?: () => void
  renderBlock: (block: Block) => ReactNode
  onOpenDetail: (key: string, trigger: HTMLButtonElement) => void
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
  s: Pick<StepGroupSummary, 'modelDurationMs' | 'toolDurationMs' | 'toolWallDurationMs'>,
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

export function TurnProcess({ records, visibleBlocks, state, conversationId, elapsed, showShortcutHint, onInspect, renderBlock, onOpenDetail }: TurnProcessProps) {
  const { t } = useWebLocale()
  const bodyId = useId()
  const [open, setOpen] = useState(false)
  const [full, setFull] = useState(false)
  const [selected, setSelected] = useState<DetailSelection | null>(null)
  const live = state === 'running' || state === 'blocked'
  const connected = useSseConnected()
  const steps = useMemo(() => records.flatMap<FoldableStep>(block => block.kind === 'step-group' ? block.steps : []), [records])
  const now = useSharedNowMs(connected && state === 'running' && steps.some(step => step.kind === 'tool' && step.tool.status === 'running' && step.tool.quietSince !== undefined && isCommand(step.tool)))
  const scroll = useStepGroupScroll({ enabled: open && !full, live, steps, onInspect: () => onInspect?.() })
  const summary = useMemo(() => summarizeStepGroup(steps), [steps])
  const stats = useMemo(() => !open && !live ? appliedDiffTotals(steps.flatMap(step => step.kind === 'tool' ? [step.tool] : [])) : undefined, [open, live, steps])
  const timing = buildStepTimingTooltip(summary, showShortcutHint ? t('conv.thinking.toggleShortcutHint') : undefined, t)
  // Keep only the lines the reader has seen. A fresh visit to history starts with the header alone.
  const [reserved, reserve] = useState(0)
  const [seen, remember] = useState<readonly ActivityOutput[]>([])
  const show = live || reserved > 0
  const activity = useMemo(() => show ? recentConversationActivity(records, PREVIEW_LINES, now) : undefined, [records, show, now])
  const rows = activity && keepSettledOutput(activity.rows, seen, reserved)
  if (live && rows) {
    if (reserved < rows.length) reserve(rows.length)
    const output = rows.filter((row): row is ActivityOutput => row.kind === 'output' && row.quietMs === undefined)
    if (output.length !== seen.length || output.some((line, i) => line.key !== seen[i]?.key)) remember(output)
  }
  // A remote approval can move the open step out of the log, even removing the last group.
  const moved = selected && visibleBlocks?.find(block => block.kind === 'tool' && block.key === selected.key)
  const detailSteps = moved?.kind === 'tool' ? [moved] : steps

  // Without tool time anchors, the cumulative duration may double-count parallel work.
  const historyDuration = summary.toolWallDurationMs === undefined ? undefined
    : formatDurationMs((summary.modelDurationMs ?? 0) + summary.toolWallDurationMs)
  const count = activity?.count ?? 0
  const title = t(PROCESS_TITLES[state])
  const note = selected && records.find(block => block.kind === 'text' && block.key === selected.key)
  const inspect = (key: string, trigger: HTMLButtonElement) => {
    if (open) scroll.inspect()
    else onInspect?.()
    if (records.some(block => block.kind === 'tool' && block.key === key)) onOpenDetail(key, trigger)
    else setSelected({ key, trigger })
  }
  const renderRow = (row: ActivityRow) => {
    if (row.kind === 'tool') return <TraceRow tool={row.tool} conversationId={conversationId} onOpenDetail={inspect} activity={{ compact: !open, fileCount: row.fileCount }} />
    if (row.kind === 'thinking') {
      const label = t(row.active ? 'status.thinking' : 'conv.thinking.label')
      return <TimelineRow title={label} icon={row.active ? 'loader' : 'lightbulb'} spinning={row.active} trailing={!row.active && row.durationMs ? formatDurationMs(row.durationMs) : undefined}
        detail={{ label, onOpen: trigger => inspect(row.key, trigger) }} />
    }
    if (row.kind === 'output' || row.kind === 'note') {
      const output = row.kind === 'output'
      const label = t(output ? 'conv.tool.output' : 'conv.exec.note')
      const text = output && row.quietMs ? t('conv.exec.quiet', { duration: formatStopwatchMs(row.quietMs) }) : row.text
      return <TimelineRow title={label} hideTitle icon={output ? 'corner-down-right' : 'message-square'} summary={text}
        detail={{ label, onOpen: trigger => inspect(output ? row.toolKey : row.key, trigger) }} />
    }
    return null
  }
  const item = (row: ActivityRow) => <ActivityItem key={row.key} row={row} interactive>{renderRow(row)}</ActivityItem>
  const process = records.length > 0 && (
    <div className="msg-ai-process trace-process-group">
      <TimelineRow data-process-toggle="shell" title={title} tooltip={timing}
        summary={state === 'running' ? activity?.phase : undefined}
        trailing={show ? elapsed : historyDuration}
        status={count ? <span className="conv-activity-count tabular-nums">{t('conv.turn.toolCount', { count })}</span>
          : stats && renderDiffStatsBadge(stats.diffAddedLines, stats.diffRemovedLines, t('conv.stats.appliedDiff'))}
        disclosure={{ open, controls: bodyId, label: t(open ? 'conv.turn.processCollapse' : 'conv.turn.processExpand'), onToggle: () => {
          if (!open) onInspect?.()
          setOpen(!open)
        } }}
        actions={open ? <TimelineRowAction>
          <IconButton size="xs" icon={full ? 'minimize' : 'maximize'} label={t(full ? 'conv.exec.limitHeight' : 'conv.exec.fullHeight')}
            aria-controls={bodyId} onClick={() => { scroll.inspect(); setFull(!full) }} />
        </TimelineRowAction> : undefined}
      />
      {!open && rows && reserved > 0 && <ConversationActivityFeed rows={rows} reserved={reserved} renderRow={renderRow} />}
      <div id={bodyId} className={open && !full ? 'msg-ai-process-body trace-process-body trace-process-limited' : 'msg-ai-process-body trace-process-body'}
        hidden={!open} ref={scroll.viewportRef} role={open && !full ? 'region' : undefined}
        aria-label={open && !full ? title : undefined} tabIndex={open && !full ? 0 : undefined}
        onScroll={scroll.onScroll} onWheel={scroll.onWheel} onTouchStart={scroll.onTouchStart} onTouchMove={scroll.onTouchMove}>
        <div className="trace-group-steps" ref={scroll.contentRef}>
          {records.map(block => block.kind === 'step-group'
            ? open && block.steps.map(step => <Fragment key={step.kind === 'tool' ? step.tool.key : step.thinking.key}>
                {item(stepActivity(step))}
                {step.kind === 'tool' && commandProgress(step.tool, 2, now).map(line => item(line))}
              </Fragment>)
            : renderBlock(block))}
        </div>
      </div>
      {open && !full && scroll.showLatest && <div className="trace-process-latest">
        <Button size="xs" variant="ghost" icon="arrow-down" onClick={scroll.followLatest}>{t('conv.exec.latest')}</Button>
      </div>}
    </div>
  )
  return (
    <>
      {process}
      {note?.kind === 'text' && selected ? <TimelineDetail trigger={selected.trigger} title={t('conv.exec.note')} onClose={() => setSelected(null)}>
        {renderBlock(note)}
      </TimelineDetail> : selected && <TraceDetails steps={detailSteps} selected={selected} onSelect={setSelected} conversationId={conversationId} />}
    </>
  )
}
