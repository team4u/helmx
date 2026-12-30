/**
 * builtin:worktree 受管 Worktree 动作注册。
 */
import { HelmxError, NODE_ID_PATTERN, SCHEMA_PRIMITIVES, s, type HelmxPluginContext, type Infer, type PluginActionContext, type Schema } from '@helmx/protocol'
import { WORKTREE_PLUGIN_ID } from '../contracts.js'
import { GIT_DIFF_COMMIT_ENTRY_SCHEMA, GIT_DIFF_FILE_ENTRY_SCHEMA, GIT_DIFF_FILE_RESULT_SCHEMA, GIT_DIFF_SUMMARY_SCHEMA } from '../git-diff/git-diff-schemas.js'
import { actionResource, canAccess, fixedResource } from '../resource-access.js'
import { guardWorktree, worktrees } from './access.js'
import type { WorktreeRecordSelector } from './worktree-store.js'
import type { CleanupResult } from './worktree.js'
import type { WorktreeIsolation } from './isolation.js'
import type { AttachCurrentResult, DetachCurrentResult } from './isolation-types.js'

export interface WorktreeActionDeps { isolation: WorktreeIsolation }

const nonBlankStr = (description: string) => s.string({ minLength: 1, pattern: /\S/, description })
const SCOPE_VALUES = ['all', 'committed', 'uncommitted'] as const
const WORKTREE_COORDS_PROPS = { worktreeId: s.string(), path: s.string(), branch: s.string(), nodeId: s.string() }

const WORKTREE_SELECTOR_PROPS = {
  worktreeId: s.optional(s.string({ description: 'Managed worktree registration ID (node:path; mutually exclusive with conversationId/path)' })),
  conversationId: s.optional(s.number({ minimum: 1, description: 'Sub-conversation ID (mutually exclusive with worktreeId/path)' })),
  path: s.optional(s.string({ description: 'Worktree absolute path (mutually exclusive with conversationId; same-name paths across nodes need nodeId)' })),
  nodeId: s.optional(s.string({ description: 'Target node ID (only combinable with path, disambiguating same-name paths across nodes)' })),
}

const CLEANUP_OPTION_PROPS = {
  deleteBranch: s.optional(s.boolean({ description: 'Also delete the helmx/spawn-* branch (default false)' })),
  mergedInto: s.optional(s.string({ description: 'Target ref already merged into (defaults to baseBranch or main HEAD)' })),
  force: s.optional(s.boolean({ description: 'Bypass uncommitted/unmerged check (never bypasses holds/occupancy/locked)' })),
  allowUnverifiedUsage: s.optional(s.boolean({ description: 'Bypass missing process-occupancy scan on unsupported platforms (only after worktree_usage_unverifiable error and manual check)' })),
}

/** UI 持久化索引：有界标量/坐标字段，剔除可能冗长的 prune.output 原文。 */
export const cleanupPresentationMetaSchema = s.object({
  removed: s.boolean(),
  worktreeId: s.string({ maxLength: 4096 }),
  path: s.string({ maxLength: 4096 }),
  branch: s.string({ maxLength: 512 }),
  nodeId: s.string({ maxLength: 256 }),
  branchDeleted: s.boolean(),
  processUsage: s.optional(s.enum(['verified', 'unverified'] as const)),
  removedReason: s.optional(s.enum(['directory_missing_forced'] as const)),
  pruneRan: s.optional(s.boolean()),
  pruneOk: s.optional(s.boolean()),
})

const CLEANUP_WORKTREE_INPUT_SCHEMA = s.object({ ...WORKTREE_SELECTOR_PROPS, ...CLEANUP_OPTION_PROPS })
const CLEANUP_WORKTREE_OUTPUT_SCHEMA = s.object({
  removed: s.boolean(),
  ...WORKTREE_COORDS_PROPS,
  branchDeleted: s.boolean(),
  processUsage: s.optional(s.enum(['verified', 'unverified'] as const)),
  processUsageNote: s.optional(s.string()),
  removedReason: s.optional(s.enum(['directory_missing_forced'] as const, { description: 'Set only when the registration was force-cleared after the directory was confirmed missing' })),
  prune: s.optional(
    s.object({ ran: s.boolean(), ok: s.boolean(), output: s.optional(s.string()) }, { description: 'git worktree prune outcome (directory-missing force path only; ran=false when no repoRoot anchor)' }),
  ),
})

const WORKTREE_LOCATION_SCHEMA = s.object({
  conversationId: s.integer({ minimum: 1 }), nodeId: s.string(), cwd: s.string(),
  kind: s.enum(['managed', 'linked', 'none', 'unknown'] as const),
})
export type WorktreeLocation = Infer<typeof WORKTREE_LOCATION_SCHEMA>

const INSPECT_WORKTREE_INPUT_SCHEMA = s.object({
  ...WORKTREE_SELECTOR_PROPS,
  scope: s.optional(s.enum(SCOPE_VALUES, { description: 'Inspection scope (all changes vs baseCommit, committed commits only, or uncommitted working tree only)' })),
  commit: s.optional(s.string({ description: 'Optional 7-64 char commit SHA within the branch to inspect a single commit' })),
})

const INSPECT_WORKTREE_OUTPUT_SCHEMA = s.object({
  record: s.anyObject(),
  exists: s.boolean(),
  unavailableReason: s.optional(s.enum(['removed', 'directory_missing'] as const)),
  currentBranch: s.optional(s.string()),
  currentHead: s.optional(s.string()),
  branchChanged: s.optional(s.boolean()),
  commitsAhead: s.optional(s.number()),
  unmergedCommits: s.optional(s.number()),
  diffBase: s.enum(['baseCommit', 'HEAD', 'upstream', 'commit'] as const),
  scope: s.enum(SCOPE_VALUES),
  selectedCommit: s.optional(s.string()),
  commits: s.array(GIT_DIFF_COMMIT_ENTRY_SCHEMA as Schema<unknown>),
  commitsTruncated: s.boolean(),
  summary: GIT_DIFF_SUMMARY_SCHEMA as Schema<unknown>,
  files: s.array(GIT_DIFF_FILE_ENTRY_SCHEMA as Schema<unknown>),
  filesTruncated: s.boolean(),
})

const INSPECT_WORKTREE_FILE_INPUT_SCHEMA = s.object({
  ...WORKTREE_SELECTOR_PROPS,
  filePath: s.string({ minLength: 1, description: 'Repo-relative POSIX path of the changed or untracked file to inspect' }),
  oldPath: s.optional(s.string({ description: 'Optional original repo-relative path for renamed or copied files' })),
  scope: s.optional(s.enum(SCOPE_VALUES, { description: 'Inspection scope matching the summary query' })),
  commit: s.optional(s.string({ description: 'Optional 7-64 char commit SHA when inspecting a single commit' })),
  contextLines: s.optional(s.integer({ minimum: 0, maximum: 20, description: 'Unified diff context lines (0-20; defaults to 3)' })),
})

const ACQUIRE_WORKTREE_INPUT_SCHEMA = s.object({
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Optional worker conversation ID to bind to the newly allocated worktree (omit for external runtimes without a native conversation)' })),
  executionId: s.optional(nonBlankStr('Optional external runtime execution ID to bind to the newly allocated worktree')),
  parentConversationId: s.integer({ minimum: 1, description: 'Parent or coordinator conversation ID used to resolve the spawn target' }),
  profileId: s.optional(nonBlankStr('Optional worker profile ID for spawn target resolution')),
  requestNodeId: s.optional(s.string({ minLength: 1, maxLength: 128, pattern: NODE_ID_PATTERN, description: 'Optional explicit target node ID override' })),
  requestCwd: s.optional(nonBlankStr('Optional explicit source directory override')),
  fork: s.optional(s.boolean({ description: 'Whether the worker conversation was forked from the parent conversation' })),
  hold: s.object({ holdId: nonBlankStr('Stable hold identifier within the owning plugin'), label: nonBlankStr('Human-readable hold diagnostic label (redacted before persistence)') }),
})

const ACQUIRE_WORKTREE_OUTPUT_SCHEMA = s.object({ ...WORKTREE_COORDS_PROPS, baseCommit: s.string() })
const RELEASE_WORKTREE_HOLD_INPUT_SCHEMA = s.object({
  worktreeId: nonBlankStr('Managed worktree registration ID (node:path)'),
  holdId: nonBlankStr('Stable hold identifier expected on the active hold'),
})

const ATTACH_CURRENT_OUTPUT_SCHEMA = s.object({
  ...WORKTREE_COORDS_PROPS,
  baseCommit: s.string(),
  reused: s.boolean({ description: 'true when the worktree already bound to this conversation was reused instead of allocating a new one' }),
  switched: s.boolean({ description: 'true when this call changed the conversation working directory (nodeId, cwd)' }),
  previous: s.object({ nodeId: s.string(), cwd: s.string() }),
})

const DETACH_CURRENT_INPUT_SCHEMA = s.object({
  cleanup: s.optional(s.boolean({ description: 'After unbinding, remove the worktree through the cleanup_worktree guardrails (default false: keep the worktree and branch for inspection / merge)' })),
  ...CLEANUP_OPTION_PROPS,
})

const DETACH_CURRENT_OUTPUT_SCHEMA = s.object({
  ...WORKTREE_COORDS_PROPS,
  restoredNodeId: s.string(),
  restoredCwd: s.string(),
  cwdRestored: s.boolean({ description: 'true when the conversation was moved back to the directory recorded at attach time' }),
  worktreeRetained: s.boolean({ description: 'true while the worktree directory and branch still exist (kept, or cleanup refused)' }),
  branchDeleted: s.boolean(),
  cleanup: s.optional(CLEANUP_WORKTREE_OUTPUT_SCHEMA),
  cleanupRefused: s.optional(s.object({ code: s.string(), message: s.string() })),
})

const boundText = (value: string, max: number): string => (value.length <= max ? value : `${value.slice(0, max - 1)}…`)
const ATTACH_NEXT_STEPS = '后续 read/write/edit/bash 与下一轮模型请求都在该目录执行；结束回合前 git add 与 git commit，收尾用 worktree_detach_current。'

function formatCleanupSummary(r: CleanupResult): string {
  const pruneNote = r.prune === undefined ? '' : r.prune.ran
    ? r.prune.ok ? '；已在主仓执行 git worktree prune 收敛 git 侧残留登记' : `；git worktree prune 失败（git 侧残留登记可能仍在，请人工核对）：${r.prune.output ?? ''}`
    : `；${r.prune.output ?? '未执行 git worktree prune'}`
  const unverified = r.processUsage === 'unverified' ? `（未校验进程占用：${r.processUsageNote ?? '目标节点不支持进程占用扫描，已显式承担风险清理'}）` : ''
  const branchText = r.branchDeleted ? '，分支已删除' : '，分支保留'
  if (!r.removed) return `受管 worktree ${r.path} 此前已清理（幂等跳过；branch: ${r.branch}${r.branchDeleted ? '，分支已删除' : ''}）`
  return r.removedReason === 'directory_missing_forced'
    ? `已按目录缺失恢复路径清除受管 worktree 登记 ${r.path}（branch: ${r.branch}，节点 ${r.nodeId}${branchText}${pruneNote}）`
    : `已移除受管 worktree ${r.path}（branch: ${r.branch}，节点 ${r.nodeId}${branchText}）${unverified}`
}

const formatAttachSummary = (r: AttachCurrentResult): string =>
  r.reused
    ? `当前会话已绑定受管 worktree ${r.path}（branch: ${r.branch}，节点 ${r.nodeId}），本次复用未重复分配${r.switched ? `；会话执行目录已从 ${r.previous.cwd} 对齐回该工作树` : ''}。${ATTACH_NEXT_STEPS}`
    : `已为当前会话分配受管 worktree ${r.path}（branch: ${r.branch}，baseCommit: ${r.baseCommit.slice(0, 12)}，节点 ${r.nodeId}），会话执行目录已从 ${r.previous.cwd} 切换到该工作树（源工作区干净，基于源 HEAD 创建）。${ATTACH_NEXT_STEPS}`

function formatDetachSummary(r: DetachCurrentResult): string {
  const restored = r.cwdRestored
    ? `会话执行目录已恢复为 ${r.restoredCwd}（节点 ${r.restoredNodeId}）`
    : `会话已不在该工作树上，执行目录保持为 ${r.restoredCwd}（节点 ${r.restoredNodeId}）`
  const wt = r.cleanupRefused !== undefined
    ? `请求的清理被 cleanup_worktree 门禁拒绝（${r.cleanupRefused.code}）：${r.cleanupRefused.message}；工作树与分支保留，请检视 / 合入后重试`
    : r.cleanup !== undefined
      ? r.cleanup.removed
        ? `工作树已清理（${r.branchDeleted ? '分支已删除' : '分支保留'}）`
        : `工作树此前已清理（${r.branchDeleted ? '分支已删除' : `分支 ${r.branch} 保留`}）`
      : `工作树与分支 ${r.branch} 保留（未请求清理），请检视 / 合入后用 cleanup_worktree 清理`
  return `已解除当前会话与受管 worktree ${r.path}（branch: ${r.branch}，节点 ${r.nodeId}）的绑定，${restored}。${wt}。`
}

function requireCallerPluginId(context: PluginActionContext, actionId: string): string {
  if (typeof context.callerPluginId !== 'string' || context.callerPluginId.trim().length === 0) {
    throw new HelmxError('action_visibility_forbidden', `Action ${WORKTREE_PLUGIN_ID}.${actionId} requires an authenticated plugin caller (ctx.host.invokeAction)`, 403, { pluginId: WORKTREE_PLUGIN_ID, actionId })
  }
  return context.callerPluginId
}

function requireCurrentConversation(context: PluginActionContext, actionId: string): number {
  const id = context.conversationId
  if (id === undefined || !Number.isSafeInteger(id) || id < 1) {
    throw new HelmxError('validation_error', `${WORKTREE_PLUGIN_ID}.${actionId} 只作用于当前会话：请在会话内调用（模型工具 / run_action），CLI 需加 --current（HELMX_CONVERSATION_ID）；不接受指定其他会话`, 400, { pluginId: WORKTREE_PLUGIN_ID, actionId })
  }
  return id
}

export function registerWorktreeActions(ctx: HelmxPluginContext, { isolation }: WorktreeActionDeps): void {
  const cleanupSelector = (input: WorktreeRecordSelector, context: PluginActionContext) =>
    input.worktreeId === undefined && input.path === undefined && input.conversationId === undefined
      ? { ...input, conversationId: context.conversationId } : input
  const inspectResource = actionResource<WorktreeRecordSelector>(WORKTREE_PLUGIN_ID, 'worktree', 'read',
    input => input.worktreeId || isolation.store.resolveRecord(input, 'inspect').id, [worktrees])
  const manageResource = actionResource<WorktreeRecordSelector>(WORKTREE_PLUGIN_ID, 'worktree', 'manage',
    (input, context) => input.worktreeId || isolation.store.resolveRecord(cleanupSelector(input, context), 'cleanup').id, [worktrees])
  async function inspect<T>(input: WorktreeRecordSelector, load: () => Promise<T>) {
    const check = guardWorktree(ctx.host, isolation.store.resolveRecord(input, 'inspect'), 'read')
    const result = await load()
    check()
    return result
  }

  ctx.action<Infer<typeof CLEANUP_WORKTREE_INPUT_SCHEMA>, CleanupResult>({
    id: 'cleanup_worktree', resource: manageResource,
    description: 'Clean up a helmx-managed Git worktree by worktreeId, conversationId, or path (defaults to current conversation). Refuses uncommitted/unmerged changes unless force: true; pass deleteBranch: true to delete its branch.',
    inputSchema: CLEANUP_WORKTREE_INPUT_SCHEMA,
    outputSchema: CLEANUP_WORKTREE_OUTPUT_SCHEMA,
    cli: { command: ['worktrees', 'cleanup'], description: 'Clean up a managed Git worktree' },
    exposeAsTool: { name: 'cleanup_worktree', formatOutput: (_i, r) => formatCleanupSummary(r) },
    presentationMetaSchema: cleanupPresentationMetaSchema,
    projectPresentationMeta: (_i, r) => ({
      removed: r.removed, worktreeId: boundText(r.worktreeId, 4096), path: boundText(r.path, 4096), branch: boundText(r.branch, 512), nodeId: boundText(r.nodeId, 256), branchDeleted: r.branchDeleted,
      ...(r.processUsage !== undefined ? { processUsage: r.processUsage } : {}),
      ...(r.removedReason !== undefined ? { removedReason: r.removedReason } : {}),
      ...(r.prune !== undefined ? { pruneRan: r.prune.ran, pruneOk: r.prune.ok } : {}),
    }),
    async handler(input, context) {
      return isolation.cleanup(cleanupSelector(input, context), context.signal)
    },
  })

  ctx.action<Infer<typeof SCHEMA_PRIMITIVES.emptyObject>, AttachCurrentResult>({
    // The binding can be created or removed by these actions. Authorize it inside the conversation lock.
    id: 'worktree_attach_current',
    description: 'Give THIS conversation its own managed Git worktree (branch helmx/spawn-<id> from repo HEAD) and switch the session working directory to it in place: subsequent read/write/edit/bash calls and the next model request run inside that worktree, and <worktree_context> is injected every turn. Idempotent: calling it again reuses the bound worktree. Refuses dirty source repos (commit or stash first), restrictToCwd profiles, offline nodes and non-Git directories with diagnostics. Do not delegate just to obtain a worktree.',
    inputSchema: SCHEMA_PRIMITIVES.emptyObject,
    outputSchema: ATTACH_CURRENT_OUTPUT_SCHEMA,
    cli: { command: ['worktrees', 'attach'], description: 'Allocate a managed Git worktree for the current conversation and switch its working directory to it (--current)' },
    exposeAsTool: { name: 'worktree_attach_current', formatOutput: (_i, r) => formatAttachSummary(r) },
    promptGuidelines: ['When a change must land in an isolated worktree or branch (repo convention), take one for THIS conversation with this tool instead of delegating: where the change lives is a workspace requirement, not a reason to hand the work to another agent. Commit before detaching, then call worktree_detach_current.'],
    handler: (_input, context) => isolation.attachCurrent(requireCurrentConversation(context, 'worktree_attach_current'), context.signal),
  })

  ctx.action<Infer<typeof DETACH_CURRENT_INPUT_SCHEMA>, DetachCurrentResult>({
    id: 'worktree_detach_current',
    description: 'Return THIS conversation to the working directory it had before worktree_attach_current and unbind it from the managed worktree. The worktree and its helmx/spawn-* branch are kept for inspection and merge unless cleanup: true, which runs the same guardrails as cleanup_worktree (dirty or unmerged worktrees, holds and process occupancy refuse; the refusal is reported instead of forced). Unmerged branches are never deleted automatically.',
    inputSchema: DETACH_CURRENT_INPUT_SCHEMA,
    outputSchema: DETACH_CURRENT_OUTPUT_SCHEMA,
    cli: { command: ['worktrees', 'detach'], description: 'Restore the current conversation working directory and unbind its managed worktree (--current; --cleanup to remove it through cleanup guardrails)' },
    exposeAsTool: { name: 'worktree_detach_current', formatOutput: (_i, r) => formatDetachSummary(r) },
    promptGuidelines: ['Finish work in an attached worktree with git add / git commit first, then call worktree_detach_current; keep the worktree (omit cleanup) until its branch has been inspected and merged, and report honestly that unmerged branches are retained.'],
    handler: (input, context) => isolation.detachCurrent(requireCurrentConversation(context, 'worktree_detach_current'), input, context.signal),
  })

  ctx.action<Infer<typeof SCHEMA_PRIMITIVES.emptyObject>, WorktreeLocation>({
    id: 'resolve_worktree',
    resource: actionResource(WORKTREE_PLUGIN_ID, 'worktree', 'read', (_input, context) => {
      const { nodeId = 'local', cwd } = ctx.host.getConversation(requireCurrentConversation(context, 'resolve_worktree'))
      return isolation.activeAt(nodeId, cwd)?.id ?? `${nodeId}:${cwd}`
    }, [worktrees]),
    readOnly: true,
    description: 'Check the current conversation directory for an active registration or a linked Git worktree',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: SCHEMA_PRIMITIVES.emptyObject,
    outputSchema: WORKTREE_LOCATION_SCHEMA,
    handler: (_input, context) => isolation.resolveWorktree(requireCurrentConversation(context, 'resolve_worktree'), context.signal),
  })

  ctx.action({
    id: 'list_worktrees',
    description: 'List managed Git worktree registrations (including metadata of cleaned-up records)',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: SCHEMA_PRIMITIVES.emptyObject,
    outputSchema: s.object({ worktrees: s.array(s.anyObject()) }),
    cli: { command: ['worktrees', 'list'], description: 'List managed Git worktree registrations' },
    handler: () => ({ worktrees: isolation.allocator.list().filter(record => canAccess(() => { guardWorktree(ctx.host, record, 'read') })) }),
  })

  ctx.action<Infer<typeof INSPECT_WORKTREE_INPUT_SCHEMA>, Awaited<ReturnType<WorktreeIsolation['allocator']['inspect']>>>({
    id: 'inspect_worktree', resource: inspectResource,
    description: 'Read-only structured inspection of one managed Git worktree: registration metadata plus lightweight git file summary and commit list on the target node (never runs full-repo diff)',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: INSPECT_WORKTREE_INPUT_SCHEMA,
    outputSchema: INSPECT_WORKTREE_OUTPUT_SCHEMA,
    cli: { command: ['worktrees', 'inspect'], description: 'Read-only structured inspection of a managed Git worktree (metadata + changed file stats + commits)', positional: [{ field: 'worktreeId', required: true }] },
    handler(input, context) {
      // A scoped child delegates snapshot collection to its hold owner. A relay can
      // change context.conversationId, so bind to the authenticated origin instead.
      const origin = context.callerPrincipal ? ctx.host.captureDelegation().conversationId : undefined
      if (origin !== undefined && ctx.host.getConversation(origin).parentConversationId !== undefined) {
        const bound = input.worktreeId && isolation.allocator.findActive({ worktreeId: input.worktreeId })
        if (!bound || bound.conversationId !== origin || !bound.hold || bound.hold.pluginId !== context.callerPluginId) {
          throw new HelmxError('conversation_scope_violation', '受限子会话只能由持有锁的插件检视本会话绑定的工作树', 403)
        }
      }
      return inspect(input, () => isolation.allocator.inspect(input, context.signal))
    },
  })

  ctx.action<Infer<typeof INSPECT_WORKTREE_FILE_INPUT_SCHEMA>, Awaited<ReturnType<WorktreeIsolation['allocator']['inspectFile']>>>({
    id: 'inspect_worktree_file', resource: inspectResource,
    description: 'Read-only single-file diff or bounded untracked file preview for one managed Git worktree',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: INSPECT_WORKTREE_FILE_INPUT_SCHEMA,
    outputSchema: GIT_DIFF_FILE_RESULT_SCHEMA,
    cli: { command: ['worktrees', 'file'], description: 'Read-only single-file diff or bounded untracked preview inside a managed Git worktree', positional: [{ field: 'worktreeId', required: true }] },
    handler: (input, context) => inspect(input, () => isolation.allocator.inspectFile(input, context.signal)),
  })

  ctx.action<Infer<typeof ACQUIRE_WORKTREE_INPUT_SCHEMA>, Infer<typeof ACQUIRE_WORKTREE_OUTPUT_SCHEMA>>({
    id: 'acquire_worktree', resource: fixedResource(WORKTREE_PLUGIN_ID, 'worktrees', 'manage'),
    description: 'Allocate a managed Git worktree for a worker conversation and attach a durable plugin hold owned by the calling plugin',
    visibility: 'internal',
    inputSchema: ACQUIRE_WORKTREE_INPUT_SCHEMA,
    outputSchema: ACQUIRE_WORKTREE_OUTPUT_SCHEMA,
    handler: (input, context) =>
      isolation.acquireWorktree(
        { ...input, hold: { pluginId: requireCallerPluginId(context, 'acquire_worktree'), holdId: input.hold.holdId, label: input.hold.label } },
        context.signal,
      ),
  })

  const cleanupHeld = s.extend(RELEASE_WORKTREE_HOLD_INPUT_SCHEMA, {
    force: s.optional(s.boolean()), allowUnverifiedUsage: s.optional(s.boolean()),
  })
  ctx.action<Infer<typeof cleanupHeld>, CleanupResult>({
    id: 'cleanup_held_worktree', resource: manageResource, visibility: 'internal',
    description: 'Remove a managed checkout and branch under the calling plugin’s exact hold.',
    inputSchema: cleanupHeld, outputSchema: CLEANUP_WORKTREE_OUTPUT_SCHEMA,
    handler: ({ holdId, ...options }, context) => isolation.cleanup({
      ...options, deleteBranch: true, expectedHold: { pluginId: requireCallerPluginId(context, 'cleanup_held_worktree'), holdId },
    }, context.signal),
  })

  ctx.action<Infer<typeof RELEASE_WORKTREE_HOLD_INPUT_SCHEMA>, { released: boolean }>({
    id: 'release_worktree_hold', resource: manageResource,
    description: 'Release a durable plugin hold owned by the calling plugin on a managed Git worktree',
    visibility: 'internal',
    inputSchema: RELEASE_WORKTREE_HOLD_INPUT_SCHEMA,
    outputSchema: s.object({ released: s.boolean() }),
    handler: (input, context) =>
      isolation.releaseWorktreeHold({ worktreeId: input.worktreeId, pluginId: requireCallerPluginId(context, 'release_worktree_hold'), holdId: input.holdId }),
  })
}
