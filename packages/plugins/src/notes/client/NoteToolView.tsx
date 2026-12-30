import { useEffect, useMemo } from 'react'
import type { ToolDetailProps, ToolEditDiff, ToolViewProps } from '@helmx/protocol/browser'
import { asRecord, usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import { Button, Callout, DiffView, HelperText, TimelineRow, ToolDetailSection } from '@helmx/ui'
import { NOTES_COPY } from './copy.ts'
import { noteDiffHunks, noteToolResult } from './note-tool-result.ts'

const workbench = { tabMode: 'pinned', allowOverlay: true } as const
const copy = {
  create: { en: 'Create note', 'zh-CN': '创建笔记' },
  edit: { en: 'Edit note', 'zh-CN': '编辑笔记' },
  changes: { en: 'View changes', 'zh-CN': '查看改动' },
  unchanged: { en: 'Unchanged', 'zh-CN': '无改动' },
  failed: { en: 'Note action failed', 'zh-CN': '笔记操作失败' },
  missing: { en: 'Note result unavailable. Check the raw output.', 'zh-CN': '无法读取笔记结果，请查看原始输出。' },
  missingDiff: { en: 'No diff available for this edit.', 'zh-CN': '本次编辑没有可用的差异。' },
  partial: { en: 'Diff truncated. Counts include all changes.', 'zh-CN': '差异已截断，增删行数为本次改动总计。' },
  clipped: { en: 'Tool result truncated', 'zh-CN': '工具结果已截断' },
}

function Counts({ diff }: { diff: ToolEditDiff }) {
  return <span className="tabular-nums">+{diff.addedLines} −{diff.removedLines}</span>
}

function NoteRow({ edit, ...props }: ToolViewProps & { edit: boolean }) {
  const { openSplitScreen } = usePluginContext()
  const t = usePluginTranslator()
  const note = useMemo(() => noteToolResult(props), [props.presentationMeta, props.isError, props.status, props.conversationId])
  const args = asRecord(props.input)
  const input = asRecord(args?.input) ?? args
  const requested = !edit && note?.openInWorkbench
  const { revealScreen, detail, status, isError, resultTruncation } = props
  const target = note?.target
  useEffect(() => {
    if (requested && target) revealScreen?.(target)
  }, [requested, target, revealScreen])
  const failed = isError || status === 'error'
  const running = status === 'running'
  const label = edit ? copy.edit : copy.create
  const summary = edit ? input?.path : input?.title
  const diff = edit && note?.diff
  return <TimelineRow title={t(diff && note.replaced ? copy.changes : label)} detail={detail}
    icon={failed ? 'x' : running ? 'loader' : edit ? 'pencil' : 'notebook-pen'} spinning={running}
    error={failed} errorLabel={failed ? t(copy.failed) : undefined}
    summary={note?.path ?? (typeof summary === 'string' ? summary : undefined)}
    status={diff ? (note.replaced === false ? t(copy.unchanged) : <Counts diff={diff} />) : !failed && resultTruncation ? t(copy.clipped) : undefined}
    navigation={target ? { label: t(NOTES_COPY.openInRightSplit), onClick: () => openSplitScreen(target, workbench) } : undefined} />
}

export function NoteCreateRow(props: ToolViewProps) { return <NoteRow {...props} edit={false} /> }
export function NoteEditRow(props: ToolViewProps) { return <NoteRow {...props} edit /> }

function NoteDetail({ edit, ...props }: ToolDetailProps & { edit: boolean }) {
  const { openSplitScreen } = usePluginContext()
  const t = usePluginTranslator()
  const note = useMemo(() => noteToolResult(props), [props.presentationMeta, props.isError, props.status, props.conversationId])
  const diff = note?.diff
  const hunks = useMemo(() => diff ? noteDiffHunks(diff.rows) : [], [diff])
  if (props.isError || props.status === 'error' || (!note && props.resultTruncation)) return null
  if (!note) return <HelperText>{t(props.status === 'running' ? (edit ? copy.edit : copy.create) : copy.missing)}</HelperText>
  const open = t(NOTES_COPY.openInRightSplit)
  return <ToolDetailSection title={note.path} actions={<Button size="sm" icon="columns" title={open} aria-label={open}
    onClick={() => { props.onClose(); openSplitScreen(note.target, workbench) }}><span className="pane-action-label">{open}</span></Button>}>
    {edit && (note.replaced === false ? <HelperText>{t(NOTES_COPY.noBodyChanges)}</HelperText>
      : diff ? <>
        <Counts diff={diff} />
        {diff.truncated && <Callout tone="warn">{t(copy.partial)}</Callout>}
        {note.hints.map((hint, i) => <HelperText key={i}>{hint}</HelperText>)}
        {hunks.length ? <DiffView hunks={hunks} wrapLines showLineNumbers={diff.lineNumbersKnown}
          showHunkHeaders={diff.lineNumbersKnown !== false && hunks.length > 1} ariaLabel={t(copy.changes)} />
          : !diff.truncated && <HelperText>{t(copy.missingDiff)}</HelperText>}
      </> : <Callout tone="warn">{t(copy.missingDiff)}</Callout>)}
  </ToolDetailSection>
}

export function NoteCreateDetail(props: ToolDetailProps) { return <NoteDetail {...props} edit={false} /> }
export function NoteEditDetail(props: ToolDetailProps) { return <NoteDetail {...props} edit /> }
