import { Fragment, useMemo, useState, type KeyboardEventHandler, type MouseEventHandler, type PointerEventHandler, type ReactNode, type Ref } from 'react'
import { joinClass } from '../join-class.js'
import { uiCopy } from '../ui-copy.js'
import { useUiLocale, useUiTranslator } from '../ui-locale-context.js'
import { Button } from './Button.js'
import { decorateDiffHunks, type DecoratedDiffHunkRow, type DiffHunk, type DiffWordSegment } from './diff-view-model.js'

const DEFAULT_FOLD_THRESHOLD_ROWS = 350

export interface DiffViewProps {
  hunks: readonly DiffHunk[]
  wrapLines?: boolean
  showLineNumbers?: boolean
  showHunkHeaders?: boolean
  foldThresholdRows?: number
  resetKey?: string
  banner?: ReactNode
  onJumpToLine?: (line: number) => void
  jumpToLineTitle?: string
  ariaLabel?: string
  className?: string
  surfaceRef?: Ref<HTMLDivElement>
  onPointerDown?: PointerEventHandler<HTMLDivElement>
  onPointerUp?: PointerEventHandler<HTMLDivElement>
  onMouseUp?: MouseEventHandler<HTMLDivElement>
  onKeyUp?: KeyboardEventHandler<HTMLDivElement>
}

function DiffLineRow({
  row, showLineNumbers, onJumpToLine, jumpTitle,
}: { row: DecoratedDiffHunkRow; showLineNumbers: boolean; onJumpToLine?: (line: number) => void; jumpTitle?: string }): ReactNode {
  const sign = row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ' '
  const wordClass = row.kind === 'add' ? 'helmx-diff-word-add' : 'helmx-diff-word-remove'
  const oldNum = row.kind !== 'add' && row.oldLine !== undefined ? String(row.oldLine) : ''
  const newNum = row.kind !== 'remove' && row.newLine !== undefined ? String(row.newLine) : ''
  const singleNum = row.kind === 'remove' ? oldNum : newNum !== '' ? newNum : oldNum
  const targetLine = row.newLine ?? row.oldLine

  const renderNum = (text: string, cls: string) =>
    onJumpToLine !== undefined && targetLine !== undefined && text !== '' ? (
      <button type="button" className={`helmx-diff-num ${cls} helmx-diff-num-btn`} title={jumpTitle} onClick={() => onJumpToLine(targetLine)}>{text}</button>
    ) : (
      <span className={`helmx-diff-num ${cls}`}>{text}</span>
    )

  return (
    <div
      className={joinClass('helmx-diff-row', !showLineNumbers && 'is-plain', `helmx-diff-row-${row.kind}`)}
      data-diff-kind={row.kind}
      data-diff-line={targetLine !== undefined ? String(targetLine) : undefined}
    >
      {showLineNumbers ? <>{renderNum(oldNum, 'helmx-diff-num-old')}{renderNum(newNum, 'helmx-diff-num-new')}{renderNum(singleNum, 'helmx-diff-num-single')}</> : null}
      <span className="helmx-diff-content min-w-0">
        <span className="helmx-diff-sign" aria-hidden="true">{sign}</span>
        {row.word !== undefined
          ? row.word.map((seg: DiffWordSegment, idx: number) => <span key={idx} className={seg.changed ? wordClass : undefined}>{seg.text}</span>)
          : row.text === '' ? ' ' : row.text}
      </span>
    </div>
  )
}

export function DiffView({
  hunks, wrapLines = false, showLineNumbers = true, showHunkHeaders = true, foldThresholdRows = DEFAULT_FOLD_THRESHOLD_ROWS,
  resetKey = '', banner, onJumpToLine, jumpToLineTitle, ariaLabel, className, surfaceRef, onPointerDown, onPointerUp, onMouseUp, onKeyUp,
}: DiffViewProps): ReactNode {
  const locale = useUiLocale()
  const t = useUiTranslator()
  const [expandedKey, setExpandedKey] = useState<string | undefined>(undefined)

  const decorated = useMemo(() => decorateDiffHunks(hunks), [hunks])
  const totalRows = useMemo(() => decorated.reduce((sum, h) => sum + h.rows.length, 0), [decorated])
  const hasFold = Number.isFinite(foldThresholdRows) && foldThresholdRows > 0
  const expanded = !hasFold || expandedKey === resetKey
  let remainingBudget = expanded ? Number.MAX_SAFE_INTEGER : foldThresholdRows
  const hiddenCount = hasFold ? Math.max(0, totalRows - foldThresholdRows) : 0

  return (
    <div
      ref={surfaceRef}
      className={joinClass('helmx-diff-surface', 'selectable', wrapLines && 'is-wrap', className)}
      role={ariaLabel !== undefined ? 'region' : undefined}
      aria-label={ariaLabel}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onMouseUp={onMouseUp}
      onKeyUp={onKeyUp}
    >
      {banner}
      <div className="helmx-diff-table flex-col mono">
        {decorated.map((hunk, hIdx) => {
          if (remainingBudget <= 0) return null
          const slice = hunk.rows.slice(0, remainingBudget)
          remainingBudget -= slice.length
          return (
            <Fragment key={hIdx}>
              {showHunkHeaders ? (
                onJumpToLine !== undefined && hunk.newStart > 0 ? (
                  <button type="button" className="helmx-diff-hunk helmx-diff-hunk-btn mono" title={jumpToLineTitle} onClick={() => onJumpToLine(hunk.newStart)}>
                    {hunk.header}
                  </button>
                ) : (
                  <div className="helmx-diff-hunk mono">{hunk.header}</div>
                )
              ) : null}
              {slice.map((row, rIdx) => (
                <DiffLineRow key={`${hIdx}:${rIdx}`} row={row} showLineNumbers={showLineNumbers} onJumpToLine={onJumpToLine} jumpTitle={jumpToLineTitle} />
              ))}
            </Fragment>
          )
        })}
        {hiddenCount > 0 ? (
          <div className="helmx-diff-fold-bar">
            <Button
              variant="inline"
              size="xs"
              icon={expanded ? 'chevron-up' : 'chevron-down'}
              onClick={() => setExpandedKey((cur) => (cur === resetKey ? undefined : resetKey))}
            >
              {expanded ? t(uiCopy.collapseDiff) : locale === 'zh-CN' ? `展开剩余 ${hiddenCount} 行` : `Show ${hiddenCount} more lines`}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
