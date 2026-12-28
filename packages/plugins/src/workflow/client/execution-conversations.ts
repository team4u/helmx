import { useMemo } from 'react'
import { isPosInt, useConversationSummaries } from '@helmx/plugin-client'
import type { WorkflowRunSummary } from '../../contracts-types.js'
import { workflowChildLinkKey } from '../task-scope.js'
import { buildExecutionTree, canAttachSubagentByCall, executionConversationIds, isActiveNode, type ExecutionNode } from './models.js'
import { useWorkflowChildLinks } from './task-scope.js'

function canReceiveApproval(node: ExecutionNode): boolean {
  return (node.kind === 'workflow' && node.children.some(child => child.conversationId !== undefined && child.runNode?.status !== 'aborted'))
    || node.children.some(canReceiveApproval)
}

/** Resolve unbound runs by their exact call, then subscribe to the selected execution tree by ID. */
export function useWorkflowExecutionConversations(rootConversationId: number | undefined, runs: readonly WorkflowRunSummary[], runId?: string) {
  const pairs = useMemo(() => rootConversationId === undefined ? [] : runs.flatMap(run => {
    const parentConversationId = run.conversationId ?? run.carrierConversationId
    return parentConversationId !== undefined && run.parentToolCallId && canAttachSubagentByCall(run)
      ? [{ parentConversationId, parentToolCallId: run.parentToolCallId }] : []
  }), [rootConversationId, runs])
  const { byPair, error, retry } = useWorkflowChildLinks(rootConversationId, pairs)
  const ids = useMemo(() => {
    if (rootConversationId === undefined) return []
    const tree = buildExecutionTree({
      rootConversationId, runs, conversations: [],
      resolveChildLink: (parent, call) => byPair?.get(workflowChildLinkKey(parent, call)),
    })
    const selected = tree.filter(node => runId === undefined
      ? isActiveNode(node) || canReceiveApproval(node) : node.kind === 'workflow' && node.run?.id === runId)
    return executionConversationIds(selected).filter(isPosInt)
  }, [rootConversationId, runs, runId, byPair])
  const { byId } = useConversationSummaries(ids)
  const input = useMemo(() => rootConversationId === undefined ? undefined : {
    rootConversationId, runs,
    conversations: [...byId.values()].flatMap(state => state.summary ?? []),
    resolveChildLink(parent: number, call: string) {
      const link = byPair?.get(workflowChildLinkKey(parent, call))
      if (link?.match !== 'unique') return link
      const state = byId.get(link.conversationId)
      // A newer summary can already reflect a rebind or deletion while the scoped signal is in transit.
      return state?.summary?.parentConversationId === parent && state.summary.parentToolCallId === call ? link : undefined
    },
  }, [rootConversationId, runs, byId, byPair])
  return { input, byId, error, retry }
}
