/**
 * Unified adaptive inspector stage shared by `ChangesInspectorScreen` and `ChangesWorkbenchPanel`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import {
  Badge, Button, Callout, EmptyState, IconButton, LoadingState, MasterDetail, PaneToolbar, Screen, ScreenToolbar,
  SearchBox, SegmentedControl, Select, Stack, copyToClipboard, isImeComposingEvent, resolveLocalizedText,
  useArrowItemNavigation, type LocalizedText, type SelectOption,
} from '@helmx/ui'
import type { ContextReference } from '@helmx/protocol/browser'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import { CHG_COPY, chgCommitsAheadBadge, chgSummaryText, chgUnmergedBadge, chgUnpushedBadge, chgUntrackedBadge } from './copy.ts'
import { DiffViewer, type DiffTextSelection } from './DiffViewer.tsx'
import { firstDiffStartLine, joinRepoFilePath, resolveCwdRelativeFilePath, splitFilePath, type ChangesTargetSelection } from './diff-model.ts'
import { ALL_COMMITTED_VALUE } from './inspector-helpers.ts'
import type { ChangesInspectorModel } from './useChangesInspectorModel.ts'

const HELMX_CONTEXT_REF_MIME = 'application/x-helmx-context-ref'
const WORKBENCH_COMPOSER_INSERT_EVENT = 'helmx:workbench-composer-insert'
const WORKBENCH_LOCATE_ENTRY_EVENT = 'helmx:workbench-locate-entry'

export interface ChangesInspectorStageProps {
  mode: 'screen' | 'workbench'
  selection: ChangesTargetSelection | undefined
  model: ChangesInspectorModel
  targetSelectLabel: string
  showTargetSelector: boolean
  targetKey: string
  targetOptions: SelectOption<string>[]
  onSelectTarget: (value: string) => void
  searchQuery: string
  onSearchQueryChange: (query: string) => void
  onChangeScope: (scope: string) => void
  onSelectCommit: (commit: string) => void
  onSelectTurn?: (turnEntryId: string) => void
  onSelectFile: (filePath: string) => void
  onStepFile: (filePath: string) => void
  onBackToFiles: () => void
  onInspectRecentCommits?: () => void
  masterWidth?: number
  stageRef?: RefObject<HTMLDivElement | null>
}

function buildWorkspaceContextRef(path: string, startLine?: number, endLine?: number): ContextReference {
  const cleanPath = path.trim()
  const multi = startLine !== undefined && endLine !== undefined && endLine !== startLine
  const rangeSuffix = startLine !== undefined ? (multi ? `#L${startLine}-L${endLine}` : `#L${startLine}`) : ''
  const lineText = startLine !== undefined ? (multi ? `L${startLine}-${endLine}` : `L${startLine}`) : undefined
  return { provider: 'core:workspace', id: `${cleanPath}${rangeSuffix}`, label: lineText ? `${cleanPath}:${lineText}` : cleanPath, target: `workspace:${cleanPath}${rangeSuffix}` }
}

function formatDiffSelectionPrompt(filePath: string, sel: DiffTextSelection, locale: 'en' | 'zh-CN'): string {
  const lineLabel = sel.startLine !== undefined ? (sel.endLine !== undefined && sel.endLine !== sel.startLine ? `:${sel.startLine}-${sel.endLine}` : `:${sel.startLine}`) : ''
  const fence = sel.text.includes('```') ? '````' : '```'
  const intro = locale === 'zh-CN' ? `请结合 \`${filePath}${lineLabel}\` 的以下变更片段回答：` : `Regarding this diff snippet from \`${filePath}${lineLabel}\`:`
  return `${intro}\n${fence}diff\n${sel.text}\n${fence}\n`
}

function ChangesSummaryBadges({ model, onLocateTurn }: { model: ChangesInspectorModel; onLocateTurn?: (turnEntryId: number) => void }): ReactNode {
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const { currentWorktree: wt, currentWorkspace: ws, isTurnScope, selectedTurnGroup } = model
  if (isTurnScope && selectedTurnGroup !== undefined) {
    return (
      <>
        <Badge tone="neutral" className="mono tabular-nums">{chgSummaryText(selectedTurnGroup.files.length, selectedTurnGroup.additions, selectedTurnGroup.deletions, locale)}</Badge>
        {onLocateTurn ? <Button variant="ghost" size="xs" icon="arrow-up-right" onClick={() => onLocateTurn(selectedTurnGroup.turnEntryId)}>{t(CHG_COPY.locateTurnInConv)}</Button> : null}
      </>
    )
  }
  if (!isTurnScope && wt?.exists) {
    return (
      <>
        <Badge tone="neutral" icon="git-branch" className="mono">{wt.currentBranch ?? wt.record.branch}</Badge>
        {wt.branchChanged === true ? <Badge tone="warn">{t(CHG_COPY.branchMismatch)}</Badge> : null}
        {wt.commitsAhead ? <Badge tone="accent">{chgCommitsAheadBadge(wt.commitsAhead, locale)}</Badge> : null}
        {wt.unmergedCommits ? <Badge tone="warn">{chgUnmergedBadge(wt.unmergedCommits, locale)}</Badge> : null}
        {wt.record.hold ? <Badge tone="neutral" icon="lock" title={wt.record.hold.label}>{t(CHG_COPY.heldBadge)}</Badge> : null}
        <Badge tone="neutral" className="mono tabular-nums">{chgSummaryText(wt.summary.totalFiles, wt.summary.additions, wt.summary.deletions, locale)}</Badge>
      </>
    )
  }
  if (!isTurnScope && ws?.isGitRepo) {
    return (
      <>
        <Badge tone="neutral" icon="git-branch" className="mono">{ws.currentBranch}</Badge>
        {ws.commitsAheadOfUpstream ? <Badge tone="accent">{chgUnpushedBadge(ws.commitsAheadOfUpstream, locale)}</Badge> : null}
        <Badge tone="neutral" className="mono tabular-nums">{chgSummaryText(ws.summary.totalFiles, ws.summary.additions, ws.summary.deletions, locale)}</Badge>
        {ws.summary.untrackedCount > 0 ? <Badge tone="neutral">{chgUntrackedBadge(ws.summary.untrackedCount, locale)}</Badge> : null}
      </>
    )
  }
  return null
}

function StageSelect({ wrapClass, label, placeholder, value, options, onChange }: {
  wrapClass: string; label: string; placeholder?: string; value: string; options: SelectOption<string>[]; onChange: (value: string) => void
}): ReactNode {
  return (
    <div className={wrapClass}>
      <Select size="sm" aria-label={label} placeholder={placeholder} value={value} options={options} popoverClassName="helmx-select-popover-wide" onChange={(ev) => onChange(ev.target.value)} />
    </div>
  )
}

export function ChangesInspectorStage({
  mode, selection: activeSelection, model, targetSelectLabel, showTargetSelector, targetKey, targetOptions,
  onSelectTarget, searchQuery, onSearchQueryChange, onChangeScope, onSelectCommit, onSelectTurn, onSelectFile,
  onStepFile, onBackToFiles, onInspectRecentCommits, masterWidth = mode === 'workbench' ? 260 : 300, stageRef,
}: ChangesInspectorStageProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const [openingFullFile, setOpeningFullFile] = useState(false)
  const openingFileRef = useRef(false)
  const internalRootRef = useRef<HTMLDivElement | null>(null)
  const effectiveStageRef = stageRef ?? internalRootRef

  const {
    activeScope, effectiveWorkspaceScope, isTurnScope, selectedTurnGroup, turnOptions, turnSelectValue, isTurnEmpty,
    selectedFileOutsideCwd, scopedConversationId, summaryLoading, isSummaryInitialLoading, summaryError, currentWorktree,
    currentWorkspace, isUnavailableWorktree, isNonGitWorkspace, hasReadySummary, isFilesTruncated, activeFiles,
    filteredFiles, activeCommits, showSearch, explicitFile, requestedFilePath, isExplicitFileMissing, selectedFileEntry,
    fileOpenConversationId, fileOpenRootPath, fileLoading, fileError, activeFileResult, activeDiffBase, activeBaseCommit,
    activeSelectedCommit, scopeSegmentItems, showCommitSelector, commitOptions, commitSelectValue, refresh, reloadSelectedFile,
  } = model

  const effectiveFileStatus = (activeFileResult && 'status' in activeFileResult ? activeFileResult.status : undefined) ?? selectedFileEntry?.status
  const canOpenFullFile =
    ctx.openWorkspaceFile !== undefined && selectedFileEntry !== undefined && fileOpenConversationId !== undefined &&
    (fileOpenRootPath !== undefined || selectedFileOutsideCwd) && effectiveFileStatus !== 'D' &&
    activeFileResult?.kind !== 'absent' && activeFileResult?.kind !== 'special_file'

  const handleOpenFullFile = (explicitStartLine?: number): void => {
    if (!canOpenFullFile || openingFileRef.current || ctx.openWorkspaceFile === undefined) return
    const fullPath = selectedFileOutsideCwd || fileOpenRootPath === undefined ? selectedFileEntry!.path : joinRepoFilePath(fileOpenRootPath, selectedFileEntry!.path)
    const startLine = explicitStartLine ?? firstDiffStartLine(activeFileResult)
    openingFileRef.current = true
    setOpeningFullFile(true)
    void Promise.resolve(ctx.openWorkspaceFile({ conversationId: fileOpenConversationId!, path: fullPath, ...(startLine !== undefined ? { startLine } : {}) }))
      .catch(() => {})
      .finally(() => { openingFileRef.current = false; setOpeningFullFile(false) })
  }

  const dispatchHostEvent = (eventName: string, detail: Record<string, unknown>): boolean => {
    const targetEl = effectiveStageRef.current ?? (typeof document !== 'undefined' ? document.body : null)
    return targetEl !== null && !targetEl.dispatchEvent(new CustomEvent(eventName, { bubbles: true, cancelable: true, detail }))
  }

  const dispatchHostInsert = (payload: { references?: ReadonlyArray<ContextReference>; insertText?: string }): void => {
    if (scopedConversationId === undefined) return
    if (!dispatchHostEvent(WORKBENCH_COMPOSER_INSERT_EVENT, { conversationId: scopedConversationId, ...payload, focus: true })) {
      const fallbackText = payload.insertText ?? payload.references?.map((r) => `@${r.id}`).join(' ') ?? ''
      if (fallbackText !== '') {
        void copyToClipboard(fallbackText).then((ok) => {
          ctx.notify(t(ok ? CHG_COPY.referenceCopied : CHG_COPY.referenceCopyFailed), ok ? 'success' : 'error')
        })
      }
      ctx.openScreen(`conversation:${scopedConversationId}`)
    }
  }

  const handleLocateTurn = (entryId: number): void => {
    if (scopedConversationId !== undefined && !dispatchHostEvent(WORKBENCH_LOCATE_ENTRY_EVENT, { conversationId: scopedConversationId, entryId })) {
      ctx.openScreen(`conversation:${scopedConversationId}`)
    }
  }

  const resolveFileWorkspaceRefPath = (file: { path: string; status: string }): string | undefined => {
    if (activeSelection?.kind !== 'workspace' || activeSelection.conversationId === undefined || file.status === 'D') return undefined
    if (isTurnScope) return selectedTurnGroup?.fileOutsideCwd.has(file.path) ? undefined : file.path
    return currentWorkspace?.isGitRepo ? resolveCwdRelativeFilePath({ repoRoot: currentWorkspace.repoRoot, cwd: currentWorkspace.cwd, repoRelativePath: file.path }) : undefined
  }

  const selectedWorkspaceRefPath = selectedFileEntry !== undefined && activeFileResult?.kind !== 'absent' ? resolveFileWorkspaceRefPath(selectedFileEntry) : undefined

  const handleReferenceSelectedFile = (): void => {
    if (selectedFileEntry === undefined || scopedConversationId === undefined) return
    if (selectedWorkspaceRefPath !== undefined) { dispatchHostInsert({ references: [buildWorkspaceContextRef(selectedWorkspaceRefPath)] }); return }
    const displayPath = fileOpenRootPath !== undefined && !selectedFileOutsideCwd ? joinRepoFilePath(fileOpenRootPath, selectedFileEntry.path) : selectedFileEntry.path
    dispatchHostInsert({ insertText: `\`${displayPath}\`` })
  }

  const handleAskDiffSelection = (sel: DiffTextSelection): void => {
    if (selectedFileEntry === undefined || scopedConversationId === undefined) return
    dispatchHostInsert({
      ...(selectedWorkspaceRefPath !== undefined ? { references: [buildWorkspaceContextRef(selectedWorkspaceRefPath, sel.startLine, sel.endLine)] } : {}),
      insertText: formatDiffSelectionPrompt(selectedWorkspaceRefPath ?? selectedFileEntry.path, sel, locale),
    })
  }

  const isSingleFile = activeFiles.length === 1
  const isNarrowDiff = !isSingleFile && explicitFile !== undefined
  const navFiles = useMemo(() => (selectedFileEntry && filteredFiles.some((f) => f.path === selectedFileEntry.path) ? filteredFiles : activeFiles), [activeFiles, filteredFiles, selectedFileEntry])
  const selectedIndex = useMemo(() => (selectedFileEntry ? navFiles.findIndex((f) => f.path === selectedFileEntry.path) : -1), [navFiles, selectedFileEntry])
  const stepFile = (delta: -1 | 1): void => { const next = selectedIndex >= 0 ? navFiles[selectedIndex + delta] : undefined; if (next) onStepFile(next.path) }
  const fileNav = useArrowItemNavigation<HTMLDivElement>({ itemSelector: '.chg-file-row', orientation: 'vertical', roving: true })

  const handleDetailKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!isNarrowDiff || e.defaultPrevented || isImeComposingEvent(e) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onBackToFiles() }
  }

  const hasStageContent = activeSelection !== undefined && !isSummaryInitialLoading && summaryError === undefined && !isNonGitWorkspace && !isUnavailableWorktree
  const canInspectCommitsFallback = mode === 'workbench' && activeSelection?.kind === 'workspace' && effectiveWorkspaceScope === 'working' && activeCommits.length > 0 && onInspectRecentCommits !== undefined

  const stageControls = (
    <>
      {showTargetSelector ? <StageSelect wrapClass="chg-target-select-wrap" label={targetSelectLabel} placeholder={targetSelectLabel} value={targetKey} options={targetOptions} onChange={onSelectTarget} /> : null}
      {activeSelection !== undefined ? <SegmentedControl size="sm" aria-label="Diff scope" value={activeScope} items={scopeSegmentItems} onValueChange={onChangeScope} /> : null}
      {isTurnScope && turnOptions.length > 0 && onSelectTurn ? <StageSelect wrapClass="chg-commit-select-wrap" label={t(CHG_COPY.turnSelectLabel)} value={turnSelectValue} options={turnOptions} onChange={onSelectTurn} /> : null}
      {showCommitSelector && commitOptions.length > 0 ? <StageSelect wrapClass="chg-commit-select-wrap" label={t(CHG_COPY.commitSelectLabel)} value={commitSelectValue} options={commitOptions} onChange={(v) => onSelectCommit(v === ALL_COMMITTED_VALUE ? '' : v)} /> : null}
    </>
  )

  const statePanel = (child: ReactNode): ReactNode => <div className="chg-stage-state">{child}</div>

  const renderStatePanel = (): ReactNode => {
    if (activeSelection === undefined) {
      return statePanel(<EmptyState compact={mode === 'workbench'} icon={mode === 'screen' ? 'file-diff' : undefined} title={t(CHG_COPY.noTargetTitle)} hint={mode === 'screen' ? t(CHG_COPY.noTargetHint) : undefined} />)
    }
    if (isSummaryInitialLoading) return statePanel(<LoadingState label={t(CHG_COPY.loadingSummary)} />)
    if (summaryError !== undefined) {
      return statePanel(
        <Callout tone="err">
          <Stack gap="xs" align="start">
            <div className="break-word">{summaryError}</div>
            <Button variant="secondary" size="xs" icon="rotate-cw" onClick={refresh}>{t(CHG_COPY.retry)}</Button>
          </Stack>
        </Callout>,
      )
    }
    if (isTurnEmpty) return statePanel(<EmptyState compact={mode === 'workbench'} icon={mode === 'screen' ? 'history' : undefined} title={t(CHG_COPY.noTurnChangesTitle)} hint={t(CHG_COPY.noTurnChangesBody)} />)
    if (isNonGitWorkspace && currentWorkspace && !currentWorkspace.isGitRepo) {
      return statePanel(
        <Callout tone="warn" title={t(CHG_COPY.notGitTitle)}>
          <div>{t(currentWorkspace.nonGitReason === 'bare_repository' ? CHG_COPY.bareRepoBody : CHG_COPY.notGitBody)}</div>
          <div className="mono text-muted">{`${currentWorkspace.nodeId}:${currentWorkspace.cwd}`}</div>
        </Callout>,
      )
    }
    if (isUnavailableWorktree && currentWorktree) {
      const removed = currentWorktree.unavailableReason === 'removed'
      return statePanel(
        <Callout tone="warn" title={t(removed ? CHG_COPY.wtRemovedTitle : CHG_COPY.wtMissingTitle)}>
          <div>{t(removed ? CHG_COPY.wtRemovedBody : CHG_COPY.wtMissingBody)}</div>
          <div className="mono text-muted">{`${currentWorktree.record.branch} @ ${currentWorktree.record.path}`}</div>
        </Callout>,
      )
    }
    if (hasReadySummary && activeFiles.length === 0 && canInspectCommitsFallback) {
      return statePanel(
        <EmptyState compact title={t(CHG_COPY.workbenchNoChanges)} action={<Button variant="secondary" size="xs" icon="git-commit" onClick={onInspectRecentCommits}>{t(CHG_COPY.workbenchViewCommits)}</Button>} />,
      )
    }
    return null
  }

  const stageBody = renderStatePanel() ?? (
    <MasterDetail
      className="chg-split-stage"
      masterWidth={masterWidth}
      masterLabel="Changed files"
      detailLabel="Diff viewer"
      mobilePane={isSingleFile || isNarrowDiff ? 'detail' : 'master'}
      masterClassName="chg-sidebar"
      detailClassName="chg-main-diff flex-col"
      master={
        <>
          {showSearch ? (
            <div className="chg-sidebar-search p-2">
              <SearchBox size="sm" value={searchQuery} onChange={onSearchQueryChange} placeholder={t(CHG_COPY.searchFiles)} ariaLabel={t(CHG_COPY.searchFiles)} />
            </div>
          ) : null}
          <div
            ref={fileNav.containerRef}
            className="chg-files-list flex-col"
            role="listbox"
            aria-label="Changed files"
            tabIndex={-1}
            onKeyDown={fileNav.onKeyDown}
            onFocusCapture={(e) => {
              fileNav.onFocusCapture(e)
              if (e.target instanceof HTMLElement && e.target.closest('.chg-file-row') !== null) e.target.scrollIntoView?.({ block: 'nearest' })
            }}
          >
            {activeFiles.length === 0 ? (
              <EmptyState compact title={t(CHG_COPY.noFiles)} />
            ) : filteredFiles.length === 0 ? (
              <EmptyState compact title={t(CHG_COPY.noMatchingFiles)} />
            ) : (
              filteredFiles.map((file) => {
                const selected = selectedFileEntry?.path === file.path
                const { dir, name } = splitFilePath(file.path)
                const refPath = resolveFileWorkspaceRefPath(file)
                const onDragStart = (ev: DragEvent<HTMLButtonElement>): void => {
                  if (refPath === undefined || ev.dataTransfer === null) return
                  ev.dataTransfer.effectAllowed = 'copy'
                  ev.dataTransfer.setData(HELMX_CONTEXT_REF_MIME, JSON.stringify([buildWorkspaceContextRef(refPath)]))
                  ev.dataTransfer.setData('text/plain', refPath)
                }
                return (
                  <button
                    key={file.path}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    draggable={refPath !== undefined}
                    onDragStart={onDragStart}
                    className={`chg-file-row flex-row w-full min-w-0${selected ? ' is-selected' : ''}`}
                    onClick={() => onSelectFile(file.path)}
                  >
                    <span className={`chg-status-glyph shrink-0 mono chg-status-${file.status}`}>{file.status}</span>
                    <span className="flex-col flex-1" title={file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path}>
                      <span className="font-medium truncate">{name}</span>
                      {dir !== '' ? <span className="chg-file-dir mono truncate">{dir}</span> : null}
                    </span>
                    <span className="flex-row-sm shrink-0 text-xs mono tabular-nums">
                      {file.binary ? <span className="text-muted">BIN</span> : file.untracked ? <span className="chg-stat-add">NEW</span> : (
                        <>
                          {file.additions > 0 ? <span className="chg-stat-add">{`+${file.additions}`}</span> : null}
                          {file.deletions > 0 ? <span className="chg-stat-del">{`−${file.deletions}`}</span> : null}
                        </>
                      )}
                    </span>
                  </button>
                )
              })
            )}
            {isFilesTruncated ? <div className="chg-files-truncated-note text-xs">{t(CHG_COPY.filesTruncatedNote)}</div> : null}
          </div>
        </>
      }
      detail={
        <div className="flex-col flex-1 min-h-0" tabIndex={-1} data-testid="changes-diff-detail" data-helmx-toast-layout onKeyDown={handleDetailKeyDown}>
          <DiffViewer
            filePath={selectedFileEntry?.path}
            missingFilePath={isExplicitFileMissing ? requestedFilePath : undefined}
            oldPath={selectedFileEntry?.oldPath}
            status={selectedFileEntry?.status}
            loading={fileLoading}
            error={fileError}
            result={activeFileResult}
            diffBase={activeDiffBase}
            baseCommit={activeBaseCommit}
            selectedCommit={activeSelectedCommit}
            fileIndex={selectedIndex}
            totalFiles={navFiles.length}
            onPrevFile={selectedIndex > 0 ? () => stepFile(-1) : undefined}
            onNextFile={selectedIndex >= 0 && selectedIndex < navFiles.length - 1 ? () => stepFile(1) : undefined}
            onRetry={() => void reloadSelectedFile(true)}
            onBack={isNarrowDiff ? onBackToFiles : undefined}
            onOpenFullFile={canOpenFullFile ? () => handleOpenFullFile() : undefined}
            onJumpToLine={canOpenFullFile ? (line) => handleOpenFullFile(line) : undefined}
            onReferenceFile={selectedFileEntry !== undefined && scopedConversationId !== undefined ? handleReferenceSelectedFile : undefined}
            onAskSelection={selectedFileEntry !== undefined && scopedConversationId !== undefined ? handleAskDiffSelection : undefined}
            openingFullFile={openingFullFile}
          />
        </div>
      }
    />
  )

  const narrowMod = hasStageContent && isNarrowDiff
  const badges = hasReadySummary ? <ChangesSummaryBadges model={model} onLocateTurn={handleLocateTurn} /> : undefined

  if (mode === 'screen') {
    return (
      <Screen
        layout="full-bleed"
        className={`chg-screen flex-col${narrowMod ? ' chg-is-narrow-diff' : ''}`}
        title={t(CHG_COPY.screenTitle)}
        actions={
          <Button size="sm" variant="secondary" icon="rotate-cw" pending={summaryLoading} title={t(CHG_COPY.refresh)} aria-label={t(CHG_COPY.refresh)} onClick={refresh}>
            <span className="pane-action-label">{t(CHG_COPY.refresh)}</span>
          </Button>
        }
        toolbar={
          <ScreenToolbar className={narrowMod ? 'chg-toolbar chg-toolbar-narrow-diff' : 'chg-toolbar'} label={t(CHG_COPY.screenTitle)} actions={badges}>
            {stageControls}
          </ScreenToolbar>
        }
      >
        <div ref={effectiveStageRef} data-helmx-toast-layout className="flex-col flex-1 min-h-0">{stageBody}</div>
      </Screen>
    )
  }

  return (
    <div ref={effectiveStageRef} data-helmx-toast-layout className={`chg-wb-stage flex-col w-full${narrowMod ? ' chg-is-narrow-diff' : ''}`}>
      {activeSelection !== undefined ? (
        <PaneToolbar
          surface="elevated"
          className="chg-wb-toolbar"
          label={t(CHG_COPY.screenTitle)}
          start={stageControls}
          meta={badges}
          actions={<IconButton size="sm" variant="ghost" icon="rotate-cw" pending={summaryLoading} label={t(CHG_COPY.refresh)} onClick={refresh} />}
        />
      ) : null}
      {stageBody}
    </div>
  )
}
