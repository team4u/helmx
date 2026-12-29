import { pickDefinedFields, type AgentExecutionInfo } from '@helmx/protocol'
import { extractWorktreeExecutionMeta, type WorkflowNodeState } from '../contracts.js'

export const EXECUTION_FIELDS = ['nodeId', 'conversationId', 'executionId', 'effectiveCwd'] as const

export const executionHandle = (info: AgentExecutionInfo) => pickDefinedFields(info, ...EXECUTION_FIELDS)

/** Only the validated worktree namespace travels with a live execution handle. */
export function executionOf(info: AgentExecutionInfo) {
  return { ...executionHandle(info), ...extractWorktreeExecutionMeta(info) }
}

export function applyNodeModelSpec(node: WorkflowNodeState, model: string | undefined, thinkingLevel: string | undefined): void {
  if (model !== undefined) node.model = model
  if (thinkingLevel !== undefined) node.thinkingLevel = thinkingLevel
  else delete node.thinkingLevel
}
