/**
 * worktree 隔离编排与 spawn 流程共享契约类型（独立叶模块，断开双向类型依赖）。
 */
import type { AgentExecutionInfo, NodePathUsage } from '@helmx/protocol'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import type { AccessHost } from './access.js'
import type { WorktreeKvHandles } from './worktree-store.js'
import type { AcquireWorktreeResult, ManagedWorktreeHold } from '../contracts.js'
import type { WorktreeExecResult } from './worktree-git.js'
import type { CleanupInput, CleanupResult, WorktreeCoordinates } from './worktree-types.js'

interface SpawnTargetInput {
  parentConversationId: number
  profileId?: string
  requestNodeId?: string
  requestCwd?: string
  fork?: boolean
}

export interface AcquireWorktreeInput extends SpawnTargetInput {
  conversationId?: number
  executionId?: string
  hold: Omit<ManagedWorktreeHold, 'acquiredAt'>
}

export type { AcquireWorktreeResult }

/** 当前会话 attach 结果：在分配坐标之上附带幂等复用与目录切换事实（供模型如实汇报）。 */
export interface AttachCurrentResult extends AcquireWorktreeResult {
  /** true 表示复用了本会话已绑定的活跃工作树，未新分配。 */
  reused: boolean
  /** true 表示本次调用改写了会话的执行目录 `(nodeId, cwd)`。 */
  switched: boolean
  /** 调用前会话的执行目录。 */
  previous: { nodeId: string; cwd: string }
}

export interface DetachCurrentInput extends Pick<CleanupInput, 'deleteBranch' | 'mergedInto' | 'force' | 'allowUnverifiedUsage'> {
  /** 解绑后按 cleanup_worktree 全部门禁清理工作树（默认保留供检视 / 合入）。 */
  cleanup?: boolean
}

export interface DetachCurrentResult extends WorktreeCoordinates {
  /** detach 后会话生效的执行目录。 */
  restoredNodeId: string
  restoredCwd: string
  /** true 表示已把会话切回 attach 时记录的原始目录；false 表示会话已不在该工作树上，保留现状。 */
  cwdRestored: boolean
  /** 工作树目录与分支是否仍保留（未请求 cleanup，或 cleanup 被门禁拒绝）。 */
  worktreeRetained: boolean
  branchDeleted: boolean
  /** cleanup 实际执行（含幂等跳过）时的结果。 */
  cleanup?: CleanupResult
  /** 请求了 cleanup 但被 cleanup_worktree 门禁拒绝时的原因（解绑与目录恢复已完成）。 */
  cleanupRefused?: { code: string; message: string }
}

export interface WorktreeIsolationDeps {
  host: AccessHost & {
    resolveSpawnTarget(input: SpawnTargetInput): Promise<{ nodeId: string; sourceCwd: string; parentCwd: string | undefined }>
    execEnv(
      req: { command: string | string[]; nodeId?: string; cwd?: string; timeoutMs?: number },
      opts?: { signal?: AbortSignal },
    ): Promise<WorktreeExecResult>
    executionEnv(nodeId: string, cwd: string): ExecutionEnv
    inspectNodePathUsage(input: { nodeId: string; path: string; signal?: AbortSignal }): Promise<NodePathUsage>
    listActiveSpawnExecutions(): AgentExecutionInfo[]
    redact(text: string): string
    getConversation(id: number): { cwd: string; nodeId?: string; status: string; profileId?: string }
    /** 目标节点是否在线（当前会话 attach 前置拒绝；离线绝不回退本机）。 */
    isNodeOnline(nodeId: string): boolean
    /** 读取 Profile（`restrictToCwd` 守卫判定）；不存在返回 undefined。 */
    getProfile(profileId: string): Promise<{ restrictToCwd?: boolean } | undefined>
    /** 切换 / 恢复会话执行目录（内核 `conversation.configure({ cwd })` + 持久化 + 缓存驱逐）。 */
    updateConversation(id: number, patch: { nodeId?: string; cwd?: string }): Promise<unknown>
    /** 可选：清理目录前通知已注册能力方释放空闲热保活进程。 */
    releaseIdleHolders?(input: { nodeId: string; path: string; conversationId?: number; signal?: AbortSignal }): Promise<void>
    readonly isClosing?: boolean
  }
  kv: WorktreeKvHandles
}
