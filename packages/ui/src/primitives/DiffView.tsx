/**
 * Unified read-only structured Diff surface (`<DiffView>`) shared across host
 * and plugins (`builtin:changes`, `builtin:notes`, etc.).
 *
 * Reuses semantic `--diff-*` / `--code-*` tokens, supports dual/single adaptive
 * line numbers (`@container (max-width: 680px)`), bounded word-level inline diff
 * highlights, optional hunk headers, line-wrap mode, line-jump hooks, and
 * large-diff row folding.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import {
  Fragment,
  useMemo,
  useState,
  type KeyboardEventHandler,
  type MouseEventHandler,
  type PointerEventHandler,
  type ReactNode,
  type Ref,
} from 'react'
import { joinClass } from '../join-class.js'
import { uiCopy } from '../ui-copy.js'
import { useUiLocale, useUiTranslator } from '../ui-locale-context.js'
import { Button } from './Button.js'
import {
  decorateDiffHunks,
  type DecoratedDiffHunkRow,
  type DiffHunk,
  type DiffWordSegment,
} from './diff-view-model.js'

const DEFAULT_FOLD_THRESHOLD_ROWS = 350

export interface DiffViewProps {
  /** Structured unified diff hunks (compatible with `GitDiffHunk` and `buildTextDiffHunks`). */
  hunks: readonly DiffHunk[]
  /** Soft-wrap long lines (recommended `true` for prose/Markdown, `false` for code). */
  wrapLines?: boolean
  /** Render old/new line-number gutter columns (adaptive single column at `<= 680px`). Defaults to `true`. */
  showLineNumbers?: boolean
  /** Render `@@ ... @@` hunk header rows. Defaults to `true`. */
  showHunkHeaders?: boolean
  /** Fold rows beyond this threshold with expand/collapse toggle (`0` or `Infinity` disables folding). Defaults to `350`. */
  foldThresholdRows?: number
  /** Key whose change resets the expanded fold state (e.g. file path + commit/rev). */
  resetKey?: string
  /** Optional banner rendered inside the top of the diff surface (e.g. untracked notice). */
  banner?: ReactNode
  /** Optional click handler on line numbers and hunk headers (receives 1-based line number). */
  onJumpToLine?: (line: number) => void
  /** Tooltip / title attribute on line-jump buttons. */
  jumpToLineTitle?: string
  /** Optional accessible label; when provided, stamps `role="region"` and `aria-label`. */
  ariaLabel?: string
  /** Extra class name appended to `.helmx-diff-surface`. */
  className?: string
  /** Optional ref to the `.helmx-diff-surface` container. */
  surfaceRef?: Ref<HTMLDivElement>
  onPointerDown?: PointerEventHandler<HTMLDivElement>
  onPointerUp?: PointerEventHandler<HTMLDivElement>
  onMouseUp?: MouseEventHandler<HTMLDivElement>
  onKeyUp?: KeyboardEventHandler<HTMLDivElement>
}

function formatExpandRemaining(count: number, locale: string): string {
  return locale === 'zh-CN' ? `展开剩余 ${count} 行` : `Show ${count} more lines`
}

function DiffLineRow({
  row,
  showLineNumbers,
  onJumpToLine,
  jumpTitle,
}: {
  row: DecoratedDiffHunkRow
  showLineNumbers: boolean
  onJumpToLine?: (line: number) => void
  jumpTitle?: string
}): ReactNode {
  const sign = row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ' '
  const rowClass = `helmx-diff-row-${row.kind}`
  const wordClass = row.kind === 'add' ? 'helmx-diff-word-add' : 'helmx-diff-word-remove'
  const oldNum = row.kind !== 'add' && row.oldLine !== undefined ? String(row.oldLine) : ''
  const newNum = row.kind !== 'remove' && row.newLine !== undefined ? String(row.newLine) : ''
  const singleNum = row.kind === 'remove' ? oldNum : newNum !== '' ? newNum : oldNum
  const targetLine = row.newLine ?? row.oldLine

  const renderLineNum = (textNum: string, extraClass: string): ReactNode => {
    if (onJumpToLine !== undefined && targetLine !== undefined && textNum !== '') {
      return (
        <button
          type="button"
          className={`helmx-diff-num ${extraClass} helmx-diff-num-btn`}
          title={jumpTitle}
          onClick={() => onJumpToLine(targetLine)}
        >
          {textNum}
        </button>
      )
    }
    return <span className={`helmx-diff-num ${extraClass}`}>{textNum}</span>
  }

  return (
    <div
      className={joinClass('helmx-diff-row', !showLineNumbers && 'is-plain', rowClass)}
      data-diff-kind={row.kind}
      data-diff-line={targetLine !== undefined ? String(targetLine) : undefined}
    >
      {showLineNumbers ? (
        <>
          {renderLineNum(oldNum, 'helmx-diff-num-old')}
          {renderLineNum(newNum, 'helmx-diff-num-new')}
          {renderLineNum(singleNum, 'helmx-diff-num-single')}
        </>
      ) : null}
      <span className="helmx-diff-content min-w-0">
        <span className="helmx-diff-sign" aria-hidden="true">{sign}</span>
        {row.word !== undefined
          ? row.word.map((seg: DiffWordSegment, idx: number) =>
              seg.changed ? <span key={idx} className={wordClass}>{seg.text}</span> : <span key={idx}>{seg.text}</span>,
            )
          : row.text === '' ? ' ' : row.text}
      </span>
    </div>
  )
}

export function DiffView({
  hunks,
  wrapLines = false,
  showLineNumbers = true,
  showHunkHeaders = true,
  foldThresholdRows = DEFAULT_FOLD_THRESHOLD_ROWS,
  resetKey = '',
  banner,
  onJumpToLine,
  jumpToLineTitle,
  ariaLabel,
  className,
  surfaceRef,
  onPointerDown,
  onPointerUp,
  onMouseUp,
  onKeyUp,
}: DiffViewProps): ReactNode {
  const locale = useUiLocale()
  const t = useUiTranslator()
  const [expandedKey, setExpandedKey] = useState<string | undefined>(undefined)

  const decoratedHunks = useMemo(() => decorateDiffHunks(hunks), [hunks])
  const totalRows = useMemo(() => decoratedHunks.reduce((sum, h) => sum + h.rows.length, 0), [decoratedHunks])

  const hasFoldThreshold = Number.isFinite(foldThresholdRows) && foldThresholdRows > 0
  const expanded = !hasFoldThreshold || expandedKey === resetKey
  let remainingBudget = expanded ? Number.MAX_SAFE_INTEGER : foldThresholdRows
  const hiddenCount = hasFoldThreshold ? Math.max(0, totalRows - foldThresholdRows) : 0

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
        {decoratedHunks.map((hunk, hIdx) => {
          if (remainingBudget <= 0) return null
          const slice = hunk.rows.slice(0, remainingBudget)
          remainingBudget -= slice.length
          return (
            <Fragment key={hIdx}>
              {showHunkHeaders ? (
                onJumpToLine !== undefined && hunk.newStart > 0 ? (
                  <button
                    type="button"
                    className="helmx-diff-hunk helmx-diff-hunk-btn mono"
                    title={jumpToLineTitle}
                    onClick={() => onJumpToLine(hunk.newStart)}
                  >
                    {hunk.header}
                  </button>
                ) : (
                  <div className="helmx-diff-hunk mono">{hunk.header}</div>
                )
              ) : null}
              {slice.map((row, rIdx) => (
                <DiffLineRow
                  key={`${hIdx}:${rIdx}`}
                  row={row}
                  showLineNumbers={showLineNumbers}
                  onJumpToLine={onJumpToLine}
                  jumpTitle={jumpToLineTitle}
                />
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
              {expanded ? t(uiCopy.collapseDiff) : formatExpandRemaining(hiddenCount, locale)}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
