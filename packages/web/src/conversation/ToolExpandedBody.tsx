/**
 * Host built-in tool expanded bodies (the content under a Quiet Surface 26px trace row).
 */
import { Fragment, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { ToolEditDiff } from '@helmx/protocol/browser'
import { Badge, Button, CopyButton, HelmxIcon, KvGrid, type BadgeTone } from '@helmx/ui'
import { useConversationSummary, useConversationTreeWorkspaces, useStoreActions } from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { WebMessageKey } from '../i18n/catalog.js'
import { formatBytes } from '../lib/format.js'
import { SyntaxCode } from './SyntaxCode.js'
import { extractBashCommandFileRefs, resolveWorkspaceFileRef } from './workspace-file-url.js'
import { useWorkspaceFileOpener, workspaceFileRequestKey } from './preview-modal/workspace-file-opener.js'
import { formatCompactFilePath } from './turn-touched-files.js'
import type { ToolTrace } from './timeline-model.js'
import { useToolResultFullText, type ToolResultFullTextState } from './use-tool-result-full-text.js'
import {
  buildPendingEditDiff,
  checkEditToolResult,
  decorateAppliedDiffRows,
  type AppliedDiffRowView,
  type PendingDiffRow,
  type PendingEditDiff,
  type WordSegment,
} from './edit-diff-model.js'
import {
  bashBodyData,
  firstChangedDiffLine,
  headLines,
  inputKvEntries,
  inputPathOf,
  parseAskUserToolMeta,
  prettyJson,
  readBodyData,
  readOffsetLineOf,
  tailLines,
  truncationPreviewNote,
  writeBodyData,
  type AskUserToolOutcome,
} from './tool-body-model.js'

export interface ToolBodyProps {
  tool: ToolTrace
  conversationId: number
  resultFetch: ToolResultFullTextState
}

const DIFF_FOLD_ROWS = 32
const WRITE_PREVIEW_LINES = 12
const READ_PREVIEW_LINES = 12
const BASH_TAIL_LINES = 8
const GENERIC_RESULT_PREVIEW_LINES = 40

const ASK_OUTCOME_META: Record<AskUserToolOutcome, { tone: BadgeTone; labelKey: WebMessageKey }> = {
  answered: { tone: 'ok', labelKey: 'conv.ask.outcomeAnswered' },
  cancelled: { tone: 'neutral', labelKey: 'conv.ask.outcomeCancelled' },
  superseded: { tone: 'neutral', labelKey: 'conv.ask.outcomeSuperseded' },
  error: { tone: 'err', labelKey: 'conv.ask.outcomeError' },
}

// ---------------------------------------------------------------------------
// Shared declarative sub-blocks
// ---------------------------------------------------------------------------

function DiffRowView({ row, numbered }: { row: AppliedDiffRowView | PendingDiffRow; numbered: boolean }): ReactNode {
  const sign = row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ' '
  const rowClass =
    row.kind === 'add' ? 'trace-diff-row-add' : row.kind === 'remove' ? 'trace-diff-row-remove' : 'trace-diff-row-context'
  const oldNum = numbered && row.kind !== 'add' && 'oldLine' in row ? String(row.oldLine) : ''
  const newNum = numbered && row.kind !== 'remove' && 'newLine' in row ? String(row.newLine) : ''
  const wordClass = row.kind === 'add' ? 'trace-diff-word-add' : 'trace-diff-word-remove'
  return (
    <div className={`trace-diff-row ${rowClass}`}>
      {numbered ? (
        <>
          <span className="trace-diff-num">{oldNum}</span>
          <span className="trace-diff-num">{newNum}</span>
        </>
      ) : null}
      <span className="trace-diff-content">
        <span className="trace-diff-sign">{sign}</span>
        {row.word !== undefined
          ? row.word.map((seg: WordSegment, index: number) =>
              seg.changed ? <span key={index} className={wordClass}>{seg.text}</span> : <span key={index}>{seg.text}</span>,
            )
          : row.text === ''
            ? ' '
            : row.text}
      </span>
    </div>
  )
}

function FoldToggleButton({
  expanded,
  label,
  className,
  onToggle,
}: {
  expanded: boolean
  label: string
  className?: string
  onToggle: () => void
}): ReactNode {
  return (
    <Button variant="inline" className={className} icon={expanded ? 'chevron-up' : 'chevron-down'} onClick={onToggle}>
      {label}
    </Button>
  )
}

function PendingDiffView({ pending }: { pending: PendingEditDiff | undefined }): ReactNode {
  const { t } = useWebLocale()
  const [expanded, setExpanded] = useState(false)
  if (pending === undefined) return <span className="trace-tool-note">{t('conv.diff.missingArgs')}</span>
  if (pending.kind === 'skipped') return <span className="trace-tool-note">{t('conv.diff.skipped', { reason: pending.reason })}</span>
  const visible = expanded ? pending.rows : pending.rows.slice(0, DIFF_FOLD_ROWS)
  const hidden = pending.rows.length - visible.length
  return (
    <div tabIndex={0} className="trace-diff trace-diff-pending">
      {visible.map((row: PendingDiffRow, index: number) => <DiffRowView key={index} row={row} numbered={false} />)}
      {pending.rows.length > DIFF_FOLD_ROWS ? (
        <FoldToggleButton
          expanded={expanded}
          className="trace-diff-more"
          label={expanded ? t('common.collapse') : t('conv.diff.expandRemaining', { count: hidden })}
          onToggle={() => setExpanded((v) => !v)}
        />
      ) : null}
      {pending.truncated ? (
        <div className="trace-diff-note">
          {t('conv.diff.tooLong', { count: pending.rows.length, added: pending.addedLines, removed: pending.removedLines })}
          {t('conv.diff.statsCoverAll')}
        </div>
      ) : null}
    </div>
  )
}

export function AppliedDiffView({ diff }: { diff: ToolEditDiff }): ReactNode {
  const { t } = useWebLocale()
  const [expanded, setExpanded] = useState(false)
  const rows = useMemo(() => decorateAppliedDiffRows(diff.rows), [diff])
  const visible = expanded ? rows : rows.slice(0, DIFF_FOLD_ROWS)
  const hidden = rows.length - visible.length
  return (
    <div tabIndex={0} className="trace-diff">
      {visible.map((row: AppliedDiffRowView, index: number) => (
        <Fragment key={index}>
          {row.kind === 'context' &&
          visible[index - 1]?.kind === 'context' &&
          row.oldLine > (visible[index - 1] as Extract<AppliedDiffRowView, { kind: 'context' }>).oldLine + 1 ? (
            <div className="trace-diff-note">{t('conv.diff.unchangedOmitted')}</div>
          ) : null}
          <DiffRowView row={row} numbered />
        </Fragment>
      ))}
      {rows.length > DIFF_FOLD_ROWS ? (
        <FoldToggleButton
          expanded={expanded}
          className="trace-diff-more"
          label={expanded ? t('common.collapse') : t('conv.diff.expandRemaining', { count: hidden })}
          onToggle={() => setExpanded((v) => !v)}
        />
      ) : null}
      {diff.truncated ? (
        <div className="trace-diff-note">{t('conv.diff.someOmitted', { added: diff.addedLines, removed: diff.removedLines })}</div>
      ) : null}
    </div>
  )
}

function TruncatedOutputFooter({
  tool,
  resultFetch,
  hiddenNote,
}: {
  tool: ToolTrace
  resultFetch: ToolResultFullTextState
  hiddenNote?: string
}): ReactNode {
  const { t } = useWebLocale()
  const truncation = tool.resultTruncation
  if (truncation === undefined) return null
  if (resultFetch.phase === 'failed') {
    return (
      <div className="callout callout-error" role="alert">
        <HelmxIcon name="alert-triangle" size={12} />
        <span className="callout-text">{t('conv.trunc.fetchFailed', { error: resultFetch.error ?? t('conv.trunc.unknownError') })}</span>
        <Button variant="inline" icon="rotate-ccw" onClick={resultFetch.load}>{t('conv.trunc.retryFetch')}</Button>
      </div>
    )
  }
  if (resultFetch.phase === 'complete') return <div className="trace-tool-note">{t('conv.trunc.stillTruncated')}</div>
  const hasArtifact = tool.artifactRef !== undefined
  const note = hasArtifact ? t('conv.trunc.artifactPreviewOnly') : truncationPreviewNote(truncation, t)
  const loading = resultFetch.phase === 'loading'
  const buttonLabel = hasArtifact
    ? t(loading ? 'conv.trunc.loadingMorePreview' : 'conv.trunc.loadMorePreview')
    : t(loading ? 'conv.trunc.fetchingFullText' : 'conv.trunc.expandFullText')
  return (
    <div className="trace-out-foot">
      <span className="trace-tool-note">{hiddenNote !== undefined ? `${hiddenNote} · ${note}` : note}</span>
      <Button variant="inline" icon="download" pending={loading} onClick={resultFetch.load}>{buttonLabel}</Button>
    </div>
  )
}

function ResultCopyGate({
  text,
  label,
  tool,
  resultFetch,
}: {
  text: string
  label: string
  tool: ToolTrace
  resultFetch: ToolResultFullTextState
}): ReactNode {
  const { t } = useWebLocale()
  const isArtifactPreview = tool.artifactRef !== undefined
  if (tool.resultTruncation === undefined && !isArtifactPreview) return <CopyButton text={text} label={label} />
  const title = isArtifactPreview
    ? t('conv.copy.spillPreviewTitle')
    : t(resultFetch.phase === 'loading' ? 'conv.copy.fetchingTitle' : 'conv.copy.truncatedTitle')
  return (
    <Button variant="ghost" size="sm" icon={<HelmxIcon name="copy" size={12} />} disabled title={title} aria-label={t('conv.copy.disabledAria', { label })}>
      {label}
    </Button>
  )
}

function ErrorPreBlock({ tool, resultFetch }: { tool: ToolTrace; resultFetch: ToolResultFullTextState }): ReactNode {
  const { t } = useWebLocale()
  return (
    <>
      <pre tabIndex={0} className="code-block-pre trace-error-pre">
        {tool.resultText !== undefined && tool.resultText !== '' ? tool.resultText : t('conv.edit.noErrorDetails')}
      </pre>
      {tool.resultTruncation !== undefined ? <TruncatedOutputFooter tool={tool} resultFetch={resultFetch} /> : null}
    </>
  )
}

function OutputFoldOrTruncFooter({
  tool,
  resultFetch,
  slice,
  expanded,
  hiddenDirection,
  showHiddenPrefix = false,
  onToggle,
}: {
  tool: ToolTrace
  resultFetch: ToolResultFullTextState
  slice: { hiddenLines: number; totalLines: number }
  expanded: boolean
  hiddenDirection: 'above' | 'below'
  showHiddenPrefix?: boolean
  onToggle: () => void
}): ReactNode {
  const { t } = useWebLocale()
  const hiddenNoteKey: WebMessageKey = hiddenDirection === 'above' ? 'conv.tool.collapsedAbove' : 'conv.tool.collapsedBelow'
  if (tool.resultTruncation !== undefined) {
    return (
      <TruncatedOutputFooter
        tool={tool}
        resultFetch={resultFetch}
        hiddenNote={slice.hiddenLines > 0 && !expanded ? t(hiddenNoteKey, { count: slice.hiddenLines }) : undefined}
      />
    )
  }
  if (slice.hiddenLines <= 0) return null
  const btn = (
    <FoldToggleButton
      expanded={expanded}
      label={expanded ? t('common.collapse') : t('conv.tool.expandAll', { count: slice.totalLines })}
      onToggle={onToggle}
    />
  )
  if (!showHiddenPrefix) return btn
  return (
    <div className="trace-out-foot">
      {!expanded ? <span className="trace-tool-note">{t(hiddenNoteKey, { count: slice.hiddenLines })}</span> : null}
      {btn}
    </div>
  )
}

function SectionBlock({
  label,
  action,
  text,
  footer,
}: {
  label: string
  action: ReactNode
  text: string
  footer?: ReactNode
}): ReactNode {
  return (
    <div>
      <div className="trace-code-head">
        <span className="trace-section-label">{label}</span>
        {action}
      </div>
      <pre tabIndex={0} className="code-block-pre">{text}</pre>
      {footer}
    </div>
  )
}

function RawToolData({
  tool,
  resultFetch,
  defaultOpen = false,
}: {
  tool: ToolTrace
  resultFetch: ToolResultFullTextState
  defaultOpen?: boolean
}): ReactNode {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(defaultOpen)
  const inputJson = useMemo(() => (tool.input !== undefined ? prettyJson(tool.input) : undefined), [tool.input])
  const metaJson = useMemo(
    () => (tool.presentationMeta !== undefined ? prettyJson(tool.presentationMeta) : undefined),
    [tool.presentationMeta],
  )
  if (inputJson === undefined && tool.resultText === undefined && metaJson === undefined) return null
  return (
    <div className="trace-raw">
      <Button variant="inline" icon={open ? 'chevron-down' : 'chevron-right'} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {t('conv.raw.toggle')}
      </Button>
      {open ? (
        <div className="trace-raw-body">
          {inputJson !== undefined ? (
            <SectionBlock label={t('conv.raw.inputJson')} action={<CopyButton text={inputJson} label={t('conv.raw.copyInputJson')} />} text={inputJson} />
          ) : null}
          {tool.resultText !== undefined ? (
            <SectionBlock
              label={t('conv.raw.output')}
              action={<ResultCopyGate text={tool.resultText} label={t('conv.raw.copyOutput')} tool={tool} resultFetch={resultFetch} />}
              text={tool.resultText}
              footer={tool.resultTruncation !== undefined ? <TruncatedOutputFooter tool={tool} resultFetch={resultFetch} /> : null}
            />
          ) : null}
          {metaJson !== undefined ? (
            <SectionBlock label={t('conv.raw.structuredJson')} action={<CopyButton text={metaJson} label={t('conv.raw.copyStructured')} />} text={metaJson} />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function ToolWorkspacePathLink({ path, conversationId, startLine }: { path: string; conversationId: number; startLine?: number }): ReactNode {
  const { t } = useWebLocale()
  const { openFile, openingKey } = useWorkspaceFileOpener()
  const summary = useConversationSummary(conversationId)
  const treeWorkspaces = useConversationTreeWorkspaces(conversationId)
  const fileRef = useMemo(
    () => resolveWorkspaceFileRef(path, { conversationId, conversationCwd: summary?.cwd, treeWorkspaces, scope: 'node' }),
    [path, conversationId, summary?.cwd, treeWorkspaces],
  )
  if (fileRef === null) return <span className="mono">{path}</span>
  const effectiveStartLine = startLine ?? fileRef.startLine
  const isOpening = openingKey === workspaceFileRequestKey({ conversationId: fileRef.conversationId, path: fileRef.path })
  return (
    <button
      type="button"
      className="trace-path-link"
      aria-busy={isOpening || undefined}
      title={t('conv.attachment.clickToPreviewWorkspaceFile', { path: fileRef.path })}
      onClick={() =>
        void openFile({
          conversationId: fileRef.conversationId,
          path: fileRef.path,
          ...(effectiveStartLine !== undefined ? { startLine: effectiveStartLine } : {}),
          ...(effectiveStartLine === startLine ? {} : fileRef.endLine !== undefined ? { endLine: fileRef.endLine } : {}),
        })
      }
    >
      {path}
    </button>
  )
}

function PathSuffix({ path, conversationId, startLine }: { path?: string; conversationId: number; startLine?: number }): ReactNode {
  if (path === undefined) return null
  return (
    <>
      {' · '}
      <ToolWorkspacePathLink path={path} conversationId={conversationId} startLine={startLine} />
    </>
  )
}

// ---------------------------------------------------------------------------
// Built-in tool bodies: edit / write / read / bash / generic / ask_user
// ---------------------------------------------------------------------------

function EditToolBody({ tool, conversationId, resultFetch }: ToolBodyProps): ReactNode {
  const { t } = useWebLocale()
  const inputPath = inputPathOf(tool.input)
  const pending = useMemo(
    () => (tool.status === 'running' || tool.status === 'error' || tool.isError ? buildPendingEditDiff(tool.input) : undefined),
    [tool.input, tool.status, tool.isError],
  )
  const resultCheck = useMemo(
    () => (tool.status === 'done' && !tool.isError ? checkEditToolResult(tool.presentationMeta) : undefined),
    [tool.status, tool.isError, tool.presentationMeta],
  )

  if (tool.status === 'running') {
    return (
      <>
        <div className="trace-section-label">{t('conv.edit.pendingHunks', { path: '' })}<PathSuffix path={inputPath} conversationId={conversationId} /></div>
        <PendingDiffView pending={pending} />
        <RawToolData tool={tool} resultFetch={resultFetch} />
      </>
    )
  }
  if (tool.status === 'error' || tool.isError) {
    return (
      <>
        <div className="trace-section-label">{t('conv.edit.errorLabel', { path: '' })}<PathSuffix path={inputPath} conversationId={conversationId} /></div>
        <ErrorPreBlock tool={tool} resultFetch={resultFetch} />
        <div className="trace-section-label">{t('conv.edit.requestedHunksFailed')}</div>
        <PendingDiffView pending={pending} />
        <RawToolData tool={tool} resultFetch={resultFetch} />
      </>
    )
  }
  if (tool.status === 'done') {
    if (resultCheck?.ok) {
      return (
        <>
          <div className="trace-section-label">
            {t('conv.edit.appliedDiffLabel')}
            <PathSuffix path={resultCheck.value.path} conversationId={conversationId} startLine={firstChangedDiffLine(resultCheck.value.diff)} />
            {` · +${resultCheck.value.diff.addedLines} −${resultCheck.value.diff.removedLines}`}
          </div>
          <AppliedDiffView diff={resultCheck.value.diff} />
          <RawToolData tool={tool} resultFetch={resultFetch} />
        </>
      )
    }
    return (
      <>
        <div className="trace-section-label">{t('conv.edit.succeededNoDiff')}</div>
        <div className="callout callout-error" role="alert">
          <HelmxIcon name="alert-triangle" size={12} />
          <span className="callout-text">
            {t('conv.edit.invalidMeta', { reason: resultCheck === undefined ? t('conv.edit.missingStructured') : resultCheck.reason })}
          </span>
        </div>
        <RawToolData tool={tool} resultFetch={resultFetch} defaultOpen />
      </>
    )
  }
  return (
    <>
      <div className="trace-section-label">{t('conv.edit.resultUnknown', { path: '' })}<PathSuffix path={inputPath} conversationId={conversationId} /></div>
      <span className="trace-tool-note">{t('conv.edit.noResult')}</span>
      <RawToolData tool={tool} resultFetch={resultFetch} defaultOpen />
    </>
  )
}

function WriteToolBody({ tool, conversationId, resultFetch }: ToolBodyProps): ReactNode {
  const { t } = useWebLocale()
  const data = useMemo(() => writeBodyData(tool), [tool])
  const [expanded, setExpanded] = useState(false)
  const failed = tool.status === 'error' || tool.isError
  const labelKey: WebMessageKey =
    tool.status === 'running'
      ? 'conv.write.pending'
      : failed
        ? 'conv.write.contentFailed'
        : tool.status === 'done'
          ? 'conv.write.content'
          : 'conv.write.contentUnknown'
  const slice = data.content !== undefined ? headLines(data.content, WRITE_PREVIEW_LINES) : undefined
  const foldable = slice !== undefined && slice.hiddenLines > 0
  return (
    <>
      <div className="trace-section-label">
        {t(labelKey)}
        <PathSuffix path={data.path} conversationId={conversationId} />
        {data.bytesWritten !== undefined ? t('conv.write.wroteBytes', { bytes: formatBytes(data.bytesWritten) }) : ''}
      </div>
      {failed ? <ErrorPreBlock tool={tool} resultFetch={resultFetch} /> : null}
      {data.content === undefined ? (
        <span className="trace-tool-note">{t('conv.write.missingContent')}</span>
      ) : (
        <div className="trace-code-sec">
          <div className="trace-code-head">
            <span className="trace-tool-note">
              {expanded || !foldable
                ? t('conv.tool.linesTotal', { count: data.lineCount! })
                : t('conv.tool.firstOfLines', { shown: slice!.totalLines - slice!.hiddenLines, total: slice!.totalLines })}
            </span>
            <CopyButton text={data.content} label={t('conv.write.copySource')} />
          </div>
          <SyntaxCode code={expanded ? data.content : slice!.visible} language={data.language} />
          {foldable ? (
            <FoldToggleButton
              expanded={expanded}
              label={expanded ? t('common.collapse') : t('conv.tool.expandAll', { count: data.lineCount! })}
              onToggle={() => setExpanded((v) => !v)}
            />
          ) : null}
        </div>
      )}
      <RawToolData tool={tool} resultFetch={resultFetch} defaultOpen={failed} />
    </>
  )
}

function ReadToolBody({ tool, conversationId, resultFetch }: ToolBodyProps): ReactNode {
  const { t } = useWebLocale()
  const data = useMemo(() => readBodyData(tool), [tool])
  const readStartLine = useMemo(() => readOffsetLineOf(tool.input), [tool.input])
  const [expanded, setExpanded] = useState(false)
  const failed = tool.status === 'error' || tool.isError
  const truncated = tool.resultTruncation !== undefined
  const pathSuffix = <PathSuffix path={data.path} conversationId={conversationId} startLine={readStartLine} />

  if (failed) {
    return (
      <>
        <div className="trace-section-label">{t('conv.read.failed')}{pathSuffix}</div>
        <ErrorPreBlock tool={tool} resultFetch={resultFetch} />
        <RawToolData tool={tool} resultFetch={resultFetch} defaultOpen />
      </>
    )
  }
  if (data.mimeType !== undefined || data.imageUnsupportedByModel !== undefined) {
    return (
      <>
        <div className="trace-section-label">{t('conv.read.imageResult')}{pathSuffix}</div>
        <div className="trace-code-head">
          {data.mimeType !== undefined ? <Badge tone="neutral">{data.mimeType}</Badge> : null}
          <span className="trace-tool-note">
            {data.imageUnsupportedByModel !== undefined
              ? t('conv.read.imageUnsupported', { model: data.imageUnsupportedByModel })
              : t('conv.read.imageAttached')}
          </span>
        </div>
        <RawToolData tool={tool} resultFetch={resultFetch} />
      </>
    )
  }
  if (data.content === undefined) {
    return (
      <>
        <div className="trace-section-label">{t(tool.status === 'running' ? 'conv.read.reading' : 'conv.read.result')}{pathSuffix}</div>
        <span className="trace-tool-note">{t(tool.status === 'running' ? 'conv.read.nothingYet' : 'conv.read.noOutput')}</span>
        <RawToolData tool={tool} resultFetch={resultFetch} defaultOpen={tool.status !== 'running'} />
      </>
    )
  }
  const slice = headLines(data.content, READ_PREVIEW_LINES)
  const foldable = slice.hiddenLines > 0
  const shown = expanded ? data.content : slice.visible
  const footer = (
    <OutputFoldOrTruncFooter
      tool={tool}
      resultFetch={resultFetch}
      slice={slice}
      expanded={expanded}
      hiddenDirection="below"
      onToggle={() => setExpanded((v) => !v)}
    />
  )
  return (
    <>
      {data.isSpill ? (
        <>
          <div className="trace-section-label">{t('conv.read.withArtifacts')}{pathSuffix}</div>
          <pre tabIndex={0} className="code-block-pre">{shown}</pre>
          {footer}
          {!truncated ? <span className="trace-tool-note">{t('conv.read.headPreviewNote')}</span> : null}
        </>
      ) : (
        <div className="trace-code-sec">
          <div className="trace-section-label">{t('conv.read.result')}{pathSuffix}</div>
          <div className="trace-code-head">
            <span className="trace-tool-note">
              {expanded || !foldable
                ? t(truncated ? 'conv.tool.linesPreviewed' : 'conv.tool.linesTotal', { count: slice.totalLines })
                : t(truncated ? 'conv.tool.firstOfPreview' : 'conv.tool.firstOfLines', {
                    shown: slice.totalLines - slice.hiddenLines,
                    total: slice.totalLines,
                  })}
            </span>
            {truncated ? (
              <ResultCopyGate text={data.content} label={t('conv.read.copyContent')} tool={tool} resultFetch={resultFetch} />
            ) : (
              <CopyButton text={data.content} label={t('conv.read.copyContent')} />
            )}
          </div>
          <SyntaxCode code={shown} language={data.language} />
          {footer}
        </div>
      )}
      <RawToolData tool={tool} resultFetch={resultFetch} />
    </>
  )
}

function BashToolBody({ tool, conversationId, resultFetch }: ToolBodyProps): ReactNode {
  const { t } = useWebLocale()
  const data = useMemo(() => bashBodyData(tool), [tool])
  const summary = useConversationSummary(conversationId)
  const treeWorkspaces = useConversationTreeWorkspaces(conversationId)
  const { openFile, openingKey } = useWorkspaceFileOpener()
  const commandFiles = useMemo(
    () =>
      extractBashCommandFileRefs(data.command, {
        conversationId,
        conversationCwd: summary?.cwd,
        treeWorkspaces,
      }),
    [data.command, conversationId, summary?.cwd, treeWorkspaces],
  )
  const [expanded, setExpanded] = useState(false)
  const slice = data.output ? tailLines(data.output, BASH_TAIL_LINES) : undefined
  return (
    <>
      {data.command !== undefined ? (
        <>
          <div className="trace-section-label">{t('conv.bash.command')}</div>
          <div className="trace-cmd-head">
            <code>{data.command}</code>
            <CopyButton text={data.command} />
          </div>
          {commandFiles.length > 0 ? (
            <div className="trace-bash-files" aria-label={t('conv.bash.commandFilesAria')}>
              {commandFiles.map((fileRef) => {
                const isOpening =
                  openingKey === workspaceFileRequestKey({ conversationId: fileRef.conversationId, path: fileRef.path })
                return (
                  <button
                    key={`${fileRef.conversationId}:${fileRef.path}`}
                    type="button"
                    className="turn-touched-file-chip"
                    aria-busy={isOpening || undefined}
                    title={t('conv.attachment.clickToPreviewWorkspaceFile', { path: fileRef.path })}
                    onClick={() =>
                      void openFile({
                        conversationId: fileRef.conversationId,
                        path: fileRef.path,
                        ...(fileRef.startLine !== undefined ? { startLine: fileRef.startLine } : {}),
                        ...(fileRef.endLine !== undefined ? { endLine: fileRef.endLine } : {}),
                      })
                    }
                  >
                    <HelmxIcon name={isOpening ? 'loader' : 'file-text'} size={11} className={isOpening ? 'spin' : undefined} aria-hidden="true" />
                    <span className="turn-touched-file-path mono">{formatCompactFilePath(fileRef.path)}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
        </>
      ) : null}
      {data.timedOut || data.exitCode !== undefined ? (
        <div className="trace-tool-note">
          {data.exitCode === null
            ? t('conv.bash.noExitCode')
            : data.exitCode !== undefined
              ? t(data.exitCode !== 0 ? 'conv.bash.exitCodeNonZero' : 'conv.bash.exitCode', { code: data.exitCode })
              : null}
          {data.timedOut ? t('conv.bash.timedOut') : ''}
        </div>
      ) : null}
      {slice === undefined ? (
        tool.status === 'running' ? (
          <span className="trace-tool-note">{t('conv.bash.executing')}</span>
        ) : (tool.status === 'done' && !tool.isError) || (data.exitCode !== undefined && data.exitCode !== null) ? (
          <span className="trace-tool-note">{t('conv.bash.noOutput')}</span>
        ) : null
      ) : (
        <>
          <div className="trace-code-head">
            <div className="trace-section-label">{t(tool.status === 'running' ? 'conv.bash.outputExecuting' : 'conv.bash.output')}</div>
            {tool.status !== 'running' ? <ResultCopyGate text={data.output!} label={t('conv.bash.copyOutput')} tool={tool} resultFetch={resultFetch} /> : null}
          </div>
          <pre tabIndex={0} className="code-block-pre">{expanded ? data.output : slice.visible}</pre>
          <OutputFoldOrTruncFooter
            tool={tool}
            resultFetch={resultFetch}
            slice={slice}
            expanded={expanded}
            hiddenDirection="above"
            showHiddenPrefix
            onToggle={() => setExpanded((v) => !v)}
          />
        </>
      )}
      <RawToolData tool={tool} resultFetch={resultFetch} />
    </>
  )
}

function GenericToolBody({ tool, resultFetch }: ToolBodyProps): ReactNode {
  const { t } = useWebLocale()
  const kv = useMemo(() => inputKvEntries(tool.input), [tool.input])
  const [resultExpanded, setResultExpanded] = useState(false)
  const slice = tool.resultText !== undefined ? headLines(tool.resultText, GENERIC_RESULT_PREVIEW_LINES) : undefined
  return (
    <>
      {kv.length > 0 ? (
        <>
          <div className="trace-section-label">{t('conv.generic.input')}</div>
          <KvGrid
            className="trace-kv"
            items={kv.map((entry) => ({
              key: entry.key,
              value: entry.block ? <pre tabIndex={0} className="trace-kv-block code-block-pre">{entry.value}</pre> : entry.value,
            }))}
          />
        </>
      ) : null}
      {slice !== undefined ? (
        <>
          <div className="trace-code-head">
            <span className="trace-section-label">{t('conv.generic.output')}</span>
            <ResultCopyGate text={tool.resultText!} label={t('conv.generic.copyOutput')} tool={tool} resultFetch={resultFetch} />
          </div>
          <pre tabIndex={0} className="code-block-pre">{resultExpanded ? tool.resultText : slice.visible}</pre>
          <OutputFoldOrTruncFooter
            tool={tool}
            resultFetch={resultFetch}
            slice={slice}
            expanded={resultExpanded}
            hiddenDirection="below"
            onToggle={() => setResultExpanded((v) => !v)}
          />
        </>
      ) : (
        <span className="trace-tool-note">{t(tool.status === 'running' ? 'conv.generic.executing' : 'conv.generic.noOutput')}</span>
      )}
      <RawToolData tool={tool} resultFetch={resultFetch} />
    </>
  )
}

function ArtifactEntry({ tool, conversationId }: { tool: ToolTrace; conversationId: number }): ReactNode {
  const { openArtifactPreview } = useStoreActions()
  const { t } = useWebLocale()
  if (tool.artifactRef === undefined) return null
  return (
    <Button variant="inline" icon="external-link" title={tool.artifactRef} onClick={() => openArtifactPreview({ artifactId: tool.artifactRef!, conversationId })}>
      {t('conv.tool.openFullArtifact')}
    </Button>
  )
}

function AskUserToolBody({ tool, conversationId, resultFetch }: ToolBodyProps): ReactNode {
  const { t } = useWebLocale()
  const meta = useMemo(() => parseAskUserToolMeta(tool.presentationMeta), [tool.presentationMeta])
  if (meta === undefined) return <GenericToolBody tool={tool} conversationId={conversationId} resultFetch={resultFetch} />
  const hasItems = meta.items !== undefined && meta.items.length > 0
  const showHeader = !hasItems || (meta.title !== 'Clarifying Questions' && meta.title !== '问题确认')
  const outcome = ASK_OUTCOME_META[meta.outcome]
  const countLabel = meta.questionCount === 1 ? t('conv.ask.toolQuestionSingle') : t('conv.ask.toolQuestionsCount', { count: meta.questionCount })
  return (
    <>
      {showHeader ? (
        <div className="ask-user-tool-head">
          <span className="ask-user-tool-title">{meta.title}</span>
          <Badge tone="neutral">{countLabel}</Badge>
          <Badge tone={outcome.tone}>{t(outcome.labelKey)}</Badge>
        </div>
      ) : null}
      {hasItems ? (
        <KvGrid className="trace-kv ask-user-tool-items" items={meta.items!.map((item) => ({ key: item.question, value: item.answer }))} />
      ) : tool.isError && tool.resultText?.trim() ? (
        <span className="trace-tool-note">{tool.resultText}</span>
      ) : null}
    </>
  )
}

const TOOL_BODY_MAP: Record<string, (props: ToolBodyProps) => ReactNode> = {
  edit: EditToolBody,
  write: WriteToolBody,
  read: ReadToolBody,
  bash: BashToolBody,
  ask_user: AskUserToolBody,
}

export function ToolRawBody({ tool, conversationId }: { tool: ToolTrace; conversationId: number }): ReactNode {
  const resultFetch = useToolResultFullText(tool, conversationId)
  return (
    <>
      <RawToolData tool={tool} resultFetch={resultFetch} defaultOpen />
      <ArtifactEntry tool={tool} conversationId={conversationId} />
    </>
  )
}

export function ToolIoBody({ tool, conversationId }: { tool: ToolTrace; conversationId: number }): ReactNode {
  const resultFetch = useToolResultFullText(tool, conversationId)
  return (
    <div className="trace-tool-body">
      <GenericToolBody tool={tool} conversationId={conversationId} resultFetch={resultFetch} />
      <ArtifactEntry tool={tool} conversationId={conversationId} />
    </div>
  )
}

export function ToolExpandedBody({ tool, conversationId }: { tool: ToolTrace; conversationId: number }): ReactNode {
  const resultFetch = useToolResultFullText(tool, conversationId)
  const Body = Object.hasOwn(TOOL_BODY_MAP, tool.toolName) ? TOOL_BODY_MAP[tool.toolName]! : GenericToolBody
  return (
    <div className="trace-tool-body">
      <Body tool={tool} conversationId={conversationId} resultFetch={resultFetch} />
      <ArtifactEntry tool={tool} conversationId={conversationId} />
    </div>
  )
}
