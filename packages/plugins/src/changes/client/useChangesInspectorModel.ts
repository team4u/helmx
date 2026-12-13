/**
 * Shared read-only Git diff inspection state machine for `builtin:changes`.
 * Unifies worktree discovery, generation/epoch stale-response guards, summary & bounded
 * single-file diff caching, `since`/`baseCommit` handling, watched-conversation auto-refresh,
 * and consistent bilingual error copy across `ChangesInspectorScreen` and `ChangesWorkbenchPanel`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  formatCompactTimestamp,
  resolveLocalizedText,
  type LocalizedText,
  type SelectOption,
} from '@helmx/ui'
import { useConversation, usePluginContext, usePluginLocale, usePlugins } from '@helmx/plugin-client'
import type {
  GitDiffCommitEntry,
  GitDiffFileEntry,
  GitDiffFileResult,
  WorkspaceInspectResult,
  WorktreeDiffScope,
} from '../../contracts-types.js'
import { CHG_COPY, chgTurnOptionLabel } from './copy.ts'
import {
  buildFileCacheKey,
  filterFiles,
  parseGitDiffFileResult,
  parseWorkspaceInspectResult,
  parseWorktreeInspectResult,
  parseWorktreeListResult,
  resolveRepoRelativeFilePath,
  type ChangesTargetSelection,
  type ManagedWorktreeSummaryView,
  type WorktreeInspectView,
} from './diff-model.ts'
import {
  ALL_COMMITTED_VALUE,
  MAX_FILE_CACHE_ENTRIES,
  SEARCH_VISIBILITY_THRESHOLD,
  WORKTREE_PLUGIN_ID,
  buildInspectFileRequest,
  buildInspectSummaryRequest,
  buildSummaryScopeKey,
  filterActiveWorktreesForConversation,
  formatChangesActionError,
  formatTargetKey,
  getBoundedCacheEntry,
  hasConversationSettled,
  putBoundedCacheEntry,
  resolveEffectiveChangesScope,
  toGitWorkspaceScope,
  type ChangesWorkbenchScope,
  type WatchedConversationSnapshot,
} from './inspector-helpers.ts'
import {
  extractConversationTurnChanges,
  findTurnChangeGroup,
  normalizeTurnFilePath,
  type ConversationTurnChangeGroup,
} from './turn-changes-model.ts'

export interface UseChangesInspectorModelOptions {
  selection: ChangesTargetSelection | undefined
  worktreeScope: WorktreeDiffScope
  workspaceScope: ChangesWorkbenchScope
  commit?: string
  base?: string
  turnEntryId?: string
  filePath?: string
  autoSelectFirstFile: boolean
  searchQuery: string
  fallbackConversationId?: number
  resetKey?: string | number
}

export interface ChangesInspectorModel {
  worktreeEnabled: boolean
  worktrees: ManagedWorktreeSummaryView[]
  scopedWorktrees: ManagedWorktreeSummaryView[]
  scopedConversationId: number | undefined
  fileOpenConversationId: number | undefined
  fileOpenRootPath: string | undefined
  targetKey: string
  activeScope: WorktreeDiffScope | ChangesWorkbenchScope
  effectiveWorkspaceScope: ChangesWorkbenchScope
  effectiveCommit: string | undefined
  effectiveBase: string | undefined
  isTurnScope: boolean
  turnChanges: ConversationTurnChangeGroup[]
  selectedTurnGroup: ConversationTurnChangeGroup | undefined
  turnOptions: SelectOption<string>[]
  turnSelectValue: string
  isTurnLoading: boolean
  isTurnEmpty: boolean
  selectedFileOutsideCwd: boolean
  summaryScopeKey: string

  summaryLoading: boolean
  isSummaryInitialLoading: boolean
  summaryError: string | undefined
  currentWorktree: WorktreeInspectView | undefined
  currentWorkspace: WorkspaceInspectResult | undefined
  isUnavailableWorktree: boolean
  isNonGitWorkspace: boolean
  hasReadySummary: boolean
  isFilesTruncated: boolean

  activeFiles: GitDiffFileEntry[]
  filteredFiles: GitDiffFileEntry[]
  activeCommits: GitDiffCommitEntry[]
  showSearch: boolean
  explicitFile: GitDiffFileEntry | undefined
  requestedFilePath: string | undefined
  isExplicitFileMissing: boolean
  selectedFileEntry: GitDiffFileEntry | undefined

  activeFileCacheKey: string
  fileLoading: boolean
  fileError: string | undefined
  activeFileResult: GitDiffFileResult | undefined
  activeDiffBase: 'baseCommit' | 'HEAD' | 'upstream' | 'commit'
  activeBaseCommit: string | undefined
  activeSelectedCommit: string | undefined

  scopeSegmentItems: Array<{ value: string; label: string }>
  showCommitSelector: boolean
  commitOptions: SelectOption<string>[]
  commitSelectValue: string

  refresh: () => void
  reloadSelectedFile: (bypassCache?: boolean) => Promise<void>
}

type ChangesErrorValue = string | LocalizedText

function resolveScopedError(
  state: { key: string; error: ChangesErrorValue } | undefined,
  expectedKey: string,
  locale: 'en' | 'zh-CN',
): string | undefined {
  if (state?.key !== expectedKey) return undefined
  return typeof state.error === 'string' ? state.error : resolveLocalizedText(state.error, locale)
}

export function useChangesInspectorModel(options: UseChangesInspectorModelOptions): ChangesInspectorModel {
  const {
    selection,
    worktreeScope,
    workspaceScope,
    commit,
    base,
    turnEntryId,
    filePath,
    autoSelectFirstFile,
    searchQuery,
    fallbackConversationId,
    resetKey,
  } = options

  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const { plugins } = usePlugins()

  const worktreeEnabled = useMemo(
    () =>
      plugins.some(
        (p) => p.id === WORKTREE_PLUGIN_ID && p.enabled && (p.status === undefined || p.status === 'active'),
      ),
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
  const isTurnScope =
    stableSelection?.kind === 'workspace' &&
    stableSelection.conversationId !== undefined &&
    effectiveWorkspaceScope === 'turn'
  const gitWorkspaceScope = toGitWorkspaceScope(effectiveWorkspaceScope)
  const activeScope: WorktreeDiffScope | ChangesWorkbenchScope =
    stableSelection?.kind === 'worktree' ? worktreeScope : effectiveWorkspaceScope
  const effectiveCommit =
    stableSelection?.kind === 'worktree'
      ? (worktreeScope === 'committed' ? commit : undefined)
      : (effectiveWorkspaceScope === 'commit' ? commit : undefined)
  const effectiveBase = stableSelection?.kind === 'workspace' && effectiveWorkspaceScope === 'since' ? base : undefined

  const summaryScopeKey = buildSummaryScopeKey({
    targetKey,
    scope: isTurnScope ? 'working' : activeScope,
    ...(effectiveCommit !== undefined ? { commit: effectiveCommit } : {}),
    ...(effectiveBase !== undefined ? { base: effectiveBase } : {}),
  })

  const [refreshSeq, setRefreshSeq] = useState(0)
  const [worktrees, setWorktrees] = useState<ManagedWorktreeSummaryView[]>([])
  const [summaryLoading, setSummaryLoading] = useState(false)
  const [summaryErrorState, setSummaryErrorState] = useState<{ key: string; error: ChangesErrorValue } | undefined>(undefined)
  const [worktreeData, setWorktreeData] = useState<{ key: string; data: WorktreeInspectView } | undefined>(undefined)
  const [workspaceData, setWorkspaceData] = useState<{ key: string; data: WorkspaceInspectResult } | undefined>(undefined)
  const [fileLoading, setFileLoading] = useState(false)
  const [fileErrorState, setFileErrorState] = useState<{ key: string; error: ChangesErrorValue } | undefined>(undefined)
  const [fileState, setFileState] = useState<{ cacheKey: string; result: GitDiffFileResult } | undefined>(undefined)

  const ctxRef = useRef(ctx)
  ctxRef.current = ctx
  const fileCacheRef = useRef<Map<string, GitDiffFileResult>>(new Map())
  const listGen = useRef(0)
  const summaryGen = useRef(0)
  const fileGen = useRef(0)
  const prevResetKeyRef = useRef<string | number | undefined>(resetKey)
  const prevWatchedRef = useRef<WatchedConversationSnapshot>({})

  useEffect(() => {
    if (Object.is(prevResetKeyRef.current, resetKey)) return
    prevResetKeyRef.current = resetKey
    fileCacheRef.current.clear()
    prevWatchedRef.current = {}
    setWorktrees([])
    setWorktreeData(undefined)
    setWorkspaceData(undefined)
    setSummaryErrorState(undefined)
    setFileState(undefined)
    setFileErrorState(undefined)
  }, [resetKey])

  const hasSelection = stableSelection !== undefined

  useEffect(() => {
    if (!worktreeEnabled || !hasSelection) {
      listGen.current += 1
      setWorktrees([])
      return
    }
    const gen = ++listGen.current
    void ctxRef.current
      .callAction('list_worktrees', {}, { pluginId: WORKTREE_PLUGIN_ID })
      .then((raw) => {
        if (listGen.current === gen) setWorktrees(parseWorktreeListResult(raw))
      })
      .catch(() => {
        if (listGen.current === gen) setWorktrees([])
      })
    return () => {
      listGen.current += 1
    }
  }, [worktreeEnabled, hasSelection, refreshSeq, resetKey])

  const loadSummary = useCallback(async (): Promise<void> => {
    if (!stableSelection || isTurnScope) {
      summaryGen.current += 1
      setSummaryLoading(false)
      setSummaryErrorState(undefined)
      if (!stableSelection) {
        setWorktreeData(undefined)
        setWorkspaceData(undefined)
      }
      return
    }
    const gen = ++summaryGen.current
    setSummaryLoading(true)
    setSummaryErrorState(undefined)
    try {
      const req = buildInspectSummaryRequest({
        selection: stableSelection,
        worktreeScope,
        workspaceScope: gitWorkspaceScope,
        ...(effectiveCommit !== undefined ? { commit: effectiveCommit } : {}),
        ...(effectiveBase !== undefined ? { base: effectiveBase } : {}),
      })
      const raw = await ctxRef.current.callAction(req.actionId, req.input, req.pluginId ? { pluginId: req.pluginId } : undefined)
      if (summaryGen.current !== gen) return
      if (stableSelection.kind === 'worktree') {
        const parsed = parseWorktreeInspectResult(raw)
        if (!parsed) setSummaryErrorState({ key: summaryScopeKey, error: CHG_COPY.invalidWorktreeResponse })
        else {
          setWorktreeData({ key: summaryScopeKey, data: parsed })
          setWorkspaceData(undefined)
        }
      } else {
        const parsed = parseWorkspaceInspectResult(raw)
        if (!parsed) setSummaryErrorState({ key: summaryScopeKey, error: CHG_COPY.invalidWorkspaceResponse })
        else {
          setWorkspaceData({ key: summaryScopeKey, data: parsed })
          setWorktreeData(undefined)
        }
      }
    } catch (err) {
      if (summaryGen.current === gen) {
        setSummaryErrorState({ key: summaryScopeKey, error: formatChangesActionError(err) })
      }
    } finally {
      if (summaryGen.current === gen) setSummaryLoading(false)
    }
  }, [stableSelection, isTurnScope, worktreeScope, gitWorkspaceScope, effectiveCommit, effectiveBase, summaryScopeKey])

  useEffect(() => {
    void loadSummary()
    return () => {
      summaryGen.current += 1
    }
  }, [loadSummary, refreshSeq, resetKey])

  const currentWorktree = worktreeData?.key === summaryScopeKey ? worktreeData.data : undefined
  const currentWorkspace = workspaceData?.key === summaryScopeKey ? workspaceData.data : undefined
  const readyWorktree = currentWorktree?.exists ? currentWorktree : undefined
  const readyWorkspace = currentWorkspace?.isGitRepo ? currentWorkspace : undefined
  const readySummary = readyWorktree ?? readyWorkspace

  const matchedWorktreeRecord = useMemo(
    () =>
      stableSelection?.kind === 'worktree'
        ? (currentWorktree?.record ?? worktrees.find((w) => w.id === stableSelection.worktreeId))
        : undefined,
    [stableSelection, currentWorktree, worktrees],
  )

  const scopedConversationId = useMemo(() => {
    if (stableSelection?.kind === 'workspace') return stableSelection.conversationId
    if (matchedWorktreeRecord) {
      if (matchedWorktreeRecord.parentConversationId > 0) return matchedWorktreeRecord.parentConversationId
      if (matchedWorktreeRecord.conversationId !== undefined && matchedWorktreeRecord.conversationId > 0) {
        return matchedWorktreeRecord.conversationId
      }
    }
    return fallbackConversationId
  }, [stableSelection, matchedWorktreeRecord, fallbackConversationId])

  const scopedWorktrees = useMemo(
    () => (worktreeEnabled ? filterActiveWorktreesForConversation(worktrees, scopedConversationId) : []),
    [worktreeEnabled, worktrees, scopedConversationId],
  )

  const watchedConvId =
    stableSelection?.kind === 'workspace'
      ? stableSelection.conversationId
      : (currentWorktree?.record.conversationId ?? fallbackConversationId)
  const watchedConv = useConversation(watchedConvId, { includeDetail: isTurnScope })

  const refresh = useCallback((): void => {
    fileCacheRef.current.clear()
    if (isTurnScope) {
      watchedConv.reload()
    }
    setRefreshSeq((n) => n + 1)
  }, [isTurnScope, watchedConv])

  useEffect(() => {
    if (watchedConvId === undefined) {
      prevWatchedRef.current = {}
      return
    }
    const summary = watchedConv.summary
    if (!summary) return
    const nextSnapshot = { id: watchedConvId, status: summary.status, completionSeq: summary.completionSeq }
    if (hasConversationSettled(prevWatchedRef.current, nextSnapshot)) {
      fileCacheRef.current.clear()
      setRefreshSeq((n) => n + 1)
    }
    prevWatchedRef.current = nextSnapshot
  }, [watchedConvId, watchedConv.summary])

  const turnWorkspaceCwd = watchedConv.summary?.cwd ?? currentWorkspace?.cwd ?? readyWorkspace?.repoRoot
  const turnChanges = useMemo(
    () => (isTurnScope ? extractConversationTurnChanges(watchedConv.detail?.entries, turnWorkspaceCwd) : []),
    [isTurnScope, watchedConv.detail?.entries, turnWorkspaceCwd],
  )
  const selectedTurnGroup = useMemo(
    () => (isTurnScope ? findTurnChangeGroup(turnChanges, turnEntryId) : undefined),
    [isTurnScope, turnChanges, turnEntryId],
  )

  const isUnavailableWorktree = currentWorktree !== undefined && !currentWorktree.exists
  const isNonGitWorkspace = !isTurnScope && currentWorkspace !== undefined && !currentWorkspace.isGitRepo
  const isTurnLoading = isTurnScope && watchedConv.detail === undefined && watchedConv.loadError === undefined
  const isTurnEmpty = isTurnScope && watchedConv.detail !== undefined && turnChanges.length === 0
  const hasReadySummary = isTurnScope ? watchedConv.detail !== undefined : readySummary !== undefined
  const isSummaryInitialLoading = isTurnScope
    ? isTurnLoading
    : (summaryLoading && currentWorktree === undefined && currentWorkspace === undefined)
  const isFilesTruncated = !isTurnScope && Boolean(readySummary?.filesTruncated)

  const activeFiles = useMemo(
    () => (isTurnScope ? (selectedTurnGroup?.files ?? []) : (readySummary?.files ?? [])),
    [isTurnScope, selectedTurnGroup, readySummary],
  )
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
      const repoRel = resolveRepoRelativeFilePath({
        repoRoot: currentWorkspace.repoRoot,
        cwd: currentWorkspace.cwd,
        path: filePath,
      })
      if (repoRel !== undefined) return activeFiles.find((f) => f.path === repoRel)
    }
    return undefined
  }, [activeFiles, filePath, isTurnScope, turnWorkspaceCwd, currentWorkspace])
  const isExplicitFileMissing =
    filePath !== undefined && hasReadySummary && activeFiles.length > 0 && explicitFile === undefined
  const selectedFileEntry = useMemo(() => {
    if (filePath !== undefined && explicitFile === undefined) return undefined
    if (!autoSelectFirstFile) return explicitFile
    return activeFiles.length === 0 ? undefined : (explicitFile ?? filteredFiles[0] ?? activeFiles[0])
  }, [autoSelectFirstFile, activeFiles, explicitFile, filePath, filteredFiles])
  const selectedFileOutsideCwd =
    isTurnScope && selectedFileEntry !== undefined && (selectedTurnGroup?.fileOutsideCwd.has(selectedFileEntry.path) ?? false)

  const fileOpenTarget = useMemo<{ conversationId?: number; rootPath?: string }>(() => {
    if (currentWorktree?.exists) {
      const rootPath = currentWorktree.record.path
      const recConvId = currentWorktree.record.conversationId
      if (recConvId !== undefined && recConvId > 0) {
        return { conversationId: recConvId, rootPath }
      }
      const wtNodeId = currentWorktree.record.nodeId || 'local'
      const watchedNodeId = watchedConv.summary?.nodeId || 'local'
      if (scopedConversationId !== undefined && watchedConv.summary !== undefined && watchedNodeId === wtNodeId) {
        return { conversationId: scopedConversationId, rootPath }
      }
      return {}
    }
    if (isTurnScope && stableSelection?.kind === 'workspace' && stableSelection.conversationId !== undefined) {
      return {
        conversationId: stableSelection.conversationId,
        ...(turnWorkspaceCwd !== undefined ? { rootPath: turnWorkspaceCwd } : {}),
      }
    }
    if (currentWorkspace?.isGitRepo && stableSelection?.kind === 'workspace' && stableSelection.conversationId !== undefined) {
      return {
        conversationId: stableSelection.conversationId,
        rootPath: currentWorkspace.repoRoot,
      }
    }
    return {}
  }, [currentWorktree, currentWorkspace, isTurnScope, scopedConversationId, stableSelection, turnWorkspaceCwd, watchedConv.summary])

  const activeFileCacheKey =
    !isTurnScope && stableSelection && selectedFileEntry
      ? buildFileCacheKey({
          targetKey,
          ...(readySummary?.currentHead !== undefined ? { head: readySummary.currentHead } : {}),
          dirtyCount: readySummary?.summary.dirtyFileCount ?? 0,
          scope: activeScope,
          ...(effectiveCommit !== undefined ? { commit: effectiveCommit } : {}),
          ...(effectiveBase !== undefined ? { base: effectiveBase } : {}),
          filePath: selectedFileEntry.path,
          refreshSeq,
        })
      : ''

  const selectedFilePath = selectedFileEntry?.path
  const selectedFileOldPath = selectedFileEntry?.oldPath

  const reloadSelectedFile = useCallback(
    async (bypassCache = false): Promise<void> => {
      if (isTurnScope || !stableSelection || !selectedFilePath || activeFileCacheKey === '' || !hasReadySummary) {
        fileGen.current += 1
        setFileLoading(false)
        setFileErrorState(undefined)
        return
      }
      if (!bypassCache) {
        const cached = getBoundedCacheEntry(fileCacheRef.current, activeFileCacheKey)
        if (cached) {
          fileGen.current += 1
          setFileState({ cacheKey: activeFileCacheKey, result: cached })
          setFileErrorState(undefined)
          setFileLoading(false)
          return
        }
      }
      const gen = ++fileGen.current
      setFileLoading(true)
      setFileErrorState(undefined)
      try {
        const req = buildInspectFileRequest({
          selection: stableSelection,
          filePath: selectedFilePath,
          ...(selectedFileOldPath !== undefined ? { oldPath: selectedFileOldPath } : {}),
          worktreeScope,
          workspaceScope: gitWorkspaceScope,
          ...(effectiveCommit !== undefined ? { commit: effectiveCommit } : {}),
          ...(effectiveBase !== undefined ? { base: effectiveBase } : {}),
        })
        const raw = await ctxRef.current.callAction(req.actionId, req.input, req.pluginId ? { pluginId: req.pluginId } : undefined)
        if (fileGen.current !== gen) return
        const parsed = parseGitDiffFileResult(raw)
        if (!parsed) {
          setFileErrorState({ key: activeFileCacheKey, error: CHG_COPY.invalidFileResponse })
        } else {
          putBoundedCacheEntry(fileCacheRef.current, activeFileCacheKey, parsed, MAX_FILE_CACHE_ENTRIES)
          setFileState({ cacheKey: activeFileCacheKey, result: parsed })
        }
      } catch (err) {
        if (fileGen.current === gen) {
          setFileErrorState({ key: activeFileCacheKey, error: formatChangesActionError(err) })
        }
      } finally {
        if (fileGen.current === gen) setFileLoading(false)
      }
    },
    [
      isTurnScope,
      stableSelection,
      selectedFilePath,
      selectedFileOldPath,
      activeFileCacheKey,
      hasReadySummary,
      worktreeScope,
      gitWorkspaceScope,
      effectiveCommit,
      effectiveBase,
    ],
  )

  useEffect(() => {
    void reloadSelectedFile(false)
    return () => {
      fileGen.current += 1
    }
  }, [reloadSelectedFile])

  const activeFileResult = isTurnScope
    ? (selectedFileEntry !== undefined ? selectedTurnGroup?.fileResults.get(selectedFileEntry.path) : undefined)
    : (fileState?.cacheKey === activeFileCacheKey ? fileState.result : undefined)
  const activeDiffBase = currentWorktree?.diffBase ?? readyWorkspace?.diffBase ?? 'HEAD'
  const activeBaseCommit = currentWorktree?.record.baseCommit ?? readyWorkspace?.baseCommit
  const activeSelectedCommit = currentWorktree?.selectedCommit ?? readyWorkspace?.selectedCommit

  const summaryError = isTurnScope
    ? watchedConv.loadError
    : resolveScopedError(summaryErrorState, summaryScopeKey, locale)
  const fileError = isTurnScope
    ? undefined
    : resolveScopedError(fileErrorState, activeFileCacheKey, locale)

  const workspaceHasUnpushed =
    readyWorkspace !== undefined &&
    readyWorkspace.upstream !== undefined &&
    (readyWorkspace.commitsAheadOfUpstream ?? 0) > 0

  const scopeSegmentItems = useMemo(() => {
    const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
    if (stableSelection?.kind === 'worktree') {
      return [
        { value: 'all', label: t(CHG_COPY.scopeAll) },
        { value: 'committed', label: t(CHG_COPY.scopeCommitted) },
        { value: 'uncommitted', label: t(CHG_COPY.scopeUncommitted) },
      ]
    }
    const items: Array<{ value: string; label: string }> = [{ value: 'working', label: t(CHG_COPY.scopeWorking) }]
    if (stableSelection?.kind === 'workspace' && stableSelection.conversationId !== undefined) {
      items.push({ value: 'turn', label: t(CHG_COPY.scopeTurn) })
    }
    if (workspaceHasUnpushed || effectiveWorkspaceScope === 'unpushed') {
      items.push({ value: 'unpushed', label: t(CHG_COPY.scopeUnpushed) })
    }
    items.push({ value: 'commit', label: t(CHG_COPY.scopeCommit) })
    if (effectiveWorkspaceScope === 'since' && effectiveBase !== undefined) {
      items.push({ value: 'since', label: t(CHG_COPY.scopeSince) })
    }
    return items
  }, [stableSelection?.kind, selConvId, workspaceHasUnpushed, effectiveWorkspaceScope, effectiveBase, locale])

  const turnOptions = useMemo<SelectOption<string>[]>(() => {
    if (!isTurnScope || turnChanges.length === 0) return []
    return [...turnChanges].reverse().map((group) => ({
      value: group.turnEntryId,
      label: chgTurnOptionLabel(group.turnNumber, group.additions, group.deletions, locale),
      icon: 'history',
      ...(group.promptPreview !== undefined ? { meta: group.promptPreview } : {}),
    }))
  }, [isTurnScope, turnChanges, locale])
  const turnSelectValue = selectedTurnGroup?.turnEntryId ?? ''

  const showCommitSelector =
    !isTurnScope &&
    activeCommits.length > 0 &&
    ((stableSelection?.kind === 'worktree' && worktreeScope === 'committed') ||
      (stableSelection?.kind === 'workspace' && effectiveWorkspaceScope === 'commit'))

  const commitOptions = useMemo<SelectOption<string>[]>(() => {
    if (!showCommitSelector) return []
    const entries: SelectOption<string>[] = activeCommits.map((c) => ({
      value: c.oid,
      label: `${c.shortOid} · ${c.subject}`,
      icon: 'git-commit',
      meta: c.committedAt > 0 ? formatCompactTimestamp(c.committedAt) : undefined,
    }))
    return stableSelection?.kind === 'worktree'
      ? [
          {
            value: ALL_COMMITTED_VALUE,
            label: resolveLocalizedText(CHG_COPY.allCommittedFilter, locale),
            icon: 'git-branch',
          },
          ...entries,
        ]
      : entries
  }, [showCommitSelector, activeCommits, stableSelection?.kind, locale])

  const commitSelectValue =
    stableSelection?.kind === 'worktree'
      ? (activeSelectedCommit ?? effectiveCommit ?? ALL_COMMITTED_VALUE)
      : (activeSelectedCommit ?? effectiveCommit ?? activeCommits[0]?.oid ?? '')

  return {
    worktreeEnabled,
    worktrees,
    scopedWorktrees,
    scopedConversationId,
    fileOpenConversationId: fileOpenTarget.conversationId,
    fileOpenRootPath: fileOpenTarget.rootPath,
    targetKey,
    activeScope,
    effectiveWorkspaceScope,
    effectiveCommit,
    effectiveBase,
    isTurnScope,
    turnChanges,
    selectedTurnGroup,
    turnOptions,
    turnSelectValue,
    isTurnLoading,
    isTurnEmpty,
    selectedFileOutsideCwd,
    summaryScopeKey,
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
    requestedFilePath: filePath,
    isExplicitFileMissing,
    selectedFileEntry,
    activeFileCacheKey,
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
  }
}
