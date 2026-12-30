/** 回合变更文件条：紧凑 chip 列表与 Diff 预览（桌面居中 ModalDialog / 窄栏 MobileSheet，共用列表与详情视图）。 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import type { ContextReference, ConversationSummary, ToolEditDiff } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, HelmxIcon, IconButton, LoadingState, ModalDialog,
  isImeComposingEvent, PaneToolbar, useHorizontalOverflow,
  useIsomorphicLayoutEffect,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ReferencePreviewDialog } from './ContextReferenceChip.js'
import { conversationScreenRoute, resolveContextReferenceAction } from './context-references.js'
import { errorText } from '../lib/error-text.js'
import { useActiveModal, useGroupedUi, usePlugins, useStoreActions } from '../lib/store-context.js'
import { isDocumentTarget } from '../lib/types.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { PreviewSequence } from './PreviewSequence.js'
import { AppliedDiffView } from './ToolExpandedBody.js'
import { loadTurnEditDiff, MissingEditReceipt } from './use-turn-changes.js'
import { useWorkspaceFileOpener, workspaceFileRequestKey } from './preview-blob-hooks.js'
import { previewIntent, type PreviewOpenIntent } from '../lib/preview-model.js'
import { isCompactTimelineContainer } from './compact-timeline.js'
import { computeCompactFileLabels, splitFilePathParts, summarizeTurnTouchedFiles, type TurnTouchedFile, type TurnTouchedFileEdit } from './turn-touched-files.js'
import {
  diffFilePosition, isSafeArrowPagingTarget, touchedFileKey,
  type TouchedViewerState,
} from './turn-touched-viewer-model.js'
import { findWorkspaceChangesWorkbenchTab } from './workbench-model.js'

const MAX_VISIBLE_TOUCHED_FILES = 6

function DiffCounts({ added, removed }: { added?: number; removed?: number }) {
  return (
    <>
      {added !== undefined && added > 0 ? <span className="trace-row-stats-add">+{added}</span> : null}
      {removed !== undefined && removed > 0 ? <span className="trace-row-stats-remove">−{removed}</span> : null}
    </>
  )
}

function FileStats({ file }: { file: TurnTouchedFile }) {
  const { t } = useWebLocale()
  let content: ReactNode
  if (file.addedLines !== undefined || file.removedLines !== undefined) content = <DiffCounts added={file.addedLines} removed={file.removedLines} />
  else if (file.kind === 'write' && file.lineCount !== undefined) content = <>{t('common.linesCount', { count: file.lineCount })}</>
  else if (file.kind === 'create') content = t('conv.turn.created')
  else return null
  return <span className="turn-touched-file-stats mono tabular-nums">{content}</span>
}

function FileBadges({ file }: { file: TurnTouchedFile }) {
  const { t } = useWebLocale()
  return (
    <>
      {file.outsideCwd ? <Badge tone="warn">{t('conv.workspaceFile.outsideCwdBadge')}</Badge> : null}
      {file.edits && file.edits.length > 1 ? <Badge tone="neutral">{t('conv.turn.editStepsCount', { count: file.edits.length })}</Badge> : null}
    </>
  )
}

function DeferredEditDiff({ conversationId, file, edit, diffKey, onLoaded }: {
  conversationId: number; file: TurnTouchedFile; edit: TurnTouchedFileEdit; diffKey: string
  onLoaded: (key: string, diff: ToolEditDiff) => void
}) {
  const { t } = useWebLocale()
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState<string | null>()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void loadTurnEditDiff(conversationId, file, edit, signal).then(diff => {
      if (!signal.aborted) onLoaded(diffKey, diff)
    }).catch(error => {
      if (!signal.aborted) setError(error instanceof MissingEditReceipt ? null : errorText(error))
    })
    return () => controller.abort()
  }, [conversationId, file, edit, attempt, diffKey, onLoaded])

  if (error === undefined) return <LoadingState label={t('common.loadingPreview')} />
  return <Callout tone="err" title={t('conv.diff.loadFailed')}>
    <div role="alert">{error ?? t('conv.diff.missingResult', { id: edit.deferredResult!.entryId })}</div>
    <Button variant="inline" size="sm" onClick={() => { setError(undefined); setAttempt(n => n + 1) }}>{t('common.retry')}</Button>
  </Callout>
}

function TurnFileDiffContent({ file, conversationId, diffs, onLoaded }: {
  file: TurnTouchedFile; conversationId: number; diffs?: ReadonlyMap<string, ToolEditDiff>
  onLoaded: (key: string, diff: ToolEditDiff) => void
}) {
  const { t } = useWebLocale()
  const { edits } = file
  if (!edits?.length) return null
  return edits.map((edit, idx) => {
    const { diff, deferredResult } = edit
    const key = deferredResult ? `${deferredResult.entryId}:${deferredResult.callId}` : String(idx)
    const loaded = diffs?.get(key)
    const content = deferredResult && !loaded
      ? <DeferredEditDiff key={key} diffKey={key} conversationId={conversationId} onLoaded={onLoaded} file={file} edit={edit} />
      : <AppliedDiffView key={key} diff={loaded ?? diff} hints={edit.hints} />
    if (edits.length === 1) return content
    return (
      <div key={key} className="turn-touched-diff-step">
        <div className="turn-touched-diff-step-head mono tabular-nums">
          <span>{t('conv.turn.editStepHeading', { index: idx + 1 })}</span>
          <DiffCounts added={diff.addedLines} removed={diff.removedLines} />
        </div>
        {content}
      </div>
    )
  })
}

/** 弹窗内的「查看变更 / 打开完整文件」动作：窄栏 MobileSheet 用图标钮，桌面 ModalDialog 带文字标签。 */
function ViewerAction({ compact, label, icon, onClick, opening }: {
  compact: boolean
  label: string
  icon: 'external-link' | 'git-compare'
  onClick: (ev: ReactMouseEvent<HTMLButtonElement>) => void
  opening?: boolean
}) {
  const props = {
    icon: opening ? <HelmxIcon name="loader" size={13} className="spin" /> : icon,
    variant: icon === 'external-link' ? 'secondary' as const : 'ghost' as const,
    'data-turn-open-file': icon === 'external-link' ? '' : undefined,
    'aria-busy': opening || undefined, onClick,
  }
  return compact ? <IconButton size="sm" label={label} {...props} /> : (
    <Button size="sm" aria-label={label} title={label} {...props}>
      <span className="pane-action-label">{label}</span>
    </Button>
  )
}

export function TurnTouchedFilesBar({
  files,
  conversation,
  turnEntryId,
}: {
  files: readonly TurnTouchedFile[]
  conversation: ConversationSummary
  turnEntryId?: number
}) {
  const { t } = useWebLocale()
  const activeModal = useActiveModal()
  const isMobile = useIsMobileViewport()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const conversationId = conversation.id
  const { openArtifactPreview, openRightWorkbench, openTarget } = useStoreActions()
  const [preview, setPreview] = useState<{ reference: ContextReference; origin?: HTMLElement }>()
  const [expanded, setExpanded] = useState(false)
  const [viewer, setViewer] = useState<(TouchedViewerState & { diffs?: ReadonlyMap<string, ToolEditDiff> }) | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const viewerBodyRef = useRef<HTMLDivElement>(null)
  const viewerReturnRef = useRef<HTMLElement | null>(null)
  const listReturnKeyRef = useRef<string | null>(null)
  const listReturnRowRef = useRef<HTMLButtonElement>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [minimized, setMinimized] = useState(false)
  const fileHandoffRef = useRef<{ top: number; left: number } | null>(null)
  const suspendedRef = useRef(false)
  const handoffFocusRef = useRef(false)
  const overflow = useHorizontalOverflow(listRef, { enabled: files.length > 1, layoutKey: files.length })

  const rows = useMemo(() => {
    const labels = computeCompactFileLabels(files.map(file => file.path))
    return files.map((file, i) => ({ file, key: touchedFileKey(file), hasDiff: !!file.edits?.length,
      compactLabel: file.reference && labels.indexOf(labels[i]!) !== labels.lastIndexOf(labels[i]!) ? file.displayPath : labels[i]! }))
  }, [files])
  const isSingle = files.length === 1
  const viewerFileKey = viewer?.fileKey ?? null
  const { openFile, openingKey } = useWorkspaceFileOpener(viewerFileKey)
  // Keep the displayed file's loaded diffs while the full-file preview owns the modal.
  const saveDiff = useCallback((key: string, diff: ToolEditDiff) => {
    setViewer(current => current && current.fileKey === viewerFileKey
      ? { ...current, diffs: new Map(current.diffs).set(key, diff) } : current)
  }, [viewerFileKey])
  const position = useMemo(() => diffFilePosition(files, viewerFileKey), [files, viewerFileKey])
  const viewerFile = position?.file
  const canReturnToList = viewer !== null && viewerFile !== undefined && !isSingle && viewer.fromList
  // Unmount the local focus scope while the host displays the full file. Keep the selected Diff and reading position for the return.
  const suspended = viewer !== null && !minimized && (!!preview || isDocumentTarget(activeModal))
  suspendedRef.current = suspended
  useIsomorphicLayoutEffect(() => {
    const body = viewerBodyRef.current
    if (body === null || suspended || fileHandoffRef.current !== null) return
    body.scrollTop = 0
    body.scrollLeft = 0
    if (viewerFileKey === null) listReturnRowRef.current?.focus({ preventScroll: true })
  }, [viewerFileKey, suspended])
  const backToViewerList = () => {
    if (viewer === null) return
    listReturnKeyRef.current = viewerFileKey
    fileHandoffRef.current = null
    setViewer({ ...viewer, fileKey: null, fromList: true, diffs: undefined })
  }

  if (files.length === 0) return null

  const changesTabId = findWorkspaceChangesWorkbenchTab({ groupedUi, plugins, targetConversationId: conversationId, conversation })
  const hiddenCount = expanded ? 0 : Math.max(0, files.length - MAX_VISIBLE_TOUCHED_FILES)
  const agg = summarizeTurnTouchedFiles(files)
  // 多文件详情（无论由列表钻入还是 chip 直达）都提供「返回文件列表」；Esc / 返回手势只对由列表钻入的详情先退回列表。
  const showBackToList = viewerFile !== undefined && !isSingle
  const viewerOpening = Boolean(viewerFile && openingKey === workspaceFileRequestKey(viewerFile))
  const viewChangesLabel = t('conv.turn.viewInChanges')
  const openFileLabel = t('conv.turn.openFullFile')
  const backToListLabel = t('conv.turn.backToModifiedFiles')
  const modifiedFilesTitle = t('conv.turn.modifiedFilesTitle', { count: agg.fileCount })

  const openTouched = (file: TurnTouchedFile, intent: PreviewOpenIntent) => {
    if (file.reference) {
      const action = resolveContextReferenceAction(file.reference, plugins, groupedUi)
      if (intent.mode === 'pinned' && action.kind === 'target' && action.availability === 'available') {
        intent.onPromote?.()
        openTarget(conversationScreenRoute(action.target, conversationId, groupedUi), { split: true, tabMode: 'pinned' })
      } else setPreview({ reference: file.reference, origin: intent.source })
      return
    }
    if (file.artifactId) openArtifactPreview({ artifactId: file.artifactId, conversationId: file.conversationId, ...intent })
    else void openFile({ conversationId: file.conversationId, path: file.path, ...(file.startLine !== undefined ? { startLine: file.startLine } : {}), ...intent })
  }
  const closeViewer = (handingOffFocus = false) => {
    handoffFocusRef.current = handingOffFocus
    fileHandoffRef.current = null
    setViewer(null)
  }
  const openViewer = (fileKey: string | null, trigger: HTMLElement | null) => {
    viewerReturnRef.current = trigger
    handoffFocusRef.current = false
    listReturnKeyRef.current = null
    setFullscreen(false)
    setMinimized(false)
    setViewer({ fileKey, fromList: fileKey === null, variant: isMobile || isCompactTimelineContainer(wrapRef.current) ? 'sheet' : 'modal' })
  }
  const stepViewerFile = (direction: -1 | 1) => {
    if (!viewer || !position) return false
    const next = position.adjacent(direction)
    if (next === null) return false
    fileHandoffRef.current = null
    setViewer({ ...viewer, fileKey: next, diffs: undefined })
    return true
  }
  const showViewerFile = (fileKey: string) => {
    if (viewer === null) return
    viewerBodyRef.current?.focus({ preventScroll: true })
    fileHandoffRef.current = null
    setViewer({ ...viewer, fileKey, fromList: true, diffs: undefined })
  }
  const handleOpenFile = (file: TurnTouchedFile, intent: PreviewOpenIntent) => {
    if (intent.mode !== 'pinned') {
      const body = viewerBodyRef.current
      fileHandoffRef.current = { top: body?.scrollTop ?? 0, left: body?.scrollLeft ?? 0 }
    }
    openTouched(file, { ...intent, onPromote: () => closeViewer(true) })
  }
  const openChangesWorkbench = (targetConversationId: number, filePath?: string) => {
    if (!changesTabId) return
    openRightWorkbench({
      tab: changesTabId,
      conversationId: targetConversationId,
      params: {
        scope: 'turn',
        ...(turnEntryId ? { turnEntryId: String(turnEntryId) } : {}),
        ...(filePath ? { file: filePath } : {}),
      },
    })
  }

  const handleChipClick = (file: TurnTouchedFile, key: string, ev: ReactMouseEvent<HTMLButtonElement>) => {
    const intent = previewIntent(ev)
    if (intent.mode === 'pinned' || !file.edits?.length) {
      openTouched(file, intent)
      return
    }
    openViewer(key, ev.currentTarget)
  }
  // 左右键在 diff 文件间翻页：仅详情态、无修饰键、非输入控件且不与横向滚动争抢（见 isSafeArrowPagingTarget）。
  const handleKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>) => {
    if (viewer === null || viewerFileKey === null || (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight')) return
    if (ev.defaultPrevented || ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey || isImeComposingEvent(ev)) return
    const dialog = viewerBodyRef.current?.closest('[role="dialog"], [role="complementary"]')
    if (!(ev.target instanceof Element) || ev.target.closest('[role="dialog"], [role="alertdialog"], [role="complementary"]') !== dialog) return
    if (!isSafeArrowPagingTarget(ev.target, ev.key)) return
    if (stepViewerFile(ev.key === 'ArrowLeft' ? -1 : 1)) ev.preventDefault()
  }
  const handleViewerEscape = (ev: KeyboardEvent) => {
    if (!canReturnToList) return
    ev.preventDefault()
    backToViewerList()
  }
  const handleViewerOpenAutoFocus = (ev: Event) => {
    const body = viewerBodyRef.current
    const dialog = body?.closest<HTMLElement>('[role="dialog"]')
    if (!body || !dialog) return
    ev.preventDefault()
    const saved = fileHandoffRef.current
    fileHandoffRef.current = null
    if (saved !== null) {
      body.scrollTop = saved.top
      body.scrollLeft = saved.left
      const button = dialog.querySelector<HTMLButtonElement>('[data-turn-open-file]')
      const target = button ?? body
      target.focus({ preventScroll: true })
    } else dialog.focus({ preventScroll: true })
  }
  // The host file preview owns focus while the Diff is suspended.
  const handleViewerCloseAutoFocus = (ev: Event) => {
    if (handoffFocusRef.current || suspendedRef.current) {
      ev.preventDefault()
      handoffFocusRef.current = false
      return
    }
    // 焦点已在上层弹窗（如宿主文件弹窗叠在本预览之上）时不抢回，避免两层焦点陷阱互相干扰。
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const inOtherDialog = active instanceof HTMLElement && active !== document.body
      && active.closest('.turn-touched-viewer-modal, .turn-touched-sheet') === null
      && active.closest('[role="dialog"], [role="alertdialog"]') !== null
    const target = viewerReturnRef.current
    if (inOtherDialog || !target?.isConnected) return
    ev.preventDefault()
    target.focus({ preventScroll: true })
  }

  const fileRows = viewer !== null && viewerFile === undefined ? (
    <ul className="turn-touched-viewer-list" aria-label={t('conv.turn.modifiedFilesAria')}>
      {rows.map(({ file, key, hasDiff }) => {
        const isOpening = !hasDiff && openingKey === workspaceFileRequestKey(file)
        const { fileName, dirPath } = splitFilePathParts(file.path)
        const folder = [file.reference?.hint, dirPath].filter(Boolean).join(' · ')
        return (
          <li key={key}>
            <button
              type="button"
              ref={listReturnKeyRef.current === key ? listReturnRowRef : undefined}
              className="turn-touched-viewer-row"
              aria-busy={isOpening || undefined}
              title={file.path}
              onClick={(ev) => {
                const intent = previewIntent(ev)
                if (hasDiff && intent.mode === undefined) showViewerFile(key)
                else handleOpenFile(file, intent)
              }}
            >
              <HelmxIcon
                name={isOpening ? 'loader' : hasDiff || file.kind === 'edit' ? 'file-diff' : 'file-text'}
                size={14}
                className={isOpening ? 'turn-touched-viewer-row-icon spin' : 'turn-touched-viewer-row-icon'}
                aria-hidden="true"
              />
              <span className="turn-touched-viewer-row-text">
                <span className="turn-touched-viewer-row-title-line">
                  <span className="turn-touched-viewer-row-name mono">{fileName}</span>
                  {file.outsideCwd ? <Badge tone="warn">{t('conv.workspaceFile.outsideCwdBadge')}</Badge> : null}
                </span>
                {folder ? (
                  <span className="turn-touched-viewer-row-dir mono" dir="rtl"><bdi dir="ltr">{folder}</bdi></span>
                ) : null}
              </span>
              <FileStats file={file} />
              <HelmxIcon name="chevron-right" size={14} className="turn-touched-viewer-row-chevron" aria-hidden="true" />
            </button>
          </li>
        )
      })}
    </ul>
  ) : null
  const pagerNode = position !== null && position.count > 1 ? (
    <PreviewSequence files index={position.index - 1} count={position.count} move={stepViewerFile} />
  ) : null
  const compact = viewer?.variant === 'sheet'
  const viewerActions = viewerFile || (changesTabId && turnEntryId) ? <>
    {changesTabId && <ViewerAction compact={compact} label={viewChangesLabel} icon="git-compare" onClick={() => {
      closeViewer(true)
      openChangesWorkbench(conversationId, viewerFile?.key)
    }} />}
    {viewerFile && <ViewerAction compact={compact} label={openFileLabel} icon="external-link" opening={viewerOpening}
      onClick={ev => handleOpenFile(viewerFile, previewIntent(ev))} />}
  </> : null
  const viewerTitle = viewerFile ? rows.find(row => row.file === viewerFile)!.compactLabel : modifiedFilesTitle
  const totalStats = agg.hasDiffStats && (agg.totalAddedLines > 0 || agg.totalRemovedLines > 0) ? (
    <span className="turn-touched-file-stats mono tabular-nums"><DiffCounts added={agg.totalAddedLines} removed={agg.totalRemovedLines} /></span>
  ) : undefined
  const backButton = showBackToList ? <IconButton size="sm" icon="arrow-left" label={backToListLabel} onClick={backToViewerList} /> : null
  const viewerEvents = {
    onEscapeKeyDown: handleViewerEscape,
    onCloseAutoFocus: handleViewerCloseAutoFocus,
    onOpenAutoFocus: handleViewerOpenAutoFocus,
  }
  const detailLabel = viewerFile ? t('conv.turn.diffPreviewAria', { path: viewerFile.path }) : t('conv.turn.modifiedFilesAria')
  const detailBody = (
    <div ref={viewerBodyRef} className="turn-touched-viewer-body" role="region" tabIndex={0} aria-label={detailLabel}>
      {viewerFile ? (
        <div className="turn-touched-viewer-detail">
          <div className="turn-touched-viewer-detail-meta">
            <span className="turn-touched-viewer-detail-path mono">{viewerFile.path}</span>
            <FileBadges file={viewerFile} />
          </div>
          <div className="turn-touched-viewer-diff-body">
            <TurnFileDiffContent key={`${conversationId}:${viewerFileKey}`} file={viewerFile} conversationId={conversationId}
              diffs={viewer?.diffs} onLoaded={saveDiff} />
          </div>
        </div>
      ) : fileRows}
    </div>
  )

  return (
    <div ref={wrapRef} className="turn-touched-files-wrap" data-single={isSingle ? 'true' : undefined} onKeyDown={handleKeyDown}>
      <div className="turn-touched-files-head">
        <span className="turn-touched-files-title">
          <HelmxIcon name="file-diff" size={11} aria-hidden="true" />
          <span className="turn-touched-title-full">{modifiedFilesTitle}</span>
          <span className="turn-touched-title-compact">{t('conv.turn.modifiedFilesTitleCompact', { count: agg.fileCount })}</span>
        </span>
        {totalStats}
        {changesTabId && turnEntryId ? (
          <Button
            variant="inline"
            size="xs"
            icon="git-compare"
            className="turn-touched-head-changes-btn"
            onClick={() => openChangesWorkbench(conversationId)}
          >
            {viewChangesLabel}
          </Button>
        ) : null}
        {!isSingle ? (
          <button
            type="button"
            className="turn-touched-head-all-btn"
            aria-label={t('conv.turn.allModifiedFilesAria', { count: agg.fileCount })}
            aria-haspopup="dialog"
            aria-expanded={viewer !== null && viewerFileKey === null}
            onClick={(ev) => openViewer(null, ev.currentTarget)}
          >
            <span>{t('common.all')}</span>
            <HelmxIcon name="chevron-right" size={12} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div
        ref={listRef}
        className="turn-touched-files helmx-scroll-fade-x"
        data-overflow-left={!isSingle && overflow.left ? 'true' : undefined}
        data-overflow-right={!isSingle && overflow.right ? 'true' : undefined}
        aria-label={t('conv.turn.modifiedFilesAria')}
      >
        {rows.map(({ file, key, hasDiff, compactLabel }, idx) => {
          const isOpen = viewerFileKey === key
          const isOpening = !hasDiff && openingKey === workspaceFileRequestKey(file)
          const titlePath = file.outsideCwd ? `${file.path} (${t('conv.workspaceFile.outsideCwdBadge')})` : file.path
          const title = hasDiff
            ? (file.edits!.length > 1 ? t('conv.turn.clickToInspectDiffMulti', { count: file.edits!.length, path: titlePath }) : t('conv.turn.clickToInspectDiff', { path: titlePath }))
            : t('conv.attachment.clickToPreviewWorkspaceFile', { path: titlePath })
          const isOverflowChip = !expanded && idx >= MAX_VISIBLE_TOUCHED_FILES
          return (
            <button
              key={key}
              type="button"
              className={isOpen ? 'turn-touched-file-chip is-active' : 'turn-touched-file-chip'}
              data-overflow-chip={isOverflowChip ? 'true' : undefined}
              aria-busy={isOpening || undefined}
              aria-haspopup={hasDiff || file.reference ? 'dialog' : undefined}
              aria-expanded={hasDiff ? isOpen : undefined}
              title={title}
              onClick={(ev) => handleChipClick(file, key, ev)}
            >
              <HelmxIcon name={isOpening ? 'loader' : hasDiff || file.kind === 'edit' ? 'file-diff' : 'file-text'} size={11} className={isOpening ? 'spin' : undefined} aria-hidden="true" />
              <span className="turn-touched-file-path mono">
                {compactLabel !== file.displayPath ? (
                  <>
                    <span className="turn-touched-path-full">{file.displayPath}</span>
                    <span className="turn-touched-path-compact">{compactLabel}</span>
                  </>
                ) : file.displayPath}
              </span>
              <FileStats file={file} />
              {isSingle ? <HelmxIcon name="chevron-right" size={12} className="turn-touched-single-chevron" aria-hidden="true" /> : null}
            </button>
          )
        })}
        {files.length > MAX_VISIBLE_TOUCHED_FILES ? (
          <Button variant="inline" size="xs" className="turn-touched-more-btn" onClick={() => setExpanded(!expanded)}>
            {expanded ? t('common.collapse') : t('conv.turn.moreModifiedFiles', { count: hiddenCount })}
          </Button>
        ) : null}
      </div>

      {preview && <ReferencePreviewDialog {...preview} scope={conversation} conversationId={conversationId} onClose={navigating => {
        setPreview(undefined)
        if (navigating) closeViewer(true)
      }} />}
      {!suspended && viewer ? (
        <ModalDialog
          open
          onClose={() => closeViewer(false)}
          {...viewerEvents}
          mobilePreview suspended={minimized} onSuspendedChange={setMinimized}
          allowFullscreen fullscreen={fullscreen} onFullscreenChange={setFullscreen}
          size="lg"
          flushBody
          icon="file-diff"
          sheet={compact}
          className={compact ? 'turn-touched-sheet' : 'turn-touched-viewer-modal'}
          aria-label={viewerFile ? t('conv.turn.diffPreviewAria', { path: viewerFile.path }) : modifiedFilesTitle}
          title={viewerFile ? <span className="turn-touched-viewer-title mono" title={viewerFile.path}>{viewerTitle}</span> : viewerTitle}
          titleExtra={viewerFile ? !compact && <FileBadges file={viewerFile} /> : totalStats}
          toolbar={viewerActions ? (
            <PaneToolbar
              surface="transparent"
              border="none"
              label={detailLabel}
              start={backButton || pagerNode ? <>{backButton}{pagerNode}</> : undefined}
              actions={viewerActions}
            />
          ) : undefined}
        >
          {detailBody}
        </ModalDialog>
      ) : null}
    </div>
  )
}
