/**
 * builtin:workflow 后台子代理安全插话（steer）纯逻辑（零引擎依赖）。
 */
import { HelmxError, type ConversationSummary } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../contracts.js'
import { assertCallerInRunScope, assertEligibleHelmxChild, createSafeParentLookup } from './lineage.js'
import { compactObj } from './runs/run-repository.js'

export const SUBAGENT_STEER_RENDERER = 'workflow:subagent-steer'

interface SteerPorts {
  getConversation(id: number): ConversationSummary
  getConversationOwnership(id: number): 'helmx' | 'human'
  submitInputGuarded(
    conversationId: number,
    text: string,
    opts: { origin: 'agent'; whenBusy: 'steer'; whenIdle: 'reject'; meta: Record<string, unknown> },
    guard: { expectedOwnership: 'helmx'; expectedStateSeq: number },
  ): Promise<unknown>
  getRun(runId: string): WorkflowRunSummary
  isConversationCancelling(conversationId: number): boolean
}

const steerError = (code: string, message: string, status: number, details?: Record<string, unknown>) =>
  new HelmxError(code, message, status, details)

export async function steerBackgroundSubagent(
  ports: SteerPorts,
  input: { runId: string; text: string },
  context: { conversationId?: number; signal?: AbortSignal },
): Promise<{
  steered: true
  runId: string
  targetKind: 'native'
  conversationId: number
  ownership: 'helmx'
  stateChangeSeq: number
  guardLevel: 'cas'
}> {
  const runId = typeof input.runId === 'string' ? input.runId.trim() : ''
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  if (runId === '') throw steerError('validation_error', 'runId 不能为空', 400, { field: 'runId' })
  if (text === '') throw steerError('validation_error', 'text 不能为空（插话内容不可为空白）', 400, { field: 'text' })

  const run = ports.getRun(runId)
  if (run.kind !== 'subagent') {
    throw steerError(
      'steer_unsupported_run',
      `运行 ${runId} 不是后台子代理运行（kind=${run.kind ?? 'workflow'}）：steer 仅支持 kind=subagent 的后台运行；DSL 编排工作流不适用`,
      400,
      { runId, kind: run.kind ?? 'workflow' },
    )
  }
  if (run.status !== 'running') {
    throw steerError('steer_run_not_running', `运行 ${runId} 已终态（status=${run.status}），无可插话的在途子代理`, 409, { runId, status: run.status })
  }
  const parentConvId = run.conversationId
  if (parentConvId === undefined) throw steerError('steer_unsupported_run', `运行 ${runId} 缺少发起会话上下文，拒绝插话`, 400, { runId })
  if (ports.isConversationCancelling(parentConvId)) {
    throw steerError('steer_run_cancelling', `运行 ${runId} 所在子树正在级联取消，拒绝插话（取消边界内不投递新输入）`, 409, { runId, conversationId: parentConvId })
  }

  const parentOf = createSafeParentLookup((id) => ports.getConversation(id))
  const caller = context.conversationId
  assertCallerInRunScope(
    'steer',
    runId,
    caller,
    parentConvId,
    parentOf,
    `会话 ${caller} 无权插话运行 ${runId}：运行由会话 ${parentConvId} 发起，仅其自身或祖先（或人工 HTTP/CLI）可插话`,
  )

  const nodes = run.nodes ?? []
  const nativeCandidates = [...new Set(nodes.filter((n) => n.status === 'running' && n.conversationId !== undefined).map((n) => n.conversationId!))]
  if (nativeCandidates.length === 0) {
    const anyResolved = nodes.some((n) => n.conversationId !== undefined || n.executionId !== undefined)
    const hasRunningExternal = nodes.some((n) => n.status === 'running' && n.executionId !== undefined)
    if (anyResolved && !hasRunningExternal) {
      throw steerError('steer_subagent_not_running', `运行 ${runId} 的子代理节点已不在执行中，无可插话的在途回合`, 409, { runId })
    }
    throw steerError(
      'steer_no_steerable_target',
      hasRunningExternal ? `运行 ${runId} 的外部执行不支持 steer，拒绝插话` : `运行 ${runId} 尚无可插话目标（执行环境未就绪）`,
      409,
      { runId },
    )
  }
  if (nativeCandidates.length > 1) {
    const reason = `解析到多个在途原生子会话（${nativeCandidates.join(', ')}）`
    throw steerError('steer_ambiguous_subagent', `运行 ${runId} ${reason}，拒绝歧义插话`, 409, { runId, reason })
  }

  const childId = nativeCandidates[0]!
  const { childSummary, ownership } = assertEligibleHelmxChild(ports, {
    prefix: 'steer',
    runId,
    childId,
    lineageRoot: parentConvId,
    parentOf,
    lineageMessage: (id, root) => `子会话 ${id} 不在运行 ${runId} 发起会话 ${root} 的后代树内（记录与真实会话树不一致），拒绝插话`,
    humanOwnedMessage: (id) => `子会话 ${id} 归属 human（人类直连会话），禁止自动化插话（看门狗红线；仅 helmx 归属的后台会话可 steer）`,
    cancellingMessage: (id) => `子会话 ${id} 正在取消，拒绝插话`,
    checkSummary: (summary) => {
      if (summary.status !== 'working' && summary.status !== 'blocked') {
        throw steerError('steer_subagent_not_running', `子会话 ${childId} 当前状态为 ${summary.status}，没有可插话的在途回合`, 409, {
          runId,
          conversationId: childId,
          status: summary.status,
        })
      }
    },
  })

  const expectedStateSeq = childSummary.stateChangeSeq
  await ports.submitInputGuarded(
    childId,
    `父会话插话纠偏（后台运行 ${runId}）：\n${text}`,
    {
      origin: 'agent',
      whenBusy: 'steer',
      whenIdle: 'reject',
      meta: {
        kind: 'subagent_steer',
        runId,
        renderer: SUBAGENT_STEER_RENDERER,
        steer: compactObj({ runId, guidance: text, parentConversationId: parentConvId, callerConversationId: caller }),
      },
    },
    { expectedOwnership: ownership, expectedStateSeq },
  )
  return { steered: true, runId, targetKind: 'native', conversationId: childId, ownership, stateChangeSeq: expectedStateSeq, guardLevel: 'cas' }
}
