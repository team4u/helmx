/** Session-scoped invalidation for task pages and exact tool-call child lookups. */
export const WORKFLOW_TASK_SCOPE_DOC = 'task-scope'

export interface WorkflowTaskScope {
  epoch: string
  tasks: number
  links: number
}

export interface WorkflowChildLinkQuery {
  parentConversationId: number
  parentToolCallId: string
}

export type WorkflowChildLink = { match: 'none' | 'multiple' } | { match: 'unique'; conversationId: number }

export const workflowChildLinkKey = (parent: number, call: string): string => `${parent}\0${call}`

export function matchWorkflowChildLink(ids: Iterable<number>): WorkflowChildLink {
  let first: number | undefined
  for (const id of ids) {
    if (first !== undefined) return { match: 'multiple' }
    first = id
  }
  return first === undefined ? { match: 'none' } : { match: 'unique', conversationId: first }
}
