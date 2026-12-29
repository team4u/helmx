/**
 * Cross-plugin bridge between builtin:swarm and builtin:worktree.
 */
import { HelmxError, type HelmxPluginContext } from '@helmx/protocol'
import { WORKTREE_PLUGIN_ID, type WorktreeInspectResult } from '../contracts.js'
import { truncateUtf8 } from './board-router.js'
import type { GroupMemberState, RetainedWorktreeInfo, UncleanedWorktreeInfo, WorktreeHandoffSnapshot } from './contracts.js'

export { WORKTREE_PLUGIN_ID }

export type CheckedMemberWorktree = NonNullable<Awaited<ReturnType<typeof checkMemberWorktree>>>
export const memberHoldId = (groupId: string, memberName: string) => `${groupId}:${memberName}`

export const isIgnorableWorktreeError = (err: unknown): boolean =>
  err instanceof HelmxError && (err.code === 'not_found' || err.code === 'plugin_disabled' || err.code === 'unknown_action')

export const isUsageUnverifiableWorktreeError = (err: unknown): boolean =>
  err instanceof HelmxError && err.code === 'worktree_usage_unverifiable'

export function extractChangedFilesPreview(inspected: WorktreeInspectResult, maxItems = 20): string[] {
  const seen = new Set<string>(), out: string[] = []
  for (const file of inspected.files) {
    const clean = truncateUtf8(file.path.trim(), 512)
    if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean); if (out.length >= maxItems) break }
  }
  return out
}

export const inspectManagedWorktree = (ctx: HelmxPluginContext, worktreeId: string, signal?: AbortSignal): Promise<WorktreeInspectResult> =>
  ctx.host.invokeAction(WORKTREE_PLUGIN_ID, 'inspect_worktree', { worktreeId }, signal ? { signal } : undefined) as Promise<WorktreeInspectResult>

export const toWorktreeHandoffSnapshot = (worktreeId: string, inspected: WorktreeInspectResult): WorktreeHandoffSnapshot => ({
  worktreeId,
  ...(inspected.currentBranch !== undefined ? { branch: inspected.currentBranch } : {}),
  ...(inspected.commitsAhead !== undefined ? { commitsAhead: inspected.commitsAhead } : {}),
  dirtyCount: inspected.summary.dirtyFileCount, additions: inspected.summary.additions, deletions: inspected.summary.deletions,
  changedFilesPreview: extractChangedFilesPreview(inspected),
})

export async function checkMemberWorktree(
  ctx: HelmxPluginContext, { name: memberName, nodeId, worktreeId }: Pick<GroupMemberState, 'name' | 'nodeId' | 'worktreeId'>, signal?: AbortSignal,
) {
  if (worktreeId === undefined) return
  const tree = await inspectManagedWorktree(ctx, worktreeId, signal)
  const location = { memberName, nodeId, worktreeId, branch: tree.currentBranch ?? tree.record.branch, path: tree.record.path }
  const dirtyCount = tree.summary.dirtyFileCount
  // Retention uses the merge reference. Board snapshots show distance from the original base.
  const commitsAhead = tree.unmergedCommits ?? tree.commitsAhead ?? 0
  const retained = tree.exists && (dirtyCount > 0 || commitsAhead > 0) ? { ...location, commitsAhead } : undefined
  return { exists: tree.exists, location, dirtyCount, retained }
}

export const releaseWorktreeHoldById = async (ctx: HelmxPluginContext, holdId: string, worktreeId: string, signal?: AbortSignal): Promise<void> => {
  await ctx.host.invokeAction(WORKTREE_PLUGIN_ID, 'release_worktree_hold', { worktreeId, holdId }, signal ? { signal } : undefined)
}

export const releaseWorktreeHold = (ctx: HelmxPluginContext, groupId: string, memberName: string, worktreeId: string, signal?: AbortSignal): Promise<void> =>
  releaseWorktreeHoldById(ctx, memberHoldId(groupId, memberName), worktreeId, signal)

export async function cleanupManagedWorktree(
  ctx: HelmxPluginContext, worktreeId: string, holdId: string, opts: { force?: boolean; allowUnverifiedUsage?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  await ctx.host.invokeAction(
    WORKTREE_PLUGIN_ID, 'cleanup_held_worktree',
    { worktreeId, holdId, ...(opts.force === true ? { force: true } : {}), ...(opts.allowUnverifiedUsage === true ? { allowUnverifiedUsage: true } : {}) },
    opts.signal ? { signal: opts.signal } : undefined,
  )
}

/** Settle member worktree: cleanup first (without pre-releasing hold so failures never leak holds), or release hold when retaining/falling back on usage_unverifiable. */
export async function settleMemberWorktree(
  ctx: HelmxPluginContext, groupId: string, item: CheckedMemberWorktree,
  opts: { keepWorktree: boolean; force: boolean; allowUnverifiedUsage?: boolean; cleanupCleanWhenKeeping?: boolean; signal?: AbortSignal },
): Promise<{ retained?: RetainedWorktreeInfo; uncleaned?: UncleanedWorktreeInfo }> {
  const { location, retained, exists } = item
  const { worktreeId, memberName } = location
  const cleanup = exists && (!opts.keepWorktree || (!retained && opts.cleanupCleanWhenKeeping === true))
  if (cleanup) {
    try {
      await cleanupManagedWorktree(ctx, worktreeId, memberHoldId(groupId, memberName), opts)
      return {}
    } catch (error) {
      if (!isUsageUnverifiableWorktreeError(error)) throw error
    }
  }
  await releaseWorktreeHold(ctx, groupId, memberName, worktreeId, opts.signal)
  if (cleanup) return { uncleaned: { ...location, reason: 'usage_unverifiable' } }
  return retained ? { retained } : {}
}
