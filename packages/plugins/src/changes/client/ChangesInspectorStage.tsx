/**
 * Unified adaptive inspector stage shared by `ChangesInspectorScreen` (`mode="screen"`)
 * and `ChangesWorkbenchPanel` (`mode="workbench"`): renders target/scope/commit controls,
 * status callouts/empty states, and `<MasterDetail>` file list + `<DiffViewer>`, adapting
 * automatically to container width (`@container (max-width: 680px)`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useMemo, type KeyboardEvent, type ReactNode } from 'react'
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
  type LocalizedText,
  type SelectOption,
} from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import {
  CHG_COPY,
  chgCommitsAheadBadge,
  chgSummaryText,
  chgUnmergedBadge,
  chgUnpushedBadge,
  chgUntrackedBadge,
} from './copy.ts'
import { DiffViewer } from './DiffViewer.tsx'
import { splitFilePath, type ChangesTargetSelection } from './diff-model.ts'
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
}

function ChangesSummaryBadges({ model }: { model: ChangesInspectorModel }): ReactNode {
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const { currentWorktree, currentWorkspace } = model

  return (
    <>
      {currentWorktree !== undefined && currentWorktree.exists ? (
        <>
          <Badge tone="neutral" icon="git-branch" className="mono">
            {currentWorktree.currentBranch ?? currentWorktree.record.branch}
          </Badge>
          {currentWorktree.branchChanged === true ? (
            <Badge tone="warn">{t(CHG_COPY.branchMismatch)}</Badge>
          ) : null}
          {currentWorktree.commitsAhead !== undefined && currentWorktree.commitsAhead > 0 ? (
            <Badge tone="accent">{chgCommitsAheadBadge(currentWorktree.commitsAhead, locale)}</Badge>
          ) : null}
          {currentWorktree.unmergedCommits !== undefined && currentWorktree.unmergedCommits > 0 ? (
            <Badge tone="warn">{chgUnmergedBadge(currentWorktree.unmergedCommits, locale)}</Badge>
          ) : null}
          {currentWorktree.record.hold !== undefined ? (
            <Badge tone="neutral" icon="lock" title={currentWorktree.record.hold.label}>
              {t(CHG_COPY.heldBadge)}
            </Badge>
          ) : null}
          <Badge tone="neutral" className="mono tabular-nums">
            {chgSummaryText(
              currentWorktree.summary.totalFiles,
              currentWorktree.summary.additions,
              currentWorktree.summary.deletions,
              locale,
            )}
          </Badge>
        </>
      ) : null}

      {currentWorkspace !== undefined && currentWorkspace.isGitRepo ? (
        <>
          <Badge tone="neutral" icon="git-branch" className="mono">
            {currentWorkspace.currentBranch}
          </Badge>
          {currentWorkspace.commitsAheadOfUpstream !== undefined && currentWorkspace.commitsAheadOfUpstream > 0 ? (
            <Badge tone="accent">{chgUnpushedBadge(currentWorkspace.commitsAheadOfUpstream, locale)}</Badge>
          ) : null}
          <Badge tone="neutral" className="mono tabular-nums">
            {chgSummaryText(
              currentWorkspace.summary.totalFiles,
              currentWorkspace.summary.additions,
              currentWorkspace.summary.deletions,
              locale,
            )}
          </Badge>
          {currentWorkspace.summary.untrackedCount > 0 ? (
            <Badge tone="neutral">{chgUntrackedBadge(currentWorkspace.summary.untrackedCount, locale)}</Badge>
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
}: ChangesInspectorStageProps): ReactNode {
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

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
    selectedFileEntry,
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

  const isSingleFile = activeFiles.length === 1
  const isNarrowDiff = !isSingleFile && explicitFile !== undefined
  const showNarrowDiffPane = isSingleFile || isNarrowDiff

  const navFiles = useMemo(() => {
    if (selectedFileEntry !== undefined && filteredFiles.some((f) => f.path === selectedFileEntry.path)) {
      return filteredFiles
    }
    return activeFiles
  }, [activeFiles, filteredFiles, selectedFileEntry])

  const selectedIndex = useMemo(
    () => (selectedFileEntry !== undefined ? navFiles.findIndex((f) => f.path === selectedFileEntry.path) : -1),
    [navFiles, selectedFileEntry],
  )

  const stepFile = (delta: -1 | 1): void => {
    if (selectedIndex < 0) return
    const nextFile = navFiles[selectedIndex + delta]
    if (nextFile !== undefined) {
      onStepFile(nextFile.path)
    }
  }

  const handleFileListKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (filteredFiles.length === 0) return
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const idx = selectedFileEntry ? filteredFiles.findIndex((f) => f.path === selectedFileEntry.path) : -1
    const nextIdx =
      e.key === 'ArrowDown'
        ? Math.min(filteredFiles.length - 1, idx < 0 ? 0 : idx + 1)
        : Math.max(0, idx <= 0 ? 0 : idx - 1)
    const nextFile = filteredFiles[nextIdx]
    if (nextFile !== undefined) {
      onSelectFile(nextFile.path)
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
            onChange={(ev) => {
              const next = ev.target.value
              onSelectCommit(next === ALL_COMMITTED_VALUE ? '' : next)
            }}
          />
        </div>
      ) : null}
    </>
  )

  const stageBody =
    activeSelection === undefined ? (
      <div className="chg-stage-state">
        <EmptyState
          compact={mode === 'workbench'}
          icon={mode === 'screen' ? 'file-diff' : undefined}
          title={t(CHG_COPY.noTargetTitle)}
          hint={mode === 'screen' ? t(CHG_COPY.noTargetHint) : undefined}
        />
      </div>
    ) : isSummaryInitialLoading ? (
      <div className="chg-stage-state">
        <LoadingState label={t(CHG_COPY.loadingSummary)} />
      </div>
    ) : summaryError !== undefined ? (
      <div className="chg-stage-state">
        <Callout tone="err">
          <Stack gap="xs" align="start">
            <div className="break-word">{summaryError}</div>
            <Button variant="secondary" size="xs" icon="rotate-cw" onClick={refresh}>
              {t(CHG_COPY.retry)}
            </Button>
          </Stack>
        </Callout>
      </div>
    ) : isNonGitWorkspace && currentWorkspace !== undefined && !currentWorkspace.isGitRepo ? (
      <div className="chg-stage-state">
        <Callout tone="warn" title={t(CHG_COPY.notGitTitle)}>
          <div>
            {currentWorkspace.nonGitReason === 'bare_repository' ? t(CHG_COPY.bareRepoBody) : t(CHG_COPY.notGitBody)}
          </div>
          <div className="mono text-muted">{`${currentWorkspace.nodeId}:${currentWorkspace.cwd}`}</div>
        </Callout>
      </div>
    ) : isUnavailableWorktree && currentWorktree !== undefined ? (
      <div className="chg-stage-state">
        <Callout
          tone="warn"
          title={
            currentWorktree.unavailableReason === 'removed'
              ? t(CHG_COPY.wtRemovedTitle)
              : t(CHG_COPY.wtMissingTitle)
          }
        >
          <div>
            {currentWorktree.unavailableReason === 'removed'
              ? t(CHG_COPY.wtRemovedBody)
              : t(CHG_COPY.wtMissingBody)}
          </div>
          <div className="mono text-muted">{`${currentWorktree.record.branch} @ ${currentWorktree.record.path}`}</div>
        </Callout>
      </div>
    ) : hasReadySummary && activeFiles.length === 0 && canInspectCommitsFallback ? (
      <div className="chg-stage-state">
        <EmptyState
          compact
          title={t(CHG_COPY.workbenchNoChanges)}
          action={
            <Button
              variant="secondary"
              size="xs"
              icon="git-commit"
              onClick={onInspectRecentCommits}
            >
              {t(CHG_COPY.workbenchViewCommits)}
            </Button>
          }
        />
      </div>
    ) : (
      <MasterDetail
        className="chg-split-stage"
        masterWidth={masterWidth}
        masterLabel="Changed files"
        detailLabel="Diff viewer"
        mobilePane={showNarrowDiffPane ? 'detail' : 'master'}
        masterClassName="chg-sidebar"
        detailClassName="chg-main-diff"
        master={
          <>
            {showSearch ? (
              <div className="chg-sidebar-search">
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
              className="chg-files-list"
              role="listbox"
              aria-label="Changed files"
              tabIndex={0}
              onKeyDown={handleFileListKeyDown}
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
                      className={`chg-file-row${selected ? ' is-selected' : ''}`}
                      onClick={() => onSelectFile(file.path)}
                    >
                      <span className={`chg-status-glyph chg-status-${file.status}`}>{file.status}</span>
                      <span className="chg-file-name-wrap" title={file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path}>
                        <span className="chg-file-name">{name}</span>
                        {dir !== '' ? <span className="chg-file-dir mono">{dir}</span> : null}
                      </span>
                      <span className="chg-file-stats mono tabular-nums">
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
              {isFilesTruncated ? (
                <div className="chg-files-truncated-note">{t(CHG_COPY.filesTruncatedNote)}</div>
              ) : null}
            </div>
          </>
        }
        detail={
          <DiffViewer
            filePath={selectedFileEntry?.path}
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
          />
        }
      />
    )

  if (mode === 'screen') {
    const screenClass = hasStageContent && isNarrowDiff ? 'chg-screen chg-is-narrow-diff' : 'chg-screen'
    return (
      <Screen
        layout="full-bleed"
        className={screenClass}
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
            className={hasStageContent && isNarrowDiff ? 'chg-toolbar chg-toolbar-narrow-diff' : 'chg-toolbar'}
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
    <div className={`chg-wb-stage${hasStageContent && isNarrowDiff ? ' chg-is-narrow-diff' : ''}`}>
      {activeSelection !== undefined ? (
        <div className="chg-wb-toolbar">
          <div className="chg-wb-toolbar-top">
            <div className="chg-wb-toolbar-controls">{stageControls}</div>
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
            <div className="chg-wb-meta-row">
              <ChangesSummaryBadges model={model} />
            </div>
          ) : null}
        </div>
      ) : null}
      {stageBody}
    </div>
  )
}
