/**
 * Full-screen / split-screen pure read-only Git Diff Inspector (`screen:builtin:changes/inspector`).
 * Adapts URL screen params (`useScreenParams()`) and delegates data loading, generation guards,
 * diff caching, `since`/`baseCommit` handling, and turn-settle refresh to `useChangesInspectorModel`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './styles.css'
import { useCallback, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  EmptyState,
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
import {
  usePluginContext,
  usePluginLocale,
  useScreenParams,
} from '@helmx/plugin-client'
import {
  CHG_COPY,
  chgCommitsAheadBadge,
  chgSummaryText,
  chgUnmergedBadge,
  chgUnpushedBadge,
  chgUntrackedBadge,
} from './copy.ts'
import { DiffViewer } from './DiffViewer.tsx'
import {
  normalizeWorkspaceScopeParam,
  normalizeWorktreeScopeParam,
  splitFilePath,
  type ChangesTargetSelection,
} from './diff-model.ts'
import {
  ALL_COMMITTED_VALUE,
  formatWorktreeBranchLabel,
  parsePositiveIntParam,
  readNonEmptyString,
} from './inspector-helpers.ts'
import { useChangesInspectorModel } from './useChangesInspectorModel.ts'

export interface ChangesInspectorScreenProps extends Partial<ScreenProps> {}

export function ChangesInspectorScreen(props: ChangesInspectorScreenProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const screenScope = useScreenParams()

  const [localParams, setLocalParams] = useState<Record<string, string>>(() => ({ ...(props.params ?? {}) }))
  const [searchQuery, setSearchQuery] = useState('')
  const params = screenScope?.params ?? props.params ?? localParams
  const setParamsFn = screenScope?.setParams ?? props.setParams

  const updateParams = useCallback(
    (patch: Record<string, string | undefined>, options?: { push?: boolean }): void => {
      if (setParamsFn !== undefined) {
        setParamsFn(patch, options)
        return
      }
      setLocalParams((prev) => {
        const next = { ...prev }
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined || v === '') delete next[k]
          else next[k] = v
        }
        return next
      })
    },
    [setParamsFn],
  )

  const paramWt = readNonEmptyString(params['wt'])
  const paramConv = parsePositiveIntParam(params['conv'])
  const paramFile = readNonEmptyString(params['file'])
  const paramCommit = readNonEmptyString(params['commit'])
  const paramBase = readNonEmptyString(params['base'])

  const activeSelection = useMemo<ChangesTargetSelection | undefined>(() => {
    if (paramWt !== undefined) return { kind: 'worktree', worktreeId: paramWt }
    if (paramConv !== undefined) return { kind: 'workspace', conversationId: paramConv }
    if (ctx.conversationId !== undefined) return { kind: 'workspace', conversationId: ctx.conversationId }
    return undefined
  }, [paramWt, paramConv, ctx.conversationId])

  const worktreeScope = normalizeWorktreeScopeParam(params['scope'])
  const workspaceScope = normalizeWorkspaceScopeParam(params['scope'])

  const model = useChangesInspectorModel({
    selection: activeSelection,
    worktreeScope,
    workspaceScope,
    ...(paramCommit !== undefined ? { commit: paramCommit } : {}),
    ...(paramBase !== undefined ? { base: paramBase } : {}),
    ...(paramFile !== undefined ? { filePath: paramFile } : {}),
    autoSelectFirstFile: true,
    searchQuery,
    ...(ctx.conversationId !== undefined ? { fallbackConversationId: ctx.conversationId } : {}),
  })

  const {
    worktreeEnabled,
    worktrees,
    scopedWorktrees,
    scopedConversationId,
    targetKey,
    activeScope,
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

  const targetOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = []
    const seen = new Set<string>()
    if (scopedConversationId !== undefined) {
      const value = `conv:${scopedConversationId}`
      seen.add(value)
      opts.push({
        value,
        label: t(CHG_COPY.workbenchCurrentWorkspace),
        icon: 'folder',
        meta: `#${scopedConversationId}`,
      })
    }
    if (worktreeEnabled) {
      for (const wt of scopedWorktrees) {
        const value = `wt:${wt.id}`
        seen.add(value)
        opts.push({
          value,
          label: formatWorktreeBranchLabel(wt),
          icon: 'git-branch',
          meta: 'worktree',
        })
      }
      if (paramWt !== undefined && !seen.has(`wt:${paramWt}`)) {
        const matched = worktrees.find((wt) => wt.id === paramWt)
        if (matched !== undefined) {
          const value = `wt:${matched.id}`
          seen.add(value)
          opts.push({
            value,
            label: formatWorktreeBranchLabel(matched),
            icon: 'git-branch',
            meta: matched.status === 'removed' ? 'removed' : 'worktree',
          })
        }
      }
    }
    if (targetKey !== '' && !seen.has(targetKey)) {
      opts.unshift({
        value: targetKey,
        label: activeSelection?.kind === 'worktree' ? activeSelection.worktreeId : `#${activeSelection?.conversationId}`,
        icon: activeSelection?.kind === 'worktree' ? 'git-branch' : 'folder',
      })
    }
    return opts
  }, [scopedConversationId, scopedWorktrees, worktrees, worktreeEnabled, targetKey, activeSelection, paramWt, locale])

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

  const selectFile = (filePath: string): void => {
    updateParams({ file: filePath }, paramFile === undefined ? { push: true } : undefined)
  }

  const backToFiles = (): void => {
    updateParams({ file: undefined })
  }

  const stepFile = (delta: -1 | 1): void => {
    if (selectedIndex < 0) return
    const nextFile = navFiles[selectedIndex + delta]
    if (nextFile !== undefined) {
      updateParams({ file: nextFile.path })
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
      updateParams({ file: nextFile.path })
    }
  }

  const hasStageContent =
    activeSelection !== undefined &&
    !isSummaryInitialLoading &&
    summaryError === undefined &&
    !isNonGitWorkspace &&
    !isUnavailableWorktree

  const screenClass = hasStageContent && isNarrowDiff ? 'chg-screen chg-is-narrow-diff' : 'chg-screen'

  const refreshAction = (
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
  )

  return (
    <Screen
      layout="full-bleed"
      className={screenClass}
      title={t(CHG_COPY.screenTitle)}
      actions={refreshAction}
      toolbar={
        <ScreenToolbar
          className={hasStageContent && isNarrowDiff ? 'chg-toolbar chg-toolbar-narrow-diff' : 'chg-toolbar'}
          label={t(CHG_COPY.screenTitle)}
          actions={
            hasReadySummary ? (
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
            ) : undefined
          }
        >
          {targetOptions.length > 1 ? (
            <div className="chg-target-select-wrap">
              <Select
                size="sm"
                aria-label={t(CHG_COPY.targetPlaceholder)}
                placeholder={t(CHG_COPY.targetPlaceholder)}
                value={targetKey}
                options={targetOptions}
                popoverClassName="helmx-select-popover-wide"
                onChange={(ev) => {
                  const next = ev.target.value
                  setSearchQuery('')
                  if (next.startsWith('wt:')) {
                    updateParams(
                      { wt: next.slice(3), conv: undefined, scope: undefined, commit: undefined, base: undefined, file: undefined },
                      { push: true },
                    )
                  } else if (next.startsWith('conv:')) {
                    updateParams(
                      { conv: next.slice(5), wt: undefined, scope: undefined, commit: undefined, base: undefined, file: undefined },
                      { push: true },
                    )
                  }
                }}
              />
            </div>
          ) : null}
          {activeSelection !== undefined ? (
            <SegmentedControl
              size="sm"
              aria-label="Diff scope"
              value={activeScope}
              items={scopeSegmentItems}
              onValueChange={(nextScope) => {
                setSearchQuery('')
                if (activeSelection.kind === 'worktree') {
                  updateParams({
                    scope: nextScope,
                    commit: nextScope === 'committed' ? paramCommit : undefined,
                    file: undefined,
                  })
                } else {
                  const defaultCommit = nextScope === 'commit' ? (paramCommit ?? activeCommits[0]?.oid) : undefined
                  updateParams({
                    scope: nextScope,
                    commit: defaultCommit,
                    base: nextScope === 'since' ? paramBase : undefined,
                    file: undefined,
                  })
                }
              }}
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
                  setSearchQuery('')
                  if (activeSelection?.kind === 'worktree') {
                    updateParams({
                      scope: 'committed',
                      commit: next === ALL_COMMITTED_VALUE ? undefined : next,
                      file: undefined,
                    })
                  } else {
                    updateParams({
                      scope: 'commit',
                      commit: next,
                      base: undefined,
                      file: undefined,
                    })
                  }
                }}
              />
            </div>
          ) : null}
        </ScreenToolbar>
      }
    >
      {activeSelection === undefined ? (
        <div className="chg-stage-state">
          <EmptyState icon="file-diff" title={t(CHG_COPY.noTargetTitle)} hint={t(CHG_COPY.noTargetHint)} />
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
      ) : (
        <MasterDetail
          className="chg-split-stage"
          masterWidth={300}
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
                    onChange={setSearchQuery}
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
                        onClick={() => selectFile(file.path)}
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
              onBack={isNarrowDiff ? backToFiles : undefined}
            />
          }
        />
      )}
    </Screen>
  )
}
