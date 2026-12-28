export const CONVERSATION_GROUP_MEMBERSHIP_LIMIT = 100

export interface ConversationGroupMembershipRequest {
  pluginId: string
  name: string
  conversationIds: number[]
}

export type ConversationGroupMembership =
  | { conversationId: number; status: 'known'; groupId: string | null }
  | { conversationId: number; status: 'missing' | 'child' }

export interface ConversationGroupMembershipResult {
  items: ConversationGroupMembership[]
}
