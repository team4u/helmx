import type { ConversationSummary } from '@helmx/protocol/browser'

export function isConsultation(conv: Pick<ConversationSummary, 'tags' | 'ownedBy'>): boolean {
  return conv.ownedBy === 'helmx' && conv.tags.includes('consult')
}
