/**
 * builtin:workflow 后台子代理与工作流节点运行中切模型（switch_model）纯逻辑。
 *
 * 规则：
 * 1. 调用方权限（与 steer.ts 同源）：会话上下文调用方必须是 run 发起会话的自身或祖先，
 *    人工 HTTP/CLI 无会话上下文放行；级联取消边界内拒绝；
 * 2. 单子代理（kind=subagent）：
 *    - 运行中 + restart !== true：走内核 updateConversationGuarded（含 rejectIfPendingAsk: true）
 *      热切换（下一次 LLM 请求生效），同步更新 node.model / node.thinkingLevel；
 *    - 运行中 + restart === true：在同一个 runId 内原地中止当次 spawnAgent、切模型并立刻续跑
 *      （保留 runId、worktree 租约，不发假中止回执，attempt + 1）；
 *    - 终态 + restart !== true：原地更新原生子会话模型配置并同步节点快照（方便后续 resume）；
 *    - 终态 + restart === true：拒绝 409 switch_model_run_not_running；
 * 3. DSL 工作流（kind=workflow）：
 *    - restart === true 显式拒绝 400 switch_model_restart_unsupported；
 *    - 仅支持 running 状态下按 nodeId（或唯一运行中原生 agent 节点自动定位）热切；
 *    - 多个运行中原生节点未指定 nodeId 报 409 switch_model_ambiguous_target 并列出候选；
 *    - 外部运行时节点显式报 400 switch_model_unsupported_target。
 */
import {
  HelmxError,
  type ConversationPatch,
  type ConversationSummary,
  type GuardedMutationExpectation,
} from '@helmx/protocol'
import type { WorkflowNodeState, WorkflowRunSummary } from '../contracts.js'
import { isAncestorOrSelf } from './lineage.js'
import {
  normalizeWorkflowThinkingLevel,
  type InPlaceSubagentRestartOptions,
  type InPlaceSubagentRestartResult,
} from './runs/index.js'

export interface SwitchModelHostPorts {
  getConversation(id: number): ConversationSummary
  getConversationOwnership(id: number): 'helmx' | 'human'
  updateConversationGuarded(
    id: number,
    patch: ConversationPatch,
    guard?: GuardedMutationExpectation,
  ): Promise<ConversationSummary>
}

export interface SwitchModelRunPorts {
  getRun(runId: string): WorkflowRunSummary
  isConversationCancelling(conversationId: number): boolean
  syncNodeModel(runId: string, nodeId: string, spec: { model: string; thinkingLevel?: string }): Promise<void>
  restartActiveSubagent(
    runId: string,
    options: InPlaceSubagentRestartOptions,
  ): Promise<InPlaceSubagentRestartResult>
}

export interface SwitchModelActionInput {
  runId: string
  model: string
  nodeId?: string
  effort?: string
  restart?: boolean
  prompt?: string
}

export interface SwitchModelActionOutput {
  switched: true
  runId: string
  nodeId: string
  conversationId: number
  model: string
  effort?: string
  appliedMode: 'live' | 'restarted' | 'idle'
  attempt?: number
}

export interface SwitchModelActionContext {
  conversationId?: number
  signal?: AbortSignal
}

function swErr(code: string, message: string, status: number, details?: Record<string, unknown>): HelmxError {
  return new HelmxError(code, message, status, details)
}

function optTrimmedStr(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw swErr('validation_error', `${field} 必须是非空字符串`, 400, { field })
  }
  return value.trim()
}

export async function switchWorkflowModel(
  ports: SwitchModelHostPorts & SwitchModelRunPorts,
  input: SwitchModelActionInput,
  context: SwitchModelActionContext,
): Promise<SwitchModelActionOutput> {
  const runId = typeof input.runId === 'string' ? input.runId.trim() : ''
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  if (runId === '') throw swErr('validation_error', 'runId 不能为空', 400, { field: 'runId' })
  if (model === '') {
    throw swErr('validation_error', 'model 不能为空（格式 provider/model 或 tier/<id>）', 400, { field: 'model' })
  }
  if (input.restart !== undefined && typeof input.restart !== 'boolean') {
    throw swErr('validation_error', 'restart 必须是 boolean', 400, { field: 'restart' })
  }
  const requestedNodeId = optTrimmedStr(input.nodeId, 'nodeId')
  const effort = optTrimmedStr(input.effort, 'effort')
  const prompt = optTrimmedStr(input.prompt, 'prompt')
  const restart = input.restart === true

  if (prompt !== undefined && !restart) {
    throw swErr(
      'validation_error',
      'prompt 仅允许在 restart: true 时作为续跑指令传入；运行中热切模型如需追加指导请使用 workflow_steer',
      400,
      { field: 'prompt' },
    )
  }

  const run = ports.getRun(runId)
  const parentConvId = run.conversationId
  const parentOf = (id: number): number | undefined => {
    try {
      return ports.getConversation(id).parentConversationId
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'not_found') return undefined
      throw error
    }
  }

  const caller = context.conversationId
  if (caller !== undefined) {
    if (parentConvId === undefined || !isAncestorOrSelf(parentConvId, caller, parentOf)) {
      throw swErr(
        'switch_model_out_of_scope',
        `会话 ${caller} 无权切换运行 ${runId} 的模型：运行由会话 ${String(parentConvId ?? 'standalone')} 发起，仅其自身或祖先（或人工 HTTP/CLI）可操作`,
        403,
        { callerConversationId: caller, runConversationId: parentConvId, runId },
      )
    }
  }

  if (parentConvId !== undefined && ports.isConversationCancelling(parentConvId)) {
    throw swErr(
      'switch_model_run_cancelling',
      `运行 ${runId} 所在子树正在级联取消，拒绝切换模型`,
      409,
      { runId, conversationId: parentConvId },
    )
  }

  const lineageRoot = parentConvId ?? run.carrierConversationId
  const assertChildEligible = (childId: number): ConversationSummary => {
    const childSummary = ports.getConversation(childId)
    if (lineageRoot !== undefined && (childId === lineageRoot || !isAncestorOrSelf(childId, lineageRoot, parentOf))) {
      throw swErr(
        'switch_model_lineage_mismatch',
        `子会话 ${childId} 不在运行 ${runId} 发起会话 ${lineageRoot} 的后代树内，拒绝切换模型`,
        403,
        { runId, conversationId: childId, runConversationId: lineageRoot },
      )
    }
    const ownership = ports.getConversationOwnership(childId)
    if (ownership === 'human') {
      throw swErr(
        'switch_model_human_owned',
        `子会话 ${childId} 归属 human（人类直连会话），拒绝经 workflow 自动化切换模型`,
        403,
        { runId, conversationId: childId, ownership },
      )
    }
    if (ports.isConversationCancelling(childId)) {
      throw swErr('switch_model_run_cancelling', `子会话 ${childId} 正在取消，拒绝切换模型`, 409, {
        runId,
        conversationId: childId,
      })
    }
    return childSummary
  }

  const patch: ConversationPatch = {
    model,
    ...(effort !== undefined ? { thinkingLevel: effort } : {}),
  }

  const nodes = run.nodes ?? []

  if (run.kind === 'subagent') {
    const targetNode =
      requestedNodeId !== undefined
        ? nodes.find((n) => n.id === requestedNodeId)
        : nodes[0]
    if (targetNode === undefined) {
      throw swErr(
        'switch_model_node_not_found',
        requestedNodeId !== undefined
          ? `运行 ${runId} 中不存在节点 '${requestedNodeId}'`
          : `运行 ${runId} 尚无节点记录`,
        404,
        { runId, ...(requestedNodeId !== undefined ? { nodeId: requestedNodeId } : {}) },
      )
    }
    const childId = targetNode.conversationId ?? run.execution?.conversationId
    if (childId === undefined) {
      const isExternal = targetNode.executionId !== undefined || run.execution?.executionId !== undefined
      throw swErr(
        isExternal ? 'switch_model_unsupported_target' : 'switch_model_target_not_ready',
        isExternal
          ? `运行 ${runId} 的外部运行时执行不支持切换模型`
          : `运行 ${runId} 尚未建立原生子会话句柄，暂无法切换模型`,
        isExternal ? 400 : 409,
        { runId, nodeId: targetNode.id },
      )
    }

    assertChildEligible(childId)

    if (run.status !== 'running') {
      if (restart) {
        throw swErr(
          'switch_model_run_not_running',
          `运行 ${runId} 已终态（status=${run.status}），不支持 restart: true；请省略 restart 原地改模型，或使用 resume 续跑`,
          409,
          { runId, status: run.status },
        )
      }
      const updated = await ports.updateConversationGuarded(childId, patch, {
        expectedOwnership: 'helmx',
        rejectIfPendingAsk: true,
      })
      const effectiveEffort = normalizeWorkflowThinkingLevel(updated.thinkingLevel)
      await ports.syncNodeModel(runId, targetNode.id, {
        model: updated.model,
        ...(effectiveEffort !== undefined ? { thinkingLevel: effectiveEffort } : {}),
      })
      return {
        switched: true,
        runId,
        nodeId: targetNode.id,
        conversationId: childId,
        model: updated.model,
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
        appliedMode: 'idle',
      }
    }

    if (restart) {
      const restarted = await ports.restartActiveSubagent(runId, {
        model,
        ...(effort !== undefined ? { effort } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        applyModelUpdate: async (resolvedChildId) => {
          const updated = await ports.updateConversationGuarded(resolvedChildId, patch, {
            expectedOwnership: 'helmx',
          })
          const effectiveEffort = normalizeWorkflowThinkingLevel(updated.thinkingLevel)
          return {
            model: updated.model,
            ...(effectiveEffort !== undefined ? { thinkingLevel: effectiveEffort } : {}),
          }
        },
      })
      return {
        switched: true,
        runId,
        nodeId: restarted.nodeId,
        conversationId: restarted.conversationId,
        model: restarted.model,
        ...(restarted.thinkingLevel !== undefined ? { effort: restarted.thinkingLevel } : {}),
        appliedMode: 'restarted',
        attempt: restarted.attempt,
      }
    }

    const updated = await ports.updateConversationGuarded(childId, patch, {
      expectedOwnership: 'helmx',
      rejectIfPendingAsk: true,
    })
    const effectiveEffort = normalizeWorkflowThinkingLevel(updated.thinkingLevel)
    await ports.syncNodeModel(runId, targetNode.id, {
      model: updated.model,
      ...(effectiveEffort !== undefined ? { thinkingLevel: effectiveEffort } : {}),
    })
    return {
      switched: true,
      runId,
      nodeId: targetNode.id,
      conversationId: childId,
      model: updated.model,
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      appliedMode: 'live',
    }
  }

  // ---- DSL workflow run (kind !== 'subagent') ----
  if (restart) {
    throw swErr(
      'switch_model_restart_unsupported',
      `工作流运行 ${runId} 是多步骤 DSL 编排，不支持对单节点执行 restart: true（请省略 restart 进行热切换，或整条 abort 后用 resumeFromRunId 断点续跑）`,
      400,
      { runId, kind: run.kind ?? 'workflow' },
    )
  }
  if (run.status !== 'running') {
    throw swErr(
      'switch_model_run_not_running',
      `工作流运行 ${runId} 已终态（status=${run.status}），没有可热切换模型的运行中节点`,
      409,
      { runId, status: run.status },
    )
  }

  let targetNode: WorkflowNodeState | undefined
  if (requestedNodeId !== undefined) {
    targetNode = nodes.find((n) => n.id === requestedNodeId)
    if (targetNode === undefined) {
      throw swErr('switch_model_node_not_found', `工作流运行 ${runId} 中不存在节点 '${requestedNodeId}'`, 404, {
        runId,
        nodeId: requestedNodeId,
      })
    }
    if (targetNode.kind !== 'agent') {
      throw swErr(
        'switch_model_unsupported_target',
        `节点 '${targetNode.id}' 类型为 '${targetNode.kind}'，仅原生 agent 节点支持切换模型`,
        400,
        { runId, nodeId: targetNode.id, kind: targetNode.kind },
      )
    }
    if (targetNode.status !== 'running') {
      throw swErr(
        'switch_model_node_not_running',
        `节点 '${targetNode.id}' 当前状态为 ${targetNode.status}，非运行中节点无法热切换模型`,
        409,
        { runId, nodeId: targetNode.id, status: targetNode.status },
      )
    }
    if (targetNode.conversationId === undefined) {
      const isExternal = targetNode.executionId !== undefined
      throw swErr(
        isExternal ? 'switch_model_unsupported_target' : 'switch_model_target_not_ready',
        isExternal
          ? `节点 '${targetNode.id}' 为外部运行时执行，不支持切换模型`
          : `节点 '${targetNode.id}' 尚未建立原生子会话句柄，暂无法切换模型`,
        isExternal ? 400 : 409,
        { runId, nodeId: targetNode.id },
      )
    }
  } else {
    const runningAgents = nodes.filter((n) => n.kind === 'agent' && n.status === 'running')
    const nativeRunning = runningAgents.filter((n) => n.conversationId !== undefined)
    if (nativeRunning.length === 0) {
      const hasExternal = runningAgents.some((n) => n.executionId !== undefined)
      throw swErr(
        hasExternal ? 'switch_model_unsupported_target' : 'switch_model_no_running_target',
        hasExternal
          ? `工作流运行 ${runId} 当前运行中的节点为外部运行时，不支持切换模型`
          : `工作流运行 ${runId} 当前没有已就绪的运行中原生 agent 节点`,
        hasExternal ? 400 : 409,
        { runId },
      )
    }
    if (nativeRunning.length > 1) {
      const candidates = nativeRunning.map((n) => ({ nodeId: n.id, label: n.label, conversationId: n.conversationId }))
      throw swErr(
        'switch_model_ambiguous_target',
        `工作流运行 ${runId} 同时存在 ${nativeRunning.length} 个运行中原生 agent 节点（${nativeRunning.map((n) => n.id).join(', ')}），请显式传入 nodeId 指定目标`,
        409,
        { runId, candidates },
      )
    }
    targetNode = nativeRunning[0]!
  }

  const childId = targetNode.conversationId!
  assertChildEligible(childId)

  const updated = await ports.updateConversationGuarded(childId, patch, {
    expectedOwnership: 'helmx',
    rejectIfPendingAsk: true,
  })
  const effectiveEffort = normalizeWorkflowThinkingLevel(updated.thinkingLevel)
  await ports.syncNodeModel(runId, targetNode.id, {
    model: updated.model,
    ...(effectiveEffort !== undefined ? { thinkingLevel: effectiveEffort } : {}),
  })
  return {
    switched: true,
    runId,
    nodeId: targetNode.id,
    conversationId: childId,
    model: updated.model,
    ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
    appliedMode: 'live',
  }
}
