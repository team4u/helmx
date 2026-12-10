/**
 * Unified adaptive inspector stage shared by `ChangesInspectorScreen` (`mode="screen"`)
 * and `ChangesWorkbenchPanel` (`mode="workbench"`): renders target/scope/commit controls,
 * status callouts/empty states, and `<MasterDetail>` file list + `<DiffViewer>`, adapting
 * automatically to container width (`@container (max-width: 680px)`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import {
  Badge,
  Button,
  Callout,
  EmptyState,
  IconButton,
  LoadingState,
  MasterDetail,
  Screen,
  ScreenToolbar,
  SearchBox,
  SegmentedControl,
  Select,
  Stack,
  resolveLocalizedText,
  useArrowItemNavigation,
  type LocalizedText,
  type SelectOption,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import {
  CHG_COPY,
  chgCommitsAheadBadge,
  chgSummaryText,
  chgUnmergedBadge,
  chgUnpushedBadge,
  chgUntrackedBadge,
} from './copy.ts'
import { DiffViewer } from './DiffViewer.tsx'
import { firstDiffStartLine, joinRepoFilePath, splitFilePath, type ChangesTargetSelection } from './diff-model.ts'
import { ALL_COMMITTED_VALUE } from './inspector-helpers.ts'
import type { ChangesInspectorModel } from './useChangesInspectorModel.ts'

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
  onSelectFile: (filePath: string) => void
  onStepFile: (filePath: string) => void
  onBackToFiles: () => void
  onInspectRecentCommits?: () => void
  masterWidth?: number
  stageRef?: RefObject<HTMLDivElement | null>
}

function isImeComposing(event: KeyboardEvent<HTMLElement>): boolean {
  return event.nativeEvent?.isComposing === true || event.keyCode === 229 || event.nativeEvent?.keyCode === 229
}

function ChangesSummaryBadges({ model }: { model: ChangesInspectorModel }): ReactNode {
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const { currentWorktree: wt, currentWorkspace: ws } = model

  return (
    <>
      {wt?.exists ? (
        <>
          <Badge tone="neutral" icon="git-branch" className="mono">{wt.currentBranch ?? wt.record.branch}</Badge>
          {wt.branchChanged === true ? <Badge tone="warn">{t(CHG_COPY.branchMismatch)}</Badge> : null}
          {wt.commitsAhead ? <Badge tone="accent">{chgCommitsAheadBadge(wt.commitsAhead, locale)}</Badge> : null}
          {wt.unmergedCommits ? <Badge tone="warn">{chgUnmergedBadge(wt.unmergedCommits, locale)}</Badge> : null}
          {wt.record.hold ? (
            <Badge tone="neutral" icon="lock" title={wt.record.hold.label}>{t(CHG_COPY.heldBadge)}</Badge>
          ) : null}
          <Badge tone="neutral" className="mono tabular-nums">
            {chgSummaryText(wt.summary.totalFiles, wt.summary.additions, wt.summary.deletions, locale)}
          </Badge>
        </>
      ) : null}
      {ws?.isGitRepo ? (
        <>
          <Badge tone="neutral" icon="git-branch" className="mono">{ws.currentBranch}</Badge>
          {ws.commitsAheadOfUpstream ? (
            <Badge tone="accent">{chgUnpushedBadge(ws.commitsAheadOfUpstream, locale)}</Badge>
          ) : null}
          <Badge tone="neutral" className="mono tabular-nums">
            {chgSummaryText(ws.summary.totalFiles, ws.summary.additions, ws.summary.deletions, locale)}
          </Badge>
          {ws.summary.untrackedCount > 0 ? (
            <Badge tone="neutral">{chgUntrackedBadge(ws.summary.untrackedCount, locale)}</Badge>
          ) : null}
        </>
      ) : null}
    </>
  )
}

export function ChangesInspectorStage({
  mode,
  selection: activeSelection,
  model,
  targetSelectLabel,
  showTargetSelector,
  targetKey,
  targetOptions,
  onSelectTarget,
  searchQuery,
  onSearchQueryChange,
  onChangeScope,
  onSelectCommit,
  onSelectFile,
  onStepFile,
  onBackToFiles,
  onInspectRecentCommits,
  masterWidth = mode === 'workbench' ? 260 : 300,
  stageRef,
}: ChangesInspectorStageProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const [openingFullFile, setOpeningFullFile] = useState(false)
  const openingFileRef = useRef(false)

  const {
    activeScope,
    effectiveWorkspaceScope,
    summaryLoading,
    isSummaryInitialLoading,
    summaryError,
    currentWorktree,
    currentWorkspace,
    isUnavailableWorktree,
    isNonGitWorkspace,
    hasReadySummary,
    isFilesTruncated,
    activeFiles,
    filteredFiles,
    activeCommits,
    showSearch,
    explicitFile,
    requestedFilePath,
    isExplicitFileMissing,
    selectedFileEntry,
    fileOpenConversationId,
    fileOpenRootPath,
    fileLoading,
    fileError,
    activeFileResult,
    activeDiffBase,
    activeBaseCommit,
    activeSelectedCommit,
    scopeSegmentItems,
    showCommitSelector,
    commitOptions,
    commitSelectValue,
    refresh,
    reloadSelectedFile,
  } = model

  const effectiveFileStatus =
    (activeFileResult && 'status' in activeFileResult ? activeFileResult.status : undefined) ??
    selectedFileEntry?.status
  const canOpenFullFile =
    ctx.openWorkspaceFile !== undefined &&
    selectedFileEntry !== undefined &&
    fileOpenConversationId !== undefined &&
    fileOpenRootPath !== undefined &&
    effectiveFileStatus !== 'D' &&
    activeFileResult?.kind !== 'absent' &&
    activeFileResult?.kind !== 'special_file'

  const handleOpenFullFile = (): void => {
    if (!canOpenFullFile || openingFileRef.current || ctx.openWorkspaceFile === undefined) return
    const fullPath = joinRepoFilePath(fileOpenRootPath!, selectedFileEntry!.path)
    const startLine = firstDiffStartLine(activeFileResult)
    openingFileRef.current = true
    setOpeningFullFile(true)
    void Promise.resolve(
      ctx.openWorkspaceFile({
        conversationId: fileOpenConversationId!,
        path: fullPath,
        ...(startLine !== undefined ? { startLine } : {}),
      }),
    )
      .catch(() => {})
      .finally(() => {
        openingFileRef.current = false
        setOpeningFullFile(false)
      })
  }

  const isSingleFile = activeFiles.length === 1
  const isNarrowDiff = !isSingleFile && explicitFile !== undefined
  const showNarrowDiffPane = isSingleFile || isNarrowDiff

  const navFiles = useMemo(
    () =>
      selectedFileEntry && filteredFiles.some((f) => f.path === selectedFileEntry.path)
        ? filteredFiles
        : activeFiles,
    [activeFiles, filteredFiles, selectedFileEntry],
  )
  const selectedIndex = useMemo(
    () => (selectedFileEntry ? navFiles.findIndex((f) => f.path === selectedFileEntry.path) : -1),
    [navFiles, selectedFileEntry],
  )

  const stepFile = (delta: -1 | 1): void => {
    const nextFile = selectedIndex >= 0 ? navFiles[selectedIndex + delta] : undefined
    if (nextFile) onStepFile(nextFile.path)
  }

  const fileNav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.chg-file-row',
    orientation: 'vertical',
    roving: true,
  })

  const handleDetailKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!isNarrowDiff || e.defaultPrevented || isImeComposing(e)) return
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onBackToFiles()
    }
  }

  const hasStageContent =
    activeSelection !== undefined &&
    !isSummaryInitialLoading &&
    summaryError === undefined &&
    !isNonGitWorkspace &&
    !isUnavailableWorktree

  const canInspectCommitsFallback =
    mode === 'workbench' &&
    activeSelection?.kind === 'workspace' &&
    effectiveWorkspaceScope === 'working' &&
    activeCommits.length > 0 &&
    onInspectRecentCommits !== undefined

  const stageControls = (
    <>
      {showTargetSelector ? (
        <div className="chg-target-select-wrap">
          <Select
            size="sm"
            aria-label={targetSelectLabel}
            placeholder={targetSelectLabel}
            value={targetKey}
            options={targetOptions}
            popoverClassName="helmx-select-popover-wide"
            onChange={(ev) => onSelectTarget(ev.target.value)}
          />
        </div>
      ) : null}
      {activeSelection !== undefined ? (
        <SegmentedControl
          size="sm"
          aria-label="Diff scope"
          value={activeScope}
          items={scopeSegmentItems}
          onValueChange={onChangeScope}
        />
      ) : null}
      {showCommitSelector && commitOptions.length > 0 ? (
        <div className="chg-commit-select-wrap">
          <Select
            size="sm"
            aria-label={t(CHG_COPY.commitSelectLabel)}
            value={commitSelectValue}
            options={commitOptions}
            popoverClassName="helmx-select-popover-wide"
            onChange={(ev) => onSelectCommit(ev.target.value === ALL_COMMITTED_VALUE ? '' : ev.target.value)}
          />
        </div>
      ) : null}
    </>
  )

  const statePanel = (child: ReactNode): ReactNode => <div className="chg-stage-state">{child}</div>

  const stageBody =
    activeSelection === undefined ? (
      statePanel(
        <EmptyState
          compact={mode === 'workbench'}
          icon={mode === 'screen' ? 'file-diff' : undefined}
          title={t(CHG_COPY.noTargetTitle)}
          hint={mode === 'screen' ? t(CHG_COPY.noTargetHint) : undefined}
        />,
      )
    ) : isSummaryInitialLoading ? (
      statePanel(<LoadingState label={t(CHG_COPY.loadingSummary)} />)
    ) : summaryError !== undefined ? (
      statePanel(
        <Callout tone="err">
          <Stack gap="xs" align="start">
            <div className="break-word">{summaryError}</div>
            <Button variant="secondary" size="xs" icon="rotate-cw" onClick={refresh}>{t(CHG_COPY.retry)}</Button>
          </Stack>
        </Callout>,
      )
    ) : isNonGitWorkspace && currentWorkspace && !currentWorkspace.isGitRepo ? (
      statePanel(
        <Callout tone="warn" title={t(CHG_COPY.notGitTitle)}>
          <div>{currentWorkspace.nonGitReason === 'bare_repository' ? t(CHG_COPY.bareRepoBody) : t(CHG_COPY.notGitBody)}</div>
          <div className="mono text-muted">{`${currentWorkspace.nodeId}:${currentWorkspace.cwd}`}</div>
        </Callout>,
      )
    ) : isUnavailableWorktree && currentWorktree ? (
      statePanel(
        <Callout
          tone="warn"
          title={currentWorktree.unavailableReason === 'removed' ? t(CHG_COPY.wtRemovedTitle) : t(CHG_COPY.wtMissingTitle)}
        >
          <div>{currentWorktree.unavailableReason === 'removed' ? t(CHG_COPY.wtRemovedBody) : t(CHG_COPY.wtMissingBody)}</div>
          <div className="mono text-muted">{`${currentWorktree.record.branch} @ ${currentWorktree.record.path}`}</div>
        </Callout>,
      )
    ) : hasReadySummary && activeFiles.length === 0 && canInspectCommitsFallback ? (
      statePanel(
        <EmptyState
          compact
          title={t(CHG_COPY.workbenchNoChanges)}
          action={
            <Button variant="secondary" size="xs" icon="git-commit" onClick={onInspectRecentCommits}>
              {t(CHG_COPY.workbenchViewCommits)}
            </Button>
          }
        />,
      )
    ) : (
      <MasterDetail
        className="chg-split-stage"
        masterWidth={masterWidth}
        masterLabel="Changed files"
        detailLabel="Diff viewer"
        mobilePane={showNarrowDiffPane ? 'detail' : 'master'}
        masterClassName="chg-sidebar"
        detailClassName="chg-main-diff flex-col"
        master={
          <>
            {showSearch ? (
              <div className="chg-sidebar-search p-2">
                <SearchBox
                  size="sm"
                  value={searchQuery}
                  onChange={onSearchQueryChange}
                  placeholder={t(CHG_COPY.searchFiles)}
                  ariaLabel={t(CHG_COPY.searchFiles)}
                />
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
                if (e.target instanceof HTMLElement && e.target.closest('.chg-file-row') !== null) {
                  e.target.scrollIntoView?.({ block: 'nearest' })
                }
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
                  return (
                    <button
                      key={file.path}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`chg-file-row flex-row w-full min-w-0${selected ? ' is-selected' : ''}`}
                      onClick={() => onSelectFile(file.path)}
                    >
                      <span className={`chg-status-glyph shrink-0 mono chg-status-${file.status}`}>{file.status}</span>
                      <span className="flex-col flex-1" title={file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path}>
                        <span className="font-medium truncate">{name}</span>
                        {dir !== '' ? <span className="chg-file-dir mono truncate">{dir}</span> : null}
                      </span>
                      <span className="flex-row-sm shrink-0 text-xs mono tabular-nums">
                        {file.binary ? (
                          <span className="text-muted">BIN</span>
                        ) : file.untracked ? (
                          <span className="chg-stat-add">NEW</span>
                        ) : (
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
          <div className="flex-col flex-1 min-h-0" tabIndex={-1} data-testid="changes-diff-detail" onKeyDown={handleDetailKeyDown}>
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
              onOpenFullFile={canOpenFullFile ? handleOpenFullFile : undefined}
              openingFullFile={openingFullFile}
            />
          </div>
        }
      />
    )

  const narrowMod = hasStageContent && isNarrowDiff

  if (mode === 'screen') {
    return (
      <Screen
        layout="full-bleed"
        className={`chg-screen flex-col${narrowMod ? ' chg-is-narrow-diff' : ''}`}
        title={t(CHG_COPY.screenTitle)}
        actions={
          <Button
            size="sm"
            variant="secondary"
            icon="rotate-cw"
            pending={summaryLoading}
            title={t(CHG_COPY.refresh)}
            aria-label={t(CHG_COPY.refresh)}
            onClick={refresh}
          >
            <span className="pane-action-label">{t(CHG_COPY.refresh)}</span>
          </Button>
        }
        toolbar={
          <ScreenToolbar
            className={narrowMod ? 'chg-toolbar chg-toolbar-narrow-diff' : 'chg-toolbar'}
            label={t(CHG_COPY.screenTitle)}
            actions={hasReadySummary ? <ChangesSummaryBadges model={model} /> : undefined}
          >
            {stageControls}
          </ScreenToolbar>
        }
      >
        {stageBody}
      </Screen>
    )
  }

  return (
    <div ref={stageRef} className={`chg-wb-stage flex-col w-full${narrowMod ? ' chg-is-narrow-diff' : ''}`}>
      {activeSelection !== undefined ? (
        <div className="chg-wb-toolbar flex-col shrink-0">
          <div className="flex-between">
            <div className="flex-row-md flex-wrap flex-1">{stageControls}</div>
            <IconButton
              size="sm"
              variant="ghost"
              icon="rotate-cw"
              pending={summaryLoading}
              label={t(CHG_COPY.refresh)}
              onClick={refresh}
            />
          </div>
          {hasReadySummary ? (
            <div className="flex-row flex-wrap text-xs">
              <ChangesSummaryBadges model={model} />
            </div>
          ) : null}
        </div>
      ) : null}
      {stageBody}
    </div>
  )
}
