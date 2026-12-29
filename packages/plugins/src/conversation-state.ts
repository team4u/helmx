import type { ConversationSummary } from '@helmx/protocol'

// A blocked turn still occupies its worker and worktree. An ask can also exist outside a turn.
export const isStatusActiveRun = (status: string | undefined): boolean => status === 'working' || status === 'blocked'

export const isAwaitingAnswer = (c: Pick<ConversationSummary, 'status' | 'pendingAskCount'>): boolean =>
  c.status === 'blocked' || c.pendingAskCount > 0

export function conversationEnvironment({ profileId, nodeId, cwd }: Pick<ConversationSummary, 'profileId' | 'nodeId' | 'cwd'>) {
  return { profileId, nodeId: nodeId ?? 'local', cwd }
}

type Environment = { profileId?: string; nodeId?: string; cwd: string }

export function matchesConversationEnvironment(current: Environment, expected: Environment & { nodeId: string }): boolean {
  return current.profileId === expected.profileId && (current.nodeId ?? 'local') === expected.nodeId && current.cwd === expected.cwd
}
