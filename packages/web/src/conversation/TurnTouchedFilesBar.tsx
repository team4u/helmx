import { useMemo, useRef, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, Dialog, DialogTitle, HelmxIcon, IconButton, MobileSheet, PaneToolbar,
  dispatchCloseWatcherEscape, findTopOpenPopper, useCloseWatcher, useHorizontalOverflow,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useGroupedUi, usePlugins, useStoreActions } from '../lib/store-context.js'
import { AppliedDiffView } from './ToolExpandedBody.js'
import { useWorkspaceFileOpener, workspaceFileRequestKey } from './preview-modal/workspace-file-opener.js'
import { summarizeTurnTouchedFiles } from './tool-execution-model.js'
import { isCompactTimelineContainer } from './compact-timeline.js'
import { computeCompactFileLabels, splitFilePathParts, type TurnTouchedFile } from './turn-touched-files.js'
import { findWorkspaceChangesWorkbenchTab } from './workbench-model.js'

const MAX_VISIBLE_TOUCHED_FILES = 6

function touchedFileKey(file: TurnTouchedFile): string {
  return `${file.conversationId}:${file.path}`
}

function DiffCounts({ added, removed }: { added?: number; removed?: number }) {
  return (
    <>
      {added !== undefined && added > 0 ? <span className="trace-row-stats-add">+{added}</span> : null}
      {removed !== undefined && removed > 0 ? <span className="trace-row-stats-remove">−{removed}</span> : null}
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
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const conversationId = conversation.id
  const { openArtifactPreview, openRightWorkbench } = useStoreActions()
  const { openFile, openingKey } = useWorkspaceFileOpener()
  const [expanded, setExpanded] = useState(false)
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [sheetFileKey, setSheetFileKey] = useState<string | null>(null)
  const [sheetFromList, setSheetFromList] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const sheetReturnRef = useRef<HTMLElement | null>(null)
  const handoffFocusRef = useRef(false)
  const overflow = useHorizontalOverflow(listRef, { enabled: files.length > 1, layoutKey: files.length })

  const compactLabels = useMemo(() => computeCompactFileLabels(files.map((f) => f.path)), [files])
  const labelByKey = useMemo(() => {
    const map = new Map<string, string>()
    files.forEach((file, idx) => map.set(touchedFileKey(file), compactLabels[idx] ?? file.displayPath))
    return map
  }, [files, compactLabels])

  const isSingle = files.length === 1
  const sheetFile = sheetFileKey ? files.find((f) => touchedFileKey(f) === sheetFileKey && f.edits?.length) : undefined
  const canReturnToList = sheetOpen && Boolean(sheetFile) && !isSingle && sheetFromList
  useCloseWatcher(canReturnToList, () => {
    const topPopper = typeof document !== 'undefined' ? findTopOpenPopper(document) : null
    if (topPopper !== null) {
      dispatchCloseWatcherEscape(topPopper)
      return
    }
    setSheetFileKey(null)
  })

  if (files.length === 0) return null

  const changesTabId = findWorkspaceChangesWorkbenchTab({ groupedUi, plugins, targetConversationId: conversationId, conversation })
  const hiddenCount = expanded ? 0 : Math.max(0, files.length - MAX_VISIBLE_TOUCHED_FILES)
  const agg = summarizeTurnTouchedFiles(files)
  const activeFile = activeKey ? files.find((f) => touchedFileKey(f) === activeKey && f.edits?.length) : undefined
  const activeOpening = Boolean(activeFile && openingKey === workspaceFileRequestKey({ conversationId: activeFile.conversationId, path: activeFile.path }))
  const sheetOpening = Boolean(sheetFile && openingKey === workspaceFileRequestKey({ conversationId: sheetFile.conversationId, path: sheetFile.path }))
  const viewChangesLabel = t('conv.turn.viewInChanges')
  const openFileLabel = t('conv.turn.openFullFile')

  const openTouched = (file: TurnTouchedFile) => {
    if (file.artifactId) openArtifactPreview({ artifactId: file.artifactId, conversationId: file.conversationId })
    else void openFile({ conversationId: file.conversationId, path: file.path, ...(file.startLine !== undefined ? { startLine: file.startLine } : {}) })
  }

  const closeSheet = (handingOffFocus = false) => {
    handoffFocusRef.current = handingOffFocus
    setSheetOpen(false)
    setSheetFileKey(null)
    setSheetFromList(false)
  }

  const openSheet = (fileKey: string | null, trigger: HTMLElement | null) => {
    sheetReturnRef.current = trigger
    handoffFocusRef.current = false
    setSheetFromList(fileKey === null)
    setSheetFileKey(fileKey)
    setSheetOpen(true)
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

  const handleChipClick = (file: TurnTouchedFile, key: string, trigger: HTMLButtonElement) => {
    const hasInlineDiff = Boolean(file.edits?.length)
    if (!hasInlineDiff) {
      openTouched(file)
      return
    }
    if (isCompactTimelineContainer(wrapRef.current)) {
      setActiveKey(null)
      openSheet(key, trigger)
      return
    }
    setActiveKey((prev) => (prev === key ? null : key))
  }

  return (
    <div
      ref={wrapRef}
      className="turn-touched-files-wrap"
      data-single={isSingle ? 'true' : undefined}
      onKeyDown={(ev) => {
        if (ev.key === 'Escape' && activeFile) {
          ev.stopPropagation()
          setActiveKey(null)
        }
      }}
    >
      <div className="turn-touched-files-head">
        <span className="turn-touched-files-title">
          <HelmxIcon name="file-diff" size={11} aria-hidden="true" />
          <span className="turn-touched-title-full">{t('conv.turn.modifiedFilesTitle', { count: agg.fileCount })}</span>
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
            onClick={(ev) => openSheet(null, ev.currentTarget)}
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
          const hasInlineDiff = Boolean(file.edits?.length)
          const isActive = activeFile !== undefined && key === activeKey
          const isOpening = !hasInlineDiff && openingKey === workspaceFileRequestKey({ conversationId: file.conversationId, path: file.path })
          const hasDiffStats = file.addedLines !== undefined || file.removedLines !== undefined
          const titlePath = file.outsideCwd ? `${file.path} (${t('conv.workspaceFile.outsideCwdBadge')})` : file.path
          const title = hasInlineDiff
            ? (file.edits!.length > 1 ? t('conv.turn.clickToInspectDiffMulti', { count: file.edits!.length, path: titlePath }) : t('conv.turn.clickToInspectDiff', { path: titlePath }))
            : t('conv.attachment.clickToPreviewWorkspaceFile', { path: titlePath })
          const compactLabel = labelByKey.get(key) ?? file.displayPath
          const isOverflowChip = !expanded && idx >= MAX_VISIBLE_TOUCHED_FILES
          return (
            <button
              key={key}
              type="button"
              className={isActive ? 'turn-touched-file-chip is-active' : 'turn-touched-file-chip'}
              data-overflow-chip={isOverflowChip ? 'true' : undefined}
              aria-busy={isOpening || undefined}
              aria-expanded={hasInlineDiff ? isActive : undefined}
              title={title}
              onClick={(ev) => handleChipClick(file, key, ev.currentTarget)}
            >
              <HelmxIcon name={isOpening ? 'loader' : hasInlineDiff || file.kind === 'edit' ? 'file-diff' : 'file-text'} size={11} className={isOpening ? 'spin' : undefined} aria-hidden="true" />
              <span className="turn-touched-file-path mono">
                {compactLabel !== file.displayPath ? (
                  <>
                    <span className="turn-touched-path-full">{file.displayPath}</span>
                    <span className="turn-touched-path-compact">{compactLabel}</span>
                  </>
                ) : file.displayPath}
              </span>
              {hasDiffStats ? (
                <span className="turn-touched-file-stats mono tabular-nums"><DiffCounts added={file.addedLines} removed={file.removedLines} /></span>
              ) : file.kind === 'write' && file.lineCount !== undefined ? (
                <span className="turn-touched-file-stats mono tabular-nums">{t('common.linesCount', { count: file.lineCount })}</span>
              ) : null}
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

      {activeFile?.edits ? (
        <div className="turn-touched-diff-panel" role="region" aria-label={t('conv.turn.diffPreviewAria', { path: activeFile.path })}>
          <PaneToolbar
            density="compact"
            label={t('conv.turn.diffPreviewAria', { path: activeFile.path })}
            meta={(
              <>
                <span className="helmx-pane-toolbar-title turn-touched-diff-path mono" dir="rtl" title={activeFile.path}><bdi dir="ltr">{activeFile.path}</bdi></span>
                {activeFile.outsideCwd ? <Badge tone="warn">{t('conv.workspaceFile.outsideCwdBadge')}</Badge> : null}
                {activeFile.edits.length > 1 ? <Badge tone="neutral">{t('conv.turn.editStepsCount', { count: activeFile.edits.length })}</Badge> : null}
              </>
            )}
            actions={(
              <>
                {changesTabId ? (
                  <Button
                    variant="ghost" size="sm" icon="git-compare" aria-label={viewChangesLabel} title={viewChangesLabel}
                    onClick={() => openChangesWorkbench(activeFile.conversationId, activeFile.path)}
                  >
                    <span className="pane-action-label">{viewChangesLabel}</span>
                  </Button>
                ) : null}
                <Button variant="secondary" size="sm" icon="external-link" pending={activeOpening} aria-label={openFileLabel} title={openFileLabel} onClick={() => openTouched(activeFile)}>
                  <span className="pane-action-label">{openFileLabel}</span>
                </Button>
                <IconButton variant="ghost" size="sm" icon="x" label={t('common.close')} onClick={() => setActiveKey(null)} />
              </>
            )}
          />
          <div className="turn-touched-diff-body">
            <TurnFileDiffContent file={activeFile} />
          </div>
        </div>
      ) : null}

      <Dialog
        open={sheetOpen}
        onOpenChange={(next) => {
          if (!next) closeSheet(false)
        }}
      >
        <MobileSheet
          className="turn-touched-sheet"
          onEscapeKeyDown={(event) => {
            if (sheetFile && !isSingle && sheetFromList) {
              event.preventDefault()
              setSheetFileKey(null)
            }
          }}
          onCloseAutoFocus={(event) => {
            if (handoffFocusRef.current) {
              event.preventDefault()
              handoffFocusRef.current = false
              return
            }
            const target = sheetReturnRef.current
            if (target?.isConnected) {
              event.preventDefault()
              target.focus({ preventScroll: true })
            }
          }}
          heading={sheetFile ? (
            <>
              {!isSingle ? (
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon="chevron-left"
                  label={t('conv.turn.backToModifiedFiles')}
                  onClick={() => {
                    setSheetFromList(true)
                    setSheetFileKey(null)
                  }}
                />
              ) : null}
              <DialogTitle className="helmx-modal-title turn-touched-sheet-detail-title mono" title={sheetFile.path}>
                {labelByKey.get(touchedFileKey(sheetFile)) ?? splitFilePathParts(sheetFile.path).fileName}
              </DialogTitle>
            </>
          ) : (
            <>
              <DialogTitle className="helmx-modal-title turn-touched-sheet-title">
                {t('conv.turn.modifiedFilesTitle', { count: agg.fileCount })}
              </DialogTitle>
              {agg.hasDiffStats && (agg.totalAddedLines > 0 || agg.totalRemovedLines > 0) ? (
                <span className="turn-touched-file-stats mono tabular-nums">
                  <DiffCounts added={agg.totalAddedLines} removed={agg.totalRemovedLines} />
                </span>
              ) : null}
            </>
          )}
          headerActions={sheetFile ? (
            <>
              {changesTabId ? (
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon="git-compare"
                  label={viewChangesLabel}
                  onClick={() => {
                    const targetConvId = sheetFile.conversationId
                    const targetPath = sheetFile.path
                    closeSheet(true)
                    openChangesWorkbench(targetConvId, targetPath)
                  }}
                />
              ) : null}
              <IconButton
                variant="secondary"
                size="sm"
                icon="external-link"
                pending={sheetOpening}
                label={openFileLabel}
                onClick={() => {
                  const file = sheetFile
                  closeSheet(true)
                  openTouched(file)
                }}
              />
            </>
          ) : changesTabId && turnEntryId ? (
            <Button
              variant="secondary"
              size="sm"
              icon="git-compare"
              aria-label={viewChangesLabel}
              title={viewChangesLabel}
              onClick={() => {
                closeSheet(true)
                openChangesWorkbench(conversationId)
              }}
            >
              <span className="pane-action-label">{viewChangesLabel}</span>
            </Button>
          ) : null}
        >
          {sheetFile ? (
            <div className="turn-touched-sheet-detail">
              <div className="turn-touched-sheet-detail-meta">
                <span className="turn-touched-sheet-detail-path mono">{sheetFile.path}</span>
                {sheetFile.outsideCwd ? <Badge tone="warn">{t('conv.workspaceFile.outsideCwdBadge')}</Badge> : null}
                {sheetFile.edits && sheetFile.edits.length > 1 ? (
                  <Badge tone="neutral">{t('conv.turn.editStepsCount', { count: sheetFile.edits.length })}</Badge>
                ) : null}
              </div>
              <div className="turn-touched-sheet-diff-body">
                <TurnFileDiffContent file={sheetFile} />
              </div>
            </div>
          ) : (
            <ul className="turn-touched-sheet-list" aria-label={t('conv.turn.modifiedFilesAria')}>
              {files.map((file) => {
                const key = touchedFileKey(file)
                const hasInlineDiff = Boolean(file.edits?.length)
                const isOpening = !hasInlineDiff && openingKey === workspaceFileRequestKey({ conversationId: file.conversationId, path: file.path })
                const hasDiffStats = file.addedLines !== undefined || file.removedLines !== undefined
                const { fileName, dirPath } = splitFilePathParts(file.path)
                return (
                  <li key={key}>
                    <button
                      type="button"
                      className="turn-touched-sheet-row"
                      aria-busy={isOpening || undefined}
                      title={file.path}
                      onClick={() => {
                        if (hasInlineDiff) setSheetFileKey(key)
                        else {
                          closeSheet(true)
                          openTouched(file)
                        }
                      }}
                    >
                      <HelmxIcon
                        name={isOpening ? 'loader' : hasInlineDiff || file.kind === 'edit' ? 'file-diff' : 'file-text'}
                        size={14}
                        className={isOpening ? 'turn-touched-sheet-row-icon spin' : 'turn-touched-sheet-row-icon'}
                        aria-hidden="true"
                      />
                      <span className="turn-touched-sheet-row-text">
                        <span className="turn-touched-sheet-row-title-line">
                          <span className="turn-touched-sheet-row-name mono">{fileName}</span>
                          {file.outsideCwd ? <Badge tone="warn">{t('conv.workspaceFile.outsideCwdBadge')}</Badge> : null}
                        </span>
                        {dirPath ? (
                          <span className="turn-touched-sheet-row-dir mono" dir="rtl"><bdi dir="ltr">{dirPath}</bdi></span>
                        ) : null}
                      </span>
                      {hasDiffStats ? (
                        <span className="turn-touched-file-stats mono tabular-nums"><DiffCounts added={file.addedLines} removed={file.removedLines} /></span>
                      ) : file.kind === 'write' && file.lineCount !== undefined ? (
                        <span className="turn-touched-file-stats mono tabular-nums">{t('common.linesCount', { count: file.lineCount })}</span>
                      ) : null}
                      <HelmxIcon name="chevron-right" size={14} className="turn-touched-sheet-row-chevron" aria-hidden="true" />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </MobileSheet>
      </Dialog>
    </div>
  )
}
