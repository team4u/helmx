/**
 * builtin:worktree 受管 Worktree 动作（cleanup_worktree / list_worktrees / inspect_worktree，
 * 以及内部跨插件动作 acquire_worktree / release_worktree_hold）。
 *
 * - cleanup_worktree 通过 `exposeAsTool` 单点声明直投模型工具（`name: 'cleanup_worktree'`、
 *   `formatOutput` 摘要文本、`presentationMetaSchema` + `projectPresentationMeta` 有界 UI 索引），
 *   五端复用同一 handler，彻底消除 `ctx.tool` + `ctx.action` 重复声明；
 * - acquire_worktree / release_worktree_hold 声明 `visibility: 'internal'`，拒绝 HTTP /
 *   `run_action` / Workflow DSL，仅允许插件经 `ctx.host.invokeAction` 调用，且持久锁归属插件 ID
 *   完全取自宿主盖章注入、不可伪造的 `context.callerPluginId`。
 */
import {
  HelmxError,
  NODE_ID_PATTERN,
  SCHEMA_PRIMITIVES,
  s,
  type HelmxPluginContext,
  type Infer,
  type PluginActionContext,
  type Schema,
} from '@helmx/protocol'
import { WORKTREE_PLUGIN_ID } from '../contracts.js'
import {
  GIT_DIFF_COMMIT_ENTRY_SCHEMA,
  GIT_DIFF_FILE_ENTRY_SCHEMA,
  GIT_DIFF_FILE_RESULT_SCHEMA,
  GIT_DIFF_SUMMARY_SCHEMA,
} from '../git-diff/git-diff-schemas.js'
import type { CleanupResult } from './worktree.js'
import type { WorktreeIsolation } from './isolation.js'

export interface WorktreeActionDeps {
  isolation: WorktreeIsolation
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

const CLEANUP_WORKTREE_INPUT_SCHEMA = s.object({
  worktreeId: s.optional(s.string({ description: 'Worktree ID (node:path; exclusive with conversationId/path/nodeId)' })),
  conversationId: s.optional(s.number({ minimum: 1, description: 'Sub-conversation ID (exclusive with path)' })),
  path: s.optional(s.string({ description: 'Worktree absolute path (exclusive with conversationId)' })),
  nodeId: s.optional(s.string({ description: 'Node ID (only with path to disambiguate across nodes)' })),
  deleteBranch: s.optional(s.boolean({ description: 'Also delete the helmx/spawn-* branch (default false)' })),
  mergedInto: s.optional(s.string({ description: 'Target ref already merged into (defaults to baseBranch or main HEAD)' })),
  force: s.optional(s.boolean({ description: 'Bypass uncommitted/unmerged check (never bypasses holds/occupancy/locked)' })),
  allowUnverifiedUsage: s.optional(
    s.boolean({
      description:
        'Bypass missing process-occupancy scan on unsupported platforms (only after worktree_usage_unverifiable error and manual check)',
    }),
  ),
})

const CLEANUP_WORKTREE_OUTPUT_SCHEMA = s.object({
  removed: s.boolean(),
  worktreeId: s.string(),
  path: s.string(),
  branch: s.string(),
  nodeId: s.string(),
  branchDeleted: s.boolean(),
  processUsage: s.optional(s.enum(['verified', 'unverified'] as const)),
  processUsageNote: s.optional(s.string()),
  removedReason: s.optional(
    s.enum(['directory_missing_forced'] as const, {
      description: 'Set only when the registration was force-cleared after the directory was confirmed missing',
    }),
  ),
  prune: s.optional(
    s.object(
      {
        ran: s.boolean(),
        ok: s.boolean(),
        output: s.optional(s.string()),
      },
      {
        description: 'git worktree prune outcome (directory-missing force path only; ran=false when no repoRoot anchor)',
      },
    ),
  ),
})

const LIST_WORKTREES_OUTPUT_SCHEMA = s.object({
  worktrees: s.array(s.anyObject()),
})

const WORKTREE_INSPECT_SELECTOR_PROPS = {
  worktreeId: s.optional(
    s.string({ description: 'Managed worktree registration ID (node:path; mutually exclusive with conversationId/path)' }),
  ),
  conversationId: s.optional(
    s.number({ minimum: 1, description: 'Sub-conversation ID (mutually exclusive with worktreeId/path)' }),
  ),
  path: s.optional(
    s.string({
      description:
        'Worktree absolute path (mutually exclusive with conversationId; same-name paths across nodes need nodeId)',
    }),
  ),
  nodeId: s.optional(
    s.string({
      description: 'Target node ID (only combinable with path, disambiguating same-name paths across nodes)',
    }),
  ),
}

const INSPECT_WORKTREE_INPUT_SCHEMA = s.object({
  ...WORKTREE_INSPECT_SELECTOR_PROPS,
  scope: s.optional(
    s.enum(['all', 'committed', 'uncommitted'] as const, {
      description:
        'Inspection scope (all changes vs baseCommit, committed commits only, or uncommitted working tree only)',
    }),
  ),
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
  scope: s.enum(['all', 'committed', 'uncommitted'] as const),
  selectedCommit: s.optional(s.string()),
  commits: s.array(GIT_DIFF_COMMIT_ENTRY_SCHEMA as Schema<unknown>),
  commitsTruncated: s.boolean(),
  summary: GIT_DIFF_SUMMARY_SCHEMA as Schema<unknown>,
  files: s.array(GIT_DIFF_FILE_ENTRY_SCHEMA as Schema<unknown>),
  filesTruncated: s.boolean(),
})

const INSPECT_WORKTREE_FILE_INPUT_SCHEMA = s.object({
  ...WORKTREE_INSPECT_SELECTOR_PROPS,
  filePath: s.string({
    minLength: 1,
    description: 'Repo-relative POSIX path of the changed or untracked file to inspect',
  }),
  oldPath: s.optional(s.string({ description: 'Optional original repo-relative path for renamed or copied files' })),
  scope: s.optional(
    s.enum(['all', 'committed', 'uncommitted'] as const, {
      description: 'Inspection scope matching the summary query',
    }),
  ),
  commit: s.optional(s.string({ description: 'Optional 7-64 char commit SHA when inspecting a single commit' })),
  contextLines: s.optional(
    s.integer({ minimum: 0, maximum: 20, description: 'Unified diff context lines (0-20; defaults to 3)' }),
  ),
})

const ACQUIRE_WORKTREE_INPUT_SCHEMA = s.object({
  conversationId: s.integer({
    minimum: 1,
    description: 'Worker conversation ID to bind to the newly allocated worktree',
  }),
  parentConversationId: s.integer({
    minimum: 1,
    description: 'Parent or coordinator conversation ID used to resolve the spawn target',
  }),
  profileId: s.optional(
    s.string({
      minLength: 1,
      pattern: /\S/,
      description: 'Optional worker profile ID for spawn target resolution',
    }),
  ),
  requestNodeId: s.optional(
    s.string({
      minLength: 1,
      maxLength: 128,
      pattern: NODE_ID_PATTERN,
      description: 'Optional explicit target node ID override',
    }),
  ),
  requestCwd: s.optional(
    s.string({
      minLength: 1,
      pattern: /\S/,
      description: 'Optional explicit source directory override',
    }),
  ),
  fork: s.optional(
    s.boolean({
      description: 'Whether the worker conversation was forked from the parent conversation',
    }),
  ),
  hold: s.object({
    holdId: s.string({
      minLength: 1,
      pattern: /\S/,
      description: 'Stable hold identifier within the owning plugin',
    }),
    label: s.string({
      minLength: 1,
      pattern: /\S/,
      description: 'Human-readable hold diagnostic label (redacted before persistence)',
    }),
  }),
})

const ACQUIRE_WORKTREE_OUTPUT_SCHEMA = s.object({
  worktreeId: s.string(),
  path: s.string(),
  branch: s.string(),
  baseCommit: s.string(),
  nodeId: s.string(),
})

const RELEASE_WORKTREE_HOLD_INPUT_SCHEMA = s.object({
  worktreeId: s.string({
    minLength: 1,
    pattern: /\S/,
    description: 'Managed worktree registration ID (node:path)',
  }),
  holdId: s.string({
    minLength: 1,
    pattern: /\S/,
    description: 'Stable hold identifier expected on the active hold',
  }),
})

const RELEASE_WORKTREE_HOLD_OUTPUT_SCHEMA = s.object({
  released: s.boolean(),
})

function boundIndexText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars - 1)}…`
}

function formatCleanupSummary(result: CleanupResult): string {
  const pruneNote =
    result.prune === undefined
      ? ''
      : result.prune.ran
        ? result.prune.ok
          ? '；已在主仓执行 git worktree prune 收敛 git 侧残留登记'
          : `；git worktree prune 失败（git 侧残留登记可能仍在，请人工核对）：${result.prune.output ?? ''}`
        : `；${result.prune.output ?? '未执行 git worktree prune'}`
  const unverifiedNote =
    result.processUsage === 'unverified'
      ? `（未校验进程占用：${result.processUsageNote ?? '目标节点不支持进程占用扫描，已显式承担风险清理'}）`
      : ''
  if (result.removed) {
    return result.removedReason === 'directory_missing_forced'
      ? `已按目录缺失恢复路径清除受管 worktree 登记 ${result.path}（branch: ${result.branch}，节点 ${result.nodeId}${result.branchDeleted ? '，分支已删除' : '，分支保留'}${pruneNote}）`
      : `已移除受管 worktree ${result.path}（branch: ${result.branch}，节点 ${result.nodeId}${result.branchDeleted ? '，分支已删除' : '，分支保留'}）${unverifiedNote}`
  }
  return `受管 worktree ${result.path} 此前已清理（幂等跳过；branch: ${result.branch}${result.branchDeleted ? '，分支已删除' : ''}）`
}

function requireCallerPluginId(context: PluginActionContext, actionId: string): string {
  const caller = context.callerPluginId
  if (typeof caller !== 'string' || caller.trim().length === 0) {
    throw new HelmxError(
      'action_visibility_forbidden',
      `Action ${WORKTREE_PLUGIN_ID}.${actionId} requires an authenticated plugin caller (ctx.host.invokeAction)`,
      403,
      { pluginId: WORKTREE_PLUGIN_ID, actionId },
    )
  }
  return caller
}

export function registerWorktreeActions(ctx: HelmxPluginContext, deps: WorktreeActionDeps): void {
  const { isolation } = deps

  ctx.action<Infer<typeof CLEANUP_WORKTREE_INPUT_SCHEMA>, CleanupResult>({
    id: 'cleanup_worktree',
    description: 'Clean up a managed Git worktree',
    inputSchema: CLEANUP_WORKTREE_INPUT_SCHEMA,
    outputSchema: CLEANUP_WORKTREE_OUTPUT_SCHEMA,
    cli: { command: ['worktrees', 'cleanup'], description: 'Clean up a managed Git worktree' },
    exposeAsTool: {
      name: 'cleanup_worktree',
      description:
        'Clean up a helmx-managed Git worktree by worktreeId, conversationId, or path (defaults to current conversation). Refuses uncommitted/unmerged changes unless force: true; pass deleteBranch: true to delete its branch.',
      formatOutput: (_input, result) => formatCleanupSummary(result),
    },
    presentationMetaSchema: cleanupPresentationMetaSchema,
    projectPresentationMeta: (_input, result) => ({
      removed: result.removed,
      worktreeId: boundIndexText(result.worktreeId, 4096),
      path: boundIndexText(result.path, 4096),
      branch: boundIndexText(result.branch, 512),
      nodeId: boundIndexText(result.nodeId, 256),
      branchDeleted: result.branchDeleted,
      ...(result.processUsage !== undefined ? { processUsage: result.processUsage } : {}),
      ...(result.removedReason !== undefined ? { removedReason: result.removedReason } : {}),
      ...(result.prune !== undefined ? { pruneRan: result.prune.ran, pruneOk: result.prune.ok } : {}),
    }),
    async handler(input, context) {
      // --current / 工具调用缺省语义：未传任何显式选择器时以当前会话为选择器（子会话清理自身 worktree）；
      // 显式传 conversationId（如父会话清理子会话 worktree）或 worktreeId/path 时永不被调用上下文覆盖。
      const hasExplicit =
        input.worktreeId !== undefined || input.path !== undefined || input.conversationId !== undefined
      const selectorConversationId =
        input.conversationId !== undefined ? input.conversationId : hasExplicit ? undefined : context.conversationId
      return isolation.cleanup(
        {
          ...(input.worktreeId !== undefined ? { worktreeId: input.worktreeId } : {}),
          ...(selectorConversationId !== undefined ? { conversationId: selectorConversationId } : {}),
          ...(input.path !== undefined ? { path: input.path } : {}),
          ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
          ...(input.deleteBranch !== undefined ? { deleteBranch: input.deleteBranch } : {}),
          ...(input.mergedInto !== undefined ? { mergedInto: input.mergedInto } : {}),
          ...(input.force !== undefined ? { force: input.force } : {}),
          ...(input.allowUnverifiedUsage !== undefined ? { allowUnverifiedUsage: input.allowUnverifiedUsage } : {}),
          ...(context.callerPluginId !== undefined ? { callerPluginId: context.callerPluginId } : {}),
        },
        context.signal,
      )
    },
  })

  ctx.action({
    id: 'list_worktrees',
    description: 'List managed Git worktree registrations (including metadata of cleaned-up records)',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: SCHEMA_PRIMITIVES.emptyObject,
    outputSchema: LIST_WORKTREES_OUTPUT_SCHEMA,
    cli: { command: ['worktrees', 'list'], description: 'List managed Git worktree registrations' },
    async handler() {
      return { worktrees: isolation.allocator.list() }
    },
  })

  ctx.action<Infer<typeof INSPECT_WORKTREE_INPUT_SCHEMA>, Awaited<ReturnType<WorktreeIsolation['allocator']['inspect']>>>({
    id: 'inspect_worktree',
    description: 'Read-only structured inspection of one managed Git worktree: registration metadata plus lightweight git file summary and commit list on the target node (never runs full-repo diff)',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: INSPECT_WORKTREE_INPUT_SCHEMA,
    outputSchema: INSPECT_WORKTREE_OUTPUT_SCHEMA,
    cli: {
      command: ['worktrees', 'inspect'],
      description: 'Read-only structured inspection of a managed Git worktree (metadata + changed file stats + commits)',
      positional: [{ field: 'worktreeId', required: true }],
    },
    async handler(input, context) {
      return isolation.allocator.inspect(
        {
          ...(input.worktreeId !== undefined ? { worktreeId: input.worktreeId } : {}),
          ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
          ...(input.path !== undefined ? { path: input.path } : {}),
          ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
          ...(input.commit !== undefined ? { commit: input.commit } : {}),
        },
        context.signal,
      )
    },
  })

  ctx.action<
    Infer<typeof INSPECT_WORKTREE_FILE_INPUT_SCHEMA>,
    Awaited<ReturnType<WorktreeIsolation['allocator']['inspectFile']>>
  >({
    id: 'inspect_worktree_file',
    description: 'Read-only single-file diff or bounded untracked file preview for one managed Git worktree',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: INSPECT_WORKTREE_FILE_INPUT_SCHEMA,
    outputSchema: GIT_DIFF_FILE_RESULT_SCHEMA,
    cli: {
      command: ['worktrees', 'file'],
      description: 'Read-only single-file diff or bounded untracked preview inside a managed Git worktree',
      positional: [{ field: 'worktreeId', required: true }],
    },
    async handler(input, context) {
      return isolation.allocator.inspectFile(
        {
          ...(input.worktreeId !== undefined ? { worktreeId: input.worktreeId } : {}),
          ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
          ...(input.path !== undefined ? { path: input.path } : {}),
          ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
          filePath: input.filePath,
          ...(input.oldPath !== undefined ? { oldPath: input.oldPath } : {}),
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
          ...(input.commit !== undefined ? { commit: input.commit } : {}),
          ...(input.contextLines !== undefined ? { contextLines: input.contextLines } : {}),
        },
        context.signal,
      )
    },
  })

  ctx.action<Infer<typeof ACQUIRE_WORKTREE_INPUT_SCHEMA>, Infer<typeof ACQUIRE_WORKTREE_OUTPUT_SCHEMA>>({
    id: 'acquire_worktree',
    description: 'Allocate a managed Git worktree for a worker conversation and attach a durable plugin hold owned by the calling plugin',
    visibility: 'internal',
    inputSchema: ACQUIRE_WORKTREE_INPUT_SCHEMA,
    outputSchema: ACQUIRE_WORKTREE_OUTPUT_SCHEMA,
    async handler(input, context) {
      const callerPluginId = requireCallerPluginId(context, 'acquire_worktree')
      return isolation.acquireWorktree(
        {
          conversationId: input.conversationId,
          parentConversationId: input.parentConversationId,
          ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
          ...(input.requestNodeId !== undefined ? { requestNodeId: input.requestNodeId } : {}),
          ...(input.requestCwd !== undefined ? { requestCwd: input.requestCwd } : {}),
          ...(input.fork !== undefined ? { fork: input.fork } : {}),
          hold: {
            pluginId: callerPluginId,
            holdId: input.hold.holdId,
            label: input.hold.label,
          },
        },
        context.signal,
      )
    },
  })

  ctx.action<Infer<typeof RELEASE_WORKTREE_HOLD_INPUT_SCHEMA>, Infer<typeof RELEASE_WORKTREE_HOLD_OUTPUT_SCHEMA>>({
    id: 'release_worktree_hold',
    description: 'Release a durable plugin hold owned by the calling plugin on a managed Git worktree',
    visibility: 'internal',
    inputSchema: RELEASE_WORKTREE_HOLD_INPUT_SCHEMA,
    outputSchema: RELEASE_WORKTREE_HOLD_OUTPUT_SCHEMA,
    async handler(input, context) {
      const callerPluginId = requireCallerPluginId(context, 'release_worktree_hold')
      return isolation.releaseWorktreeHold({
        worktreeId: input.worktreeId,
        pluginId: callerPluginId,
        holdId: input.holdId,
      })
    },
  })
}
