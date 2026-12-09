/**
 * Normalized caller identity for core operation commands — the single kernel execution shared by `core:*`
 * actions (`registerCoreActions`) and the HTTP core routes (`@helmx/hub-http` binds the same command tables).
 * Each transport derives the descriptor from what it really verified (action context vs. HTTP credential kind
 * and process-token scope); commands take self-mutation, honest `origin` and fork ownership defaults from it
 * and from nothing else, so neither transport has to restate those policies.
 */
import type { PluginActionContext } from '@helmx/protocol'

export interface CoreOperationCaller {
  /** Conversation the caller acts from: an agent session, or the conversation a scoped process token is bound to. */
  readonly conversationId?: number
  /** Sessions and process tokens are agent-originated: `conversations.send` cannot choose `origin`. */
  readonly agentOrigin: boolean
  /** Human HTTP core routes default `fork` ownership to `'human'`; every other caller inherits the source. */
  readonly forkDefaultsToHuman: boolean
  readonly signal?: AbortSignal
}

/** A `core:*` action runs as its session, or as a process token; a human HTTP caller without either keeps its declared `origin`. */
export function actionCaller(context: PluginActionContext): CoreOperationCaller {
  return {
    conversationId: context.conversationId,
    agentOrigin: context.conversationId !== undefined || context.authKind === 'process',
    forkDefaultsToHuman: false,
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
  }
}
