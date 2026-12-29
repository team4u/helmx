/**
 * builtin:workflow 深度守卫登记（私有持久 `ctx.sessionDoc`）与生命周期 Hook / 宿主事件订阅。
 */
import {
  HelmxError,
  isPlainObject,
  type AskSpec,
  type HelmxPluginContext,
  type PluginSessionDocHandle,
  type ProvidedCapability,
} from '@helmx/protocol'
import {
  DISPATCH_TOOLS_CAPABILITY_ID,
  HARD_MAX_SUBAGENT_DEPTH,
  collectCapabilityToolNames,
  parseWorkflowSpawnMeta,
  type ConversationDepthCapability,
  type ConversationDepthFact,
} from '../contracts.js'
import {
  asDeletedConversationId,
  buildForkedChildContextBoundary,
  errorMessageOf,
  ignoreConversationNotFound,
} from '../shared-helpers.js'
import { WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME } from './actions.js'
import type { SpawnParent } from './action-origin.js'
import type { RunsProjection } from './projection.js'
import type { WorkflowService } from './runs/index.js'
import { compactObj } from './runs/run-repository.js'
import { buildStandalonePendingAskNotification, findActiveStandaloneRunForConversation } from './standalone-notify.js'

export interface ManagedSubagentEntry {
  agentType?: string
  runId?: string
  createdAt: number
  depth: number
  parentConversationId: number
  maxSubagentDepth: number
  forked?: boolean
}

export interface ManagedSubagentRegistry {
  hydrate(): void
  ownerOf(id: number): string | undefined
  spawnParent(target?: number, caller?: number, upstream?: SpawnParent): SpawnParent | undefined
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
      inherited: boolean
      forked?: boolean
    },
  ): void
  assertReattach(conversationId: number, parentId: number, runId?: string): void
  pruneConversation(conversationId: number): void
}

export function depthExceededError(depth: number, maxSubagentDepth: number, conversationId: number): HelmxError {
  return new HelmxError(
    'subagent_depth_exceeded',
    `会话 ${conversationId} 是第 ${depth} 层受管子代理（子树派生上限 ${maxSubagentDepth} 层），已达上限，不能再派生子代理或启动嵌套工作流`,
    403,
    { conversationId, depth, maxSubagentDepth, attemptedChildDepth: depth + 1 },
  )
}

function validateDepthEntry(conversationId: number, entry: ManagedSubagentEntry): ManagedSubagentEntry {
  if (
    !Number.isSafeInteger(conversationId) ||
    conversationId < 1 ||
    !isPlainObject(entry) ||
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

function validateExternalDepthFact(conversationId: number, pluginId: string, fact: ConversationDepthFact): ConversationDepthFact {
  if (
    !isPlainObject(fact) ||
    !Number.isInteger(fact.depth) ||
    fact.depth < 1 ||
    fact.depth > HARD_MAX_SUBAGENT_DEPTH ||
    (fact.maxSubagentDepth !== undefined && (!Number.isInteger(fact.maxSubagentDepth) || fact.maxSubagentDepth < fact.depth || fact.maxSubagentDepth > HARD_MAX_SUBAGENT_DEPTH)) ||
    (fact.leaf !== undefined && typeof fact.leaf !== 'boolean')
  ) {
    throw new HelmxError('subagent_record_invalid', `插件 ${pluginId} 返回的会话 ${conversationId} 深度事实无效`, 500, {
      conversationId,
      pluginId,
    })
  }
  return fact
}

export function createManagedSubagentRegistry(deps: {
  depthDoc: PluginSessionDocHandle<ManagedSubagentEntry | null>
  configuredMaxSubagentDepth: () => number
  externalDepthSources?: () => ReadonlyArray<ProvidedCapability<ConversationDepthCapability>>
}): ManagedSubagentRegistry {
  const { depthDoc } = deps
  const entries = new Map<number, ManagedSubagentEntry>()

  const flushDepth = (conversationId: number, label: string): void => {
    void depthDoc.flush().catch((error: unknown) => {
      process.stderr.write(`builtin:workflow: 受管子代理会话 ${conversationId} ${label}落盘失败：${errorMessageOf(error)}\n`)
    })
  }

  function depthFactsOf(conversationId: number) {
    const entry = entries.get(conversationId)
    if (entry !== undefined) {
      return { managed: true, depth: entry.depth, maxSubagentDepth: entry.maxSubagentDepth, forked: entry.forked === true }
    }
    if (deps.externalDepthSources !== undefined) {
      let matched = false
      let depth = 0
      let isLeaf = false
      let ceiling: number | undefined
      for (const provider of deps.externalDepthSources()) {
        const raw = provider.impl?.depthOf?.(conversationId)
        if (raw === undefined) continue
        const validated = validateExternalDepthFact(conversationId, provider.pluginId, raw)
        matched = true
        if (validated.depth > depth) depth = validated.depth
        if (validated.leaf === true) isLeaf = true
        if (validated.maxSubagentDepth !== undefined) ceiling = Math.min(ceiling ?? HARD_MAX_SUBAGENT_DEPTH, validated.maxSubagentDepth)
      }
      if (matched) {
        return { managed: true, depth, maxSubagentDepth: isLeaf ? depth : Math.max(depth, ceiling ?? deps.configuredMaxSubagentDepth()), forked: false }
      }
    }
    return { managed: false, depth: 0, maxSubagentDepth: deps.configuredMaxSubagentDepth(), forked: false }
  }

  return {
    hydrate() {
      entries.clear()
      for (const id of depthDoc.listConversationIds()) {
        let stored: ManagedSubagentEntry | null | undefined
        ignoreConversationNotFound(() => {
          stored = depthDoc.get(id)
        })
        if (stored != null) entries.set(id, validateDepthEntry(id, stored))
      }
    },
    depthFactsOf,
    ownerOf: id => entries.get(id)?.runId,
    spawnParent(target, caller, upstream) {
      let inherited = upstream
      for (const id of new Set([target, caller])) {
        if (id === undefined) continue
        const facts = depthFactsOf(id)
        if (!facts.managed) continue
        inherited = {
          depth: Math.max(inherited?.depth ?? 0, facts.depth),
          maxSubagentDepth: Math.min(inherited?.maxSubagentDepth ?? HARD_MAX_SUBAGENT_DEPTH, facts.maxSubagentDepth),
        }
        if (inherited.depth >= inherited.maxSubagentDepth) throw depthExceededError(inherited.depth, inherited.maxSubagentDepth, id)
      }
      return inherited
    },
    registerManagedSubagent(conversationId, meta) {
      const existing = entries.get(conversationId)
      const depth = Math.max(existing?.depth ?? 0, meta.depth)
      let ceiling = meta.maxSubagentDepth
      if (existing && !meta.ceilingExplicit) {
        ceiling = meta.inherited ? Math.min(existing.maxSubagentDepth, ceiling) : existing.maxSubagentDepth
      }
      const next: ManagedSubagentEntry = compactObj({
        ...(existing ?? {}),
        agentType: meta.agentType ?? existing?.agentType,
        runId: meta.runId,
        depth,
        parentConversationId: existing?.parentConversationId ?? meta.parentConversationId,
        maxSubagentDepth: Math.max(depth, ceiling),
        createdAt: existing?.createdAt ?? Date.now(),
        forked: existing?.forked === true || meta.forked === true ? true : undefined,
      })
      validateDepthEntry(conversationId, next)
      entries.set(conversationId, next)
      depthDoc.set(conversationId, next)
      flushDepth(conversationId, '登记')
    },
    assertReattach(conversationId, parentId, runId) {
      const entry = entries.get(conversationId)
      if (entry && (entry.runId !== runId || entry.parentConversationId !== parentId)) {
        throw new HelmxError('ownership_conflict', '子会话已由其他运行接管，拒绝恢复旧执行', 409, { conversationId, runId })
      }
    },
    pruneConversation(conversationId) {
      if (!entries.delete(conversationId)) return
      ignoreConversationNotFound(() => depthDoc.delete(conversationId))
      flushDepth(conversationId, '登记清理')
    },
  }
}

const WORKFLOW_FORKED_BOUNDARY = buildForkedChildContextBoundary({
  priorTo: 'the delegated task prompt',
  priorNote: '(even if the tail contains an unanswered user message or an un-summarized tool result from the parent turn)',
  executeLine: 'Execute the delegated task directly and report back concisely to the parent.',
})

export const WORKFLOW_FORKED_CONTEXT_SECTION_ID = 'workflow.forked_context'
export const WORKFLOW_FORKED_CONTEXT_SECTION = [
  '<forked_subagent_context>',
  'This conversation was forked from a parent conversation snapshot to execute a delegated subtask.',
  `1. ${WORKFLOW_FORKED_BOUNDARY.priorRule}`,
  `2. ${WORKFLOW_FORKED_BOUNDARY.delegationRule}`,
  `3. ${WORKFLOW_FORKED_BOUNDARY.executeRule}`,
  '</forked_subagent_context>',
].join('\n')

export function registerWorkflowHooks(
  ctx: HelmxPluginContext,
  deps: {
    registry: ManagedSubagentRegistry; workflows: WorkflowService; projection: RunsProjection
  },
): void {
  const { registry, workflows, projection } = deps

  ctx.hook.onAgentSpawn(
    async (request, next) => {
      const spawnMeta = parseWorkflowSpawnMeta(request.meta)
      if (request.reattach?.conversationId) registry.assertReattach(request.reattach.conversationId, request.parentConversationId, spawnMeta.runId)
      const upstream = spawnMeta.runId ? workflows.spawnParentOf(spawnMeta.runId) : undefined
      const inherited = registry.spawnParent(request.parentConversationId, undefined, upstream)
      const parentFacts = inherited ?? registry.depthFactsOf(request.parentConversationId)
      const childDepth = parentFacts.depth + 1
      const isFork = request.fork === true
      const explicitCeiling = spawnMeta.maxSubagentDepth
      const childCeiling = explicitCeiling ?? (isFork ? childDepth : parentFacts.maxSubagentDepth)
      if (childCeiling < childDepth || (inherited && childCeiling > inherited.maxSubagentDepth)) {
        throw new HelmxError(
          'validation_error',
          `maxSubagentDepth 必须至少为目标层级 ${childDepth}，受管子代理不能提高继承的上限 ${parentFacts.maxSubagentDepth}`,
          400,
          { depth: parentFacts.depth, maxSubagentDepth: childCeiling, inheritedLimit: parentFacts.maxSubagentDepth },
        )
      }
      const original = request.onResolved
      await next({
        ...request,
        onResolved: (info) => {
          if (info.conversationId !== undefined) {
            const owner = registry.ownerOf(info.conversationId)
            if (owner && spawnMeta.runId && owner !== spawnMeta.runId &&
              (request.signal?.aborted || workflows.findRunHeader(spawnMeta.runId)?.status !== 'running')) return
            registry.registerManagedSubagent(
              info.conversationId,
              compactObj({
                agentType: request.agentType,
                runId: spawnMeta.runId,
                depth: childDepth,
                parentConversationId: request.parentConversationId,
                maxSubagentDepth: childCeiling,
                ceilingExplicit: explicitCeiling !== undefined,
                inherited: inherited !== undefined,
                forked: isFork ? true : undefined,
              }),
            )
          }
          original?.(info)
        },
      })
    },
    { priority: 300 },
  )

  ctx.hook.onBeforeTurn((turn) => {
    const drop = new Set<string>()
    const facts = registry.depthFactsOf(turn.conversation.id)
    const isLeaf = facts.managed && facts.depth >= facts.maxSubagentDepth
    if (isLeaf) {
      for (const name of collectCapabilityToolNames(ctx, [DISPATCH_TOOLS_CAPABILITY_ID])) drop.add(name)
    }
    if (isLeaf || turn.conversation.ownedBy === 'helmx') {
      drop.add(WORKFLOW_STEER_TOOL_NAME)
      drop.add(WORKFLOW_SWITCH_MODEL_TOOL_NAME)
    }
    const tools = drop.size > 0 ? turn.tools.filter((t) => !drop.has(t.name)) : turn.tools
    const toolsChanged = tools.length !== turn.tools.length
    const forkedSectionChanged = facts.managed && facts.forked && !turn.sections.some((s) => s.id === WORKFLOW_FORKED_CONTEXT_SECTION_ID)
    if (!toolsChanged && !forkedSectionChanged) return
    const nextSections = [...turn.sections]
    if (forkedSectionChanged) nextSections.push({ id: WORKFLOW_FORKED_CONTEXT_SECTION_ID, text: WORKFLOW_FORKED_CONTEXT_SECTION })
    return {
      action: 'transform',
      value: {
        ...turn,
        ...(toolsChanged ? { tools } : {}),
        ...(forkedSectionChanged ? { sections: nextSections } : {}),
      },
    }
  })

  ctx.hook.onTurnSettled((payload) => {
    if (payload.outcome !== 'aborted' || (ctx.host.isClosing && workflows.isAutoRecoverOnRestart())) return
    const conversationId = payload.conversation.id
    void workflows.abortSubagentRunByChildConversation(conversationId).catch((error: unknown) => {
      process.stderr.write(`builtin:workflow: 子会话 ${conversationId} 中止后的单子代理运行取消失败: ${errorMessageOf(error)}\n`)
      projection.sync()
    })
  })

  const notifiedAskIds = new Set<string>()
  const extractAsk = (raw: unknown): AskSpec | undefined => {
    if (raw === null || typeof raw !== 'object') return undefined
    const rec = raw as Record<string, unknown>
    const cand = rec['ask'] !== undefined && typeof rec['ask'] === 'object' ? rec['ask'] : raw
    if (cand === null || typeof cand !== 'object') return undefined
    const ask = cand as Partial<AskSpec>
    return typeof ask.id === 'string' && typeof ask.conversationId === 'number' && typeof ask.status === 'string'
      ? (ask as AskSpec)
      : undefined
  }
  ctx.host.onEvent('ask.upsert', (raw) => {
    projection.refreshRunsSignal()
    if (projection.isStopping() || ctx.host.isClosing) return
    const ask = extractAsk(raw)
    if (ask === undefined || ask.status !== 'pending' || notifiedAskIds.has(ask.id)) return
    const run = findActiveStandaloneRunForConversation(workflows.listActiveRuns(), ask.conversationId)
    if (run === undefined) return
    if (notifiedAskIds.size >= 256) {
      const oldest = notifiedAskIds.values().next().value
      if (oldest !== undefined) notifiedAskIds.delete(oldest)
    }
    notifiedAskIds.add(ask.id)
    void Promise.resolve(ctx.host.emitEvent('notification', buildStandalonePendingAskNotification(run, ask))).catch((error: unknown) => {
      process.stderr.write(`builtin:workflow: standalone pending-ask notification failed (${run.id}): ${errorMessageOf(error)}\n`)
    })
  })
  ctx.host.onEvent('ask.resolved', (raw) => {
    projection.refreshRunsSignal()
    if (raw !== null && typeof raw === 'object' && typeof (raw as { askId?: unknown }).askId === 'string') {
      notifiedAskIds.delete((raw as { askId: string }).askId)
    }
  })

  ctx.host.onEvent('conversation.upsert', ({ conversation }) => {
    try {
      // Earlier listeners can await while this conversation changes or disappears.
      projection.upsertConversation(ctx.host.getConversation(conversation.id))
    } catch (error) {
      if (!(error instanceof HelmxError && error.code === 'not_found')) throw error
    }
  })
  ctx.host.onEvent('conversation.deleted', (raw) => {
    const deletedId = asDeletedConversationId(raw)
    if (!projection.isStopping() && deletedId !== undefined) {
      registry.pruneConversation(deletedId)
      projection.reprojectOnConversationDeleted(deletedId)
      void workflows
        .purgeDeletedConversation(deletedId)
        .then((purgedIds) => {
          if (purgedIds.length > 0 && !projection.isStopping()) projection.reprojectOnConversationDeleted(deletedId, purgedIds)
        })
        .catch((error: unknown) => {
          process.stderr.write(`builtin:workflow: 会话 ${deletedId} 删除后的运行记录清理失败: ${errorMessageOf(error)}\n`)
        })
    }
  })
}
