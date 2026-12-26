import { HelmxError, s, type DraftScope, type HelmxPluginContext } from '@helmx/protocol'
import { PROJECT_MEMBERSHIP_DOC, PROJECTS_PLUGIN_ID } from '../projects/contracts.js'

export const COLLABORATION_PLUGIN_ID = 'builtin:collaboration'
export const COLLABORATION_CAPABILITY_ID = 'helmx.conversation-collaboration'
export const COLLABORATION_SCOPE_CAPABILITY_ID = 'helmx.collaboration-scope'
export const sameScope = (a?: DraftScope | null, b?: DraftScope | null) => a?.pluginId === b?.pluginId && a?.id === b?.id
export function discussionBase(id: number, scope?: DraftScope | null) {
  return scope ? `${id}/${scope.pluginId}/${scope.id}` : String(id)
}

export const scopeSchema = s.object({ pluginId: s.string({ minLength: 1, maxLength: 128 }), id: s.string({ minLength: 1, maxLength: 128 }) })
// Omit for actions without a saved source. Explicit null pins an independent conversation.
export const expectedScopeSchema = s.optional(s.nullable(scopeSchema))

// A disabled directory cannot turn a stored member into an independent conversation.
export function hiddenMembership(ctx: HelmxPluginContext, id: number) {
  return ctx.host.hasStoredSessionDoc(PROJECTS_PLUGIN_ID, PROJECT_MEMBERSHIP_DOC, id) === true
}

export function matchesSourceScope(
  ctx: HelmxPluginContext, id: number, expected: DraftScope | null | undefined,
  provider: { pluginId: string } | undefined, group: { id: string } | undefined,
) {
  if (expected === undefined) return true
  if (!provider && hiddenMembership(ctx, id)) return false
  return sameScope(expected, provider && group ? { pluginId: provider.pluginId, id: group.id } : null)
}

export const cid = s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
export const trackingSchema = s.enum(['open', 'resolved'])
export type Tracking = 'open' | 'resolved'
export type ConversationReport = { kind: 'result' | 'blocked'; summary: string; createdAt: number; entryId?: number }
export interface FollowUps {
  get(id: number): Tracking | undefined
  set(id: number, tracking: Tracking | null): Promise<void>
  refresh(id: number): void
}
export interface Coordination {
  pending(id: number): boolean
  pendingMain(scope: DraftScope): boolean
  latest(id: number, scope?: DraftScope): ConversationReport | undefined
  instruction(id: number): string | undefined
}
export interface Collaboration extends Coordination {
  tracking(id: number): Tracking | undefined
}

/** Owners supply only navigation and peer placement, never instructions, resources or memory. */
export interface CollaborationScope {
  id: string
  archived?: boolean
  mainConversationId?: number
  defaultProfileId?: string
  defaultWorkspaceId?: string
  workspaces: { id: string; nodeId: string; cwd: string }[]
}
export interface ScopeProvider {
  /** Direct membership for an already verified root, without hydrating instructions or workspaces. */
  rootScopeId(conversationId: number): string | undefined
  resolve(conversationId: number): CollaborationScope | undefined
  get(id: string): CollaborationScope | undefined
  /** Bind a newly created peer under exclusive(), without reclaiming a detached conversation. */
  attach(id: string, conversationId: number): Promise<void>
  exclusive<T>(fn: () => Promise<T>): Promise<T>
  /** Only visible directory updates can change a previously selected recipient. */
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
