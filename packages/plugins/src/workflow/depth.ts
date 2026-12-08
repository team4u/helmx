/**
 * builtin:workflow 深度守卫与受管子代理登记（私有持久 `ctx.sessionDoc` + O(1) 内存缓存）。
 *
 * - 使用私有持久 `ctx.sessionDoc<ManagedSubagentEntry | null>('depth', null, { public: false, durable: true })`
 *   按会话单行落盘，内核删除会话时在同一 SQLite 事务内自动级联清理（即使插件停用也零残留）；
 * - `hydrate()` 在服务 `prepare()` 阶段全量加载并校验持久登记（坏记录显式失败，不带病运行）；
 * - `depthFactsOf` 纯 O(1) 内存查询（零 structuredClone 开销），与 before_turn / tool / agent_spawn 三道防线共用。
 */
import { HelmxError, type PluginSessionDocHandle, type ProvidedCapability } from '@helmx/protocol'
import { ignoreConversationNotFound } from '../shared-helpers.js'
import {
  HARD_MAX_SUBAGENT_DEPTH,
  type ConversationDepthCapability,
  type ConversationDepthFact,
  type ConversationSpawnGuardCapability,
} from '../contracts.js'

/** 受管子代理登记条目（持久事实）。 */
export interface ManagedSubagentEntry {
  agentType?: string
  runId?: string
  createdAt: number
  /** 自身派生深度：非受管会话直接派生 = 1，受管会话再派生 = 父深度 + 1。 */
  depth: number
  /** 派生时的父会话 ID（树位置事实；resume 续接不改变）。 */
  parentConversationId: number
  /** 该子代理子树的派生深度上限（派生时快照；配置后续变更不追溯）。 */
  maxSubagentDepth: number
  /** 是否经 fork: true 从父会话上下文分叉创建（持久事实；resume 续接保持）。 */
  forked?: boolean
}

/** 深度超限统一错误（含事实细节，工具/动作入口与 agent_spawn 兜底共用）。 */
export function depthExceededError(depth: number, maxSubagentDepth: number, conversationId: number): HelmxError {
  return new HelmxError(
    'subagent_depth_exceeded',
    `会话 ${conversationId} 是第 ${depth} 层受管子代理（子树派生上限 ${maxSubagentDepth} 层），已达上限，不能再派生子代理或启动嵌套工作流`,
    403,
    { conversationId, depth, maxSubagentDepth, attemptedChildDepth: depth + 1 },
  )
}

/** 受管子代理登记与深度守卫（深度事实的单一读写入口）。 */
export interface ManagedSubagentRegistry {
  hydrate(): void
  depthFactsOf(conversationId: number): { managed: boolean; depth: number; maxSubagentDepth: number; forked: boolean }
  registerManagedSubagent(
    conversationId: number,
    meta: {
      agentType?: string
      runId?: string
      depth: number
      parentConversationId: number
      maxSubagentDepth: number
      ceilingExplicit: boolean
      forked?: boolean
    },
  ): void
  assertCanSpawn(conversationId: number): void
  pruneConversation(conversationId: number): void
}

function validateEntry(conversationId: number, entry: ManagedSubagentEntry): ManagedSubagentEntry {
  if (
    !Number.isSafeInteger(conversationId) ||
    conversationId < 1 ||
    entry === null ||
    typeof entry !== 'object' ||
    Array.isArray(entry) ||
    !Number.isInteger(entry.depth) ||
    entry.depth < 1 ||
    !Number.isInteger(entry.maxSubagentDepth) ||
    entry.maxSubagentDepth < entry.depth ||
    entry.maxSubagentDepth > HARD_MAX_SUBAGENT_DEPTH ||
    !Number.isSafeInteger(entry.parentConversationId) ||
    entry.parentConversationId < 1 ||
    entry.parentConversationId === conversationId ||
    (entry.forked !== undefined && typeof entry.forked !== 'boolean')
  ) {
    throw new HelmxError('subagent_record_invalid', `受管子代理 ${conversationId} 的深度登记无效`, 500, { conversationId })
  }
  return entry
}

function validateExternalDepthFact(
  conversationId: number,
  pluginId: string,
  fact: ConversationDepthFact,
): ConversationDepthFact {
  if (
    fact === null ||
    typeof fact !== 'object' ||
    Array.isArray(fact) ||
    !Number.isInteger(fact.depth) ||
    fact.depth < 1 ||
    fact.depth > HARD_MAX_SUBAGENT_DEPTH ||
    (fact.leaf !== undefined && typeof fact.leaf !== 'boolean')
  ) {
    throw new HelmxError(
      'subagent_record_invalid',
      `插件 ${pluginId} 返回的会话 ${conversationId} 深度事实无效`,
      500,
      { conversationId, pluginId },
    )
  }
  return fact
}

export function createManagedSubagentRegistry(deps: {
  depthDoc: PluginSessionDocHandle<ManagedSubagentEntry | null>
  configuredMaxSubagentDepth: () => number
  externalDepthSources?: () => ReadonlyArray<ProvidedCapability<ConversationDepthCapability>>
  externalSpawnGuards?: () => ReadonlyArray<ProvidedCapability<ConversationSpawnGuardCapability>>
}): ManagedSubagentRegistry {
  const { depthDoc } = deps
  const entries = new Map<number, ManagedSubagentEntry>()

  function hydrate(): void {
    entries.clear()
    for (const id of depthDoc.listConversationIds()) {
      let stored: ManagedSubagentEntry | null | undefined
      ignoreConversationNotFound(() => {
        stored = depthDoc.get(id)
      })
      if (stored == null) continue
      entries.set(id, validateEntry(id, stored))
    }
  }

  function depthFactsOf(conversationId: number): { managed: boolean; depth: number; maxSubagentDepth: number; forked: boolean } {
    const entry = entries.get(conversationId)
    if (entry !== undefined) {
      return { managed: true, depth: entry.depth, maxSubagentDepth: entry.maxSubagentDepth, forked: entry.forked === true }
    }
    if (deps.externalDepthSources !== undefined) {
      let matched = false
      let depth = 0
      let isLeaf = false
      for (const provider of deps.externalDepthSources()) {
        const raw = provider.impl?.depthOf?.(conversationId)
        if (raw === undefined) continue
        const validated = validateExternalDepthFact(conversationId, provider.pluginId, raw)
        matched = true
        if (validated.depth > depth) depth = validated.depth
        if (validated.leaf === true) isLeaf = true
      }
      if (matched) {
        return {
          managed: true,
          depth,
          maxSubagentDepth: isLeaf ? depth : Math.max(depth, deps.configuredMaxSubagentDepth()),
          forked: false,
        }
      }
    }
    return { managed: false, depth: 0, maxSubagentDepth: deps.configuredMaxSubagentDepth(), forked: false }
  }

  function registerManagedSubagent(
    conversationId: number,
    meta: {
      agentType?: string
      runId?: string
      depth: number
      parentConversationId: number
      maxSubagentDepth: number
      ceilingExplicit: boolean
      forked?: boolean
    },
  ): void {
    const existing = entries.get(conversationId)
    const next: ManagedSubagentEntry = {
      ...(existing ?? {}),
      ...(meta.agentType !== undefined ? { agentType: meta.agentType } : {}),
      ...(meta.runId !== undefined ? { runId: meta.runId } : {}),
      depth: existing?.depth ?? meta.depth,
      parentConversationId: existing?.parentConversationId ?? meta.parentConversationId,
      maxSubagentDepth: meta.ceilingExplicit
        ? meta.maxSubagentDepth
        : (existing?.maxSubagentDepth ?? meta.maxSubagentDepth),
      createdAt: existing?.createdAt ?? Date.now(),
      ...(existing?.forked === true || meta.forked === true ? { forked: true } : {}),
    }
    validateEntry(conversationId, next)
    entries.set(conversationId, next)
    depthDoc.set(conversationId, next)
    void depthDoc.flush().catch((error: unknown) => {
      process.stderr.write(
        `builtin:workflow: 受管子代理会话 ${conversationId} 登记落盘失败：${
          error instanceof Error ? error.message : String(error)
        }\n`,
      )
    })
  }

  function assertCanSpawn(conversationId: number): void {
    if (deps.externalSpawnGuards !== undefined) {
      for (const provider of deps.externalSpawnGuards()) {
        provider.impl?.assertCanSpawn?.(conversationId)
      }
    }
    const facts = depthFactsOf(conversationId)
    if (!facts.managed || facts.depth + 1 <= facts.maxSubagentDepth) return
    throw depthExceededError(facts.depth, facts.maxSubagentDepth, conversationId)
  }

  function pruneConversation(conversationId: number): void {
    if (!entries.delete(conversationId)) return
    ignoreConversationNotFound(() => depthDoc.delete(conversationId))
    void depthDoc.flush().catch((error: unknown) => {
      process.stderr.write(
        `builtin:workflow: 受管子代理会话 ${conversationId} 登记清理落盘失败：${
          error instanceof Error ? error.message : String(error)
        }\n`,
      )
    })
  }

  return { hydrate, depthFactsOf, registerManagedSubagent, assertCanSpawn, pruneConversation }
}
