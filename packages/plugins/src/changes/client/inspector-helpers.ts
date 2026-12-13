/**
 * Pure helpers, request builders, bounded LRU cache operations, and parameter adapters
 * shared by `useChangesInspectorModel`, `ChangesInspectorScreen`, and `ChangesWorkbenchPanel`.
 * Zero React/DOM dependencies (Fast Refresh compliant).
 */
import type { WorkspaceDiffScope, WorktreeDiffScope } from '../../contracts-types.js'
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

export type ChangesWorkbenchScope = WorkspaceDiffScope | 'turn'

export interface ParsedWorkbenchParams {
  wt?: string
  workspaceScope: ChangesWorkbenchScope
  worktreeScope: WorktreeDiffScope
  commit?: string
  base?: string
  file?: string
  turnEntryId?: string
}

export type PersistedWorkbenchSelection = ParsedWorkbenchParams

export const DEFAULT_WORKBENCH_SELECTION: PersistedWorkbenchSelection = {
  worktreeScope: 'all',
  workspaceScope: 'working',
}

const VALID_WT_SCOPES = new Set<WorktreeDiffScope>(['all', 'committed', 'uncommitted'])
const VALID_WS_SCOPES = new Set<ChangesWorkbenchScope>(['working', 'unpushed', 'commit', 'since', 'turn'])
const PARAM_KEYS = ['wt', 'scope', 'commit', 'base', 'file', 'turnEntryId', 'turn'] as const

const makeSelection = (
  worktreeScope: WorktreeDiffScope,
  workspaceScope: ChangesWorkbenchScope,
  opt: { wt?: string; commit?: string; base?: string; file?: string; turnEntryId?: string },
): PersistedWorkbenchSelection => ({
  ...(opt.wt !== undefined ? { wt: opt.wt } : {}),
  worktreeScope,
  workspaceScope,
  ...(opt.commit !== undefined ? { commit: opt.commit } : {}),
  ...(opt.base !== undefined ? { base: opt.base } : {}),
  ...(opt.file !== undefined ? { file: opt.file } : {}),
  ...(opt.turnEntryId !== undefined ? { turnEntryId: opt.turnEntryId } : {}),
})

export function parsePersistedWorkbenchSelection(raw: unknown): PersistedWorkbenchSelection | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const wtScope = rec['worktreeScope']
  const wsScope = rec['workspaceScope']
  if (
    typeof wtScope !== 'string' ||
    !VALID_WT_SCOPES.has(wtScope as WorktreeDiffScope) ||
    typeof wsScope !== 'string' ||
    !VALID_WS_SCOPES.has(wsScope as ChangesWorkbenchScope)
  ) {
    return undefined
  }
  const base = readNonEmptyString(rec['base'])
  return makeSelection(
    wtScope as WorktreeDiffScope,
    resolveEffectiveChangesScope(wsScope as ChangesWorkbenchScope, base),
    {
      wt: readNonEmptyString(rec['wt']),
      commit: readNonEmptyString(rec['commit']),
      base,
      file: readNonEmptyString(rec['file']),
      turnEntryId: readNonEmptyString(rec['turnEntryId']),
    },
  )
}

export const parsePersistedWorkbenchSearch = (raw: unknown): string | undefined =>
  typeof raw === 'string' ? raw : undefined

export const hasExplicitWorkbenchParams = (
  params: Readonly<Record<string, unknown>> | undefined,
): boolean => params !== undefined && PARAM_KEYS.some((k) => typeof params[k] === 'string')

export const workbenchSelectionsEqual = (
  a: PersistedWorkbenchSelection,
  b: PersistedWorkbenchSelection,
): boolean =>
  a.wt === b.wt &&
  a.worktreeScope === b.worktreeScope &&
  a.workspaceScope === b.workspaceScope &&
  a.commit === b.commit &&
  a.base === b.base &&
  a.file === b.file &&
  a.turnEntryId === b.turnEntryId

function parseChangesWorkbenchScope(rawScope: string | undefined, base: string | undefined, turnEntryId: string | undefined): ChangesWorkbenchScope {
  if (rawScope === 'turn') return 'turn'
  if (rawScope === undefined && turnEntryId !== undefined) return 'turn'
  return resolveEffectiveWorkspaceScope(normalizeWorkspaceScopeParam(rawScope), base)
}

export function applyExplicitWorkbenchParams(
  base: PersistedWorkbenchSelection,
  params: Readonly<Record<string, unknown>>,
  options: { resetTarget: boolean },
): { selection: PersistedWorkbenchSelection; clearSearch: boolean } {
  const parsed = readWorkbenchChangesParams(params)
  if (typeof params['wt'] === 'string') {
    return {
      selection: makeSelection(parsed.worktreeScope, parsed.workspaceScope, parsed),
      clearSearch: true,
    }
  }
  if (options.resetTarget) {
    return {
      selection: makeSelection('all', parsed.workspaceScope, {
        commit: parsed.commit,
        base: parsed.base,
        file: parsed.file,
        turnEntryId: parsed.turnEntryId,
      }),
      clearSearch: true,
    }
  }

  const hasScope = typeof params['scope'] === 'string'
  const hasBase = typeof params['base'] === 'string'
  const hasTurn = typeof params['turnEntryId'] === 'string' || typeof params['turn'] === 'string'
  let nextBase = hasBase ? parsed.base : base.base
  let nextWorkspaceScope = base.workspaceScope
  let nextWorktreeScope = base.worktreeScope
  let nextTurnEntryId = hasTurn ? parsed.turnEntryId : base.turnEntryId

  if (hasScope || hasTurn) {
    nextWorkspaceScope = parseChangesWorkbenchScope(
      hasScope ? (params['scope'] as string) : undefined,
      nextBase,
      parsed.turnEntryId,
    )
    nextWorktreeScope = parsed.worktreeScope
    if (nextWorkspaceScope !== 'since' && !hasBase) nextBase = undefined
    if (nextWorkspaceScope !== 'turn') nextTurnEntryId = undefined
  } else if (hasBase && base.workspaceScope === 'since' && nextBase === undefined) {
    nextWorkspaceScope = 'working'
  }

  return {
    selection: makeSelection(nextWorktreeScope, nextWorkspaceScope, {
      wt: base.wt,
      commit: typeof params['commit'] === 'string' ? parsed.commit : base.commit,
      base: nextBase,
      file: typeof params['file'] === 'string' ? parsed.file : base.file,
      turnEntryId: nextTurnEntryId,
    }),
    clearSearch: false,
  }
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
  if (!selection) return ''
  if (selection.kind === 'worktree') return `wt:${selection.worktreeId}`
  return selection.terminalId !== undefined ? `term:${selection.terminalId}` : `conv:${selection.conversationId}`
}

/**
 * `since` scope requires a baseline commit SHA; without one, degrade cleanly to `working`
 * so neither Screen nor Workbench sends an invalid `scope: 'since'` request to the backend.
 */
export const resolveEffectiveWorkspaceScope = (
  scope: WorkspaceDiffScope,
  base: string | undefined,
): WorkspaceDiffScope => (scope === 'since' && base === undefined ? 'working' : scope)

export const resolveEffectiveChangesScope = (
  scope: ChangesWorkbenchScope,
  base: string | undefined,
): ChangesWorkbenchScope => (scope === 'turn' ? 'turn' : resolveEffectiveWorkspaceScope(scope, base))

export const toGitWorkspaceScope = (scope: ChangesWorkbenchScope): WorkspaceDiffScope =>
  scope === 'turn' ? 'working' : scope

export const buildSummaryScopeKey = (parts: {
  targetKey: string
  scope: string
  commit?: string
  base?: string
}): string => [parts.targetKey, parts.scope, parts.commit ?? '', parts.base ?? ''].join('\u0000')

function buildInspectRequest(
  params: {
    selection: ChangesTargetSelection
    worktreeScope: WorktreeDiffScope
    workspaceScope: WorkspaceDiffScope
    commit?: string
    base?: string
    filePath?: string
    oldPath?: string
  },
  isFile: boolean,
): ChangesActionRequest {
  const fileFields = isFile
    ? { filePath: params.filePath, ...(params.oldPath !== undefined ? { oldPath: params.oldPath } : {}) }
    : {}
  if (params.selection.kind === 'worktree') {
    return {
      actionId: isFile ? 'inspect_worktree_file' : 'inspect_worktree',
      pluginId: WORKTREE_PLUGIN_ID,
      input: {
        worktreeId: params.selection.worktreeId,
        ...fileFields,
        scope: params.worktreeScope,
        ...(params.worktreeScope === 'committed' && params.commit !== undefined ? { commit: params.commit } : {}),
      },
    }
  }
  const effectiveScope = resolveEffectiveWorkspaceScope(params.workspaceScope, params.base)
  return {
    actionId: isFile ? 'inspect_workspace_file' : 'inspect_workspace',
    input: {
      ...(params.selection.terminalId !== undefined
        ? { terminalId: params.selection.terminalId }
        : { conversationId: params.selection.conversationId }),
      ...fileFields,
      scope: effectiveScope,
      ...(effectiveScope === 'commit' && params.commit !== undefined ? { commit: params.commit } : {}),
      ...(effectiveScope === 'since' && params.base !== undefined ? { baseCommit: params.base } : {}),
    },
  }
}

export const buildInspectSummaryRequest = (params: {
  selection: ChangesTargetSelection
  worktreeScope: WorktreeDiffScope
  workspaceScope: WorkspaceDiffScope
  commit?: string
  base?: string
}): ChangesActionRequest => buildInspectRequest(params, false)

export const buildInspectFileRequest = (params: {
  selection: ChangesTargetSelection
  filePath: string
  oldPath?: string
  worktreeScope: WorktreeDiffScope
  workspaceScope: WorkspaceDiffScope
  commit?: string
  base?: string
}): ChangesActionRequest => buildInspectRequest(params, true)

export const formatChangesActionError = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function hasConversationSettled(
  prev: WatchedConversationSnapshot,
  next: { id: number; status: string; completionSeq: number },
): boolean {
  if (prev.id !== next.id) return false
  const statusSettled =
    (prev.status === 'working' || prev.status === 'blocked') &&
    (next.status === 'idle' || next.status === 'done' || next.status === 'error')
  return statusSettled || (prev.completionSeq !== undefined && next.completionSeq > prev.completionSeq)
}

export const filterActiveWorktreesForConversation = (
  worktrees: readonly ManagedWorktreeSummaryView[],
  conversationId: number | undefined,
): ManagedWorktreeSummaryView[] =>
  conversationId === undefined
    ? []
    : worktrees.filter(
        (w) => w.status === 'active' && (w.parentConversationId === conversationId || w.conversationId === conversationId),
      )

export const formatWorktreeBranchLabel = (wt: Pick<ManagedWorktreeSummaryView, 'branch' | 'nodeId'>): string =>
  wt.nodeId && wt.nodeId !== 'local' ? `${wt.branch} (${wt.nodeId})` : wt.branch

export function getBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const existing = cache.get(key)
  if (existing === undefined) return undefined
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
  if (cache.has(key)) cache.delete(key)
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
  const rawScope = typeof params?.['scope'] === 'string' ? params['scope'] : undefined
  const base = readNonEmptyString(params?.['base'])
  const turnEntryId = readNonEmptyString(params?.['turnEntryId'] ?? params?.['turn'])
  return makeSelection(
    normalizeWorktreeScopeParam(rawScope),
    parseChangesWorkbenchScope(rawScope, base, turnEntryId),
    {
      wt: readNonEmptyString(params?.['wt']),
      commit: readNonEmptyString(params?.['commit']),
      base,
      file: readNonEmptyString(params?.['file']),
      turnEntryId,
    },
  )
}
