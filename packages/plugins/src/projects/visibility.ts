import type { ConversationSummary } from '@helmx/protocol'

export function isTemporaryConsultation(conversation: ConversationSummary) {
  return conversation.ownedBy === 'helmx' && conversation.tags.includes('consult')
}
