/**
 * Shared read-only Git diff inspection state machine for `builtin:changes`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatCompactTimestamp, resolveLocalizedText, type LocalizedText, type SelectOption } from '@helmx/ui'
import { useConversation, usePluginContext, usePluginLocale, usePlugins } from '@helmx/plugin-client'
import type { GitDiffFileResult, WorkspaceInspectResult, WorktreeDiffScope } from '../../contracts-types.js'
import { CHG_COPY, chgTurnOptionLabel } from './copy.ts'
import {
  buildFileCacheKey, filterFiles, parseGitDiffFileResult, parseWorkspaceInspectResult,
  parseWorktreeInspectResult, parseWorktreeListResult, resolveRepoRelativeFilePath,
  type ChangesFileResult, type ChangesTargetSelection, type ManagedWorktreeSummaryView, type WorktreeInspectView,
} from './diff-model.ts'
import {
  ALL_COMMITTED_VALUE, MAX_FILE_CACHE_ENTRIES, SEARCH_VISIBILITY_THRESHOLD, WORKTREE_PLUGIN_ID,
  buildInspectFileRequest, buildInspectSummaryRequest, buildSummaryScopeKey, filterActiveWorktreesForConversation,
  formatChangesActionError, formatTargetKey, getBoundedCacheEntry, hasConversationSettled,
  putBoundedCacheEntry, resolveEffectiveChangesScope, toGitWorkspaceScope,
  type ChangesActionRequest, type ChangesWorkbenchScope, type WatchedConversationSnapshot,
} from './inspector-helpers.ts'
import { extractConversationTurnChanges, findTurnChangeGroup, normalizeTurnFilePath } from './turn-changes-model.ts'

export interface UseChangesInspectorModelOptions {
  selection: ChangesTargetSelection | undefined
  worktreeScope: WorktreeDiffScope
  workspaceScope: ChangesWorkbenchScope
  commit?: string; base?: string; turnEntryId?: string; filePath?: string
  autoSelectFirstFile: boolean
  searchQuery: string
  fallbackConversationId?: number
  resetKey?: string | number
}

export interface ChangesInspectorModel extends ReturnType<typeof useChangesInspectorModel> {}

interface Inspection<T> {
  request: ChangesActionRequest
  parse: (raw: unknown) => T | undefined
  invalid: LocalizedText
}

// Retain the last success across refreshes. A disabled turn scope can reuse the working summary.
function useInspection<T>(key: string, query: Inspection<T> | undefined, resetKey: string | number | undefined,
  options: { revision?: number; cache?: Map<string, T>; clear?: boolean }) {
  const { revision, cache, clear } = options
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const ctxRef = useRef(ctx)
  ctxRef.current = ctx
  const gen = useRef(0)
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<{ key: string; data: T }>()
  const [failure, setFailure] = useState<{ key: string; error: LocalizedText }>()
  useEffect(() => {
    setResult(undefined)
    setFailure(undefined)
  }, [resetKey])
  const reload = useCallback(async (bypassCache = false) => {
    const current = ++gen.current
    setFailure(undefined)
    const cached = query && cache && !bypassCache ? getBoundedCacheEntry(cache, key) : undefined
    if (!query || cached !== undefined) {
      if (clear) setResult(undefined)
      else if (cached !== undefined) setResult({ key, data: cached })
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const { actionId, input, pluginId } = query.request
      const raw = await ctxRef.current.callAction(actionId, input, pluginId ? { pluginId } : undefined)
      if (current !== gen.current) return
      const data = query.parse(raw)
      if (data === undefined) setFailure({ key, error: query.invalid })
      else {
        if (cache) putBoundedCacheEntry(cache, key, data, MAX_FILE_CACHE_ENTRIES)
        setResult({ key, data })
      }
    } catch (err) {
      if (current === gen.current) setFailure({ key, error: formatChangesActionError(err) })
    } finally {
      if (current === gen.current) setLoading(false)
    }
  }, [key, query, cache, clear])
  useEffect(() => {
    void reload()
    return () => { gen.current += 1 }
  }, [reload, revision])
  const error = failure?.key === key ? resolveLocalizedText(failure.error, locale) : undefined
  return { loading, error, reload, data: result?.key === key ? result.data : undefined }
}

export function useChangesInspectorModel(options: UseChangesInspectorModelOptions) {
  const { selection, worktreeScope, workspaceScope, commit, base, turnEntryId, filePath, autoSelectFirstFile, searchQuery, fallbackConversationId, resetKey } = options
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const { plugins } = usePlugins()

  const worktreeEnabled = useMemo(
    () => plugins.some((p) => p.id === WORKTREE_PLUGIN_ID && p.enabled && (p.status === undefined || p.status === 'active')),
    [plugins],
  )

  const selKind = selection?.kind
  const selWtId = selection?.kind === 'worktree' ? selection.worktreeId : undefined
  const selConvId = selection?.kind === 'workspace' ? selection.conversationId : undefined
  const selTermId = selection?.kind === 'workspace' ? selection.terminalId : undefined

  const stableSelection = useMemo<ChangesTargetSelection | undefined>(() => {
    if (selKind === 'worktree' && selWtId !== undefined) return { kind: 'worktree', worktreeId: selWtId }
    if (selKind === 'workspace' && selTermId !== undefined) return { kind: 'workspace', terminalId: selTermId }
    if (selKind === 'workspace' && selConvId !== undefined) return { kind: 'workspace', conversationId: selConvId }
    return undefined
  }, [selKind, selWtId, selConvId, selTermId])

  const targetKey = formatTargetKey(stableSelection)
  const effectiveWorkspaceScope = resolveEffectiveChangesScope(workspaceScope, base)
  const isTurnScope = stableSelection?.kind === 'workspace' && stableSelection.conversationId !== undefined && effectiveWorkspaceScope === 'turn'
  const gitWorkspaceScope = toGitWorkspaceScope(effectiveWorkspaceScope)
  const activeScope: WorktreeDiffScope | ChangesWorkbenchScope = stableSelection?.kind === 'worktree' ? worktreeScope : effectiveWorkspaceScope
  const effectiveCommit = stableSelection?.kind === 'worktree' ? (worktreeScope === 'committed' ? commit : undefined) : (effectiveWorkspaceScope === 'commit' ? commit : undefined)
  const effectiveBase = stableSelection?.kind === 'workspace' && effectiveWorkspaceScope === 'since' ? base : undefined
  const summaryScopeKey = buildSummaryScopeKey({ targetKey, scope: isTurnScope ? 'working' : activeScope, commit: effectiveCommit, base: effectiveBase })

  const [refreshSeq, setRefreshSeq] = useState(0)
  const [worktrees, setWorktrees] = useState<ManagedWorktreeSummaryView[]>([])
  const ctxRef = useRef(ctx)
  ctxRef.current = ctx
  const fileCacheRef = useRef<Map<string, GitDiffFileResult>>(new Map())
  const prevWatchedRef = useRef<WatchedConversationSnapshot>({})
  const prevResetKey = useRef(resetKey)

  useEffect(() => {
    if (Object.is(prevResetKey.current, resetKey)) return
    prevResetKey.current = resetKey
    fileCacheRef.current.clear()
    prevWatchedRef.current = {}
    setWorktrees([])
  }, [resetKey])

  const hasSelection = stableSelection !== undefined
  useEffect(() => {
    if (!worktreeEnabled || !hasSelection) { setWorktrees([]); return }
    let active = true
    void ctxRef.current.callAction('list_worktrees', {}, { pluginId: WORKTREE_PLUGIN_ID })
      .then(raw => { if (active) setWorktrees(parseWorktreeListResult(raw)) })
      .catch(() => { if (active) setWorktrees([]) })
    return () => { active = false }
  }, [worktreeEnabled, hasSelection, refreshSeq, resetKey])

  const target = useMemo(() => stableSelection && !isTurnScope ? {
    selection: stableSelection, worktreeScope, workspaceScope: gitWorkspaceScope, commit: effectiveCommit, base: effectiveBase,
  } : undefined, [stableSelection, isTurnScope, worktreeScope, gitWorkspaceScope, effectiveCommit, effectiveBase])
  const summaryQuery = useMemo(() => {
    if (!target) return undefined
    const request = buildInspectSummaryRequest(target)
    return target.selection.kind === 'worktree'
      ? { request, parse: parseWorktreeInspectResult, invalid: CHG_COPY.invalidWorktreeResponse }
      : { request, parse: parseWorkspaceInspectResult, invalid: CHG_COPY.invalidWorkspaceResponse }
  }, [target, resetKey])
  const summary = useInspection<WorktreeInspectView | WorkspaceInspectResult>(summaryScopeKey, summaryQuery, resetKey, { revision: refreshSeq, clear: !hasSelection })
  const { loading: summaryLoading, data } = summary
  const currentWorktree = data && 'record' in data ? data : undefined
  const currentWorkspace = data && 'isGitRepo' in data ? data : undefined
  const readyWorktree = currentWorktree?.exists ? currentWorktree : undefined
  const readyWorkspace = currentWorkspace?.isGitRepo ? currentWorkspace : undefined
  const readySummary = readyWorktree ?? readyWorkspace

  const matchedWorktreeRecord = useMemo(
    () => (stableSelection?.kind === 'worktree' ? (currentWorktree?.record ?? worktrees.find((w) => w.id === stableSelection.worktreeId)) : undefined),
    [stableSelection, currentWorktree, worktrees],
  )
  const scopedConversationId = useMemo(() => {
    if (stableSelection?.kind === 'workspace') return stableSelection.conversationId
    if (matchedWorktreeRecord) {
      if (matchedWorktreeRecord.parentConversationId > 0) return matchedWorktreeRecord.parentConversationId
      if ((matchedWorktreeRecord.conversationId ?? 0) > 0) return matchedWorktreeRecord.conversationId
    }
    return fallbackConversationId
  }, [stableSelection, matchedWorktreeRecord, fallbackConversationId])

  const scopedWorktrees = useMemo(() => (worktreeEnabled ? filterActiveWorktreesForConversation(worktrees, scopedConversationId) : []), [worktreeEnabled, worktrees, scopedConversationId])
  const watchedConvId = stableSelection?.kind === 'workspace' ? stableSelection.conversationId : (currentWorktree?.record.conversationId ?? fallbackConversationId)
  // 会话工作区下始终读取（有界窗口的）会话详情：按轮视图依赖它，同时用来判断「按轮」筛选是否有效。
  const watchedConv = useConversation(watchedConvId, { includeDetail: isTurnScope || stableSelection?.kind === 'workspace' })

  const refresh = useCallback((): void => {
    fileCacheRef.current.clear()
    if (isTurnScope) watchedConv.reload()
    setRefreshSeq((n) => n + 1)
  }, [isTurnScope, watchedConv])

  useEffect(() => {
    if (watchedConvId === undefined) { prevWatchedRef.current = {}; return }
    const summary = watchedConv.summary
    if (!summary) return
    const nextSnap = { id: watchedConvId, status: summary.status, completionSeq: summary.completionSeq }
    if (hasConversationSettled(prevWatchedRef.current, nextSnap)) { fileCacheRef.current.clear(); setRefreshSeq((n) => n + 1) }
    prevWatchedRef.current = nextSnap
  }, [watchedConvId, watchedConv.summary])

  const turnWorkspaceCwd = watchedConv.summary?.cwd ?? currentWorkspace?.cwd ?? readyWorkspace?.repoRoot
  const turnChanges = useMemo(() => (watchedConv.detail !== undefined ? extractConversationTurnChanges(watchedConv.detail.entries, turnWorkspaceCwd) : []), [watchedConv.detail, turnWorkspaceCwd])
  const selectedTurnGroup = useMemo(() => (isTurnScope ? findTurnChangeGroup(turnChanges, turnEntryId) : undefined), [isTurnScope, turnChanges, turnEntryId])

  const isUnavailableWorktree = currentWorktree !== undefined && !currentWorktree.exists
  const isNonGitWorkspace = !isTurnScope && currentWorkspace !== undefined && !currentWorkspace.isGitRepo
  const isTurnLoading = isTurnScope && watchedConv.detail === undefined && watchedConv.loadError === undefined
  const isTurnEmpty = isTurnScope && watchedConv.detail !== undefined && turnChanges.length === 0
  const hasReadySummary = isTurnScope ? watchedConv.detail !== undefined : readySummary !== undefined
  const isSummaryInitialLoading = isTurnScope ? isTurnLoading : (summaryLoading && currentWorktree === undefined && currentWorkspace === undefined)
  const isFilesTruncated = !isTurnScope && Boolean(readySummary?.filesTruncated)

  const activeFiles = useMemo(() => (isTurnScope ? (selectedTurnGroup?.files ?? []) : (readySummary?.files ?? [])), [isTurnScope, selectedTurnGroup, readySummary])
  const filteredFiles = useMemo(() => filterFiles(activeFiles, searchQuery), [activeFiles, searchQuery])
  const activeCommits = useMemo(() => readySummary?.commits ?? [], [readySummary])
  const showSearch = activeFiles.length >= SEARCH_VISIBILITY_THRESHOLD || searchQuery !== ''

  const explicitFile = useMemo(() => {
    if (filePath === undefined) return undefined
    const direct = activeFiles.find((f) => f.path === filePath)
    if (direct !== undefined) return direct
    if (isTurnScope) {
      const normalized = normalizeTurnFilePath(filePath, turnWorkspaceCwd).path
      return normalized !== filePath ? activeFiles.find((f) => f.path === normalized) : undefined
    }
    if (currentWorkspace?.isGitRepo) {
      const repoRel = resolveRepoRelativeFilePath({ repoRoot: currentWorkspace.repoRoot, cwd: currentWorkspace.cwd, path: filePath })
      if (repoRel !== undefined) return activeFiles.find((f) => f.path === repoRel)
    }
    return undefined
  }, [activeFiles, filePath, isTurnScope, turnWorkspaceCwd, currentWorkspace])

  const isExplicitFileMissing = filePath !== undefined && hasReadySummary && activeFiles.length > 0 && explicitFile === undefined
  const selectedFileEntry = useMemo(() => {
    if (filePath !== undefined && explicitFile === undefined) return undefined
    if (!autoSelectFirstFile) return explicitFile
    return activeFiles.length === 0 ? undefined : (explicitFile ?? filteredFiles[0] ?? activeFiles[0])
  }, [autoSelectFirstFile, activeFiles, explicitFile, filePath, filteredFiles])
  const selectedFileOutsideCwd = isTurnScope && selectedFileEntry !== undefined && (selectedTurnGroup?.fileOutsideCwd.has(selectedFileEntry.path) ?? false)

  const fileOpenTarget = useMemo<{ conversationId?: number; rootPath?: string }>(() => {
    if (currentWorktree?.exists) {
      const rootPath = currentWorktree.record.path
      if ((currentWorktree.record.conversationId ?? 0) > 0) return { conversationId: currentWorktree.record.conversationId, rootPath }
      const wtNode = currentWorktree.record.nodeId || 'local', watchedNode = watchedConv.summary?.nodeId || 'local'
      return scopedConversationId !== undefined && watchedConv.summary !== undefined && watchedNode === wtNode ? { conversationId: scopedConversationId, rootPath } : {}
    }
    if (stableSelection?.kind === 'workspace' && stableSelection.conversationId !== undefined) {
      if (isTurnScope) return { conversationId: stableSelection.conversationId, ...(turnWorkspaceCwd !== undefined ? { rootPath: turnWorkspaceCwd } : {}) }
      if (currentWorkspace?.isGitRepo) return { conversationId: stableSelection.conversationId, rootPath: currentWorkspace.repoRoot }
    }
    return {}
  }, [currentWorktree, currentWorkspace, isTurnScope, scopedConversationId, stableSelection, turnWorkspaceCwd, watchedConv.summary])

  const activeFileCacheKey =
    !isTurnScope && stableSelection && selectedFileEntry
      ? buildFileCacheKey({
          targetKey, head: readySummary?.currentHead, dirtyCount: readySummary?.summary.dirtyFileCount ?? 0,
          scope: activeScope, commit: effectiveCommit, base: effectiveBase, filePath: selectedFileEntry.path, refreshSeq,
        })
      : ''

  const selectedFilePath = selectedFileEntry?.path
  const selectedFileOldPath = selectedFileEntry?.oldPath

  const fileQuery = useMemo(() => target && selectedFilePath && activeFileCacheKey && hasReadySummary ? {
    request: buildInspectFileRequest({ ...target, filePath: selectedFilePath, oldPath: selectedFileOldPath }),
    parse: parseGitDiffFileResult, invalid: CHG_COPY.invalidFileResponse,
  } : undefined, [target, selectedFilePath, selectedFileOldPath, activeFileCacheKey, hasReadySummary])
  const file = useInspection(activeFileCacheKey, fileQuery, resetKey, { cache: fileCacheRef.current })
  const { loading: fileLoading, reload: reloadSelectedFile } = file
  const activeFileResult: ChangesFileResult | undefined = isTurnScope
    ? (selectedFileEntry !== undefined ? selectedTurnGroup?.fileResults.get(selectedFileEntry.path) : undefined)
    : file.data
  const activeDiffBase = currentWorktree?.diffBase ?? readyWorkspace?.diffBase ?? 'HEAD'
  const activeBaseCommit = currentWorktree?.record.baseCommit ?? readyWorkspace?.baseCommit
  const activeSelectedCommit = currentWorktree?.selectedCommit ?? readyWorkspace?.selectedCommit
  const summaryError = isTurnScope ? watchedConv.loadError : summary.error
  const fileError = isTurnScope ? undefined : file.error
  const workspaceHasUnpushed = readyWorkspace?.upstream !== undefined && (readyWorkspace.commitsAheadOfUpstream ?? 0) > 0

  // 只收无效筛选：按轮视图仅在会话详情完整（无未加载的更早历史）且确无任何文件改动时才隐藏入口，提交列表为空时隐藏「提交」；当前生效的范围始终保留。
  const turnScopeIneffective = watchedConv.detail !== undefined && !watchedConv.detail.nextCursor && turnChanges.length === 0
  // 按轮视图不加载工作区/工作树摘要，此时提交列表未知，按「可能有效」保留入口。
  const commitScopeIneffective = !isTurnScope && hasReadySummary && activeCommits.length === 0
  const scopeSegmentItems = useMemo(() => {
    const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
    if (stableSelection?.kind === 'worktree') {
      return [
        { value: 'all', label: t(CHG_COPY.scopeAll) },
        ...(commitScopeIneffective && worktreeScope !== 'committed' ? [] : [{ value: 'committed', label: t(CHG_COPY.scopeCommitted) }]),
        { value: 'uncommitted', label: t(CHG_COPY.scopeUncommitted) },
      ]
    }
    const showTurn = stableSelection?.kind === 'workspace' && stableSelection.conversationId !== undefined && (effectiveWorkspaceScope === 'turn' || !turnScopeIneffective)
    return [
      { value: 'working', label: t(CHG_COPY.scopeWorking) },
      ...(showTurn ? [{ value: 'turn', label: t(CHG_COPY.scopeTurn) }] : []),
      ...(workspaceHasUnpushed || effectiveWorkspaceScope === 'unpushed' ? [{ value: 'unpushed', label: t(CHG_COPY.scopeUnpushed) }] : []),
      ...(commitScopeIneffective && effectiveWorkspaceScope !== 'commit' ? [] : [{ value: 'commit', label: t(CHG_COPY.scopeCommit) }]),
      ...(effectiveWorkspaceScope === 'since' && effectiveBase !== undefined ? [{ value: 'since', label: t(CHG_COPY.scopeSince) }] : []),
    ]
  }, [stableSelection?.kind, selConvId, workspaceHasUnpushed, effectiveWorkspaceScope, effectiveBase, locale, turnScopeIneffective, commitScopeIneffective, worktreeScope])

  const turnOptions = useMemo<SelectOption<string>[]>(
    () => (!isTurnScope || turnChanges.length === 0 ? [] : [...turnChanges].reverse().map((g) => ({
      value: String(g.turnEntryId), label: chgTurnOptionLabel(g.turnNumber, g.additions, g.deletions, locale), icon: 'history',
      ...(g.promptPreview !== undefined ? { meta: g.promptPreview } : {}),
    }))),
    [isTurnScope, turnChanges, locale],
  )
  const turnSelectValue = selectedTurnGroup !== undefined ? String(selectedTurnGroup.turnEntryId) : ''
  const showCommitSelector = !isTurnScope && activeCommits.length > 0 && ((stableSelection?.kind === 'worktree' && worktreeScope === 'committed') || (stableSelection?.kind === 'workspace' && effectiveWorkspaceScope === 'commit'))

  const commitOptions = useMemo<SelectOption<string>[]>(() => {
    if (!showCommitSelector) return []
    const entries: SelectOption<string>[] = activeCommits.map((c) => ({
      value: c.oid, label: `${c.shortOid} · ${c.subject}`, icon: 'git-commit', meta: c.committedAt > 0 ? formatCompactTimestamp(c.committedAt) : undefined,
    }))
    return stableSelection?.kind === 'worktree'
      ? [{ value: ALL_COMMITTED_VALUE, label: resolveLocalizedText(CHG_COPY.allCommittedFilter, locale), icon: 'git-branch' }, ...entries]
      : entries
  }, [showCommitSelector, activeCommits, stableSelection?.kind, locale])

  const commitSelectValue = stableSelection?.kind === 'worktree' ? (activeSelectedCommit ?? effectiveCommit ?? ALL_COMMITTED_VALUE) : (activeSelectedCommit ?? effectiveCommit ?? activeCommits[0]?.oid ?? '')

  return {
    worktreeEnabled, worktrees, scopedWorktrees, scopedConversationId,
    fileOpenConversationId: fileOpenTarget.conversationId, fileOpenRootPath: fileOpenTarget.rootPath,
    targetKey, activeScope, effectiveWorkspaceScope, effectiveCommit, effectiveBase,
    isTurnScope, turnChanges, selectedTurnGroup, turnOptions, turnSelectValue, isTurnLoading, isTurnEmpty, selectedFileOutsideCwd,
    summaryScopeKey, summaryLoading, isSummaryInitialLoading, summaryError, currentWorktree, currentWorkspace,
    isUnavailableWorktree, isNonGitWorkspace, hasReadySummary, isFilesTruncated,
    activeFiles, filteredFiles, activeCommits, showSearch, explicitFile, requestedFilePath: filePath, isExplicitFileMissing, selectedFileEntry,
    activeFileCacheKey, fileLoading, fileError, activeFileResult, activeDiffBase, activeBaseCommit, activeSelectedCommit,
    scopeSegmentItems, showCommitSelector, commitOptions, commitSelectValue, refresh, reloadSelectedFile,
  }
}
