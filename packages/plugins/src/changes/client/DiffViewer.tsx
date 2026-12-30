/**
 * Single-file Git and per-turn previews using the same `@helmx/ui` diff surface.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge, Button, Callout, CopyButton, DiffView, EmptyState, HelperText, IconButton, LoadingState, Stack, type DiffHunk,
  PaneToolbar, SelectionAskBar, resolveLocalizedText, useSelectionAsk, type BadgeTone, type LocalizedText,
} from '@helmx/ui'
import { formatErrorMessage, useLoadTurnEditDiff, usePluginLocale, type TurnTouchedFile, type TurnTouchedFileEdit } from '@helmx/plugin-client'
import type { ToolEditDiff } from '@helmx/protocol/browser'
import type { GitDiffFileResult, GitDiffFileStatus } from '../../contracts-types.js'
import { CHG_COPY, chgBytesLabel, chgSpecialFileDetail, statusLabelText } from './copy.ts'
import { formatInspectGitCommand, splitFilePath } from './diff-model.ts'
import { editHunks, writePreview } from './turn-changes-model.ts'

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

export interface DiffViewerProps extends Omit<DiffContentProps, 'filePath' | 'wrapLines' | 'stateClassName'> {
  filePath?: string
  hint?: string
  turnPreview?: { file: TurnTouchedFile; conversationId: number; turnEntryId: number }
  missingFile?: boolean
  missingFilePath?: string
  oldPath?: string
  fileIndex?: number
  totalFiles?: number
  onPrevFile?: () => void
  onNextFile?: () => void
  onBack?: () => void
  onOpenFullFile?: () => void
  onReferenceFile?: () => void
  openingFullFile?: boolean
}

const fileStatus = ({ result, status }: Pick<DiffContentProps, 'result' | 'status'>) =>
  (result && 'status' in result ? result.status : undefined) ?? status ?? 'M'

const STATUS_TONE: Record<GitDiffFileStatus, BadgeTone> = { A: 'ok', U: 'ok', D: 'err', R: 'accent', C: 'accent', M: 'warn' }

function closestLineNumber(node: Node | null): number | undefined {
  const el = node instanceof Element ? node : node?.parentElement ?? null
  const rowEl = el?.closest<HTMLElement>('[data-diff-line]')
  if (!rowEl || rowEl.dataset['diffKind'] === 'remove') return undefined
  const raw = Number(rowEl.dataset['diffLine'])
  return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined
}

function readDiffSelection(container: HTMLElement, selection: Selection, range: Range): { text: string; data: DiffTextSelection } | null {
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return null
  const text = selection.toString()
  if (text.trim() === '') return null
  const start = closestLineNumber(range.startContainer), end = closestLineNumber(range.endContainer)
  return { text, data: start !== undefined && end !== undefined ? { text, startLine: Math.min(start, end), endLine: Math.max(start, end) } : { text } }
}

type DiffPreview = { hunks: DiffHunk[]; truncated: boolean; lineNumbersKnown?: boolean }

export function DiffContent(props: DiffContentProps & { preview?: DiffPreview }): ReactNode {
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const { filePath, loading, error, result, diffBase, baseCommit, selectedCommit, wrapLines, onRetry, onJumpToLine, onAskSelection, stateClassName = 'chg-viewer-state' } = props
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const currentKey = `${filePath}\u0000${diffBase}\u0000${baseCommit ?? ''}\u0000${selectedCommit ?? ''}`

  const selectionAsk = useSelectionAsk<DiffTextSelection>({ containerRef: surfaceRef, enabled: onAskSelection !== undefined, extract: readDiffSelection })
  useEffect(() => { selectionAsk.clear(false) }, [currentKey, selectionAsk.clear])

  const { preview } = props
  const hunks = preview?.hunks ?? (result && (result.kind === 'diff' || result.kind === 'untracked') ? result.hunks : [])
  const gitCommand = result && (result.kind === 'binary' || result.kind === 'too_large') && fileStatus(props) !== 'U'
    ? formatInspectGitCommand({ filePath, diffBase, baseCommit, selectedCommit }) : undefined
  const wrapState = (node: ReactNode): ReactNode => <div className={stateClassName}>{node}</div>

  if (loading && !result) return wrapState(<LoadingState label={t(CHG_COPY.loadingFile)} />)
  if (error !== undefined) {
    return wrapState(
      <Callout tone="err">
        <div className="flex-col gap-2 items-start">
          <div className="break-word">{error}</div>
          {onRetry ? <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onRetry}>{t(CHG_COPY.retry)}</Button> : null}
        </div>
      </Callout>,
    )
  }
  if (!result && !preview) return null
  if (result?.kind === 'binary') {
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
  if (result?.kind === 'too_large') {
    return wrapState(
      <Callout tone="warn" title={t(CHG_COPY.tooLargeTitle)}>
        <div className="flex-col gap-2 items-start">
          <div>{t(result.reason === 'line_budget_exceeded' ? CHG_COPY.tooLargeLineReason : CHG_COPY.tooLargeByteReason)}</div>
          <div className="flex-row-md text-sm mono tabular-nums">
            <span className="chg-stat-add">{`+${result.additions}`}</span>
            <span className="chg-stat-del">{`−${result.deletions}`}</span>
            {result.size !== undefined ? <span className="text-muted">{chgBytesLabel(result.size)}</span> : null}
          </div>
          {gitCommand ? <div className="flex-row-md flex-wrap"><code className="mono chg-command-code">{gitCommand}</code><CopyButton text={gitCommand} label={t(CHG_COPY.copyCommand)} /></div> : null}
        </div>
      </Callout>,
    )
  }
  if (result?.kind === 'special_file') return wrapState(<Callout tone="warn" title={t(CHG_COPY.specialFileTitle)}><div>{chgSpecialFileDetail(result.fileKind, locale)}</div></Callout>)
  if (result?.kind === 'absent') return wrapState(<EmptyState compact title={t(CHG_COPY.absentFileTitle)} />)
  if (hunks.length === 0) {
    return wrapState(preview?.truncated
      ? <EmptyState compact title={t(CHG_COPY.omittedDiffTitle)} hint={t(CHG_COPY.omittedDiffHint)} />
      : <EmptyState compact title={t(CHG_COPY.unchangedFileTitle)} />)
  }
  const banner = preview?.truncated ? CHG_COPY.partialDiffHint : result?.kind === 'untracked' ? CHG_COPY.untrackedBadge : undefined

  return (
    <>
      <DiffView
        hunks={hunks} wrapLines={wrapLines} resetKey={currentKey} surfaceRef={surfaceRef} {...selectionAsk.containerProps}
        showLineNumbers={preview?.lineNumbersKnown} showHunkHeaders={preview?.lineNumbersKnown}
        onJumpToLine={onJumpToLine} jumpToLineTitle={onJumpToLine !== undefined ? t(CHG_COPY.jumpToLineTitle) : undefined}
        banner={banner !== undefined ? <div className="chg-diff-banner">{t(banner)}</div> : undefined}
      />
      {onAskSelection !== undefined ? (
        <SelectionAskBar
          open={selectionAsk.open} selectionText={selectionAsk.text} placement={selectionAsk.placement} anchorRect={selectionAsk.anchorRect} locale={locale}
          onAskSelection={() => { const snap = selectionAsk.data; selectionAsk.clear(true); if (snap !== null) onAskSelection(snap) }}
          onDismiss={() => selectionAsk.clear(true)}
        />
      ) : null}
    </>
  )
}

function TurnEditContent({ file, conversationId, edit, ...props }: DiffContentProps & {
  file: TurnTouchedFile; conversationId: number; edit: TurnTouchedFileEdit
}) {
  const load = useLoadTurnEditDiff()
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<{ edit: TurnTouchedFileEdit; diff?: ToolEditDiff; error?: string }>()
  useEffect(() => {
    if (!edit.deferredResult) return
    const controller = new AbortController()
    const { signal } = controller
    void load(conversationId, file, edit, signal).then(diff => {
      if (!signal.aborted) setLoaded({ edit, diff })
    }, error => {
      if (!signal.aborted) setLoaded({ edit, error: formatErrorMessage(error) })
    })
    return () => controller.abort()
  }, [load, conversationId, file, edit, attempt])
  const state = loaded?.edit === edit ? loaded : undefined
  const diff = edit.deferredResult ? state?.diff : edit.diff
  const preview = useMemo(() => diff && { hunks: editHunks(diff.rows), truncated: diff.truncated, lineNumbersKnown: diff.lineNumbersKnown }, [diff])
  return <>
    {edit.hints?.map((hint, i) => <HelperText key={i}>{hint}</HelperText>)}
    <DiffContent {...props} preview={preview} loading={!diff && !state} error={state?.error}
      onRetry={() => { setLoaded(undefined); setAttempt(n => n + 1) }} />
  </>
}

function TurnContent({ turn, ...props }: DiffContentProps & { turn: NonNullable<DiffViewerProps['turnPreview']> }) {
  const locale = usePluginLocale()
  const { file, conversationId } = turn
  const { edits, writeContent } = file
  const write = useMemo(() => writeContent !== undefined ? writePreview(writeContent) : undefined, [writeContent])
  if (!write && !edits?.length) return <EmptyState compact title={resolveLocalizedText(
    file.kind === 'create' ? CHG_COPY.createdWithoutDiff : CHG_COPY.omittedDiffTitle, locale,
  )} />
  return <Stack gap="sm">
    {write && <DiffContent {...props} preview={write} />}
    {edits?.map((edit, i) => <div key={edit.deferredResult ? `${edit.deferredResult.entryId}:${edit.deferredResult.callId}` : i}>
      {edits.length > 1 || write ? <div className="flex-row-sm mono text-sm tabular-nums">
        <span>{locale === 'zh-CN' ? `第 ${i + 1} 次编辑` : `Edit ${i + 1}`}</span>
        <span className="chg-stat-add">+{edit.diff.addedLines}</span>
        <span className="chg-stat-del">−{edit.diff.removedLines}</span>
      </div> : null}
      <TurnEditContent {...props} file={file} conversationId={conversationId} edit={edit} />
    </div>)}
  </Stack>
}

export function DiffViewer(props: DiffViewerProps): ReactNode {
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const { filePath, missingFilePath, oldPath, result, fileIndex, totalFiles, onPrevFile, onNextFile, onBack, onOpenFullFile, onReferenceFile, openingFullFile } = props
  const [wrapLines, setWrapLines] = useState(false)

  if (filePath === undefined) {
    return (
      <div className="chg-viewer-empty">
        <EmptyState compact icon="file-diff" title={t(props.missingFile ? CHG_COPY.unchangedFileTitle : CHG_COPY.selectFileHint)} hint={missingFilePath !== undefined ? <span className="mono">{missingFilePath}</span> : undefined} />
      </div>
    )
  }

  const effectiveStatus = fileStatus(props)
  const effectiveOldPath = (result && 'oldPath' in result ? result.oldPath : undefined) ?? oldPath
  const { turnPreview, hint } = props
  const file = turnPreview?.file
  const label = hint ? `${hint} · ${filePath}` : filePath
  const { dir, name } = splitFilePath(file?.reference ? filePath : file?.displayPath ?? filePath)
  const additions = result && 'additions' in result ? result.additions : file?.addedLines
  const deletions = result && 'deletions' in result ? result.deletions : file?.removedLines
  const showPager = totalFiles !== undefined && totalFiles > 1 && fileIndex !== undefined && fileIndex >= 0
  const canWrap = !file || file.writeContent !== undefined || !!file.edits?.length

  return (
    <div className="chg-viewer flex-col" data-helmx-toast-layout>
      <PaneToolbar
        surface="elevated" density="compact" className="chg-viewer-head" label={label}
        start={onBack ? <Button variant="ghost" size="sm" icon="arrow-left" className="chg-mobile-back" title={t(CHG_COPY.backToFilesTitle)} onClick={onBack}>{t(CHG_COPY.backToFiles)}</Button> : undefined}
        meta={
          <>
            <Badge tone={STATUS_TONE[effectiveStatus]}>{statusLabelText(effectiveStatus, locale)}</Badge>
            <div className="chg-viewer-path truncate mono" title={effectiveOldPath ? `${effectiveOldPath} -> ${filePath}` : label}>
              {hint && <span className="text-muted">{hint} · </span>}
              {effectiveOldPath ? (
                <><span className="text-muted">{`${effectiveOldPath} -> `}</span><span className="chg-viewer-filename">{filePath}</span></>
              ) : (
                <>{dir !== '' ? <span className="text-muted">{dir}</span> : null}<span className="chg-viewer-filename">{name}</span></>
              )}
            </div>
            {additions !== undefined && deletions !== undefined ? (
              <span className="flex-row shrink-0 text-sm mono tabular-nums"><span className="chg-stat-add">{`+${additions}`}</span><span className="chg-stat-del">{`−${deletions}`}</span></span>
            ) : file?.lineCount !== undefined ? (
              <span className="text-sm mono tabular-nums">{locale === 'zh-CN' ? `${file.lineCount} 行` : `${file.lineCount} ${file.lineCount === 1 ? 'line' : 'lines'}`}</span>
            ) : null}
          </>
        }
        actions={
          <>
            {showPager ? (
              <div className="flex-row-sm">
                <IconButton variant="ghost" size="sm" icon="chevron-left" disabled={!onPrevFile} label={t(CHG_COPY.prevFile)} onClick={onPrevFile} />
                <span className="chg-file-pager-count text-xs mono tabular-nums">{`${fileIndex + 1}/${totalFiles}`}</span>
                <IconButton variant="ghost" size="sm" icon="chevron-right" disabled={!onNextFile} label={t(CHG_COPY.nextFile)} onClick={onNextFile} />
              </div>
            ) : null}
            {canWrap ? <IconButton variant="ghost" size="sm" icon="wrap-text" active={wrapLines} label={t(wrapLines ? CHG_COPY.unwrapLines : CHG_COPY.wrapLines)} onClick={() => setWrapLines((v) => !v)} /> : null}
            {onReferenceFile ? <IconButton variant="ghost" size="sm" icon="paperclip" label={t(CHG_COPY.referenceInComposer)} onClick={onReferenceFile} /> : null}
            {onOpenFullFile ? <IconButton variant="ghost" size="sm" icon="external-link" pending={openingFullFile} label={t(CHG_COPY.openFullFile)} onClick={onOpenFullFile} /> : null}
            <CopyButton text={filePath} label={t(CHG_COPY.copyPath)} responsiveLabel className="btn btn-ghost btn-sm" />
          </>
        }
      />
      <div className="chg-viewer-body" key={turnPreview && JSON.stringify([turnPreview.conversationId, turnPreview.turnEntryId, turnPreview.file.key])}>
        {turnPreview ? <TurnContent {...props} turn={turnPreview} filePath={filePath} wrapLines={wrapLines} />
          : <DiffContent {...props} filePath={filePath} wrapLines={wrapLines} />}
      </div>
    </div>
  )
}
