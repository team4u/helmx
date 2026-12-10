/**
 * builtin:workflow 生命周期 Hook 与宿主事件订阅：
 * - agent_spawn 深度守卫（priority 300 = 最外层，先于 builtin:worktree 的 200）；
 * - before_turn：达到子树上限的受管子代理回合剥离派工能力清单内的全部派工工具（含自家）与 steer 工具，
 *   helmx 自动化会话静态剥离 steer 工具；
 * - turn_settled（outcome=aborted）：取消由该子会话承载的活跃单子代理 run（含在途 gate 及后代子树）；
 *   主会话中止当前回合不连坐取消已进入后台的子代理或工作流（同步调用已由 context.signal 直接中止）；
 * - 宿主事件：conversation.upsert / conversation.deleted 触发 runs 重投影与深度登记回收，
 *   ask.upsert / ask.resolved 刷新 runs-signal 入口语义色（独立运行等待审批才亮黄灯）。
 */
import { HelmxError, type AskSpec, type HelmxPluginContext } from '@helmx/protocol'
import {
  DISPATCH_TOOLS_CAPABILITY_ID,
  collectCapabilityToolNames,
  parseWorkflowSpawnMeta,
} from '../contracts.js'
import {
  asDeletedConversationId,
  buildForkedChildContextBoundary,
  errorMessageOf,
} from '../shared-helpers.js'
import { WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME } from './actions.js'
import { depthExceededError, type ManagedSubagentRegistry } from './depth.js'
import type { RunsProjection } from './projection.js'
import type { WorkflowService } from './runs/index.js'
import {
  buildStandalonePendingAskNotification,
  findActiveStandaloneRunForConversation,
} from './standalone-notify.js'

const WORKFLOW_FORKED_BOUNDARY = buildForkedChildContextBoundary({
  priorTo: 'the delegated task prompt',
  priorNote:
    '(even if the tail contains an unanswered user message or an un-summarized tool result from the parent turn)',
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

interface WorkflowHookDeps {
  registry: ManagedSubagentRegistry
  workflows: WorkflowService
  projection: RunsProjection
}

export function registerWorkflowHooks(ctx: HelmxPluginContext, deps: WorkflowHookDeps): void {
  const { registry, workflows, projection } = deps

  // ---- agent_spawn 深度守卫（priority 300 = 最外层） ----
  ctx.hook.onAgentSpawn(async (request, next) => {
    // parseWorkflowSpawnMeta 已按 AJV schema 严格校验 maxSubagentDepth ∈ [1..HARD_MAX_SUBAGENT_DEPTH]。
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
          registry.registerManagedSubagent(info.conversationId, {
            ...(request.agentType !== undefined ? { agentType: request.agentType } : {}),
            ...(spawnMeta.runId !== undefined ? { runId: spawnMeta.runId } : {}),
            depth: childDepth,
            parentConversationId: request.parentConversationId,
            maxSubagentDepth: childCeiling,
            ceilingExplicit: explicitCeiling !== undefined,
            ...(isFork ? { forked: true } : {}),
          })
        }
        original?.(info)
      },
    })
  }, { priority: 300 })

  // ---- before_turn：叶子子代理剥离派工与 steer 工具，helmx 自动化会话静态剥离 steer 工具，分叉子代理注入上下文边界 ----
  ctx.hook.onBeforeTurn((turn) => {
    const drop = new Set<string>()
    const facts = registry.depthFactsOf(turn.conversation.id)
    // 叶子会话禁止一切派工：派工工具名只取 `helmx.dispatch-tools` 能力清单（含自家 subagent /
    // SubagentWorkflow，单一来源），不在此硬编码工具名；叶子没有可插话的后代，steer 同步剥离。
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
    const sectionsChanged =
      facts.managed &&
      facts.forked &&
      !turn.sections.some((s) => s.id === WORKFLOW_FORKED_CONTEXT_SECTION_ID)
    if (!toolsChanged && !sectionsChanged) return
    const sections = sectionsChanged
      ? [...turn.sections, { id: WORKFLOW_FORKED_CONTEXT_SECTION_ID, text: WORKFLOW_FORKED_CONTEXT_SECTION }]
      : turn.sections
    return {
      action: 'transform',
      value: {
        ...turn,
        ...(toolsChanged ? { tools } : {}),
        ...(sectionsChanged ? { sections } : {}),
      },
    }
  })

  // ---- turn_settled（outcome=aborted）：取消由该子会话承载的活跃单子代理（含在途 gate 及其后代子树） ----
  // Why: 后台 subagent / SubagentWorkflow 一旦启动即独立于父会话当前回合，父会话中止（含编辑重发触发的 abort）
  // 不得连坐误杀后台任务；同步调用已绑定 context.signal，删除会话由 conversation.deleted 触发 purgeDeletedConversation。
  ctx.hook.onTurnSettled((payload) => {
    if (payload.outcome !== 'aborted') return
    if (ctx.host.isClosing && workflows.isAutoRecoverOnRestart()) return
    const conversationId = payload.conversation.id
    void workflows.abortSubagentRunByChildConversation(conversationId).catch((error: unknown) => {
      const message = errorMessageOf(error)
      process.stderr.write(
        `builtin:workflow: 子会话 ${conversationId} 中止后的单子代理运行取消失败: ${message}\n`,
      )
      projection.sync()
    })
  })

  // ---- AskDoc 创建/结算 → 刷新 runs-signal 语义色，并向等待审批的独立运行推送通知 ----
  const MAX_TRACKED_ASK_IDS = 256
  const notifiedAskIds = new Set<string>()
  const extractAsk = (raw: unknown): AskSpec | undefined => {
    if (raw === null || typeof raw !== 'object') return undefined
    const rec = raw as Record<string, unknown>
    const candidate = rec['ask'] !== undefined && typeof rec['ask'] === 'object' ? rec['ask'] : raw
    if (candidate === null || typeof candidate !== 'object') return undefined
    const ask = candidate as Partial<AskSpec>
    if (typeof ask.id !== 'string' || typeof ask.conversationId !== 'number' || typeof ask.status !== 'string') {
      return undefined
    }
    return ask as AskSpec
  }
  ctx.host.onEvent('ask.upsert', (raw) => {
    projection.refreshRunsSignal()
    if (projection.isStopping() || ctx.host.isClosing) return
    const ask = extractAsk(raw)
    if (ask === undefined || ask.status !== 'pending' || notifiedAskIds.has(ask.id)) return
    const run = findActiveStandaloneRunForConversation(workflows.listActiveRuns(), ask.conversationId)
    if (run === undefined) return
    if (notifiedAskIds.size >= MAX_TRACKED_ASK_IDS) {
      const oldest = notifiedAskIds.values().next().value
      if (oldest !== undefined) notifiedAskIds.delete(oldest)
    }
    notifiedAskIds.add(ask.id)
    void Promise.resolve(ctx.host.emitEvent('notification', buildStandalonePendingAskNotification(run, ask))).catch(
      (error: unknown) => {
        process.stderr.write(
          `builtin:workflow: standalone pending-ask notification failed (${run.id}): ${errorMessageOf(error)}\n`,
        )
      },
    )
  })
  ctx.host.onEvent('ask.resolved', (raw) => {
    projection.refreshRunsSignal()
    if (raw !== null && typeof raw === 'object') {
      const askId = (raw as { askId?: unknown }).askId
      if (typeof askId === 'string') notifiedAskIds.delete(askId)
    }
  })

  // ---- 会话树事实变化 → 重投影 runs 分片与深度回收 ----
  ctx.host.onEvent('conversation.upsert', () => {
    projection.reprojectOnConversationTreeChange()
  })
  ctx.host.onEvent('conversation.deleted', (raw) => {
    const deletedId = asDeletedConversationId(raw)
    if (!projection.isStopping() && deletedId !== undefined) {
      registry.pruneConversation(deletedId)
      projection.reprojectOnConversationDeleted(deletedId)
      void workflows
        .purgeDeletedConversation(deletedId)
        .then((purgedIds) => {
          if (purgedIds.length > 0 && !projection.isStopping()) {
            projection.reprojectOnConversationDeleted(deletedId, purgedIds)
          }
        })
        .catch((error: unknown) => {
          const message = errorMessageOf(error)
          process.stderr.write(`builtin:workflow: 会话 ${deletedId} 删除后的运行记录清理失败: ${message}\n`)
        })
      return
    }
    projection.reprojectOnConversationDeleted(deletedId)
  })
}
