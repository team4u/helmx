/**
 * Conversation right-hand Workbench `Changes` panel (`workbenchPanel` id `'changes'`).
 * Adapts local panel state + `props.params` and delegates worktree loading, generation guards,
 * summary/file diff caching, `since`/`baseCommit` handling, and turn-settle refresh to
 * `useChangesInspectorModel`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './styles.css'
import { useMemo, useState, type ReactNode } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  CopyButton,
  EmptyState,
  HelmxIcon,
  IconButton,
  LoadingState,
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
} from '@helmx/plugin-client'
import type {
  WorkspaceDiffScope,
  WorktreeDiffScope,
} from '../../contracts-types.js'
import {
  CHG_COPY,
  chgCommitsAheadBadge,
  chgSummaryText,
  chgUnmergedBadge,
  chgUnpushedBadge,
  chgUntrackedBadge,
} from './copy.ts'
import { DiffContent } from './DiffViewer.tsx'
import {
  buildChangesScreenTarget,
  splitFilePath,
  type ChangesTargetSelection,
} from './diff-model.ts'
import {
  ALL_COMMITTED_VALUE,
  createInitialWorkbenchParamState,
  filterActiveWorktreesForConversation,
  formatWorktreeBranchLabel,
  reconcileWorkbenchParamState,
  type WorkbenchParamState,
} from './inspector-helpers.ts'
import { useChangesInspectorModel } from './useChangesInspectorModel.ts'

const CURRENT_WORKSPACE_VALUE = '__workspace__'
const MAX_WORKBENCH_FILES = 100

export function ChangesWorkbenchPanel(props: Partial<WorkbenchPanelProps>): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const conversationId = props.conversation?.id ?? ctx.conversationId

  const [paramState, setParamState] = useState<WorkbenchParamState>(() =>
    createInitialWorkbenchParamState(conversationId, props.params),
  )
  const [wrapLines, setWrapLines] = useState(false)

  // Reconcile prop-driven conversation/params transitions before effects run so stale targets never fire fetches.
  if (!Object.is(paramState.conversationId, conversationId) || !Object.is(paramState.paramsRef, props.params)) {
    setParamState(reconcileWorkbenchParamState(paramState, conversationId, props.params))
  }

  const activeWorktreeId = paramState.wt
  const activeSelection = useMemo<ChangesTargetSelection | undefined>(() => {
    if (activeWorktreeId !== undefined) return { kind: 'worktree', worktreeId: activeWorktreeId }
    if (conversationId !== undefined) return { kind: 'workspace', conversationId }
    return undefined
  }, [activeWorktreeId, conversationId])

  const model = useChangesInspectorModel({
    selection: activeSelection,
    worktreeScope: paramState.worktreeScope,
    workspaceScope: paramState.workspaceScope,
    ...(paramState.commit !== undefined ? { commit: paramState.commit } : {}),
    ...(paramState.base !== undefined ? { base: paramState.base } : {}),
    ...(paramState.file !== undefined ? { filePath: paramState.file } : {}),
    autoSelectFirstFile: false,
    searchQuery: paramState.searchQuery,
    ...(conversationId !== undefined ? { fallbackConversationId: conversationId, resetKey: conversationId } : {}),
  })

  const {
    worktreeEnabled,
    worktrees,
    activeScope,
    effectiveWorkspaceScope,
    effectiveBase,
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

  const conversationWorktrees = useMemo(
    () => (worktreeEnabled ? filterActiveWorktreesForConversation(worktrees, conversationId) : []),
    [worktreeEnabled, worktrees, conversationId],
  )

  const showTargetSelector = conversationWorktrees.length > 0 || activeWorktreeId !== undefined
  const targetSelectValue = activeWorktreeId !== undefined ? `wt:${activeWorktreeId}` : CURRENT_WORKSPACE_VALUE
  const targetOptions = useMemo<SelectOption<string>[]>(() => {
    if (!showTargetSelector) return []
    const opts: SelectOption<string>[] = [
      {
        value: CURRENT_WORKSPACE_VALUE,
        label: t(CHG_COPY.workbenchCurrentWorkspace),
        icon: 'folder',
      },
    ]
    const seen = new Set<string>()
    for (const wt of conversationWorktrees) {
      const value = `wt:${wt.id}`
      seen.add(value)
      opts.push({
        value,
        label: formatWorktreeBranchLabel(wt),
        icon: 'git-branch',
        meta: wt.nodeId && wt.nodeId !== 'local' ? wt.nodeId : 'worktree',
      })
    }
    if (activeWorktreeId !== undefined && !seen.has(`wt:${activeWorktreeId}`)) {
      opts.push({
        value: `wt:${activeWorktreeId}`,
        label: activeWorktreeId,
        icon: 'git-branch',
        meta: 'worktree',
      })
    }
    return opts
  }, [showTargetSelector, conversationWorktrees, activeWorktreeId, locale])

  const handleOpenSplit = (): void => {
    const commitParam =
      activeWorktreeId !== undefined
        ? (paramState.worktreeScope === 'committed' ? paramState.commit : undefined)
        : (effectiveWorkspaceScope === 'commit' ? (paramState.commit ?? activeSelectedCommit) : undefined)
    const target =
      activeWorktreeId !== undefined
        ? buildChangesScreenTarget({
            wt: activeWorktreeId,
            ...(paramState.worktreeScope !== 'all' ? { scope: paramState.worktreeScope } : {}),
            ...(commitParam !== undefined ? { commit: commitParam } : {}),
            ...(selectedFileEntry !== undefined ? { file: selectedFileEntry.path } : {}),
          })
        : buildChangesScreenTarget({
            conv: conversationId,
            ...(effectiveWorkspaceScope !== 'working' ? { scope: effectiveWorkspaceScope } : {}),
            ...(commitParam !== undefined ? { commit: commitParam } : {}),
            ...(effectiveWorkspaceScope === 'since' && effectiveBase !== undefined ? { base: effectiveBase } : {}),
            ...(selectedFileEntry !== undefined ? { file: selectedFileEntry.path } : {}),
          })
    ctx.closeWorkbench()
    ctx.openSplitScreen(target)
  }

  if (activeSelection === undefined) {
    return (
      <div className="chg-wb-panel">
        <EmptyState compact title={t(CHG_COPY.noTargetTitle)} />
      </div>
    )
  }

  const visibleFiles = filteredFiles.slice(0, MAX_WORKBENCH_FILES)

  return (
    <div className="chg-wb-panel">
      <div className="chg-wb-bar">
        <SegmentedControl
          size="sm"
          aria-label="Diff scope"
          value={activeScope}
          items={scopeSegmentItems}
          onValueChange={(nextScope) => {
            setParamState((prev) => {
              if (prev.wt !== undefined) {
                const nextWtScope = nextScope as WorktreeDiffScope
                return {
                  ...prev,
                  searchQuery: '',
                  file: undefined,
                  worktreeScope: nextWtScope,
                  commit: nextWtScope === 'committed' ? prev.commit : undefined,
                }
              }
              const nextWsScope = nextScope as WorkspaceDiffScope
              return {
                ...prev,
                searchQuery: '',
                file: undefined,
                workspaceScope: nextWsScope,
                commit: nextWsScope === 'commit' ? (prev.commit ?? activeCommits[0]?.oid) : undefined,
                base: nextWsScope === 'since' ? prev.base : undefined,
              }
            })
          }}
        />
        <div className="chg-wb-bar-actions">
          <IconButton
            size="sm"
            variant="ghost"
            icon="rotate-cw"
            pending={summaryLoading}
            label={t(CHG_COPY.refresh)}
            onClick={refresh}
          />
          <IconButton
            size="sm"
            variant="ghost"
            icon="columns"
            label={t(CHG_COPY.expandSplit)}
            onClick={handleOpenSplit}
          />
        </div>
      </div>

      {showTargetSelector || (showCommitSelector && commitOptions.length > 0) ? (
        <div className="chg-wb-controls-row">
          {showTargetSelector ? (
            <Select
              size="sm"
              aria-label={t(CHG_COPY.workbenchTargetLabel)}
              value={targetSelectValue}
              options={targetOptions}
              onChange={(ev) => {
                const next = ev.target.value
                setParamState((prev) => {
                  if (next === CURRENT_WORKSPACE_VALUE) {
                    return {
                      ...prev,
                      wt: undefined,
                      commit: undefined,
                      base: undefined,
                      file: undefined,
                      searchQuery: '',
                    }
                  }
                  if (next.startsWith('wt:')) {
                    return {
                      ...prev,
                      wt: next.slice(3),
                      worktreeScope: 'all',
                      commit: undefined,
                      base: undefined,
                      file: undefined,
                      searchQuery: '',
                    }
                  }
                  return prev
                })
              }}
            />
          ) : null}
          {showCommitSelector && commitOptions.length > 0 ? (
            <Select
              size="sm"
              aria-label={t(CHG_COPY.commitSelectLabel)}
              value={commitSelectValue}
              options={commitOptions}
              onChange={(ev) => {
                const next = ev.target.value
                setParamState((prev) => ({
                  ...prev,
                  searchQuery: '',
                  file: undefined,
                  base: prev.wt === undefined ? undefined : prev.base,
                  commit: prev.wt !== undefined && next === ALL_COMMITTED_VALUE ? undefined : next,
                }))
              }}
            />
          ) : null}
        </div>
      ) : null}

      {hasReadySummary ? (
        <div className="chg-wb-meta-row">
          {currentWorktree !== undefined && currentWorktree.exists ? (
            <>
              <Badge tone="neutral" icon="git-branch" className="mono">
                {currentWorktree.currentBranch ?? currentWorktree.record.branch}
              </Badge>
              <span className="mono tabular-nums text-muted">
                {chgSummaryText(
                  currentWorktree.summary.totalFiles,
                  currentWorktree.summary.additions,
                  currentWorktree.summary.deletions,
                  locale,
                )}
              </span>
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
            </>
          ) : null}

          {currentWorkspace !== undefined && currentWorkspace.isGitRepo ? (
            <>
              <Badge tone="neutral" icon="git-branch" className="mono">
                {currentWorkspace.currentBranch}
              </Badge>
              <span className="mono tabular-nums text-muted">
                {chgSummaryText(
                  currentWorkspace.summary.totalFiles,
                  currentWorkspace.summary.additions,
                  currentWorkspace.summary.deletions,
                  locale,
                )}
              </span>
              {currentWorkspace.commitsAheadOfUpstream !== undefined && currentWorkspace.commitsAheadOfUpstream > 0 ? (
                <Badge tone="accent">{chgUnpushedBadge(currentWorkspace.commitsAheadOfUpstream, locale)}</Badge>
              ) : null}
              {currentWorkspace.summary.untrackedCount > 0 ? (
                <Badge tone="neutral">{chgUntrackedBadge(currentWorkspace.summary.untrackedCount, locale)}</Badge>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      {isSummaryInitialLoading ? (
        <LoadingState label={t(CHG_COPY.loadingSummary)} />
      ) : summaryError !== undefined ? (
        <Callout tone="err">
          <Stack gap="xs" align="start">
            <div className="break-word">{summaryError}</div>
            <Button variant="secondary" size="xs" icon="rotate-cw" onClick={refresh}>
              {t(CHG_COPY.retry)}
            </Button>
          </Stack>
        </Callout>
      ) : isNonGitWorkspace && currentWorkspace !== undefined && !currentWorkspace.isGitRepo ? (
        <EmptyState
          compact
          icon="folder"
          title={t(CHG_COPY.notGitTitle)}
          hint={currentWorkspace.nonGitReason === 'bare_repository' ? t(CHG_COPY.bareRepoBody) : t(CHG_COPY.notGitBody)}
        />
      ) : isUnavailableWorktree && currentWorktree !== undefined ? (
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
      ) : hasReadySummary ? (
        <>
          {showSearch ? (
            <SearchBox
              size="sm"
              surface="subtle"
              value={paramState.searchQuery}
              onChange={(nextQuery) => setParamState((prev) => ({ ...prev, searchQuery: nextQuery }))}
              placeholder={t(CHG_COPY.searchFiles)}
              ariaLabel={t(CHG_COPY.searchFiles)}
            />
          ) : null}

          {activeFiles.length === 0 ? (
            activeWorktreeId === undefined && effectiveWorkspaceScope === 'working' && activeCommits.length > 0 ? (
              <EmptyState
                compact
                title={t(CHG_COPY.workbenchNoChanges)}
                action={
                  <Button
                    variant="secondary"
                    size="xs"
                    icon="git-commit"
                    onClick={() => {
                      setParamState((prev) => ({
                        ...prev,
                        file: undefined,
                        searchQuery: '',
                        workspaceScope: 'commit',
                        commit: activeCommits[0]!.oid,
                        base: undefined,
                      }))
                    }}
                  >
                    {t(CHG_COPY.workbenchViewCommits)}
                  </Button>
                }
              />
            ) : (
              <EmptyState compact title={t(CHG_COPY.noFiles)} />
            )
          ) : filteredFiles.length === 0 ? (
            <EmptyState compact title={t(CHG_COPY.noMatchingFiles)} />
          ) : (
            <div className="chg-wb-files">
              {visibleFiles.map((f) => {
                const isExpanded = selectedFileEntry?.path === f.path
                const { dir, name } = splitFilePath(f.path)
                const fullPathTitle = f.oldPath ? `${f.oldPath} -> ${f.path}` : f.path
                return (
                  <div
                    key={f.path}
                    className={`chg-wb-file-item${isExpanded ? ' is-expanded' : ''}`}
                  >
                    <button
                      type="button"
                      className={`chg-file-row${isExpanded ? ' is-selected' : ''}`}
                      aria-expanded={isExpanded}
                      onClick={() =>
                        setParamState((prev) => ({
                          ...prev,
                          file: prev.file === f.path ? undefined : f.path,
                        }))
                      }
                    >
                      <HelmxIcon
                        name={isExpanded ? 'chevron-down' : 'chevron-right'}
                        size={12}
                        className="chg-wb-chevron"
                      />
                      <span className={`chg-status-glyph chg-status-${f.status}`}>{f.status}</span>
                      <span className="chg-file-name-wrap" title={fullPathTitle}>
                        <span className="chg-file-name">{name}</span>
                        {dir !== '' ? <span className="chg-file-dir mono">{dir}</span> : null}
                      </span>
                      <span className="chg-file-stats mono tabular-nums">
                        {f.binary ? (
                          <span className="text-muted">BIN</span>
                        ) : f.untracked ? (
                          <span className="chg-stat-add">NEW</span>
                        ) : (
                          <>
                            {f.additions > 0 ? <span className="chg-stat-add">{`+${f.additions}`}</span> : null}
                            {f.deletions > 0 ? <span className="chg-stat-del">{`−${f.deletions}`}</span> : null}
                          </>
                        )}
                      </span>
                    </button>
                    {isExpanded ? (
                      <div className="chg-wb-diff-drawer">
                        <div className="chg-wb-diff-bar">
                          <span className="chg-wb-diff-path mono" title={fullPathTitle}>
                            {fullPathTitle}
                          </span>
                          <div className="chg-wb-diff-actions">
                            <IconButton
                              variant="ghost"
                              size="xs"
                              icon="wrap-text"
                              active={wrapLines}
                              label={t(wrapLines ? CHG_COPY.unwrapLines : CHG_COPY.wrapLines)}
                              onClick={() => setWrapLines((v) => !v)}
                            />
                            <CopyButton text={f.path} className="btn btn-ghost btn-icon-xs" />
                          </div>
                        </div>
                        <DiffContent
                          filePath={f.path}
                          status={f.status}
                          loading={fileLoading}
                          error={fileError}
                          result={activeFileResult}
                          diffBase={activeDiffBase}
                          baseCommit={activeBaseCommit}
                          selectedCommit={activeSelectedCommit}
                          wrapLines={wrapLines}
                          onRetry={() => void reloadSelectedFile(true)}
                          stateClassName="chg-wb-diff-state"
                        />
                      </div>
                    ) : null}
                  </div>
                )
              })}
              {filteredFiles.length > MAX_WORKBENCH_FILES || isFilesTruncated ? (
                <div className="chg-files-truncated-note">{t(CHG_COPY.workbenchTruncatedHint)}</div>
              ) : null}
            </div>
          )}
        </>
      ) : null}
    </div>
  )
}
