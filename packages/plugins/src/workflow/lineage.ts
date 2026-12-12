/**
 * 会话血统纯函数与子会话准入守卫（builtin:workflow 内部，零引擎依赖）。
 *
 * 消费者是 steer（workflow/steer.ts）与 switch-model（workflow/switch-model.ts）：
 * caller → run 发起会话、run → 目标子会话两处都需要沿真实会话父链证明「自身或祖先」关系，
 * 并校验子会话归属（human 红线）与级联取消边界。
 */
import { HelmxError, type ConversationSummary } from '@helmx/protocol'

export interface ChildEligibilityPorts {
  getConversation(id: number): ConversationSummary
  getConversationOwnership(id: number): 'helmx' | 'human'
  isConversationCancelling(conversationId: number): boolean
}

/**
 * 沿真实会话父链上行：ancestor 是否为 start 的自身或祖先。
 * 环（visited 防护）与缺父/不可读（parentOf 返回 undefined 断链）一律按
 * 「不可证明」处理返回 false，绝不虚构祖先关系。
 */
export function isAncestorOrSelf(
  start: number,
  ancestor: number,
  parentOf: (id: number) => number | undefined,
  maxHops = 1_024,
): boolean {
  let current: number | undefined = start
  const visited = new Set<number>()
  for (let hops = 0; current !== undefined && hops < maxHops; hops++) {
    if (current === ancestor) return true
    if (visited.has(current)) return false
    visited.add(current)
    current = parentOf(current)
  }
  return false
}

/** 构造对 `not_found` 容错的父会话查询函数（其余错误原样透传）。 */
export function createSafeParentLookup(
  getConversation: (id: number) => ConversationSummary,
): (id: number) => number | undefined {
  return (id) => {
    try {
      return getConversation(id).parentConversationId
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'not_found') return undefined
      throw error
    }
  }
}

/** 校验调用方会话是否属于 `runConversationId` 自身或祖先（人工 HTTP/CLI 无会话上下文直接放行）。 */
export function assertCallerInRunScope(
  prefix: 'steer' | 'switch_model',
  runId: string,
  caller: number | undefined,
  runConversationId: number | undefined,
  parentOf: (id: number) => number | undefined,
  message: string,
): void {
  if (caller === undefined) return
  if (runConversationId !== undefined && isAncestorOrSelf(runConversationId, caller, parentOf)) return
  throw new HelmxError(`${prefix}_out_of_scope`, message, 403, {
    callerConversationId: caller,
    runConversationId,
    runId,
  })
}

/**
 * 校验目标原生子会话属于 `lineageRoot` 后代树、归属 `helmx`（拒绝 human 红线）且不在取消边界内。
 * 可选 `checkSummary` 在归属校验通过后、取消检查前执行（例如 steer 校验活跃回合状态）。
 */
export function assertEligibleHelmxChild(
  ports: ChildEligibilityPorts,
  params: {
    prefix: 'steer' | 'switch_model'
    runId: string
    childId: number
    lineageRoot: number | undefined
    parentOf: (id: number) => number | undefined
    lineageMessage: (childId: number, lineageRoot: number) => string
    humanOwnedMessage: (childId: number) => string
    cancellingMessage: (childId: number) => string
    checkSummary?: (summary: ConversationSummary) => void
  },
): { childSummary: ConversationSummary; ownership: 'helmx' } {
  const { prefix, runId, childId, lineageRoot, parentOf } = params
  const childSummary = ports.getConversation(childId)
  if (lineageRoot !== undefined && (childId === lineageRoot || !isAncestorOrSelf(childId, lineageRoot, parentOf))) {
    throw new HelmxError(`${prefix}_lineage_mismatch`, params.lineageMessage(childId, lineageRoot), 403, {
      runId,
      conversationId: childId,
      runConversationId: lineageRoot,
    })
  }
  const ownership = ports.getConversationOwnership(childId)
  if (ownership === 'human') {
    throw new HelmxError(`${prefix}_human_owned`, params.humanOwnedMessage(childId), 403, {
      runId,
      conversationId: childId,
      ownership,
    })
  }
  params.checkSummary?.(childSummary)
  if (ports.isConversationCancelling(childId)) {
    throw new HelmxError(`${prefix}_run_cancelling`, params.cancellingMessage(childId), 409, {
      runId,
      conversationId: childId,
    })
  }
  return { childSummary, ownership }
}
