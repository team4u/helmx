import { previewIntent } from '../lib/preview-model.js'
/** Input, output, and structured diagnostics for built-in tool details. */
import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ToolDetailProps, ToolEditDiff } from '@helmx/protocol/browser'
import { Badge, Button, Callout, CopyButton, HelmxIcon, KvGrid, ToolDetailSection, ToolDetailText, type BadgeTone } from '@helmx/ui'
import type { WebMessageKey } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatBytes } from '../lib/format.js'
import { useConversationSummary, useConversationTreeWorkspaces, useStoreActions } from '../lib/store-context.js'
import { SyntaxCode } from './SyntaxCode.js'
import {
  buildPendingEditDiff,
  checkEditToolResult,
  decorateAppliedDiffRows,
  type AppliedDiffRowView,
  type PendingDiffRow,
  type PendingEditDiff,
  type WordSegment,
} from './edit-diff-model.js'
import { useWorkspaceFileOpener, workspaceFileRequestKey } from './preview-blob-hooks.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { isToolFailed } from './tool-placement.js'
import { buildToolViewProps } from './timeline-plugins.js'
import type { ToolTrace } from './timeline-model.js'
import {
  asRecord,
  bashBodyData,
  firstChangedDiffLine,
  formatToolJson,
  headLines,
  inputKvEntries,
  inputPathOf,
  parseAskUserToolMeta,
  prettyToolInput,
  readBodyData,
  readOffsetLineOf,
  tailLines,
  truncationPreviewNote,
  writeBodyData,
  type AskUserToolOutcome,
} from './tool-body-model.js'
import { useToolResultFullText, type BackfillEntry, type ToolResultFullTextState } from './use-tool-result-full-text.js'
import { resolveWorkspaceFileRef } from './workspace-file-url.js'
import { useDocumentChange } from './use-document-change.js'

export interface ToolBodyProps { tool: ToolTrace; conversationId: number; resultFetch: ToolResultFullTextState }

const DIFF_FOLD_ROWS = 32
const FILE_PREVIEW_LINES = 12
const BASH_TAIL_LINES = 8
const DETAIL_PREVIEW_LINES = 24
const DETAIL_PREVIEW_CHARS = 2400
const ASK_OUTCOME_META: Record<AskUserToolOutcome, { tone: BadgeTone; labelKey: WebMessageKey }> = {
  answered: { tone: 'ok', labelKey: 'conv.ask.outcomeAnswered' },
  cancelled: { tone: 'neutral', labelKey: 'conv.ask.outcomeCancelled' },
  superseded: { tone: 'neutral', labelKey: 'conv.ask.outcomeSuperseded' },
  error: { tone: 'err', labelKey: 'status.failed' },
}

function FoldToggleButton({ expanded, label, className, onToggle }: { expanded: boolean; label: string; className?: string; onToggle: () => void }) {
  return <Button variant="inline" className={className} icon={expanded ? 'chevron-up' : 'chevron-down'} onClick={onToggle}>{label}</Button>
}

function TraceDiffBlock({
  rows,
  numbered,
  pending,
  truncatedNote,
}: {
  rows: ReadonlyArray<AppliedDiffRowView | PendingDiffRow>
  numbered: boolean
  pending?: boolean
  truncatedNote?: string
}): ReactNode {
  const { t } = useWebLocale()
  const [expanded, setExpanded] = useState(false)
  const visible = expanded ? rows : rows.slice(0, DIFF_FOLD_ROWS)
  return (
    <div tabIndex={0} className={pending ? 'trace-diff trace-diff-pending' : 'trace-diff'}>
      {visible.map((row, idx) => {
        const prev = visible[idx - 1]
        const showGap = !pending && prev && (
          ('oldLine' in row && 'oldLine' in prev && row.oldLine > prev.oldLine + 1) ||
          ('newLine' in row && 'newLine' in prev && row.newLine > prev.newLine + 1))
        const sign = row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ' '
        const wordClass = row.kind === 'add' ? 'trace-diff-word-add' : 'trace-diff-word-remove'
        return (
          <Fragment key={idx}>
            {showGap ? <div className="trace-diff-note">{t('conv.diff.unchangedOmitted')}</div> : null}
            <div className={`trace-diff-row trace-diff-row-${row.kind}`}>
              {numbered ? (
                <>
                  <span className="trace-diff-num">{row.kind !== 'add' && 'oldLine' in row ? String(row.oldLine) : ''}</span>
                  <span className="trace-diff-num">{row.kind !== 'remove' && 'newLine' in row ? String(row.newLine) : ''}</span>
                </>
              ) : null}
              <span className="trace-diff-content">
                <span className="trace-diff-sign">{sign}</span>
                {row.word
                  ? row.word.map((seg: WordSegment, i: number) => (seg.changed ? <span key={i} className={wordClass}>{seg.text}</span> : <span key={i}>{seg.text}</span>))
                  : row.text === '' ? ' ' : row.text}
              </span>
            </div>
          </Fragment>
        )
      })}
      {rows.length > DIFF_FOLD_ROWS ? (
        <FoldToggleButton expanded={expanded} className="trace-diff-more" label={expanded ? t('common.collapse') : t('conv.diff.expandRemaining', { count: rows.length - visible.length })} onToggle={() => setExpanded((v) => !v)} />
      ) : null}
      {truncatedNote ? <div className="trace-diff-note">{truncatedNote}</div> : null}
    </div>
  )
}

function PendingDiffView({ pending }: { pending: PendingEditDiff | undefined }): ReactNode {
  const { t } = useWebLocale()
  if (!pending) return <span className="trace-tool-note">{t('conv.diff.missingArgs')}</span>
  if (pending.kind === 'operations') {
    return <>
      {pending.items.map((op, i) => <div key={i}>
        <span className="trace-tool-note">{t(`conv.edit.${op.kind}`, { lines: op.lines })}</span>
        {op.text && <pre tabIndex={0} className="code-block-pre">{op.text}</pre>}
      </div>)}
      {pending.total > pending.items.length && <span className="trace-tool-note">{t('conv.edit.moreOperations', { count: pending.total - pending.items.length })}</span>}
    </>
  }
  if (pending.kind === 'skipped') return <span className="trace-tool-note">{t('conv.diff.skipped', { reason: pending.reason })}</span>
  const note = pending.truncated ? `${t('conv.diff.tooLong', { count: pending.rows.length, added: pending.addedLines, removed: pending.removedLines })}${t('conv.diff.statsCoverAll')}` : undefined
  return <TraceDiffBlock rows={pending.rows} numbered={false} pending truncatedNote={note} />
}

export function AppliedDiffView({ diff, hints }: { diff: ToolEditDiff; hints?: readonly string[] }): ReactNode {
  const { t } = useWebLocale()
  const rows = useMemo(() => decorateAppliedDiffRows(diff.rows), [diff])
  const note = diff.truncated ? t('conv.diff.someOmitted', { added: diff.addedLines, removed: diff.removedLines }) : undefined
  return <>
    {hints?.map((hint, index) => <div key={index} className="trace-tool-note">{hint}</div>)}
    <TraceDiffBlock rows={rows} numbered={diff.lineNumbersKnown !== false} truncatedNote={note} />
  </>
}

function TruncatedOutputFooter({ tool, resultFetch, hiddenNote }: { tool: ToolTrace; resultFetch: ToolResultFullTextState; hiddenNote?: string }): ReactNode {
  const { t } = useWebLocale()
  const truncation = tool.resultTruncation
  if (!truncation) return null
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
  return (
    <div className="trace-out-foot">
      <span className="trace-tool-note">{hiddenNote ? `${hiddenNote} · ${note}` : note}</span>
      <Button variant="inline" icon="download" pending={loading} onClick={resultFetch.load}>
        {t(hasArtifact ? (loading ? 'conv.trunc.loadingMorePreview' : 'conv.trunc.loadMorePreview') : (loading ? 'conv.trunc.fetchingFullText' : 'conv.trunc.expandFullText'))}
      </Button>
    </div>
  )
}

function ResultCopyGate({ text, label, tool, resultFetch }: { text: string; label: string; tool: ToolTrace; resultFetch: ToolResultFullTextState }): ReactNode {
  const { t } = useWebLocale()
  if (tool.resultTruncation === undefined && tool.artifactRef === undefined) return <CopyButton text={text} label={label} />
  const title = tool.artifactRef !== undefined ? t('conv.copy.spillPreviewTitle') : t(resultFetch.phase === 'loading' ? 'conv.copy.fetchingTitle' : 'conv.copy.truncatedTitle')
  return <Button variant="ghost" size="sm" icon={<HelmxIcon name="copy" size={12} />} disabled title={title} aria-label={t('conv.copy.disabledAria', { label })}>{label}</Button>
}

function ErrorPreBlock({ tool, resultFetch }: { tool: ToolTrace; resultFetch: ToolResultFullTextState }): ReactNode {
  const { t } = useWebLocale()
  return (
    <>
      <pre tabIndex={0} className="code-block-pre trace-error-pre">{tool.resultText || t('conv.edit.noErrorDetails')}</pre>
      {tool.resultTruncation ? <TruncatedOutputFooter tool={tool} resultFetch={resultFetch} /> : null}
    </>
  )
}

// Writes preview the submitted source. Only read/bash preview a potentially truncated result.
function useLinePreview({ tool, resultFetch }: ToolBodyProps, text: string | undefined, kind: 'read' | 'write' | 'bash') {
  const { t } = useWebLocale()
  const tail = kind === 'bash'
  const [expanded, setExpanded] = useState(tail && tool.status === 'running')
  const slice = useMemo(() => {
    if (text === undefined || (tail && !text)) return
    return tail ? tailLines(text, BASH_TAIL_LINES) : headLines(text, FILE_PREVIEW_LINES)
  }, [tail, text])
  if (!slice || text === undefined) return
  const { hiddenLines, totalLines } = slice
  const truncated = kind !== 'write' && !!tool.resultTruncation
  const folded = !expanded && hiddenLines > 0
  const range = { shown: totalLines - hiddenLines, total: totalLines }
  const summary = tail
    ? folded && t('conv.bash.lastOfLines', range)
    : folded ? t(truncated ? 'conv.tool.firstOfPreview' : 'conv.tool.firstOfLines', range)
      : t(truncated ? 'conv.tool.linesPreviewed' : 'conv.tool.linesTotal', { count: totalLines })
  const hidden = folded ? t(tail ? 'conv.tool.collapsedAbove' : 'conv.tool.collapsedBelow', { count: hiddenLines }) : undefined
  let footer: ReactNode = null
  if (truncated) {
    footer = <TruncatedOutputFooter tool={tool} resultFetch={resultFetch} hiddenNote={hidden} />
  } else if (hiddenLines > 0) {
    const label = expanded ? t('common.collapse') : t('conv.tool.expandAll', { count: totalLines })
    const toggle = <FoldToggleButton expanded={expanded} label={label} onToggle={() => setExpanded(v => !v)} />
    footer = tail ? <div className="trace-out-foot">{hidden && <span className="trace-tool-note">{hidden}</span>}{toggle}</div> : toggle
  }
  return { text, shown: expanded ? text : slice.visible, summary, footer }
}

function ToolValuePreview({ text, format }: { text: string; format: 'text' | 'json' }): ReactNode {
  const { t } = useWebLocale()
  const [expanded, setExpanded] = useState(false)
  const preview = useMemo(() => {
    const prefix = text.slice(0, DETAIL_PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/, '')
    const slice = headLines(prefix, DETAIL_PREVIEW_LINES)
    return prefix.length === text.length && slice.hiddenLines === 0 ? text : slice.visible
  }, [text])
  const visible = expanded ? text : preview
  return (
    <>
      {format === 'text' ? <ToolDetailText text={visible} /> : <pre tabIndex={0} className="code-block-pre code-block-pre-wrap">{visible}</pre>}
      {preview.length < text.length ? <FoldToggleButton expanded={expanded} label={t(expanded ? 'common.collapse' : 'conv.tool.showRemaining')} onToggle={() => setExpanded((v) => !v)} /> : null}
    </>
  )
}

function RawToolData({ tool, resultFetch, defaultOpen = false, showTruncation = true }: { tool: ToolTrace; resultFetch: ToolResultFullTextState; defaultOpen?: boolean; showTruncation?: boolean }): ReactNode {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(defaultOpen)
  const inputJson = useMemo(() => (open && tool.input !== undefined ? prettyToolInput(tool.input) : undefined), [open, tool.input])
  const metaJson = useMemo(() => (open && tool.presentationMeta !== undefined ? prettyToolInput(tool.presentationMeta) : undefined), [open, tool.presentationMeta])
  if (tool.input === undefined && tool.resultText === undefined && tool.presentationMeta === undefined) return null
  const block = (label: string, action: ReactNode, text: string, footer?: ReactNode) => (
    <ToolDetailSection title={label} actions={action}>
      <ToolValuePreview text={text} format="json" />
      {footer}
    </ToolDetailSection>
  )
  return (
    <div className="trace-raw">
      <Button variant="inline" icon={open ? 'chevron-down' : 'chevron-right'} aria-expanded={open} onClick={() => setOpen((v) => !v)}>{t('conv.raw.toggle')}</Button>
      {open ? (
        <div className="trace-raw-body">
          {inputJson !== undefined ? block(t('conv.raw.inputJson'), <CopyButton text={inputJson} label={t('conv.raw.copyInputJson')} />, inputJson) : null}
          {tool.resultText !== undefined ? block(t('conv.raw.output'), <ResultCopyGate text={tool.resultText} label={t('conv.raw.copyOutput')} tool={tool} resultFetch={resultFetch} />, tool.resultText, showTruncation && tool.resultTruncation ? <TruncatedOutputFooter tool={tool} resultFetch={resultFetch} /> : null) : null}
          {metaJson !== undefined ? block(t('conv.raw.structuredJson'), <CopyButton text={metaJson} label={t('conv.raw.copyStructured')} />, metaJson) : null}
        </div>
      ) : null}
    </div>
  )
}

function PathSuffix({ path, conversationId, startLine }: { path?: string; conversationId: number; startLine?: number }): ReactNode {
  const { t } = useWebLocale()
  const { openFile, openingKey } = useWorkspaceFileOpener()
  const summary = useConversationSummary(conversationId)
  const treeWorkspaces = useConversationTreeWorkspaces(conversationId)
  const fileRef = useMemo(
    () => (path !== undefined ? resolveWorkspaceFileRef(path, { conversationId, conversationCwd: summary?.cwd, treeWorkspaces, scope: 'node' }) : null),
    [path, conversationId, summary?.cwd, treeWorkspaces],
  )
  if (path === undefined) return null
  if (!fileRef) return <>{' · '}<span className="mono">{path}</span></>
  const isOpening = openingKey === workspaceFileRequestKey(fileRef)
  return (
    <>
      {' · '}
      <button
        type="button"
        className="helmx-prose-link trace-path-link"
        aria-busy={isOpening || undefined}
        title={t('conv.attachment.clickToPreviewWorkspaceFile', { path: fileRef.path })}
        onClick={event => void openFile({ ...fileRef, ...previewIntent(event), ...(startLine !== undefined && { startLine, endLine: undefined }) })}
      >
        {path}
      </button>
    </>
  )
}

function EditToolBody({ tool, conversationId, resultFetch }: ToolBodyProps): ReactNode {
  const { t } = useWebLocale()
  const inputPath = inputPathOf(tool.input)
  const showPending = tool.status === 'running' || isToolFailed(tool)
  const pending = useMemo(() => showPending ? buildPendingEditDiff(tool.input) : undefined, [tool.input, showPending])
  const check = useMemo(() => (tool.status === 'done' && !tool.isError ? checkEditToolResult(tool.presentationMeta) : undefined), [tool.status, tool.isError, tool.presentationMeta])

  if (tool.status === 'running') {
    return (<><div className="trace-section-label">{t('conv.edit.pendingHunks', { path: '' })}<PathSuffix path={inputPath} conversationId={conversationId} /></div><PendingDiffView pending={pending} /><RawToolData tool={tool} resultFetch={resultFetch} /></>)
  }
  if (isToolFailed(tool)) {
    return (<><div className="trace-section-label">{t('conv.edit.errorLabel', { path: '' })}<PathSuffix path={inputPath} conversationId={conversationId} /></div><ErrorPreBlock tool={tool} resultFetch={resultFetch} /><div className="trace-section-label">{t('conv.edit.requestedHunksFailed')}</div><PendingDiffView pending={pending} /><RawToolData tool={tool} resultFetch={resultFetch} /></>)
  }
  if (tool.status === 'done') {
    if (check?.ok) {
      if (check.value.replaced === false) {
        return (
          <>
            <div className="trace-section-label">{t('conv.edit.noopLabel')}<PathSuffix path={check.value.path} conversationId={conversationId} /></div>
            <span className="trace-tool-note">{t('conv.edit.noopNote')}</span>
            <RawToolData tool={tool} resultFetch={resultFetch} />
          </>
        )
      }
      return (
        <>
          <div className="trace-section-label">
            {t('conv.edit.appliedDiffLabel')}
            <PathSuffix path={check.value.path} conversationId={conversationId} startLine={firstChangedDiffLine(check.value.diff)} />
            {` · +${check.value.diff.addedLines} −${check.value.diff.removedLines}`}
          </div>
          <AppliedDiffView diff={check.value.diff} />
          <RawToolData tool={tool} resultFetch={resultFetch} />
        </>
      )
    }
    return (
      <>
        <div className="trace-section-label">{t('conv.edit.succeededNoDiff')}</div>
        <div className="callout callout-error" role="alert"><HelmxIcon name="alert-triangle" size={12} /><span className="callout-text">{t('conv.edit.invalidMeta', { reason: check ? check.reason : t('conv.edit.missingStructured') })}</span></div>
        <RawToolData tool={tool} resultFetch={resultFetch} defaultOpen />
      </>
    )
  }
  return (<><div className="trace-section-label">{t('conv.edit.resultUnknown', { path: '' })}<PathSuffix path={inputPath} conversationId={conversationId} /></div><span className="trace-tool-note">{t('conv.edit.noResult')}</span><RawToolData tool={tool} resultFetch={resultFetch} defaultOpen /></>)
}

function WriteToolBody(props: ToolBodyProps): ReactNode {
  const { tool, conversationId, resultFetch } = props
  const { t } = useWebLocale()
  const data = useMemo(() => writeBodyData(tool), [tool])
  const preview = useLinePreview(props, data.content, 'write')
  const failed = isToolFailed(tool)
  const labelKey: WebMessageKey = tool.status === 'running' ? 'conv.write.pending' : failed ? 'conv.write.contentFailed' : tool.status === 'done' ? 'conv.write.content' : 'conv.write.contentUnknown'
  return (
    <>
      <div className="trace-section-label">{t(labelKey)}<PathSuffix path={data.path} conversationId={conversationId} />{data.bytesWritten !== undefined ? t('conv.write.wroteBytes', { bytes: formatBytes(data.bytesWritten) }) : ''}</div>
      {failed ? <ErrorPreBlock tool={tool} resultFetch={resultFetch} /> : null}
      {!preview ? (
        <span className="trace-tool-note">{t('conv.write.missingContent')}</span>
      ) : (
        <div className="trace-code-sec">
          <div className="trace-code-head">
            <span className="trace-tool-note">{preview.summary}</span>
            <CopyButton text={preview.text} label={t('conv.write.copySource')} />
          </div>
          <SyntaxCode code={preview.shown} language={data.language} />
          {preview.footer}
        </div>
      )}
      <RawToolData tool={tool} resultFetch={resultFetch} defaultOpen={failed} />
    </>
  )
}

function ReadToolBody(props: ToolBodyProps): ReactNode {
  const { tool, conversationId, resultFetch } = props
  const { t } = useWebLocale()
  const data = useMemo(() => readBodyData(tool), [tool])
  const readStartLine = readOffsetLineOf(tool.input)
  const failed = isToolFailed(tool)
  const image = data.mimeType !== undefined || data.imageUnsupportedByModel !== undefined
  const preview = useLinePreview(props, failed || image ? undefined : data.content, 'read')
  const pathSuffix = <PathSuffix path={data.path} conversationId={conversationId} startLine={readStartLine} />

  if (failed) return (<><div className="trace-section-label">{t('conv.read.failed')}{pathSuffix}</div><ErrorPreBlock tool={tool} resultFetch={resultFetch} /><RawToolData tool={tool} resultFetch={resultFetch} defaultOpen /></>)
  if (image) {
    return (
      <>
        <div className="trace-section-label">{t('conv.read.imageResult')}{pathSuffix}</div>
        <div className="trace-code-head">
          {data.mimeType ? <Badge tone="neutral">{data.mimeType}</Badge> : null}
          <span className="trace-tool-note">{data.imageUnsupportedByModel ? t('conv.read.imageUnsupported', { model: data.imageUnsupportedByModel }) : t('conv.read.imageAttached')}</span>
        </div>
        <RawToolData tool={tool} resultFetch={resultFetch} />
      </>
    )
  }
  if (!preview) {
    return (<><div className="trace-section-label">{t(tool.status === 'running' ? 'conv.read.reading' : 'conv.read.result')}{pathSuffix}</div><span className="trace-tool-note">{t(tool.status === 'running' ? 'conv.read.nothingYet' : 'conv.read.noOutput')}</span><RawToolData tool={tool} resultFetch={resultFetch} defaultOpen={tool.status !== 'running'} /></>)
  }
  const { shown, summary, footer } = preview
  return (
    <>
      {data.isSpill ? (
        <>
          <div className="trace-section-label">{t('conv.read.withArtifacts')}{pathSuffix}</div>
          <pre tabIndex={0} className="code-block-pre">{shown}</pre>
          {footer}
          {!tool.resultTruncation ? <span className="trace-tool-note">{t('conv.read.headPreviewNote')}</span> : null}
        </>
      ) : (
        <div className="trace-code-sec">
          <div className="trace-section-label">{t('conv.read.result')}{pathSuffix}</div>
          <div className="trace-code-head">
            <span className="trace-tool-note">{summary}</span>
            <ResultCopyGate text={preview.text} label={t('conv.read.copyContent')} tool={tool} resultFetch={resultFetch} />
          </div>
          <SyntaxCode code={shown} language={data.language} />
          {footer}
        </div>
      )}
      <RawToolData tool={tool} resultFetch={resultFetch} />
    </>
  )
}

function BashToolBody(props: ToolBodyProps): ReactNode {
  const { tool, resultFetch } = props
  const { t } = useWebLocale()
  const data = useMemo(() => bashBodyData(tool), [tool])
  const preview = useLinePreview(props, data.output, 'bash')
  const outputRef = useRef<HTMLPreElement>(null)
  const followOutput = useRef(true)
  const failed = isToolFailed(tool)
  const output = preview?.shown
  useLayoutEffect(() => {
    const element = outputRef.current
    if (element && followOutput.current && tool.status === 'running') element.scrollTop = element.scrollHeight
  }, [output, tool.status])
  const exitTone: BadgeTone = data.timedOut || data.exitCode === null || (data.exitCode !== undefined && data.exitCode !== 0) ? 'err' : 'ok'
  return (
    <>
      {data.command !== undefined ? (<><div className="trace-section-label">{t('conv.bash.command')}</div><div className="trace-cmd-head"><code>{data.command}</code><CopyButton text={data.command} className="btn btn-ghost btn-icon-xs" /></div></>) : null}
      {data.timedOut || data.exitCode !== undefined || data.cwd !== undefined ? (
        <div className="trace-tool-meta-row">
          {data.exitCode === null ? <Badge tone="err">{t('conv.bash.noExitCode')}</Badge>
            : data.exitCode !== undefined ? <Badge tone={exitTone} mono>{t(data.exitCode !== 0 ? 'conv.bash.exitCodeNonZero' : 'conv.bash.exitCode', { code: data.exitCode })}</Badge> : null}
          {data.timedOut ? <Badge tone="warn">{t('conv.bash.timedOutBadge')}</Badge> : null}
          {data.cwd ? <span className="trace-tool-note mono" title={data.cwd}>{t('conv.bash.cwdMeta', { cwd: data.cwd })}</span> : null}
        </div>
      ) : null}
      {!preview ? (
        tool.status === 'running' ? <span className="trace-tool-note">{t('conv.tool.executing')}</span>
          : (tool.status === 'done' && !tool.isError) || (data.exitCode !== undefined && data.exitCode !== null) ? <span className="trace-tool-note">{t('conv.tool.noOutput')}</span> : null
      ) : (
        <>
          <div className="trace-code-head">
            <div className="trace-section-label">
              {t(tool.status === 'running' ? 'conv.bash.outputExecuting' : 'conv.tool.output')}
              {preview.summary && <span className="trace-tool-note">{` · ${preview.summary}`}</span>}
            </div>
            {tool.status !== 'running' ? <ResultCopyGate text={preview.text} label={t('conv.tool.copyOutput')} tool={tool} resultFetch={resultFetch} /> : null}
          </div>
          <pre
            ref={outputRef}
            tabIndex={0}
            className={`code-block-pre${failed ? ' trace-error-pre' : ''}${tool.status === 'running' ? ' trace-live-output' : ''}`}
            onScroll={(event) => {
              const element = event.currentTarget
              followOutput.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 24
            }}
          >{output}</pre>
          {preview.footer}
        </>
      )}
      <RawToolData tool={tool} resultFetch={resultFetch} />
    </>
  )
}

function ToolOutput({ tool, resultFetch }: Pick<ToolBodyProps, 'tool' | 'resultFetch'>): ReactNode {
  const { t } = useWebLocale()
  const output = tool.resultText
  const json = useMemo(() => output !== undefined && !tool.resultTruncation && !tool.artifactRef ? formatToolJson(output) : undefined, [output, tool.resultTruncation, tool.artifactRef])
  const failed = isToolFailed(tool)
  if (output === undefined && !failed) return <span className="trace-tool-note">{t(tool.status === 'running' ? 'conv.tool.executing' : 'conv.tool.noOutput')}</span>
  const content = <ToolValuePreview text={json ?? (failed ? output || t('conv.edit.noErrorDetails') : output ?? '')} format={json === undefined ? 'text' : 'json'} />
  return (
    <ToolDetailSection title={t(failed ? 'status.failed' : 'conv.tool.output')} actions={output !== undefined ? <ResultCopyGate text={output} label={t('conv.tool.copyOutput')} tool={tool} resultFetch={resultFetch} /> : undefined}>
      {failed ? <Callout tone="err">{content}</Callout> : content}
      {tool.resultTruncation ? <TruncatedOutputFooter tool={tool} resultFetch={resultFetch} /> : null}
    </ToolDetailSection>
  )
}

function GenericToolBody({ tool, resultFetch }: ToolBodyProps): ReactNode {
  const { t } = useWebLocale()
  const input = asRecord(tool.input)
  const fields = useMemo(() => input ? inputKvEntries(input) : [], [input])
  const inputText = typeof tool.input === 'string' ? tool.input : undefined
  const inputJson = useMemo(() => inputText === undefined ? undefined : formatToolJson(inputText), [inputText])
  return (
    <>
      {tool.input !== undefined ? (
        <ToolDetailSection title={t('conv.generic.input')}>
          {fields.length > 0 ? (
            <KvGrid className="trace-kv trace-generic-input" items={fields.map(({ key, value, format }) => ({
              key: <code>{key}</code>,
              value: <ToolValuePreview text={value} format={format} />,
            }))} />
          ) : <ToolValuePreview text={inputJson ?? inputText ?? prettyToolInput(tool.input)} format={inputText !== undefined && inputJson === undefined ? 'text' : 'json'} />}
        </ToolDetailSection>
      ) : null}
      <ToolOutput tool={tool} resultFetch={resultFetch} />
      <RawToolData tool={tool} resultFetch={resultFetch} showTruncation={false} />
    </>
  )
}

function AskUserToolBody({ tool, conversationId, resultFetch }: ToolBodyProps): ReactNode {
  const { t } = useWebLocale()
  const meta = useMemo(() => parseAskUserToolMeta(tool.presentationMeta), [tool.presentationMeta])
  if (!meta) return <GenericToolBody tool={tool} conversationId={conversationId} resultFetch={resultFetch} />
  const hasItems = Boolean(meta.items?.length)
  const outcome = ASK_OUTCOME_META[meta.outcome]
  return (
    <>
      {!hasItems || (meta.title !== 'Clarifying Questions' && meta.title !== '问题确认') ? (
        <div className="ask-user-tool-head">
          <span className="ask-user-tool-title">{meta.title}</span>
          <Badge tone="neutral">{meta.questionCount === 1 ? t('conv.ask.toolQuestionSingle') : t('conv.ask.toolQuestionsCount', { count: meta.questionCount })}</Badge>
          <Badge tone={outcome.tone}>{t(outcome.labelKey)}</Badge>
        </div>
      ) : null}
      {hasItems ? <ToolDetailSection actions={<CopyButton text={meta.items!.map(i => `${i.question}\n${i.answer}`).join('\n\n')} />}>
        <KvGrid className="trace-kv ask-user-tool-items" items={meta.items!.map((i) => ({ key: i.question, value: i.answer }))} />
      </ToolDetailSection>
        : tool.isError && tool.resultText?.trim() ? <span className="trace-tool-note">{tool.resultText}</span> : null}
    </>
  )
}

function ArtifactEntry({ tool, conversationId }: { tool: ToolTrace; conversationId: number }): ReactNode {
  const { openArtifactPreview } = useStoreActions()
  const { t } = useWebLocale()
  return tool.artifactRef ? <Button variant="inline" icon="external-link" title={tool.artifactRef} onClick={(event) => openArtifactPreview({ artifactId: tool.artifactRef!, conversationId, ...previewIntent(event) })}>{t('conv.tool.openFullArtifact')}</Button> : null
}

const TOOL_BODY_MAP: Record<string, (props: ToolBodyProps) => ReactNode> = {
  edit: EditToolBody,
  write: WriteToolBody,
  read: ReadToolBody,
  bash: BashToolBody,
  ask_user: AskUserToolBody,
}

export function ToolExpandedBody({ tool, conversationId, onClose, backfill }: {
  backfill?: BackfillEntry
  tool: ToolTrace
  conversationId: number
  onClose?: () => void
}): ReactNode {
  const { t } = useWebLocale()
  const resultFetch = useToolResultFullText(tool, conversationId, backfill)
  const { change, open } = useDocumentChange(tool, conversationId)
  const Body = Object.hasOwn(TOOL_BODY_MAP, tool.toolName) ? TOOL_BODY_MAP[tool.toolName]! : GenericToolBody
  const failed = isToolFailed(tool)
  const view = tool.toolView
  const detailClient = view?.spec.detailClient
  const slotProps: ToolDetailProps | undefined = onClose ? { ...buildToolViewProps(tool, conversationId), status: tool.status, onClose } : undefined
  return (
    <div className="trace-tool-body">
      {change && !detailClient ? <>
        <ToolDetailSection title={change.path} actions={open && <Button size="sm" icon="columns" aria-label={t('common.openInWorkbench')}
          onClick={() => { onClose?.(); open() }}><span className="pane-action-label">{t('common.openInWorkbench')}</span></Button>}>
          {'diff' in change && (change.replaced ? <>
            <div className="trace-section-label">{t('conv.edit.appliedDiffLabel')} · +{change.diff.addedLines} −{change.diff.removedLines}</div>
            <AppliedDiffView diff={change.diff} hints={change.hints} />
          </> : <span className="trace-tool-note">{t('conv.edit.noopNote')}</span>)}
        </ToolDetailSection>
        <RawToolData tool={tool} resultFetch={resultFetch} />
      </> : view && detailClient && slotProps ? (
        <>
          <PluginUiView pluginId={view.pluginId} spec={{ client: detailClient }} conversationId={conversationId} slotProps={{ ...slotProps }} label={t('conv.tool.viewLabel', { name: tool.toolName })} />
          {failed ? <ToolOutput tool={tool} resultFetch={resultFetch} /> : tool.resultTruncation ? <TruncatedOutputFooter tool={tool} resultFetch={resultFetch} /> : null}
          <RawToolData tool={tool} resultFetch={resultFetch} showTruncation={false} />
        </>
      ) : <Body tool={tool} conversationId={conversationId} resultFetch={resultFetch} />}
      <ArtifactEntry tool={tool} conversationId={conversationId} />
    </div>
  )
}
