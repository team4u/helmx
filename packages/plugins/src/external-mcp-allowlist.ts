/**
 * Shared Profile-driven external MCP `allowActions` synthesis (plugin-agnostic helper).
 */
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, CORE_OPERATIONS, isPluginSummaryActive, isSkillAvailable,
  type ActionManifest, type ConversationActionGuardCapability, type CoreOperationSpec,
  type HelmxPluginContext, type Profile,
} from '@helmx/protocol'
import {
  EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID, SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID, WORKTREE_PLUGIN_ID,
  type ExternalMcpExtraActionsCapability,
} from './contracts.js'

export const MAX_EXTERNAL_MCP_ALLOW_ACTIONS = 512
export const DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS: ReadonlyArray<string> = [
  SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID, 'builtin:acp', 'builtin:plan', WORKTREE_PLUGIN_ID,
]

const PERMANENTLY_EXCLUDED_ACTION_IDS = new Set<string>(['core:asks.answer', 'core:asks.cancel'])
const CORE_OPERATION_BY_ACTION: ReadonlyMap<string, CoreOperationSpec> = new Map(
  CORE_OPERATIONS.map((op) => [`core:${op.domain}:${op.id}`, op] as const),
)

export function isBlacklistedExternalMcpAction(pluginId: string, actionId: string): boolean {
  const fullId = `${pluginId}.${actionId}`
  if (
    PERMANENTLY_EXCLUDED_ACTION_IDS.has(fullId) ||
    pluginId === 'core:credentials' || pluginId === 'credentials' || pluginId === 'builtin:credentials' || (pluginId === 'core:auth' && actionId !== 'status') ||
    actionId === 'asks.answer' || actionId === 'asks.cancel' ||
    actionId.startsWith('credentials.') || fullId.includes('.credentials.')
  ) return true
  const coreOp = CORE_OPERATION_BY_ACTION.get(`${pluginId}:${actionId}`)
  return coreOp !== undefined && (coreOp.action === false || (coreOp.http.processAuth ?? 'allow') === 'forbid')
}

function isActionAllowedByConversationGuards(
  guards: ReadonlyArray<{ impl: ConversationActionGuardCapability }>,
  conversationId: number, pluginId: string, actionId: string, idempotent: boolean,
): boolean {
  for (const provider of guards) {
    try { provider.impl.assertActionAllowed({ conversationId, pluginId, actionId, idempotent, surface: 'run_action' }) }
    catch { return false }
  }
  return true
}

export interface SynthesizeExternalAllowActionsOptions {
  profile?: Profile
  conversationId?: number
  isTopLevel?: boolean
  baseActions?: readonly string[]
  excludePluginIds?: readonly string[]
  maxActions?: number
  applyConversationGuards?: boolean
}

export async function synthesizeExternalProfileAllowActions(
  ctx: Pick<HelmxPluginContext, 'host' | 'consume'>,
  options: SynthesizeExternalAllowActionsOptions,
): Promise<string[]> {
  const maxActions = options.maxActions ?? MAX_EXTERNAL_MCP_ALLOW_ACTIONS
  const isTopLevel = options.isTopLevel === true
  const baseActions: string[] = []
  const allowed = new Set<string>()
  for (const actionKey of options.baseActions ?? []) {
    if (!allowed.has(actionKey)) { allowed.add(actionKey); baseActions.push(actionKey) }
  }

  let cachedActions: ActionManifest[] | undefined, cachedActivePluginIds: Set<string> | undefined
  // Parentage is fixed for the token lifetime. Tags and read-only guards can change during a turn.
  const getAllActions = (): ActionManifest[] => (cachedActions ??= ctx.host.listActions().filter(a => isTopLevel || !a.scope?.topLevelOnly))
  const getActivePluginIds = (): Set<string> => (cachedActivePluginIds ??= new Set(ctx.host.listPlugins().filter(isPluginSummaryActive).map((p) => p.id)))

  if (options.conversationId !== undefined && typeof ctx.consume === 'function') {
    const providers = ctx.consume<ExternalMcpExtraActionsCapability>(EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID)
    if (providers.length > 0) {
      const actionsByFullId = new Map(getAllActions().map((a) => [`${a.pluginId}.${a.id}`, a]))
      const activePluginIds = getActivePluginIds()
      const capabilityExtras: string[] = []
      for (const provider of providers) {
        if (typeof provider.impl?.resolveExtraActions !== 'function') continue
        const resolved = provider.impl.resolveExtraActions({ conversationId: options.conversationId })
        if (!Array.isArray(resolved)) continue
        for (const actionKey of resolved) {
          if (typeof actionKey !== 'string') continue
          const dot = actionKey.indexOf('.')
          if (dot <= 0 || dot === actionKey.length - 1) continue
          const pluginId = actionKey.slice(0, dot), actionId = actionKey.slice(dot + 1)
          if (isBlacklistedExternalMcpAction(pluginId, actionId)) continue
          const manifest = actionsByFullId.get(actionKey)
          if (!manifest || (manifest.visibility !== undefined && manifest.visibility !== 'public')) continue
          if (!pluginId.startsWith('core:') && !activePluginIds.has(pluginId)) continue
          if (!allowed.has(actionKey)) { allowed.add(actionKey); capabilityExtras.push(actionKey) }
        }
      }
      capabilityExtras.sort()
      baseActions.push(...capabilityExtras)
    }
  }

  const profile = options.profile
  if (profile === undefined) return baseActions.slice(0, maxActions)
  const skillsEmpty = Array.isArray(profile.skills) && profile.skills.length === 0
  if (!isTopLevel && skillsEmpty) return baseActions.slice(0, maxActions)

  const excludeSet = new Set<string>(options.excludePluginIds ?? (isTopLevel ? [] : DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS))
  const activePluginIds = getActivePluginIds()
  const allowedPluginIds = new Set<string>()
  if (!skillsEmpty) {
    if (isTopLevel && profile.skills === undefined) {
      for (const pluginId of activePluginIds) if (!excludeSet.has(pluginId)) allowedPluginIds.add(pluginId)
    } else {
      for (const skill of await ctx.host.skills.list()) {
        if (skill.managedByPlugin && !excludeSet.has(skill.managedByPlugin) && isSkillAvailable(skill, profile, activePluginIds)) {
          allowedPluginIds.add(skill.managedByPlugin)
        }
      }
    }
  }

  const extras: string[] = []
  if (isTopLevel || allowedPluginIds.size > 0) {
    const guards = options.applyConversationGuards !== false && options.conversationId !== undefined && typeof ctx.consume === 'function'
      ? ctx.consume<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID) : []

    for (const action of getAllActions()) {
      const isCoreAction = action.pluginId.startsWith('core:')
      if (!((isTopLevel && isCoreAction && !excludeSet.has(action.pluginId)) || allowedPluginIds.has(action.pluginId))) continue
      if (action.visibility !== undefined && action.visibility !== 'public') continue
      if (isBlacklistedExternalMcpAction(action.pluginId, action.id)) continue
      const coreOp = isCoreAction ? CORE_OPERATION_BY_ACTION.get(`${action.pluginId}:${action.id}`) : undefined
      const effectiveIdempotent = action.idempotent === true || (coreOp !== undefined && coreOp.http.method === 'GET')
      if (options.conversationId !== undefined && guards.length > 0 && !isActionAllowedByConversationGuards(guards, options.conversationId, action.pluginId, action.id, effectiveIdempotent)) continue
      const fullId = `${action.pluginId}.${action.id}`
      if (!allowed.has(fullId)) { allowed.add(fullId); extras.push(fullId) }
    }
  }

  extras.sort()
  const combined = [...baseActions, ...extras]
  return combined.length > maxActions ? combined.slice(0, maxActions) : combined
}
