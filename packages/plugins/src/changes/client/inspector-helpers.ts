/**
 * Pure helpers, request builders, bounded LRU cache operations, and parameter adapters
 * shared by `useChangesInspectorModel`, `ChangesInspectorScreen`, and `ChangesWorkbenchPanel`.
 * Zero React/DOM dependencies (Fast Refresh compliant).
 */
import type {
  WorkspaceDiffScope,
  WorktreeDiffScope,
} from '../../contracts-types.js'
import {
  normalizeWorkspaceScopeParam,
  normalizeWorktreeScopeParam,
  type ChangesTargetSelection,
  type ManagedWorktreeSummaryView,
} from './diff-model.ts'

export const WORKTREE_PLUGIN_ID = 'builtin:worktree' as const
export const ALL_COMMITTED_VALUE = '__all__' as const
export const SEARCH_VISIBILITY_THRESHOLD = 8
export const MAX_FILE_CACHE_ENTRIES = 64

export interface WatchedConversationSnapshot {
  id?: number
  status?: string
  completionSeq?: number
}

export interface ChangesActionRequest {
  actionId: string
  pluginId?: string
  input: Record<string, unknown>
}

export interface ParsedWorkbenchParams {
  wt?: string
  workspaceScope: WorkspaceDiffScope
  worktreeScope: WorktreeDiffScope
  commit?: string
  base?: string
  file?: string
}

export interface PersistedWorkbenchSelection {
  wt?: string
  worktreeScope: WorktreeDiffScope
  workspaceScope: WorkspaceDiffScope
  commit?: string
  base?: string
  file?: string
}

export const DEFAULT_WORKBENCH_SELECTION: PersistedWorkbenchSelection = {
  worktreeScope: 'all',
  workspaceScope: 'working',
}

const VALID_PERSISTED_WORKTREE_SCOPES = new Set<WorktreeDiffScope>(['all', 'committed', 'uncommitted'])
const VALID_PERSISTED_WORKSPACE_SCOPES = new Set<WorkspaceDiffScope>(['working', 'unpushed', 'commit', 'since'])

export function parsePersistedWorkbenchSelection(raw: unknown): PersistedWorkbenchSelection | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const rawWtScope = rec['worktreeScope']
  const rawWsScope = rec['workspaceScope']
  if (
    typeof rawWtScope !== 'string' ||
    !VALID_PERSISTED_WORKTREE_SCOPES.has(rawWtScope as WorktreeDiffScope) ||
    typeof rawWsScope !== 'string' ||
    !VALID_PERSISTED_WORKSPACE_SCOPES.has(rawWsScope as WorkspaceDiffScope)
  ) {
    return undefined
  }
  const wt = readNonEmptyString(rec['wt'])
  const commit = readNonEmptyString(rec['commit'])
  const base = readNonEmptyString(rec['base'])
  const file = readNonEmptyString(rec['file'])
  const workspaceScope = resolveEffectiveWorkspaceScope(rawWsScope as WorkspaceDiffScope, base)
  return {
    ...(wt !== undefined ? { wt } : {}),
    worktreeScope: rawWtScope as WorktreeDiffScope,
    workspaceScope,
    ...(commit !== undefined ? { commit } : {}),
    ...(base !== undefined ? { base } : {}),
    ...(file !== undefined ? { file } : {}),
  }
}

export function parsePersistedWorkbenchSearch(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined
}

export function hasExplicitWorkbenchParams(
  params: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (params === undefined) return false
  return (
    typeof params['wt'] === 'string' ||
    typeof params['scope'] === 'string' ||
    typeof params['commit'] === 'string' ||
    typeof params['base'] === 'string' ||
    typeof params['file'] === 'string'
  )
}

export function workbenchSelectionsEqual(
  a: PersistedWorkbenchSelection,
  b: PersistedWorkbenchSelection,
): boolean {
  return (
    a.wt === b.wt &&
    a.worktreeScope === b.worktreeScope &&
    a.workspaceScope === b.workspaceScope &&
    a.commit === b.commit &&
    a.base === b.base &&
    a.file === b.file
  )
}

export function applyExplicitWorkbenchParams(
  base: PersistedWorkbenchSelection,
  params: Readonly<Record<string, unknown>>,
  options: { resetTarget: boolean },
): { selection: PersistedWorkbenchSelection; clearSearch: boolean } {
  const parsed = readWorkbenchChangesParams(params)
  if (typeof params['wt'] === 'string') {
    return {
      selection: {
        ...(parsed.wt !== undefined ? { wt: parsed.wt } : {}),
        worktreeScope: parsed.worktreeScope,
        workspaceScope: parsed.workspaceScope,
        ...(parsed.commit !== undefined ? { commit: parsed.commit } : {}),
        ...(parsed.base !== undefined ? { base: parsed.base } : {}),
        ...(parsed.file !== undefined ? { file: parsed.file } : {}),
      },
      clearSearch: true,
    }
  }

  if (options.resetTarget) {
    return {
      selection: {
        worktreeScope: 'all',
        workspaceScope: parsed.workspaceScope,
        ...(parsed.commit !== undefined ? { commit: parsed.commit } : {}),
        ...(parsed.base !== undefined ? { base: parsed.base } : {}),
        ...(parsed.file !== undefined ? { file: parsed.file } : {}),
      },
      clearSearch: true,
    }
  }

  const hasScope = typeof params['scope'] === 'string'
  const hasBase = typeof params['base'] === 'string'
  const hasCommit = typeof params['commit'] === 'string'
  const hasFile = typeof params['file'] === 'string'

  let nextBase = hasBase ? parsed.base : base.base
  let nextWorkspaceScope = base.workspaceScope
  let nextWorktreeScope = base.worktreeScope

  if (hasScope) {
    const rawWsScope = normalizeWorkspaceScopeParam(params['scope'] as string)
    nextWorkspaceScope = resolveEffectiveWorkspaceScope(rawWsScope, nextBase)
    nextWorktreeScope = parsed.worktreeScope
    if (nextWorkspaceScope !== 'since' && !hasBase) {
      nextBase = undefined
    }
  } else if (hasBase && base.workspaceScope === 'since' && nextBase === undefined) {
    nextWorkspaceScope = 'working'
  }

  const nextCommit = hasCommit ? parsed.commit : base.commit
  const nextFile = hasFile ? parsed.file : base.file

  return {
    selection: {
      ...(base.wt !== undefined ? { wt: base.wt } : {}),
      worktreeScope: nextWorktreeScope,
      workspaceScope: nextWorkspaceScope,
      ...(nextCommit !== undefined ? { commit: nextCommit } : {}),
      ...(nextBase !== undefined ? { base: nextBase } : {}),
      ...(nextFile !== undefined ? { file: nextFile } : {}),
    },
    clearSearch: false,
  }
}

export interface WorkbenchParamState {
  conversationId: number | undefined
  paramsRef: Readonly<Record<string, unknown>> | undefined
  wt: string | undefined
  workspaceScope: WorkspaceDiffScope
  worktreeScope: WorktreeDiffScope
  commit: string | undefined
  base: string | undefined
  file: string | undefined
  searchQuery: string
}

export function readNonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed !== '' ? trimmed : undefined
}

export function parsePositiveIntParam(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined
  const num = Number(raw)
  return Number.isSafeInteger(num) && num > 0 ? num : undefined
}

export function formatTargetKey(selection: ChangesTargetSelection | undefined): string {
  if (selection === undefined) return ''
  return selection.kind === 'worktree' ? `wt:${selection.worktreeId}` : `conv:${selection.conversationId}`
}

/**
 * `since` scope requires a baseline commit SHA; without one, degrade cleanly to `working`
 * so neither Screen nor Workbench sends an invalid `scope: 'since'` request to the backend.
 */
export function resolveEffectiveWorkspaceScope(
  scope: WorkspaceDiffScope,
  base: string | undefined,
): WorkspaceDiffScope {
  return scope === 'since' && base === undefined ? 'working' : scope
}

export function buildSummaryScopeKey(parts: {
  targetKey: string
  scope: string
  commit?: string
  base?: string
}): string {
  return [parts.targetKey, parts.scope, parts.commit ?? '', parts.base ?? ''].join('\u0000')
}

export function buildInspectSummaryRequest(params: {
  selection: ChangesTargetSelection
  worktreeScope: WorktreeDiffScope
  workspaceScope: WorkspaceDiffScope
  commit?: string
  base?: string
}): ChangesActionRequest {
  if (params.selection.kind === 'worktree') {
    return {
      actionId: 'inspect_worktree',
      pluginId: WORKTREE_PLUGIN_ID,
      input: {
        worktreeId: params.selection.worktreeId,
        scope: params.worktreeScope,
        ...(params.worktreeScope === 'committed' && params.commit !== undefined ? { commit: params.commit } : {}),
      },
    }
  }
  const effectiveScope = resolveEffectiveWorkspaceScope(params.workspaceScope, params.base)
  return {
    actionId: 'inspect_workspace',
    input: {
      conversationId: params.selection.conversationId,
      scope: effectiveScope,
      ...(effectiveScope === 'commit' && params.commit !== undefined ? { commit: params.commit } : {}),
      ...(effectiveScope === 'since' && params.base !== undefined ? { baseCommit: params.base } : {}),
    },
  }
}

export function buildInspectFileRequest(params: {
  selection: ChangesTargetSelection
  filePath: string
  oldPath?: string
  worktreeScope: WorktreeDiffScope
  workspaceScope: WorkspaceDiffScope
  commit?: string
  base?: string
}): ChangesActionRequest {
  if (params.selection.kind === 'worktree') {
    return {
      actionId: 'inspect_worktree_file',
      pluginId: WORKTREE_PLUGIN_ID,
      input: {
        worktreeId: params.selection.worktreeId,
        filePath: params.filePath,
        ...(params.oldPath !== undefined ? { oldPath: params.oldPath } : {}),
        scope: params.worktreeScope,
        ...(params.worktreeScope === 'committed' && params.commit !== undefined ? { commit: params.commit } : {}),
      },
    }
  }
  const effectiveScope = resolveEffectiveWorkspaceScope(params.workspaceScope, params.base)
  return {
    actionId: 'inspect_workspace_file',
    input: {
      conversationId: params.selection.conversationId,
      filePath: params.filePath,
      ...(params.oldPath !== undefined ? { oldPath: params.oldPath } : {}),
      scope: effectiveScope,
      ...(effectiveScope === 'commit' && params.commit !== undefined ? { commit: params.commit } : {}),
      ...(effectiveScope === 'since' && params.base !== undefined ? { baseCommit: params.base } : {}),
    },
  }
}

export function formatChangesActionError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function hasConversationSettled(
  prev: WatchedConversationSnapshot,
  next: { id: number; status: string; completionSeq: number },
): boolean {
  if (prev.id !== next.id) return false
  const statusSettled =
    (prev.status === 'working' || prev.status === 'blocked') &&
    (next.status === 'idle' || next.status === 'done' || next.status === 'error')
  const completionAdvanced =
    prev.completionSeq !== undefined && next.completionSeq > prev.completionSeq
  return statusSettled || completionAdvanced
}

export function filterActiveWorktreesForConversation(
  worktrees: readonly ManagedWorktreeSummaryView[],
  conversationId: number | undefined,
): ManagedWorktreeSummaryView[] {
  if (conversationId === undefined) return []
  return worktrees.filter(
    (w) => w.status === 'active' && (w.parentConversationId === conversationId || w.conversationId === conversationId),
  )
}

export function formatWorktreeBranchLabel(wt: Pick<ManagedWorktreeSummaryView, 'branch' | 'nodeId'>): string {
  return wt.nodeId && wt.nodeId !== 'local' ? `${wt.branch} (${wt.nodeId})` : wt.branch
}

export function getBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const existing = cache.get(key)
  if (existing === undefined) return undefined
  // Refresh LRU recency so hot files stay resident.
  cache.delete(key)
  cache.set(key, existing)
  return existing
}

export function putBoundedCacheEntry<K, V>(
  cache: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number = MAX_FILE_CACHE_ENTRIES,
): void {
  if (maxEntries <= 0) return
  if (cache.has(key)) {
    cache.delete(key)
  }
  cache.set(key, value)
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    cache.delete(oldestKey)
  }
}

export function readWorkbenchChangesParams(
  params: Readonly<Record<string, unknown>> | undefined,
): ParsedWorkbenchParams {
  const wt = readNonEmptyString(params?.['wt'])
  const rawScope = typeof params?.['scope'] === 'string' ? params['scope'] : undefined
  const base = readNonEmptyString(params?.['base'])
  const workspaceScope = resolveEffectiveWorkspaceScope(normalizeWorkspaceScopeParam(rawScope), base)
  const worktreeScope = normalizeWorktreeScopeParam(rawScope)
  const commit = readNonEmptyString(params?.['commit'])
  const file = readNonEmptyString(params?.['file'])
  return {
    ...(wt !== undefined ? { wt } : {}),
    workspaceScope,
    worktreeScope,
    ...(commit !== undefined ? { commit } : {}),
    ...(base !== undefined ? { base } : {}),
    ...(file !== undefined ? { file } : {}),
  }
}

export function createInitialWorkbenchParamState(
  conversationId: number | undefined,
  params: Readonly<Record<string, unknown>> | undefined,
): WorkbenchParamState {
  const parsed = readWorkbenchChangesParams(params)
  return {
    conversationId,
    paramsRef: params,
    wt: parsed.wt,
    workspaceScope: parsed.workspaceScope,
    worktreeScope: parsed.worktreeScope,
    commit: parsed.commit,
    base: parsed.base,
    file: parsed.file,
    searchQuery: '',
  }
}

export function reconcileWorkbenchParamState(
  prev: WorkbenchParamState,
  nextConversationId: number | undefined,
  nextParams: Readonly<Record<string, unknown>> | undefined,
): WorkbenchParamState {
  const convChanged = !Object.is(prev.conversationId, nextConversationId)
  const paramsChanged = !Object.is(prev.paramsRef, nextParams)
  if (!convChanged && !paramsChanged) return prev

  if (convChanged && (!paramsChanged || nextParams === undefined)) {
    return {
      conversationId: nextConversationId,
      paramsRef: nextParams,
      wt: undefined,
      workspaceScope: 'working',
      worktreeScope: 'all',
      commit: undefined,
      base: undefined,
      file: undefined,
      searchQuery: '',
    }
  }

  if (nextParams === undefined) {
    return {
      ...prev,
      conversationId: nextConversationId,
      paramsRef: undefined,
    }
  }

  const parsed = readWorkbenchChangesParams(nextParams)
  if (typeof nextParams['wt'] === 'string') {
    return {
      conversationId: nextConversationId,
      paramsRef: nextParams,
      wt: parsed.wt,
      workspaceScope: parsed.workspaceScope,
      worktreeScope: parsed.worktreeScope,
      commit: parsed.commit,
      base: parsed.base,
      file: parsed.file,
      searchQuery: '',
    }
  }

  if (convChanged) {
    return {
      conversationId: nextConversationId,
      paramsRef: nextParams,
      wt: undefined,
      workspaceScope: parsed.workspaceScope,
      worktreeScope: 'all',
      commit: parsed.commit,
      base: parsed.base,
      file: parsed.file,
      searchQuery: '',
    }
  }

  // Same conversation, incremental params update without switching worktree target.
  const hasScope = typeof nextParams['scope'] === 'string'
  const hasBase = typeof nextParams['base'] === 'string'
  const hasCommit = typeof nextParams['commit'] === 'string'
  const hasFile = typeof nextParams['file'] === 'string'

  let nextBase = hasBase ? parsed.base : prev.base
  let nextWorkspaceScope = prev.workspaceScope
  let nextWorktreeScope = prev.worktreeScope

  if (hasScope) {
    const rawWsScope = normalizeWorkspaceScopeParam(nextParams['scope'] as string)
    nextWorkspaceScope = resolveEffectiveWorkspaceScope(rawWsScope, nextBase)
    nextWorktreeScope = parsed.worktreeScope
    if (nextWorkspaceScope !== 'since' && !hasBase) {
      nextBase = undefined
    }
  } else if (hasBase && prev.workspaceScope === 'since' && nextBase === undefined) {
    nextWorkspaceScope = 'working'
  }

  return {
    ...prev,
    conversationId: nextConversationId,
    paramsRef: nextParams,
    workspaceScope: nextWorkspaceScope,
    worktreeScope: nextWorktreeScope,
    commit: hasCommit ? parsed.commit : prev.commit,
    base: nextBase,
    file: hasFile ? parsed.file : prev.file,
  }
}
