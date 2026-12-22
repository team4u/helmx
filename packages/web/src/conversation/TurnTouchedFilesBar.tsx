/** 回合变更文件条：紧凑 chip 列表与 Diff 预览（桌面居中 ModalDialog / 窄栏 MobileSheet，共用列表与详情视图）。 */
import { useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, Dialog, DialogTitle, HelmxIcon, IconButton, ModalDialog, MobileSheet,
  isImeComposingEvent, PaneToolbar, useHorizontalOverflow, type ModalWindowRestoreMode,
  useIsomorphicLayoutEffect,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useActiveModal, useGroupedUi, usePlugins, useStoreActions } from '../lib/store-context.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { AppliedDiffView } from './ToolExpandedBody.js'
import { useWorkspaceFileOpener, workspaceFileRequestKey } from './preview-blob-hooks.js'
import { summarizeTurnTouchedFiles } from './tool-execution-model.js'
import { previewIntent, type PreviewOpenIntent } from '../lib/preview-model.js'
import { isCompactTimelineContainer } from './compact-timeline.js'
import { computeCompactFileLabels, splitFilePathParts, type TurnTouchedFile } from './turn-touched-files.js'
import {
  diffFilePosition, isSafeArrowPagingTarget, resolveAdjacentDiffFileKey, touchedFileKey,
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

function TurnFileDiffContent({ file }: { file: TurnTouchedFile }) {
  const { t } = useWebLocale()
  if (!file.edits?.length) return null
  if (file.edits.length === 1) return <AppliedDiffView diff={file.edits[0]!.diff} />
  return (
    <>
      {file.edits.map((entry, idx) => (
        <div key={idx} className="turn-touched-diff-step">
          <div className="turn-touched-diff-step-head mono tabular-nums">
            <span>{t('conv.turn.editStepHeading', { index: idx + 1 })}</span>
            <DiffCounts added={entry.diff.addedLines} removed={entry.diff.removedLines} />
          </div>
          <AppliedDiffView diff={entry.diff} />
        </div>
      ))}
    </>
  )
}

/** 弹窗内的「查看变更 / 打开完整文件」动作：窄栏 MobileSheet 用图标钮，桌面 ModalDialog 带文字标签。 */
function ViewerActions({ compact, opening, viewChangesLabel, openFileLabel, onViewChanges, onOpenFile }: {
  compact: boolean
  opening: boolean
  viewChangesLabel: string
  openFileLabel: string
  onViewChanges: (() => void) | null
  onOpenFile: ((ev: ReactMouseEvent<HTMLButtonElement>) => void) | null
}) {
  const fileIcon = opening ? <HelmxIcon name="loader" size={13} className="spin" /> : 'external-link'
  if (compact) {
    return (
      <>
        {onViewChanges !== null ? <IconButton variant="ghost" size="sm" icon="git-compare" label={viewChangesLabel} onClick={onViewChanges} /> : null}
        {onOpenFile !== null ? <IconButton variant="secondary" size="sm" icon={fileIcon} data-turn-open-file="" aria-busy={opening || undefined} label={openFileLabel} onClick={onOpenFile} /> : null}
      </>
    )
  }
  return (
    <>
      {onViewChanges !== null ? (
        <Button variant="ghost" size="sm" icon="git-compare" aria-label={viewChangesLabel} title={viewChangesLabel} onClick={onViewChanges}>
          <span className="pane-action-label">{viewChangesLabel}</span>
        </Button>
      ) : null}
      {onOpenFile !== null ? (
        <Button variant="secondary" size="sm" icon={fileIcon} data-turn-open-file="" aria-busy={opening || undefined} aria-label={openFileLabel} title={openFileLabel} onClick={onOpenFile}>
          <span className="pane-action-label">{openFileLabel}</span>
        </Button>
      ) : null}
    </>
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
  const { openArtifactPreview, openRightWorkbench } = useStoreActions()
  const { openFile, openingKey } = useWorkspaceFileOpener()
  const [expanded, setExpanded] = useState(false)
  const [viewer, setViewer] = useState<TouchedViewerState | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const viewerBodyRef = useRef<HTMLDivElement>(null)
  const viewerReturnRef = useRef<HTMLElement | null>(null)
  const listReturnKeyRef = useRef<string | null>(null)
  const listReturnRowRef = useRef<HTMLButtonElement>(null)
  const modeRef = useRef<ModalWindowRestoreMode>('modal')
  const [resumeMode, setResumeMode] = useState<ModalWindowRestoreMode>('modal')
  const fileHandoffRef = useRef<{ top: number; left: number } | null>(null)
  const suspendedRef = useRef(false)
  const handoffFocusRef = useRef(false)
  const overflow = useHorizontalOverflow(listRef, { enabled: files.length > 1, layoutKey: files.length })

  const compactLabels = useMemo(() => computeCompactFileLabels(files.map((f) => f.path)), [files])
  const labelByKey = useMemo(() => {
    const map = new Map<string, string>()
    files.forEach((file, idx) => map.set(touchedFileKey(file), compactLabels[idx] ?? file.displayPath))
    return map
  }, [files, compactLabels])

  const isSingle = files.length === 1
  const viewerFileKey = viewer?.fileKey ?? null
  const viewerFile = viewerFileKey !== null ? files.find((f) => touchedFileKey(f) === viewerFileKey && f.edits?.length) : undefined
  const canReturnToList = viewer !== null && viewerFile !== undefined && !isSingle && viewer.fromList
  // Unmount the local focus scope while the host displays the full file. Keep the selected Diff and reading position for the return.
  const suspended = viewer !== null && (activeModal?.kind === 'workspace-file' || activeModal?.kind === 'artifact-preview')
  suspendedRef.current = suspended
  useIsomorphicLayoutEffect(() => {
    if (suspended) setResumeMode(modeRef.current)
  }, [suspended])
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
    setViewer({ ...viewer, fileKey: null, fromList: true })
  }

  if (files.length === 0) return null

  const changesTabId = findWorkspaceChangesWorkbenchTab({ groupedUi, plugins, targetConversationId: conversationId, conversation })
  const hiddenCount = expanded ? 0 : Math.max(0, files.length - MAX_VISIBLE_TOUCHED_FILES)
  const agg = summarizeTurnTouchedFiles(files)
  const position = viewerFile !== undefined && viewerFileKey !== null ? diffFilePosition(files, viewerFileKey) : null
  // 多文件详情（无论由列表钻入还是 chip 直达）都提供「返回文件列表」；Esc / 返回手势只对由列表钻入的详情先退回列表。
  const showBackToList = viewerFile !== undefined && !isSingle
  const viewerOpening = Boolean(viewerFile && openingKey === workspaceFileRequestKey({ conversationId: viewerFile.conversationId, path: viewerFile.path }))
  const viewChangesLabel = t('conv.turn.viewInChanges')
  const openFileLabel = t('conv.turn.openFullFile')
  const backToListLabel = t('conv.turn.backToModifiedFiles')
  const prevFileLabel = t('conv.turn.prevFile')
  const nextFileLabel = t('conv.turn.nextFile')
  const modifiedFilesTitle = t('conv.turn.modifiedFilesTitle', { count: agg.fileCount })

  const openTouched = (file: TurnTouchedFile, intent: PreviewOpenIntent) => {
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
    modeRef.current = 'modal'
    setResumeMode('modal')
    setViewer({ fileKey, fromList: fileKey === null, variant: isMobile || isCompactTimelineContainer(wrapRef.current) ? 'sheet' : 'modal' })
  }
  const stepViewerFile = (direction: -1 | 1) => {
    if (viewer === null || viewerFileKey === null) return false
    const next = resolveAdjacentDiffFileKey(files, viewerFileKey, direction)
    if (next === null) return false
    fileHandoffRef.current = null
    setViewer({ ...viewer, fileKey: next })
    return true
  }
  const showViewerFile = (fileKey: string) => {
    if (viewer === null) return
    viewerBodyRef.current?.focus({ preventScroll: true })
    fileHandoffRef.current = null
    setViewer({ ...viewer, fileKey, fromList: true })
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
      {files.map((file) => {
        const key = touchedFileKey(file)
        const hasDiff = Boolean(file.edits?.length)
        const isOpening = !hasDiff && openingKey === workspaceFileRequestKey({ conversationId: file.conversationId, path: file.path })
        const { fileName, dirPath } = splitFilePathParts(file.path)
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
                {dirPath ? (
                  <span className="turn-touched-viewer-row-dir mono" dir="rtl"><bdi dir="ltr">{dirPath}</bdi></span>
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
    <>
      <IconButton variant="ghost" size="sm" icon="chevron-left" label={prevFileLabel} aria-disabled={position.index <= 1} onClick={() => stepViewerFile(-1)} />
      <span className="turn-touched-viewer-pos mono tabular-nums" aria-live="polite" title={t('conv.turn.filePosition', { index: position.index, count: position.count })}>{position.index}/{position.count}</span>
      <IconButton variant="ghost" size="sm" icon="chevron-right" label={nextFileLabel} aria-disabled={position.index >= position.count} onClick={() => stepViewerFile(1)} />
    </>
  ) : null
  const viewerActions = (compact: boolean) => viewerFile ? (
    <ViewerActions
      compact={compact}
      opening={viewerOpening}
      viewChangesLabel={viewChangesLabel}
      openFileLabel={openFileLabel}
      onViewChanges={changesTabId ? () => { const f = viewerFile; closeViewer(true); openChangesWorkbench(f.conversationId, f.path) } : null}
      onOpenFile={(ev) => handleOpenFile(viewerFile, previewIntent(ev))}
    />
  ) : changesTabId && turnEntryId ? (
    <ViewerActions
      compact={compact}
      opening={false}
      viewChangesLabel={viewChangesLabel}
      openFileLabel={openFileLabel}
      onViewChanges={() => { closeViewer(true); openChangesWorkbench(conversationId) }}
      onOpenFile={null}
    />
  ) : null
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
            <TurnFileDiffContent file={viewerFile} />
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
        {agg.hasDiffStats && (agg.totalAddedLines > 0 || agg.totalRemovedLines > 0) ? (
          <span className="turn-touched-file-stats mono tabular-nums"><DiffCounts added={agg.totalAddedLines} removed={agg.totalRemovedLines} /></span>
        ) : null}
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
        {files.map((file, idx) => {
          const key = touchedFileKey(file)
          const hasDiff = Boolean(file.edits?.length)
          const isOpen = viewerFileKey === key
          const isOpening = !hasDiff && openingKey === workspaceFileRequestKey({ conversationId: file.conversationId, path: file.path })
          const titlePath = file.outsideCwd ? `${file.path} (${t('conv.workspaceFile.outsideCwdBadge')})` : file.path
          const title = hasDiff
            ? (file.edits!.length > 1 ? t('conv.turn.clickToInspectDiffMulti', { count: file.edits!.length, path: titlePath }) : t('conv.turn.clickToInspectDiff', { path: titlePath }))
            : t('conv.attachment.clickToPreviewWorkspaceFile', { path: titlePath })
          const compactLabel = labelByKey.get(key) ?? file.displayPath
          const isOverflowChip = !expanded && idx >= MAX_VISIBLE_TOUCHED_FILES
          return (
            <button
              key={key}
              type="button"
              className={isOpen ? 'turn-touched-file-chip is-active' : 'turn-touched-file-chip'}
              data-overflow-chip={isOverflowChip ? 'true' : undefined}
              aria-busy={isOpening || undefined}
              aria-haspopup={hasDiff ? 'dialog' : undefined}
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
        {hiddenCount > 0 ? (
          <Button variant="inline" size="xs" className="turn-touched-more-btn" onClick={() => setExpanded(true)}>
            {t('conv.turn.moreModifiedFiles', { count: hiddenCount })}
          </Button>
        ) : expanded && files.length > MAX_VISIBLE_TOUCHED_FILES ? (
          <Button variant="inline" size="xs" className="turn-touched-more-btn" onClick={() => setExpanded(false)}>
            {t('common.collapse')}
          </Button>
        ) : null}
      </div>

      {!suspended && viewer?.variant === 'modal' ? (
        <ModalDialog
          open
          onClose={() => closeViewer(false)}
          onEscapeKeyDown={handleViewerEscape}
          onCloseAutoFocus={handleViewerCloseAutoFocus}
          onOpenAutoFocus={handleViewerOpenAutoFocus}
          defaultWindowMode={resumeMode}
          onWindowModeChange={(mode) => { if (mode === 'modal' || mode === 'fullscreen') modeRef.current = mode }}
          size="lg"
          dockable allowDock={false} allowMinimize={false}
          flushBody
          icon="file-diff"
          className="turn-touched-viewer-modal"
          aria-label={viewerFile ? t('conv.turn.diffPreviewAria', { path: viewerFile.path }) : modifiedFilesTitle}
          title={viewerFile ? (
            <span className="turn-touched-viewer-title mono" title={viewerFile.path}>
              {labelByKey.get(touchedFileKey(viewerFile)) ?? splitFilePathParts(viewerFile.path).fileName}
            </span>
          ) : modifiedFilesTitle}
          titleExtra={viewerFile ? (
            <FileBadges file={viewerFile} />
          ) : agg.hasDiffStats && (agg.totalAddedLines > 0 || agg.totalRemovedLines > 0) ? (
            <span className="turn-touched-file-stats mono tabular-nums"><DiffCounts added={agg.totalAddedLines} removed={agg.totalRemovedLines} /></span>
          ) : undefined}
          toolbar={viewerFile || (changesTabId && turnEntryId) ? (
            <PaneToolbar
              surface="transparent"
              border="none"
              label={detailLabel}
              start={showBackToList || pagerNode !== null ? (
                <>
                  {showBackToList ? <IconButton size="sm" icon="arrow-left" label={backToListLabel} onClick={backToViewerList} /> : null}
                  {pagerNode}
                </>
              ) : undefined}
              actions={viewerActions(false)}
            />
          ) : undefined}
        >
          {detailBody}
        </ModalDialog>
      ) : null}

      {!suspended && viewer?.variant === 'sheet' ? (
        <Dialog open onOpenChange={(next) => { if (!next) closeViewer(false) }}>
          <MobileSheet
            className="turn-touched-sheet"
            onEscapeKeyDown={handleViewerEscape}
            onCloseAutoFocus={handleViewerCloseAutoFocus}
            onOpenAutoFocus={handleViewerOpenAutoFocus}
            heading={viewerFile ? (
              <>
                {showBackToList ? (
                  <IconButton variant="ghost" size="sm" icon="arrow-left" label={backToListLabel} onClick={backToViewerList} />
                ) : null}
                <DialogTitle className="helmx-modal-title turn-touched-viewer-title mono" title={viewerFile.path}>
                  {labelByKey.get(touchedFileKey(viewerFile)) ?? splitFilePathParts(viewerFile.path).fileName}
                </DialogTitle>
              </>
            ) : (
              <>
                <DialogTitle className="helmx-modal-title turn-touched-viewer-title">
                  {modifiedFilesTitle}
                </DialogTitle>
                {agg.hasDiffStats && (agg.totalAddedLines > 0 || agg.totalRemovedLines > 0) ? (
                  <span className="turn-touched-file-stats mono tabular-nums">
                    <DiffCounts added={agg.totalAddedLines} removed={agg.totalRemovedLines} />
                  </span>
                ) : null}
              </>
            )}
            headerActions={(
              <>
                {pagerNode}
                {viewerActions(true)}
              </>
            )}
          >
            {detailBody}
          </MobileSheet>
        </Dialog>
      ) : null}
    </div>
  )
}
