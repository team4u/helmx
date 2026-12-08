/**
 * builtin:worktree 受管 Worktree 动作（cleanup_worktree / list_worktrees / inspect_worktree，
 * 当前会话原地取得 / 释放工作树的 worktree_attach_current / worktree_detach_current，
 * 以及内部跨插件动作 acquire_worktree / release_worktree_hold）。
 *
 * - cleanup_worktree（带 `presentationMetaSchema` 有界 UI 索引）与 attach / detach（`formatOutput` 摘要文本）
 *   通过 `exposeAsTool` 单点声明直投模型工具，五端复用同一 handler，彻底消除 `ctx.tool` + `ctx.action` 重复声明；
 * - attach / detach 只作用于调用上下文的当前会话（`context.conversationId`，CLI 经 `--current`），
 *   输入 Schema 不接受 conversationId，模型不能把别的会话切到工作树上；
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
import type { AttachCurrentResult, DetachCurrentResult } from './isolation-types.js'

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
  conversationId: s.optional(
    s.integer({
      minimum: 1,
      description:
        'Optional worker conversation ID to bind to the newly allocated worktree (omit for external runtimes without a native conversation)',
    }),
  ),
  executionId: s.optional(
    s.string({
      minLength: 1,
      pattern: /\S/,
      description: 'Optional external runtime execution ID to bind to the newly allocated worktree',
    }),
  ),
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

/** attach 不接受任何入参：目标会话只能来自调用上下文（模型不能把别的会话切到工作树上）。 */
const ATTACH_CURRENT_INPUT_SCHEMA = SCHEMA_PRIMITIVES.emptyObject

const ATTACH_CURRENT_OUTPUT_SCHEMA = s.object({
  worktreeId: s.string(),
  path: s.string(),
  branch: s.string(),
  baseCommit: s.string(),
  nodeId: s.string(),
  reused: s.boolean({ description: 'true when the worktree already bound to this conversation was reused instead of allocating a new one' }),
  switched: s.boolean({ description: 'true when this call changed the conversation working directory (nodeId, cwd)' }),
  previous: s.object({
    nodeId: s.string(),
    cwd: s.string(),
  }),
})

const DETACH_CURRENT_INPUT_SCHEMA = s.object({
  cleanup: s.optional(
    s.boolean({
      description:
        'After unbinding, remove the worktree through the cleanup_worktree guardrails (default false: keep the worktree and branch for inspection / merge)',
    }),
  ),
  deleteBranch: s.optional(s.boolean({ description: 'Also delete the helmx/spawn-* branch (only with cleanup: true; default false)' })),
  mergedInto: s.optional(s.string({ description: 'Target ref already merged into (defaults to baseBranch or main HEAD; only with cleanup: true)' })),
  force: s.optional(s.boolean({
    description: 'Bypass uncommitted/unmerged check for the cleanup step (never bypasses holds/occupancy/locked)',
  })),
  allowUnverifiedUsage: s.optional(
    s.boolean({
      description:
        'Bypass missing process-occupancy scan on unsupported platforms (only after worktree_usage_unverifiable error and manual check)',
    }),
  ),
})

const DETACH_CURRENT_OUTPUT_SCHEMA = s.object({
  worktreeId: s.string(),
  path: s.string(),
  branch: s.string(),
  nodeId: s.string(),
  restoredNodeId: s.string(),
  restoredCwd: s.string(),
  cwdRestored: s.boolean({
    description: 'true when the conversation was moved back to the directory recorded at attach time',
  }),
  worktreeRetained: s.boolean({ description: 'true while the worktree directory and branch still exist (kept, or cleanup refused)' }),
  branchDeleted: s.boolean(),
  cleanup: s.optional(CLEANUP_WORKTREE_OUTPUT_SCHEMA),
  cleanupRefused: s.optional(
    s.object({
      code: s.string(),
      message: s.string(),
    }),
  ),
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

/** attach / detach 只作用于调用上下文中的当前会话：没有会话上下文（CLI 未传 `--current`）显式拒绝。 */
function requireCurrentConversation(context: PluginActionContext, actionId: string): number {
  const conversationId = context.conversationId
  if (conversationId === undefined || !Number.isSafeInteger(conversationId) || conversationId < 1) {
    throw new HelmxError(
      'validation_error',
      `${WORKTREE_PLUGIN_ID}.${actionId} 只作用于当前会话：请在会话内调用（模型工具 / run_action），CLI 需加 --current（HELMX_CONVERSATION_ID）；不接受指定其他会话`,
      400,
      { pluginId: WORKTREE_PLUGIN_ID, actionId },
    )
  }
  return conversationId
}

const ATTACH_NEXT_STEPS =
  '后续 read/write/edit/bash 与下一轮模型请求都在该目录执行；结束回合前 git add 与 git commit，收尾用 worktree_detach_current。'

function formatAttachSummary(result: AttachCurrentResult): string {
  if (result.reused) {
    return `当前会话已绑定受管 worktree ${result.path}（branch: ${result.branch}，节点 ${result.nodeId}），本次复用未重复分配${result.switched ? `；会话执行目录已从 ${result.previous.cwd} 对齐回该工作树` : ''}。${ATTACH_NEXT_STEPS}`
  }
  return `已为当前会话分配受管 worktree ${result.path}（branch: ${result.branch}，baseCommit: ${result.baseCommit.slice(0, 12)}，节点 ${result.nodeId}），会话执行目录已从 ${result.previous.cwd} 切换到该工作树（源工作区干净，基于源 HEAD 创建）。${ATTACH_NEXT_STEPS}`
}

function formatDetachSummary(result: DetachCurrentResult): string {
  const restored = result.cwdRestored
    ? `会话执行目录已恢复为 ${result.restoredCwd}（节点 ${result.restoredNodeId}）`
    : `会话已不在该工作树上，执行目录保持为 ${result.restoredCwd}（节点 ${result.restoredNodeId}）`
  let worktree: string
  if (result.cleanupRefused !== undefined) {
    worktree = `请求的清理被 cleanup_worktree 门禁拒绝（${result.cleanupRefused.code}）：${result.cleanupRefused.message}；工作树与分支保留，请检视 / 合入后重试`
  } else if (result.cleanup !== undefined) {
    worktree = result.cleanup.removed
      ? `工作树已清理（${result.branchDeleted ? '分支已删除' : '分支保留'}）`
      : `工作树此前已清理（${result.branchDeleted ? '分支已删除' : `分支 ${result.branch} 保留`}）`
  } else {
    worktree = `工作树与分支 ${result.branch} 保留（未请求清理），请检视 / 合入后用 cleanup_worktree 清理`
  }
  return `已解除当前会话与受管 worktree ${result.path}（branch: ${result.branch}，节点 ${result.nodeId}）的绑定，${restored}。${worktree}。`
}

function pickSelectorFields(input: { worktreeId?: string; conversationId?: number; path?: string; nodeId?: string }) {
  return {
    ...(input.worktreeId !== undefined ? { worktreeId: input.worktreeId } : {}),
    ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
    ...(input.path !== undefined ? { path: input.path } : {}),
    ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
  }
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
          ...pickSelectorFields({ ...input, conversationId: selectorConversationId }),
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

  ctx.action<Infer<typeof ATTACH_CURRENT_INPUT_SCHEMA>, AttachCurrentResult>({
    id: 'worktree_attach_current',
    description:
      'Allocate a managed Git worktree for the calling conversation and switch its working directory to it in place (no subagent)',
    inputSchema: ATTACH_CURRENT_INPUT_SCHEMA,
    outputSchema: ATTACH_CURRENT_OUTPUT_SCHEMA,
    cli: {
      command: ['worktrees', 'attach'],
      description: 'Allocate a managed Git worktree for the current conversation and switch its working directory to it (--current)',
    },
    exposeAsTool: {
      name: 'worktree_attach_current',
      description:
        'Give THIS conversation its own managed Git worktree (branch helmx/spawn-<id> from the repo HEAD) and switch the session working directory to it in place: subsequent read/write/edit/bash calls and the next model request run inside that worktree, and <worktree_context> is injected every turn. Idempotent: calling it again reuses the bound worktree. Refuses dirty source repos (commit or stash first), restrictToCwd profiles, offline nodes and non-Git directories with diagnostics. Do not delegate just to obtain a worktree.',
      formatOutput: (_input, result) => formatAttachSummary(result),
    },
    promptGuidelines: [
      'When a change must land in an isolated worktree or branch (repo convention), take one for THIS conversation with this tool instead of delegating: where the change lives is a workspace requirement, not a reason to hand the work to another agent. Commit before detaching, then call worktree_detach_current.',
    ],
    async handler(_input, context) {
      return isolation.attachCurrent(requireCurrentConversation(context, 'worktree_attach_current'), context.signal)
    },
  })

  ctx.action<Infer<typeof DETACH_CURRENT_INPUT_SCHEMA>, DetachCurrentResult>({
    id: 'worktree_detach_current',
    description:
      'Detach the calling conversation from its attached managed worktree: restore the original working directory and unbind (worktree and branch kept unless cleanup: true)',
    inputSchema: DETACH_CURRENT_INPUT_SCHEMA,
    outputSchema: DETACH_CURRENT_OUTPUT_SCHEMA,
    cli: {
      command: ['worktrees', 'detach'],
      description: 'Restore the current conversation working directory and unbind its managed worktree (--current; --cleanup to remove it through cleanup guardrails)',
    },
    exposeAsTool: {
      name: 'worktree_detach_current',
      description:
        'Return THIS conversation to the working directory it had before worktree_attach_current and unbind it from the managed worktree. The worktree and its helmx/spawn-* branch are kept for inspection and merge unless cleanup: true, which runs the same guardrails as cleanup_worktree (dirty or unmerged worktrees, holds and process occupancy refuse; the refusal is reported instead of forced). Unmerged branches are never deleted automatically.',
      formatOutput: (_input, result) => formatDetachSummary(result),
    },
    promptGuidelines: [
      'Finish work in an attached worktree with git add / git commit first, then call worktree_detach_current; keep the worktree (omit cleanup) until its branch has been inspected and merged, and report honestly that unmerged branches are retained.',
    ],
    async handler(input, context) {
      return isolation.detachCurrent(requireCurrentConversation(context, 'worktree_detach_current'), input, context.signal)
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
          ...pickSelectorFields(input),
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
          ...pickSelectorFields(input),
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
          ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
          ...(input.executionId !== undefined ? { executionId: input.executionId } : {}),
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
