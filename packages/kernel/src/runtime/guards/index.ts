/**
 * Kernel domain guards barrel: shared single-source security & validation primitives
 * consumed by HTTP routes, kernel services, and the core operation commands.
 */
export {
  assertNotSelfConversationId,
  assertValidConversationOwnership,
  normalizeConversationListFilter,
  normalizeConversationSearchInput,
  resolveConversationMutationAccess,
  resolveExplicitConversationOwnership,
  type ConversationGuardDeps,
  type ConversationListQueryInput,
  type ConversationMutationAccess,
} from './conversation-guards.js'
export {
  readSanitizedPluginConfig,
  resolvePluginDoctorTarget,
  type PluginConfigReadHost,
  type PluginDoctorTargetInput,
  type SanitizedPluginConfigSnapshot,
} from './plugin-guards.js'
