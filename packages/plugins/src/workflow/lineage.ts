/**
 * 会话血统纯函数与子会话准入守卫（steer / switch-model 共用，零引擎依赖）。
 */
import { HelmxError, type ConversationSummary } from '@helmx/protocol'

export interface ChildEligibilityPorts {
  getConversation(id: number): ConversationSummary
  getConversationOwnership(id: number): 'helmx' | 'human'
  isConversationCancelling(conversationId: number): boolean
}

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
  throw new HelmxError(`${prefix}_out_of_scope`, message, 403, { callerConversationId: caller, runConversationId, runId })
}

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
    throw new HelmxError(`${prefix}_human_owned`, params.humanOwnedMessage(childId), 403, { runId, conversationId: childId, ownership })
  }
  params.checkSummary?.(childSummary)
  if (ports.isConversationCancelling(childId)) {
    throw new HelmxError(`${prefix}_run_cancelling`, params.cancellingMessage(childId), 409, { runId, conversationId: childId })
  }
  return { childSummary, ownership }
}
