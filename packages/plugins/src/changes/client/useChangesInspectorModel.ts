/**
 * Shared read-only Git diff inspection state machine for `builtin:changes`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatCompactTimestamp, resolveLocalizedText, type LocalizedText, type SelectOption } from '@helmx/ui'
import { useConversation, usePluginContext, usePluginLocale, usePlugins, useTurnChanges } from '@helmx/plugin-client'
import type { GitDiffFileResult, WorkspaceInspectResult, WorktreeDiffScope } from '../../contracts-types.js'
import { CHG_COPY, chgTurnOptionLabel } from './copy.ts'
import {
  buildFileCacheKey, fileSelectionKey, filterFiles, parseGitDiffFileResult, parseWorkspaceInspectResult,
  parseWorktreeInspectResult, parseWorktreeListResult, resolveRepoRelativeFilePath,
  type ChangesFileEntry, type ChangesTargetSelection, type ManagedWorktreeSummaryView, type WorktreeInspectView,
} from './diff-model.ts'
import {
  ALL_COMMITTED_VALUE, MAX_FILE_CACHE_ENTRIES, SEARCH_VISIBILITY_THRESHOLD, WORKTREE_PLUGIN_ID,
  buildInspectFileRequest, buildInspectSummaryRequest, buildSummaryScopeKey, filterActiveWorktreesForConversation,
  formatChangesActionError, formatTargetKey, formatWorktreeBranchLabel, getBoundedCacheEntry, hasConversationSettled,
  putBoundedCacheEntry, resolveEffectiveChangesScope, toGitWorkspaceScope,
  type ChangesActionRequest, type ChangesWorkbenchScope, type WatchedConversationSnapshot,
} from './inspector-helpers.ts'
import { findTurnChangeGroup, turnFileEntries, turnReferenceTarget } from './turn-changes-model.ts'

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

export const CURRENT_WORKSPACE_VALUE = '__workspace__'

export function useInspectorTargets(model: ChangesInspectorModel, selection: ChangesTargetSelection | undefined, workbench?: { conversationId?: number }) {
  const locale = usePluginLocale()
  const { scopedConversationId, worktrees, scopedWorktrees, targetKey } = model
  const key = workbench && selection?.kind !== 'worktree' ? CURRENT_WORKSPACE_VALUE : targetKey
  const conversationId = workbench?.conversationId
  const panel = !!workbench
  const options = useMemo(() => {
    const rows: SelectOption<string>[] = []
    if (panel || scopedConversationId !== undefined) rows.push({
      value: panel ? CURRENT_WORKSPACE_VALUE : `conv:${scopedConversationId}`,
      label: resolveLocalizedText(CHG_COPY.workbenchCurrentWorkspace, locale), icon: 'folder',
      meta: panel ? undefined : `#${scopedConversationId}`,
    })
    // A panel stays bound to its host conversation. A screen can follow a worktree to its owner.
    const trees = panel ? filterActiveWorktreesForConversation(worktrees, conversationId) : scopedWorktrees
    const addTree = (wt: ManagedWorktreeSummaryView) => rows.push({
      value: `wt:${wt.id}`, label: formatWorktreeBranchLabel(wt), icon: 'git-branch',
      meta: wt.status === 'removed' ? 'removed' : panel && wt.nodeId !== 'local' ? wt.nodeId : 'worktree',
    })
    for (const tree of new Map(trees.map(wt => [wt.id, wt])).values()) addTree(tree)
    if (selection && !rows.some(row => row.value === key)) {
      if (selection.kind === 'worktree') {
        const label = selection.worktreeId
        const match = !panel && worktrees.find(wt => wt.id === label)
        if (match) addTree(match)
        else if (panel) rows.push({ value: key, label, icon: 'git-branch', meta: 'worktree' })
        else rows.unshift({ value: key, label, icon: 'git-branch' })
      } else if (selection.terminalId) rows.unshift({ value: key, label: selection.terminalId, icon: 'terminal' })
    }
    return rows
  }, [panel, conversationId, scopedConversationId, worktrees, scopedWorktrees, key, locale, selection])
  return { targetOptions: options, targetKey: key, showTargetSelector: options.length > 1 }
}

interface Inspection<T> {
  request: ChangesActionRequest
  parse: (raw: unknown) => T | undefined
  invalid?: LocalizedText
  conversationId?: number
}

// Retain the last success across refreshes. A disabled turn scope can reuse the working summary.
// The SDK query hook only addresses the active plugin. Inspectors also target worktree and explicit conversations.
export function useInspection<T>(key: string, query: Inspection<T> | undefined, options: {
  resetKey?: string | number; revision?: number; cache?: Map<string, T>; keepDisabled?: boolean
} = {}) {
  const { resetKey, revision, cache, keepDisabled } = options
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const [state, setState] = useState<{ key: string; resetKey?: string | number; loading: boolean; error?: LocalizedText; data?: T }>()
  const current = state?.key === key && state.resetKey === resetKey ? state : undefined
  const latest = useRef({ ctx, query })
  latest.current = { ctx, query }
  const generation = useRef(0)
  const identity = JSON.stringify(query?.request)
  const reload = useCallback(async (bypassCache = false) => {
    const { ctx, query } = latest.current
    const token = ++generation.current
    if (!query) {
      setState(prev => keepDisabled && prev ? { ...prev, loading: false, error: undefined } : undefined)
      return
    }
    const result = { key, resetKey, loading: false }
    const cached = cache && !bypassCache ? getBoundedCacheEntry(cache, key) : undefined
    if (cached !== undefined) return setState({ ...result, data: cached })
    setState(prev => ({ ...result, loading: true, data: prev?.key === key && prev.resetKey === resetKey ? prev.data : undefined }))
    const { actionId, input, pluginId } = query.request
    const scope = pluginId ? { pluginId } : query.conversationId ? { conversationId: query.conversationId } : undefined
    try {
      const raw = await ctx.callAction(actionId, input, scope)
      if (token !== generation.current) return
      const data = query.parse(raw)
      if (data !== undefined) {
        if (cache) putBoundedCacheEntry(cache, key, data, MAX_FILE_CACHE_ENTRIES)
        return setState({ ...result, data })
      }
      setState(prev => ({ ...prev, ...result, error: query.invalid }))
    } catch (err) {
      if (token === generation.current) setState(prev => ({ ...prev, ...result, error: formatChangesActionError(err) }))
    }
  }, [key, identity, resetKey, cache, keepDisabled])
  useEffect(() => {
    void reload()
    return () => { generation.current++ }
  }, [reload, revision])
  const error = current?.error !== undefined ? resolveLocalizedText(current.error, locale) : undefined
  return { loading: current?.loading ?? !!query, error, reload, data: current?.data }
}

const worktreeList = {
  request: { actionId: 'list_worktrees', input: {}, pluginId: WORKTREE_PLUGIN_ID }, parse: parseWorktreeListResult,
}
const emptyWorktrees: ManagedWorktreeSummaryView[] = []

export function useChangesInspectorModel(options: UseChangesInspectorModelOptions) {
  const { selection, worktreeScope, workspaceScope, commit, base, turnEntryId, filePath, autoSelectFirstFile, searchQuery, fallbackConversationId, resetKey } = options
  const locale = usePluginLocale()
  const { plugins, screens } = usePlugins()
  const worktreeEnabled = plugins.some(p => p.id === WORKTREE_PLUGIN_ID && p.enabled && (!p.status || p.status === 'active'))
  const selConvId = selection?.kind === 'workspace' ? selection.conversationId : undefined
  const targetKey = formatTargetKey(selection)
  const effectiveWorkspaceScope = resolveEffectiveChangesScope(workspaceScope, base)
  const isTurnScope = selection?.kind === 'workspace' && selection.conversationId !== undefined && effectiveWorkspaceScope === 'turn'
  const gitWorkspaceScope = toGitWorkspaceScope(effectiveWorkspaceScope)
  const activeScope: WorktreeDiffScope | ChangesWorkbenchScope = selection?.kind === 'worktree' ? worktreeScope : effectiveWorkspaceScope
  const effectiveCommit = selection?.kind === 'worktree' ? (worktreeScope === 'committed' ? commit : undefined) : (effectiveWorkspaceScope === 'commit' ? commit : undefined)
  const effectiveBase = selection?.kind === 'workspace' && effectiveWorkspaceScope === 'since' ? base : undefined
  const summaryScopeKey = buildSummaryScopeKey({ targetKey, scope: isTurnScope ? 'working' : activeScope, commit: effectiveCommit, base: effectiveBase })

  const [refreshSeq, setRefreshSeq] = useState(0)
  const fileCache = useMemo(() => new Map<string, GitDiffFileResult>(), [refreshSeq, resetKey])
  const previous = useRef<WatchedConversationSnapshot>({})
  const refreshOptions = { resetKey, revision: refreshSeq }
  const list = useInspection('worktrees', worktreeEnabled && selection ? worktreeList : undefined, refreshOptions)
  const worktrees = worktreeEnabled && selection && list.error === undefined ? list.data ?? emptyWorktrees : emptyWorktrees
  const target = selection && !isTurnScope ? {
    selection, worktreeScope, workspaceScope: gitWorkspaceScope, commit: effectiveCommit, base: effectiveBase,
  } : undefined
  const summary = useInspection<WorktreeInspectView | WorkspaceInspectResult>(summaryScopeKey, target && {
    request: buildInspectSummaryRequest(target),
    ...(selection?.kind === 'worktree'
      ? { parse: parseWorktreeInspectResult, invalid: CHG_COPY.invalidWorktreeResponse }
      : { parse: parseWorkspaceInspectResult, invalid: CHG_COPY.invalidWorkspaceResponse }),
  }, { ...refreshOptions, keepDisabled: isTurnScope })
  const { loading: summaryLoading, data } = summary
  const currentWorktree = data && 'record' in data ? data : undefined
  const currentWorkspace = data && 'isGitRepo' in data ? data : undefined
  const readyWorktree = currentWorktree?.exists ? currentWorktree : undefined
  const readyWorkspace = currentWorkspace?.isGitRepo ? currentWorkspace : undefined
  const readySummary = readyWorktree ?? readyWorkspace

  const matchedWorktreeRecord = useMemo(
    () => (selection?.kind === 'worktree' ? (currentWorktree?.record ?? worktrees.find((w) => w.id === selection.worktreeId)) : undefined),
    [selection, currentWorktree, worktrees],
  )
  const scopedConversationId = useMemo(() => {
    if (selection?.kind === 'workspace') return selection.conversationId
    if (matchedWorktreeRecord) {
      if (matchedWorktreeRecord.parentConversationId > 0) return matchedWorktreeRecord.parentConversationId
      if ((matchedWorktreeRecord.conversationId ?? 0) > 0) return matchedWorktreeRecord.conversationId
    }
    return fallbackConversationId
  }, [selection, matchedWorktreeRecord, fallbackConversationId])

  const scopedWorktrees = useMemo(() => (worktreeEnabled ? filterActiveWorktreesForConversation(worktrees, scopedConversationId) : []), [worktreeEnabled, worktrees, scopedConversationId])
  const watchedConvId = selection?.kind === 'workspace' ? selection.conversationId : (currentWorktree?.record.conversationId ?? fallbackConversationId)
  // 会话工作区下始终读取（有界窗口的）会话详情：按轮视图依赖它，同时用来判断「按轮」筛选是否有效。
  const watchedConv = useConversation(watchedConvId, { includeDetail: isTurnScope || selection?.kind === 'workspace' })

  const refresh = useCallback((): void => {
    if (isTurnScope) watchedConv.reload()
    setRefreshSeq((n) => n + 1)
  }, [isTurnScope, watchedConv])

  useEffect(() => { previous.current = {} }, [resetKey])
  useEffect(() => {
    if (watchedConvId === undefined) { previous.current = {}; return }
    const summary = watchedConv.summary
    if (!summary) return
    const nextSnap = { id: watchedConvId, status: summary.status, completionSeq: summary.completionSeq }
    if (hasConversationSettled(previous.current, nextSnap)) setRefreshSeq(n => n + 1)
    previous.current = nextSnap
  }, [watchedConvId, watchedConv.summary])

  const turnChanges = useTurnChanges(watchedConv.detail)
  const selectedTurnGroup = useMemo(() => (isTurnScope ? findTurnChangeGroup(turnChanges, turnEntryId) : undefined), [isTurnScope, turnChanges, turnEntryId])

  const isUnavailableWorktree = currentWorktree !== undefined && !currentWorktree.exists
  const isNonGitWorkspace = !isTurnScope && currentWorkspace !== undefined && !currentWorkspace.isGitRepo
  const isTurnLoading = isTurnScope && watchedConv.detail === undefined && watchedConv.loadError === undefined
  const isTurnEmpty = isTurnScope && watchedConv.detail !== undefined && turnChanges.length === 0
  const hasReadySummary = isTurnScope ? watchedConv.detail !== undefined : readySummary !== undefined
  const isSummaryInitialLoading = isTurnScope ? isTurnLoading : (summaryLoading && currentWorktree === undefined && currentWorkspace === undefined)
  const isFilesTruncated = !isTurnScope && Boolean(readySummary?.filesTruncated)

  const activeFiles = useMemo<ChangesFileEntry[]>(() => isTurnScope
    ? turnFileEntries(selectedTurnGroup?.files ?? [])
    : readySummary?.files ?? [], [isTurnScope, selectedTurnGroup, readySummary])
  const filteredFiles = useMemo(() => filterFiles(activeFiles, searchQuery), [activeFiles, searchQuery])
  const activeCommits = useMemo(() => readySummary?.commits ?? [], [readySummary])
  const showSearch = activeFiles.length >= SEARCH_VISIBILITY_THRESHOLD || searchQuery !== ''

  const explicitFile = useMemo(() => {
    if (filePath === undefined) return
    const direct = activeFiles.find(file => fileSelectionKey(file) === filePath)
    if (direct || isTurnScope || !readyWorkspace) return direct
    const relative = resolveRepoRelativeFilePath({ ...readyWorkspace, path: filePath })
    return activeFiles.find(file => file.path === relative)
  }, [activeFiles, filePath, isTurnScope, readyWorkspace])
  const isExplicitFileMissing = filePath !== undefined && hasReadySummary && activeFiles.length > 0 && !explicitFile
  const selectedFileEntry = filePath !== undefined || !autoSelectFirstFile ? explicitFile : filteredFiles[0] ?? activeFiles[0]
  const turnFile = selectedFileEntry?.turnFile
  const referenceTarget = turnFile?.reference && selConvId !== undefined ? turnReferenceTarget(turnFile.reference, selConvId, screens) : undefined
  const turnPreview = turnFile && selConvId !== undefined && selectedTurnGroup
    ? { file: turnFile, conversationId: selConvId, turnEntryId: selectedTurnGroup.turnEntryId } : undefined

  const fileOpenTarget = useMemo<{ conversationId?: number; rootPath?: string }>(() => {
    if (currentWorktree?.exists) {
      const rootPath = currentWorktree.record.path
      if ((currentWorktree.record.conversationId ?? 0) > 0) return { conversationId: currentWorktree.record.conversationId, rootPath }
      const wtNode = currentWorktree.record.nodeId || 'local', watchedNode = watchedConv.summary?.nodeId || 'local'
      return scopedConversationId !== undefined && watchedConv.summary !== undefined && watchedNode === wtNode ? { conversationId: scopedConversationId, rootPath } : {}
    }
    if (selection?.kind === 'workspace' && selection.conversationId !== undefined) {
      if (isTurnScope) {
        if (!turnFile || turnFile.reference) return {}
        const rootPath = turnFile.conversationId === selection.conversationId ? watchedConv.detail?.cwd : undefined
        return { conversationId: turnFile.conversationId, rootPath }
      }
      if (currentWorkspace?.isGitRepo) return { conversationId: selection.conversationId, rootPath: currentWorkspace.repoRoot }
    }
    return {}
  }, [currentWorktree, currentWorkspace, isTurnScope, scopedConversationId, selection, turnFile, watchedConv.detail?.cwd, watchedConv.summary])

  const activeFileCacheKey =
    !isTurnScope && selection && selectedFileEntry
      ? buildFileCacheKey({
          targetKey, head: readySummary?.currentHead, dirtyCount: readySummary?.summary.dirtyFileCount ?? 0,
          scope: activeScope, commit: effectiveCommit, base: effectiveBase, filePath: selectedFileEntry.path, refreshSeq,
        })
      : ''

  const file = useInspection(activeFileCacheKey, target && selectedFileEntry && hasReadySummary ? {
    request: buildInspectFileRequest({ ...target, filePath: selectedFileEntry.path, oldPath: selectedFileEntry.oldPath }),
    parse: parseGitDiffFileResult, invalid: CHG_COPY.invalidFileResponse,
  } : undefined, { resetKey, cache: fileCache })
  const { loading: fileLoading, reload: reloadSelectedFile } = file
  const activeFileResult = isTurnScope ? undefined : file.data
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
    if (selection?.kind === 'worktree') {
      return [
        { value: 'all', label: t(CHG_COPY.scopeAll) },
        ...(commitScopeIneffective && worktreeScope !== 'committed' ? [] : [{ value: 'committed', label: t(CHG_COPY.scopeCommitted) }]),
        { value: 'uncommitted', label: t(CHG_COPY.scopeUncommitted) },
      ]
    }
    const showTurn = selection?.kind === 'workspace' && selection.conversationId !== undefined && (effectiveWorkspaceScope === 'turn' || !turnScopeIneffective)
    return [
      { value: 'working', label: t(CHG_COPY.scopeWorking) },
      ...(showTurn ? [{ value: 'turn', label: t(CHG_COPY.scopeTurn) }] : []),
      ...(workspaceHasUnpushed || effectiveWorkspaceScope === 'unpushed' ? [{ value: 'unpushed', label: t(CHG_COPY.scopeUnpushed) }] : []),
      ...(commitScopeIneffective && effectiveWorkspaceScope !== 'commit' ? [] : [{ value: 'commit', label: t(CHG_COPY.scopeCommit) }]),
      ...(effectiveWorkspaceScope === 'since' && effectiveBase !== undefined ? [{ value: 'since', label: t(CHG_COPY.scopeSince) }] : []),
    ]
  }, [selection?.kind, selConvId, workspaceHasUnpushed, effectiveWorkspaceScope, effectiveBase, locale, turnScopeIneffective, commitScopeIneffective, worktreeScope])

  const turnOptions = useMemo<SelectOption<string>[]>(
    () => (!isTurnScope || turnChanges.length === 0 ? [] : [...turnChanges].reverse().map((g) => ({
      value: String(g.turnEntryId), label: chgTurnOptionLabel(g.turnNumber, g.additions, g.deletions, locale), icon: 'history',
      ...(g.promptPreview !== undefined ? { meta: g.promptPreview } : {}),
    }))),
    [isTurnScope, turnChanges, locale],
  )
  const turnSelectValue = selectedTurnGroup !== undefined ? String(selectedTurnGroup.turnEntryId) : ''
  const showCommitSelector = !isTurnScope && activeCommits.length > 0 && ((selection?.kind === 'worktree' && worktreeScope === 'committed') || (selection?.kind === 'workspace' && effectiveWorkspaceScope === 'commit'))

  const commitOptions = useMemo<SelectOption<string>[]>(() => {
    if (!showCommitSelector) return []
    const entries: SelectOption<string>[] = activeCommits.map((c) => ({
      value: c.oid, label: `${c.shortOid} · ${c.subject}`, icon: 'git-commit', meta: c.committedAt > 0 ? formatCompactTimestamp(c.committedAt) : undefined,
    }))
    return selection?.kind === 'worktree'
      ? [{ value: ALL_COMMITTED_VALUE, label: resolveLocalizedText(CHG_COPY.allCommittedFilter, locale), icon: 'git-branch' }, ...entries]
      : entries
  }, [showCommitSelector, activeCommits, selection?.kind, locale])

  const commitSelectValue = selection?.kind === 'worktree' ? (activeSelectedCommit ?? effectiveCommit ?? ALL_COMMITTED_VALUE) : (activeSelectedCommit ?? effectiveCommit ?? activeCommits[0]?.oid ?? '')

  return {
    worktreeEnabled, worktrees, scopedWorktrees, scopedConversationId,
    referenceWorkspace: isTurnScope ? watchedConv.summary : currentWorkspace,
    fileOpenConversationId: fileOpenTarget.conversationId, fileOpenRootPath: fileOpenTarget.rootPath,
    targetKey, activeScope, effectiveWorkspaceScope, effectiveCommit, effectiveBase,
    isTurnScope, turnChanges, selectedTurnGroup, turnOptions, turnSelectValue, isTurnLoading, isTurnEmpty,
    selectedFileOutsideCwd: turnFile?.outsideCwd ?? false, ...(turnPreview && { turnPreview, referenceTarget }),
    summaryScopeKey, summaryLoading, isSummaryInitialLoading, summaryError, currentWorktree, currentWorkspace,
    isUnavailableWorktree, isNonGitWorkspace, hasReadySummary, isFilesTruncated,
    activeFiles, filteredFiles, activeCommits, showSearch, explicitFile, requestedFilePath: filePath, isExplicitFileMissing, selectedFileEntry,
    activeFileCacheKey, fileLoading, fileError, activeFileResult, activeDiffBase, activeBaseCommit, activeSelectedCommit,
    scopeSegmentItems, showCommitSelector, commitOptions, commitSelectValue, refresh, reloadSelectedFile,
  }
}
