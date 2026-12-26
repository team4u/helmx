/**
 * Pure helpers, request builders, bounded LRU cache, and param adapters for `builtin:changes`.
 * Zero React/DOM dependencies (Fast Refresh compliant).
 */
import { readTrimmedStrings, formatErrorMessage, getBoundedCacheEntry, putBoundedCacheEntry as putBoundedEntry } from '@helmx/plugin-client'
import type { WorkspaceDiffScope, WorktreeDiffScope } from '../../contracts-types.js'
import { asObj, normalizeWorkspaceScopeParam, normalizeWorktreeScopeParam, parseWorkspaceDiffScope, parseWorktreeDiffScope, type ChangesTargetSelection, type ManagedWorktreeSummaryView } from './diff-model.ts'

export const WORKTREE_PLUGIN_ID = 'builtin:worktree' as const
export const ALL_COMMITTED_VALUE = '__all__' as const
export const SEARCH_VISIBILITY_THRESHOLD = 8
export const MAX_FILE_CACHE_ENTRIES = 64

export interface WatchedConversationSnapshot { id?: number; status?: string; completionSeq?: number }
export interface ChangesActionRequest { actionId: string; pluginId?: string; input: Record<string, unknown> }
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
export const DEFAULT_WORKBENCH_SELECTION: PersistedWorkbenchSelection = { worktreeScope: 'all', workspaceScope: 'working' }

const PARAM_KEYS = ['wt', 'scope', 'commit', 'base', 'file', 'turnEntryId', 'turn'] as const

const fields = ['wt', 'commit', 'base', 'file', 'turnEntryId'] as const

export const readNonEmptyString = (raw: unknown): string | undefined =>
  typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined

export function parsePositiveIntParam(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined
  const num = Number(raw)
  return Number.isSafeInteger(num) && num > 0 ? num : undefined
}

export const resolveEffectiveWorkspaceScope = (scope: WorkspaceDiffScope, base: string | undefined): WorkspaceDiffScope =>
  scope === 'since' && base === undefined ? 'working' : scope

export const resolveEffectiveChangesScope = (scope: ChangesWorkbenchScope, base: string | undefined): ChangesWorkbenchScope =>
  scope === 'turn' ? 'turn' : resolveEffectiveWorkspaceScope(scope, base)

export const toGitWorkspaceScope = (scope: ChangesWorkbenchScope): WorkspaceDiffScope =>
  scope === 'turn' ? 'working' : scope

export function parsePersistedWorkbenchSelection(raw: unknown): PersistedWorkbenchSelection | undefined {
  const rec = asObj(raw)
  if (!rec) return undefined
  const wtScope = parseWorktreeDiffScope(rec['worktreeScope'])
  const wsScope = rec['workspaceScope'] === 'turn' ? 'turn' : parseWorkspaceDiffScope(rec['workspaceScope'])
  if (wtScope === undefined || wsScope === undefined) return undefined
  const params = readTrimmedStrings(rec, fields)
  return { ...params, worktreeScope: wtScope, workspaceScope: resolveEffectiveChangesScope(wsScope, params.base) }
}

export const parsePersistedWorkbenchSearch = (raw: unknown): string | undefined => (typeof raw === 'string' ? raw : undefined)
export const hasExplicitWorkbenchParams = (params: Readonly<Record<string, unknown>> | undefined): boolean =>
  params !== undefined && PARAM_KEYS.some((k) => typeof params[k] === 'string')

export const workbenchSelectionsEqual = (a: PersistedWorkbenchSelection, b: PersistedWorkbenchSelection): boolean =>
  a.worktreeScope === b.worktreeScope && a.workspaceScope === b.workspaceScope && fields.every(key => a[key] === b[key])

const parseChangesWorkbenchScope = (rawScope: string | undefined, base: string | undefined, turnEntryId: string | undefined): ChangesWorkbenchScope =>
  rawScope === 'turn' || (rawScope === undefined && turnEntryId !== undefined) ? 'turn' : resolveEffectiveWorkspaceScope(normalizeWorkspaceScopeParam(rawScope), base)

export function readWorkbenchChangesParams(params: Readonly<Record<string, unknown>> | undefined): ParsedWorkbenchParams {
  const rawScope = typeof params?.scope === 'string' ? params.scope : undefined
  const values = readTrimmedStrings({ ...params, turnEntryId: params?.turnEntryId ?? params?.turn }, fields)
  return {
    ...values, worktreeScope: normalizeWorktreeScopeParam(rawScope),
    workspaceScope: parseChangesWorkbenchScope(rawScope, values.base, values.turnEntryId),
  }
}

export function applyExplicitWorkbenchParams(
  base: PersistedWorkbenchSelection,
  params: Readonly<Record<string, unknown>>,
  options: { resetTarget: boolean },
): { selection: PersistedWorkbenchSelection; clearSearch: boolean } {
  const parsed = readWorkbenchChangesParams(params)
  if (typeof params.wt === 'string') return { selection: parsed, clearSearch: true }
  if (options.resetTarget) return { selection: { ...parsed, worktreeScope: 'all' }, clearSearch: true }

  const next = { ...base }
  const turn = typeof params.turnEntryId === 'string' || typeof params.turn === 'string'
  for (const field of fields) {
    if (typeof params[field] !== 'string' && !(field === 'turnEntryId' && turn)) continue
    if (parsed[field] === undefined) delete next[field]
    else next[field] = parsed[field]
  }
  if (typeof params.scope === 'string' || turn) {
    next.worktreeScope = parsed.worktreeScope
    next.workspaceScope = parseChangesWorkbenchScope(typeof params.scope === 'string' ? params.scope : undefined, next.base, parsed.turnEntryId)
    if (next.workspaceScope !== 'since' && typeof params.base !== 'string') delete next.base
    if (next.workspaceScope !== 'turn') delete next.turnEntryId
  } else next.workspaceScope = resolveEffectiveChangesScope(next.workspaceScope, next.base)
  return { selection: next, clearSearch: false }
}

export const formatTargetKey = (selection: ChangesTargetSelection | undefined): string =>
  !selection ? '' : selection.kind === 'worktree' ? `wt:${selection.worktreeId}` : selection.terminalId !== undefined ? `term:${selection.terminalId}` : `conv:${selection.conversationId}`

export const buildSummaryScopeKey = (p: { targetKey: string; scope: string; commit?: string; base?: string }): string =>
  [p.targetKey, p.scope, p.commit ?? '', p.base ?? ''].join('\u0000')

interface InspectTarget {
  selection: ChangesTargetSelection
  worktreeScope: WorktreeDiffScope
  workspaceScope: WorkspaceDiffScope
  commit?: string
  base?: string
}
interface FilePaths { filePath: string; oldPath?: string }

function buildInspectRequest(p: InspectTarget, file?: FilePaths): ChangesActionRequest {
  const fileFields = file ? { filePath: file.filePath, ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}) } : {}
  if (p.selection.kind === 'worktree') {
    return {
      actionId: file ? 'inspect_worktree_file' : 'inspect_worktree',
      pluginId: WORKTREE_PLUGIN_ID,
      input: { worktreeId: p.selection.worktreeId, ...fileFields, scope: p.worktreeScope, ...(p.worktreeScope === 'committed' && p.commit !== undefined ? { commit: p.commit } : {}) },
    }
  }
  const effectiveScope = resolveEffectiveWorkspaceScope(p.workspaceScope, p.base)
  return {
    actionId: file ? 'inspect_workspace_file' : 'inspect_workspace',
    input: {
      ...(p.selection.terminalId !== undefined ? { terminalId: p.selection.terminalId } : { conversationId: p.selection.conversationId }),
      ...fileFields,
      scope: effectiveScope,
      ...(effectiveScope === 'commit' && p.commit !== undefined ? { commit: p.commit } : {}),
      ...(effectiveScope === 'since' && p.base !== undefined ? { baseCommit: p.base } : {}),
    },
  }
}

export const buildInspectSummaryRequest = (p: InspectTarget): ChangesActionRequest => buildInspectRequest(p)
export const buildInspectFileRequest = ({ filePath, oldPath, ...target }: InspectTarget & FilePaths): ChangesActionRequest =>
  buildInspectRequest(target, { filePath, oldPath })

export { formatErrorMessage as formatChangesActionError }

export const hasConversationSettled = (prev: WatchedConversationSnapshot, next: { id: number; status: string; completionSeq: number }): boolean =>
  prev.id === next.id &&
  (((prev.status === 'working' || prev.status === 'blocked') && (next.status === 'idle' || next.status === 'done' || next.status === 'error')) ||
    (prev.completionSeq !== undefined && next.completionSeq > prev.completionSeq))

export const filterActiveWorktreesForConversation = (worktrees: readonly ManagedWorktreeSummaryView[], conversationId: number | undefined): ManagedWorktreeSummaryView[] =>
  conversationId === undefined ? [] : worktrees.filter((w) => w.status === 'active' && (w.parentConversationId === conversationId || w.conversationId === conversationId))

export const formatWorktreeBranchLabel = (wt: Pick<ManagedWorktreeSummaryView, 'branch' | 'nodeId'>): string =>
  wt.nodeId && wt.nodeId !== 'local' ? `${wt.branch} (${wt.nodeId})` : wt.branch

export { getBoundedCacheEntry }

export function putBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number = MAX_FILE_CACHE_ENTRIES): void {
  putBoundedEntry(cache, key, value, maxEntries)
}
