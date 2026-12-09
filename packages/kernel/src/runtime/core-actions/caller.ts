/**
 * Normalized caller identity for core operation commands — the single kernel execution shared by `core:*`
 * actions (`registerCoreActions`) and the HTTP core routes (`@helmx/hub-http` binds the same command tables).
 * Each transport derives the descriptor from what it really verified (action context vs. HTTP credential kind
 * and process-token scope); commands take self-mutation, honest `origin`, ownership defaults and the two
 * transport-specific policies below from it and from nothing else, so neither transport restates them.
 */
import type { PluginActionContext } from '@helmx/protocol'

export interface CoreOperationCaller {
  /** Conversation the caller acts from: an agent session, or the conversation a scoped process token is bound to. */
  readonly conversationId?: number
  /** Sessions and process tokens are agent-originated: `conversations.send` cannot choose `origin`. */
  readonly agentOrigin: boolean
  /** Human HTTP core routes default `fork` ownership to `'human'`; every other caller inherits the source. */
  readonly forkDefaultsToHuman: boolean
  /**
   * `nodes.dirs` applies the caller conversation's `Profile.restrictToCwd` containment only when the caller
   * runs inside a session: `core:*` actions did, the HTTP route answers (even scoped) process tokens under
   * the Hub's own authority and never did.
   */
  readonly nodeDirsCwdScope: boolean
  /**
   * Error priority when a conversation mutation is both malformed and CAS-stale: `core:*` actions ran the
   * CAS pre-check first (409), the HTTP route validated the body first (400). Both are kept.
   */
  readonly casPrecheckFirst: boolean
  readonly signal?: AbortSignal
}

/** A `core:*` action runs as its session, or as a process token; a human HTTP caller without either keeps its declared `origin`. */
export function actionCaller(context: PluginActionContext): CoreOperationCaller {
  return {
    conversationId: context.conversationId,
    agentOrigin: context.conversationId !== undefined || context.authKind === 'process',
    forkDefaultsToHuman: false,
    nodeDirsCwdScope: context.conversationId !== undefined,
    casPrecheckFirst: true,
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
  }
}
