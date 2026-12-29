import { HelmxError, s, type DraftScope, type HelmxPluginContext } from '@helmx/protocol'
import type { ConversationExecution } from '../contracts-types.js'

export const COLLABORATION_PLUGIN_ID = 'builtin:collaboration'
export const COLLABORATION_CAPABILITY_ID = 'helmx.conversation-collaboration'
export const COLLABORATION_SCOPE_CAPABILITY_ID = 'helmx.collaboration-scope'
export const sameScope = (a?: DraftScope, b?: DraftScope) => a?.pluginId === b?.pluginId && a?.id === b?.id
export function discussionBase(id: number, scope: DraftScope) {
  return `${id}/${scope.pluginId}/${scope.id}`
}

export const scopeSchema = s.object({ pluginId: s.string({ minLength: 1, maxLength: 128 }), id: s.string({ minLength: 1, maxLength: 128 }) })
export const expectedScopeSchema = s.optional(scopeSchema)

export function rootBinding(ctx: HelmxPluginContext, id: number) {
  const provider = scopeProvider(ctx)
  const group = provider?.impl.resolve(id)
  if (!provider || !group || provider.impl.rootScopeId(id) !== group.id) return
  return { provider, group, scope: { pluginId: provider.pluginId, id: group.id } }
}

export const cid = s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
export type ConversationReport = { kind: 'result' | 'blocked'; summary: string; createdAt: number; entryId?: number }
export interface Collaboration {
  needsAttention(id: number, scope?: DraftScope, executions?: readonly ConversationExecution[]): boolean
  pending(id: number): boolean
  latest(id: number, scope?: DraftScope): ConversationReport | undefined
}

/** Owners supply only navigation and peer placement, never instructions, resources or memory. */
export interface CollaborationScope {
  id: string
  archived?: boolean
  defaultProfileId?: string
  defaultWorkspaceId?: string
  workspaces: { id: string; nodeId: string; cwd: string }[]
}
export interface ScopeProvider {
  /** Direct membership for an already verified root, without hydrating instructions or workspaces. */
  rootScopeId(conversationId: number): string | undefined
  resolve(conversationId: number): CollaborationScope | undefined
  get(id: string): CollaborationScope | undefined
  defaultScopeId: string
  exclusive<T>(fn: () => Promise<T>): Promise<T>
  directoryDoc: string
}
export function scopeProvider(ctx: HelmxPluginContext, pluginId?: string) {
  const providers = ctx.consume<ScopeProvider>(COLLABORATION_SCOPE_CAPABILITY_ID)
  if (pluginId) return providers.find(p => p.pluginId === pluginId)
  if (providers.length > 1) throw new HelmxError('ambiguous_scope', 'Multiple collaboration scope providers are active', 409)
  return providers[0]
}
export function collaboration(ctx: HelmxPluginContext) {
  return ctx.consume<Collaboration>(COLLABORATION_CAPABILITY_ID)[0]?.impl
}
