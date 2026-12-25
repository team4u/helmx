/**
 * Kernel domain guards barrel: shared single-source security & validation primitives
 * consumed by HTTP routes, kernel services, and the core operation commands.
 */
export {
  assertNotSelfConversationId,
  assertValidConversationOwnership,
  normalizeConversationSearchInput,
  resolveConversationMutationAccess,
  type ConversationGuardDeps,
  type ConversationMutationAccess,
} from './conversation-guards.js'
export * from './plugin-guards.js'
