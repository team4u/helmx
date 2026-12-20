/**
 * builtin:workflow 深度守卫登记（私有持久 `ctx.sessionDoc`）与生命周期 Hook / 宿主事件订阅。
 */
import {
  HelmxError,
  escapeXml,
  isPlainObject,
  type AskSpec,
  type HelmxPluginContext,
  type PluginSessionDocHandle,
  type ProvidedCapability,
} from '@helmx/protocol'
import {
  DISPATCH_TOOLS_CAPABILITY_ID,
  HARD_MAX_SUBAGENT_DEPTH,
  type WorkflowRequestSessionState,
  collectCapabilityToolNames,
  parseWorkflowSpawnMeta,
  type ConversationDepthCapability,
  type ConversationDepthFact,
  type ConversationSpawnGuardCapability,
} from '../contracts.js'
import {
  asDeletedConversationId,
  buildForkedChildContextBoundary,
  errorMessageOf,
  ignoreConversationNotFound,
} from '../shared-helpers.js'
import { WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME } from './actions.js'
import type { RunsProjection } from './projection.js'
import type { WorkflowService } from './runs/index.js'
import { compactObj } from './runs/run-repository.js'
import { buildStandalonePendingAskNotification, findActiveStandaloneRunForConversation } from './standalone-notify.js'

export const WORKFLOW_REQUEST_META_KEY = 'builtin:workflow.request' as const
export const WORKFLOW_REQUEST_SECTION_ID = 'workflow.request' as const

interface WorkflowRequestMeta {
  name: string
  description?: string
  whenToUse?: string
  inputSchema?: unknown
  context?: string
}

function parseWorkflowRequest(text: string): { name: string; context?: string } | undefined {
  const match = /^\/workflow:([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\s+([\s\S]*))?$/i.exec(text.trim())
  if (match === null) return undefined
  const context = match[2]?.trim()
  return { name: match[1]!, ...(context ? { context } : {}) }
}

function workflowRequestOf(input: { origin: string; text: string; meta?: Record<string, unknown> }): WorkflowRequestMeta | undefined {
  if (input.origin !== 'human' || !isPlainObject(input.meta)) return undefined
  const parsed = parseWorkflowRequest(input.text)
  const raw = input.meta[WORKFLOW_REQUEST_META_KEY]
  if (parsed === undefined || !isPlainObject(raw) || raw['name'] !== parsed.name) return undefined
  return {
    name: raw['name'],
    ...(typeof raw['description'] === 'string' ? { description: raw['description'] } : {}),
    ...(typeof raw['whenToUse'] === 'string' ? { whenToUse: raw['whenToUse'] } : {}),
    ...(raw['inputSchema'] !== undefined ? { inputSchema: raw['inputSchema'] } : {}),
    ...(typeof raw['context'] === 'string' ? { context: raw['context'] } : {}),
  }
}

function renderWorkflowRequestSection(request: WorkflowRequestMeta): string {
  const schema = request.inputSchema ?? { type: 'object', properties: {} }
  return [
    '<workflow_request>',
    `The user selected the saved workflow "${escapeXml(request.name)}" from Composer.`,
    request.description ? `Description: ${escapeXml(request.description)}` : undefined,
    request.whenToUse ? `When to use: ${escapeXml(request.whenToUse)}` : undefined,
    `Input schema: ${escapeXml(JSON.stringify(schema))}`,
    request.context ? `Additional user context: ${escapeXml(request.context)}` : undefined,
    'Read the input schema and use the current conversation context to propose values. Ask for every missing or ambiguous value one at a time.',
    'Before starting, use ask_user with one confirm question after summarizing the final arguments, even when all values are available or the workflow has no required fields. The question must include one exact machine-readable line `<workflow_confirm>{"name":"WORKFLOW_NAME","args":<canonical JSON arguments>}</workflow_confirm>` with the final arguments. Do not treat a free-form reply, a tool result, or inferred intent as confirmation.',
    'Only after ask_user returns Yes, call run_action with actionId "builtin:workflow.run" and the saved name, confirmed args, current conversationId, and confirm: true. The server checks the confirmation result and performs the final inputSchema validation.',
    '</workflow_request>',
  ].filter((line): line is string => line !== undefined).join('\n')
}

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
  externalSpawnGuards?: () => ReadonlyArray<ProvidedCapability<ConversationSpawnGuardCapability>>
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
      for (const provider of deps.externalDepthSources()) {
        const raw = provider.impl?.depthOf?.(conversationId)
        if (raw === undefined) continue
        const validated = validateExternalDepthFact(conversationId, provider.pluginId, raw)
        matched = true
        if (validated.depth > depth) depth = validated.depth
        if (validated.leaf === true) isLeaf = true
      }
      if (matched) {
        return { managed: true, depth, maxSubagentDepth: isLeaf ? depth : Math.max(depth, deps.configuredMaxSubagentDepth()), forked: false }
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
    registerManagedSubagent(conversationId, meta) {
      const existing = entries.get(conversationId)
      const next: ManagedSubagentEntry = compactObj({
        ...(existing ?? {}),
        agentType: meta.agentType ?? existing?.agentType,
        runId: meta.runId ?? existing?.runId,
        depth: existing?.depth ?? meta.depth,
        parentConversationId: existing?.parentConversationId ?? meta.parentConversationId,
        maxSubagentDepth: meta.ceilingExplicit ? meta.maxSubagentDepth : (existing?.maxSubagentDepth ?? meta.maxSubagentDepth),
        createdAt: existing?.createdAt ?? Date.now(),
        forked: existing?.forked === true || meta.forked === true ? true : undefined,
      })
      validateDepthEntry(conversationId, next)
      entries.set(conversationId, next)
      depthDoc.set(conversationId, next)
      flushDepth(conversationId, '登记')
    },
    assertCanSpawn(conversationId) {
      for (const provider of deps.externalSpawnGuards?.() ?? []) provider.impl?.assertCanSpawn?.(conversationId)
      const facts = depthFactsOf(conversationId)
      if (facts.managed && facts.depth + 1 > facts.maxSubagentDepth) {
        throw depthExceededError(facts.depth, facts.maxSubagentDepth, conversationId)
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
    workflowRequestDoc: PluginSessionDocHandle<WorkflowRequestSessionState | null>
  },
): void {
  const { registry, workflows, projection, workflowRequestDoc } = deps

  ctx.hook.onInput(async (payload) => {
    if (payload.input.origin !== 'human') return { action: 'continue' }
    const parsed = parseWorkflowRequest(payload.input.text)
    if (parsed === undefined) {
      if (workflowRequestDoc.get(payload.conversationId) !== null) {
        workflowRequestDoc.delete(payload.conversationId)
        await workflowRequestDoc.flush()
      }
      return { action: 'continue' }
    }
    let workflow
    try {
      workflow = workflows.get(parsed.name)
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'not_found') {
        return { action: 'block', reason: `工作流「${parsed.name}」不存在，请从 /workflow: 候选中选择已保存的工作流。` }
      }
      throw error
    }
    if (workflow.metadataError !== undefined) {
      return { action: 'block', reason: `工作流「${parsed.name}」元数据无效：${workflow.metadataError}` }
    }
    const request: WorkflowRequestMeta = {
      name: workflow.name,
      ...(workflow.description !== undefined ? { description: workflow.description } : {}),
      ...(workflow.whenToUse !== undefined ? { whenToUse: workflow.whenToUse } : {}),
      ...(workflow.inputSchema !== undefined ? { inputSchema: workflow.inputSchema } : {}),
      ...(parsed.context !== undefined ? { context: parsed.context } : {}),
    }
    workflowRequestDoc.set(payload.conversationId, { name: workflow.name, inputId: payload.input.id })
    await workflowRequestDoc.flush()
    return {
      action: 'transform',
      value: {
        ...payload,
        input: {
          ...payload.input,
          meta: { ...payload.input.meta, [WORKFLOW_REQUEST_META_KEY]: request },
        },
      },
    }
  }, { priority: -40 })

  ctx.hook.onAgentSpawn(
    async (request, next) => {
      const spawnMeta = parseWorkflowSpawnMeta(request.meta)
      const parentFacts = registry.depthFactsOf(request.parentConversationId)
      const childDepth = parentFacts.depth + 1
      if (parentFacts.managed && childDepth > parentFacts.maxSubagentDepth) {
        throw depthExceededError(parentFacts.depth, parentFacts.maxSubagentDepth, request.parentConversationId)
      }
      const isFork = request.fork === true
      const explicitCeiling = spawnMeta.maxSubagentDepth
      const childCeiling = explicitCeiling ?? (isFork ? childDepth : parentFacts.maxSubagentDepth)
      if (childCeiling < childDepth || (parentFacts.managed && childCeiling > parentFacts.maxSubagentDepth)) {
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
            registry.registerManagedSubagent(
              info.conversationId,
              compactObj({
                agentType: request.agentType,
                runId: spawnMeta.runId,
                depth: childDepth,
                parentConversationId: request.parentConversationId,
                maxSubagentDepth: childCeiling,
                ceilingExplicit: explicitCeiling !== undefined,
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
    const latestHumanInput = [...turn.inputs].reverse().find((input) => input.origin === 'human')
    const workflowRequest = latestHumanInput === undefined ? undefined : workflowRequestOf(latestHumanInput)
    const workflowSection = workflowRequest === undefined ? undefined : { id: WORKFLOW_REQUEST_SECTION_ID, text: renderWorkflowRequestSection(workflowRequest) }
    const withoutWorkflowSection = turn.sections.filter((section) => section.id !== WORKFLOW_REQUEST_SECTION_ID)
    const existingWorkflowSection = turn.sections.find((section) => section.id === WORKFLOW_REQUEST_SECTION_ID)
    const workflowSectionChanged = workflowSection !== undefined
      ? existingWorkflowSection?.text !== workflowSection.text
      : existingWorkflowSection !== undefined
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
    const sectionsChanged = workflowSectionChanged || forkedSectionChanged
    if (!toolsChanged && !sectionsChanged) return
    const nextSections = [...withoutWorkflowSection]
    if (workflowSection !== undefined) nextSections.push(workflowSection)
    if (forkedSectionChanged) nextSections.push({ id: WORKFLOW_FORKED_CONTEXT_SECTION_ID, text: WORKFLOW_FORKED_CONTEXT_SECTION })
    return {
      action: 'transform',
      value: {
        ...turn,
        ...(toolsChanged ? { tools } : {}),
        ...(sectionsChanged ? { sections: nextSections } : {}),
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

  ctx.host.onEvent('conversation.upsert', () => projection.reprojectOnConversationTreeChange())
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
      return
    }
    projection.reprojectOnConversationDeleted(deletedId)
  })
}
