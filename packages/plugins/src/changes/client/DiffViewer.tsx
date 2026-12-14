/**
 * Structured single-file Git diff viewer (composes `@helmx/ui` `<DiffView>`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  CopyButton,
  DiffView,
  EmptyState,
  IconButton,
  LoadingState,
  PaneToolbar,
  resolveLocalizedText,
  type BadgeTone,
  type LocalizedText,
} from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import type { GitDiffFileResult, GitDiffFileStatus } from '../../contracts-types.js'
import {
  CHG_COPY,
  chgBytesLabel,
  chgSpecialFileDetail,
  statusLabelText,
} from './copy.ts'
import {
  formatInspectGitCommand,
  splitFilePath,
} from './diff-model.ts'

export interface DiffTextSelection {
  readonly text: string
  readonly startLine?: number
  readonly endLine?: number
}

export interface DiffContentProps {
  filePath: string
  status?: GitDiffFileStatus
  loading?: boolean
  error?: string
  result?: GitDiffFileResult
  diffBase: 'baseCommit' | 'HEAD' | 'upstream' | 'commit'
  baseCommit?: string
  selectedCommit?: string
  wrapLines: boolean
  onRetry?: () => void
  onJumpToLine?: (line: number) => void
  onAskSelection?: (selection: DiffTextSelection) => void
  stateClassName?: string
}

export interface DiffViewerProps {
  filePath?: string
  missingFilePath?: string
  oldPath?: string
  status?: GitDiffFileStatus
  loading?: boolean
  error?: string
  result?: GitDiffFileResult
  diffBase: 'baseCommit' | 'HEAD' | 'upstream' | 'commit'
  baseCommit?: string
  selectedCommit?: string
  fileIndex?: number
  totalFiles?: number
  onPrevFile?: () => void
  onNextFile?: () => void
  onRetry?: () => void
  onBack?: () => void
  onOpenFullFile?: () => void
  onJumpToLine?: (line: number) => void
  onReferenceFile?: () => void
  onAskSelection?: (selection: DiffTextSelection) => void
  openingFullFile?: boolean
}

const STATUS_TONE: Record<GitDiffFileStatus, BadgeTone> = {
  A: 'ok',
  U: 'ok',
  D: 'err',
  R: 'accent',
  C: 'accent',
  M: 'warn',
}

function closestLineNumber(node: Node | null): number | undefined {
  const el = node instanceof Element ? node : node?.parentElement ?? null
  const rowEl = el?.closest<HTMLElement>('[data-diff-line]')
  if (rowEl === null || rowEl === undefined) return undefined
  const raw = Number(rowEl.dataset['diffLine'])
  return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined
}

function readDiffSelection(container: HTMLElement | null): DiffTextSelection | null {
  if (container === null || typeof document === 'undefined' || typeof document.getSelection !== 'function') {
    return null
  }
  const sel = document.getSelection()
  if (sel === null || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  const ancestor = range.commonAncestorContainer
  if (!container.contains(ancestor)) return null
  const text = sel.toString().trim()
  if (text === '') return null
  const start = closestLineNumber(range.startContainer)
  const end = closestLineNumber(range.endContainer)
  const startLine = start !== undefined && end !== undefined ? Math.min(start, end) : (start ?? end)
  const endLine = start !== undefined && end !== undefined ? Math.max(start, end) : (end ?? start)
  return {
    text,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  }
}

export function DiffContent(props: DiffContentProps): ReactNode {
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const {
    filePath,
    status,
    loading,
    error,
    result,
    diffBase,
    baseCommit,
    selectedCommit,
    wrapLines,
    onRetry,
    onJumpToLine,
    onAskSelection,
    stateClassName = 'chg-viewer-state',
  } = props
  const [textSelection, setTextSelection] = useState<DiffTextSelection | null>(null)
  const surfaceRef = useRef<HTMLDivElement | null>(null)

  const currentKey = `${filePath}\u0000${diffBase}\u0000${baseCommit ?? ''}\u0000${selectedCommit ?? ''}`

  const refreshSelection = useCallback(() => {
    if (onAskSelection === undefined) return
    setTextSelection(readDiffSelection(surfaceRef.current))
  }, [onAskSelection])

  const clearSelection = useCallback(() => {
    setTextSelection(null)
    document.getSelection()?.removeAllRanges?.()
  }, [])

  useEffect(() => {
    setTextSelection(null)
  }, [currentKey])

  useEffect(() => {
    if (onAskSelection === undefined || typeof document === 'undefined') return
    const handleSelectionChange = () => {
      refreshSelection()
    }
    document.addEventListener('selectionchange', handleSelectionChange)
    return () => document.removeEventListener('selectionchange', handleSelectionChange)
  }, [onAskSelection, refreshSelection])

  const hunks = result && (result.kind === 'diff' || result.kind === 'untracked') ? result.hunks : []

  const effectiveStatus = (result && 'status' in result ? result.status : undefined) ?? status ?? 'M'
  const gitCommand =
    effectiveStatus === 'U' ? undefined : formatInspectGitCommand({ filePath, diffBase, baseCommit, selectedCommit })
  const wrapState = (node: ReactNode): ReactNode => <div className={stateClassName}>{node}</div>

  if (loading && !result) return wrapState(<LoadingState label={t(CHG_COPY.loadingFile)} />)

  if (error !== undefined) {
    return wrapState(
      <Callout tone="err">
        <div className="flex-col gap-2 items-start">
          <div className="break-word">{error}</div>
          {onRetry ? (
            <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onRetry}>{t(CHG_COPY.retry)}</Button>
          ) : null}
        </div>
      </Callout>,
    )
  }

  if (!result) return null

  if (result.kind === 'binary') {
    return wrapState(
      <Callout tone="warn" title={t(CHG_COPY.binaryFileTitle)}>
        <div className="flex-col gap-2 items-start">
          <div>{t(CHG_COPY.binaryFileDesc)}</div>
          {result.size !== undefined ? <div className="mono text-muted">{chgBytesLabel(result.size)}</div> : null}
          {gitCommand ? <CopyButton text={gitCommand} label={t(CHG_COPY.copyCommand)} /> : null}
        </div>
      </Callout>,
    )
  }

  if (result.kind === 'too_large') {
    return wrapState(
      <Callout tone="warn" title={t(CHG_COPY.tooLargeTitle)}>
        <div className="flex-col gap-2 items-start">
          <div>{t(result.reason === 'line_budget_exceeded' ? CHG_COPY.tooLargeLineReason : CHG_COPY.tooLargeByteReason)}</div>
          <div className="flex-row-md text-sm mono tabular-nums">
            <span className="chg-stat-add">{`+${result.additions}`}</span>
            <span className="chg-stat-del">{`−${result.deletions}`}</span>
            {result.size !== undefined ? <span className="text-muted">{chgBytesLabel(result.size)}</span> : null}
          </div>
          {gitCommand ? (
            <div className="flex-row-md flex-wrap">
              <code className="mono chg-command-code">{gitCommand}</code>
              <CopyButton text={gitCommand} label={t(CHG_COPY.copyCommand)} />
            </div>
          ) : null}
        </div>
      </Callout>,
    )
  }

  if (result.kind === 'special_file') {
    return wrapState(
      <Callout tone="warn" title={t(CHG_COPY.specialFileTitle)}>
        <div>{chgSpecialFileDetail(result.fileKind, locale)}</div>
      </Callout>,
    )
  }

  if (result.kind === 'absent') return wrapState(<EmptyState compact title={t(CHG_COPY.absentFileTitle)} />)
  if (result.kind === 'unchanged' || hunks.length === 0) {
    return wrapState(<EmptyState compact title={t(CHG_COPY.unchangedFileTitle)} />)
  }

  const jumpTitle = onJumpToLine !== undefined ? t(CHG_COPY.jumpToLineTitle) : undefined

  return (
    <DiffView
      hunks={hunks}
      wrapLines={wrapLines}
      resetKey={currentKey}
      surfaceRef={surfaceRef}
      onMouseUp={refreshSelection}
      onKeyUp={refreshSelection}
      onJumpToLine={onJumpToLine}
      jumpToLineTitle={jumpTitle}
      banner={result.kind === 'untracked' ? <div className="chg-diff-banner">{t(CHG_COPY.untrackedBadge)}</div> : undefined}
      topSlot={
        textSelection !== null && onAskSelection !== undefined ? (
          <div className="chg-selection-bar" role="region" aria-label={t(CHG_COPY.askDiffSelection)}>
            <Button
              size="xs"
              variant="primary"
              icon="message-square"
              onClick={() => {
                onAskSelection(textSelection)
                clearSelection()
              }}
            >
              {t(CHG_COPY.askDiffSelection)}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              icon="x"
              onClick={clearSelection}
            >
              {t(CHG_COPY.clearDiffSelection)}
            </Button>
          </div>
        ) : undefined
      }
    />
  )
}

export function DiffViewer(props: DiffViewerProps): ReactNode {
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const {
    filePath,
    missingFilePath,
    oldPath,
    status,
    loading,
    error,
    result,
    diffBase,
    baseCommit,
    selectedCommit,
    fileIndex,
    totalFiles,
    onPrevFile,
    onNextFile,
    onRetry,
    onBack,
    onOpenFullFile,
    onJumpToLine,
    onReferenceFile,
    onAskSelection,
    openingFullFile,
  } = props
  const [wrapLines, setWrapLines] = useState(false)

  if (filePath === undefined) {
    return (
      <div className="chg-viewer-empty">
        <EmptyState
          compact
          icon="file-diff"
          title={t(missingFilePath !== undefined ? CHG_COPY.unchangedFileTitle : CHG_COPY.selectFileHint)}
          hint={missingFilePath !== undefined ? <span className="mono">{missingFilePath}</span> : undefined}
        />
      </div>
    )
  }

  const effectiveStatus = (result && 'status' in result ? result.status : undefined) ?? status ?? 'M'
  const effectiveOldPath = (result && 'oldPath' in result ? result.oldPath : undefined) ?? oldPath
  const { dir, name } = splitFilePath(filePath)
  const additions = result && 'additions' in result ? result.additions : undefined
  const deletions = result && 'deletions' in result ? result.deletions : undefined
  const showPager = totalFiles !== undefined && totalFiles > 1 && fileIndex !== undefined && fileIndex >= 0

  return (
    <div className="chg-viewer flex-col">
      <PaneToolbar
        surface="elevated"
        density="compact"
        className="chg-viewer-head"
        label={filePath}
        start={
          onBack ? (
            <Button
              variant="ghost"
              size="sm"
              icon="arrow-left"
              className="chg-mobile-back"
              title={t(CHG_COPY.backToFilesTitle)}
              onClick={onBack}
            >
              {t(CHG_COPY.backToFiles)}
            </Button>
          ) : undefined
        }
        meta={
          <>
            <Badge tone={STATUS_TONE[effectiveStatus]}>{statusLabelText(effectiveStatus, locale)}</Badge>
            <div className="chg-viewer-path truncate mono" title={effectiveOldPath ? `${effectiveOldPath} -> ${filePath}` : filePath}>
              {effectiveOldPath ? (
                <>
                  <span className="text-muted">{`${effectiveOldPath} -> `}</span>
                  <span className="chg-viewer-filename">{filePath}</span>
                </>
              ) : (
                <>
                  {dir !== '' ? <span className="text-muted">{dir}</span> : null}
                  <span className="chg-viewer-filename">{name}</span>
                </>
              )}
            </div>
            {additions !== undefined && deletions !== undefined ? (
              <span className="flex-row shrink-0 text-sm mono tabular-nums">
                <span className="chg-stat-add">{`+${additions}`}</span>
                <span className="chg-stat-del">{`−${deletions}`}</span>
              </span>
            ) : null}
          </>
        }
        actions={
          <>
            {showPager ? (
              <div className="flex-row-sm">
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon="chevron-left"
                  disabled={!onPrevFile}
                  label={t(CHG_COPY.prevFile)}
                  onClick={onPrevFile}
                />
                <span className="chg-file-pager-count text-xs mono tabular-nums">{`${fileIndex + 1}/${totalFiles}`}</span>
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon="chevron-right"
                  disabled={!onNextFile}
                  label={t(CHG_COPY.nextFile)}
                  onClick={onNextFile}
                />
              </div>
            ) : null}
            <IconButton
              variant="ghost"
              size="sm"
              icon="wrap-text"
              active={wrapLines}
              label={t(wrapLines ? CHG_COPY.unwrapLines : CHG_COPY.wrapLines)}
              onClick={() => setWrapLines((v) => !v)}
            />
            {onReferenceFile ? (
              <IconButton
                variant="ghost"
                size="sm"
                icon="paperclip"
                label={t(CHG_COPY.referenceInComposer)}
                onClick={onReferenceFile}
              />
            ) : null}
            {onOpenFullFile ? (
              <IconButton
                variant="ghost"
                size="sm"
                icon="external-link"
                pending={openingFullFile}
                label={t(CHG_COPY.openFullFile)}
                onClick={onOpenFullFile}
              />
            ) : null}
            <CopyButton text={filePath} label={t(CHG_COPY.copyPath)} responsiveLabel className="btn btn-ghost btn-sm" />
          </>
        }
      />
      <div className="chg-viewer-body">
        <DiffContent
          filePath={filePath}
          status={status}
          loading={loading}
          error={error}
          result={result}
          diffBase={diffBase}
          baseCommit={baseCommit}
          selectedCommit={selectedCommit}
          wrapLines={wrapLines}
          onRetry={onRetry}
          onJumpToLine={onJumpToLine}
          onAskSelection={onAskSelection}
        />
      </div>
    </div>
  )
}
