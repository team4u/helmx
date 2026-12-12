/**
 * Shared Profile-driven external MCP `allowActions` synthesis (plugin-agnostic helper used by
 * external MCP runtimes with zero cross-plugin coupling).
 *
 * Two permission tiers (`isTopLevel`, default `false` for child safety):
 * - Top-level (`isTopLevel: true`, `parentConversationId === undefined`):
 *   allows public `core:*` actions (subject to permanent security denylist) plus active plugins
 *   permitted by `Profile.skills` (`undefined` = all active plugins including orchestration and
 *   governance plugins such as `workflow`, `swarm`, `worktree`, `plan`, `steps`, `tiers`;
 *   `[]` = no extra plugins; `[...]` = explicit skill allowlist only).
 * - Child (`isTopLevel: false`, default):
 *   keeps anti-recursion exclusions (`DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS`: `swarm`, `workflow`,
 *   `acp`, `plan`, `worktree`) and restricts expansion to skill-backed plugins allowed by
 *   `Profile.skills` (`[]` = none, `undefined` = all active non-excluded skill-bearing plugins,
 *   `[...]` = allowlist only).
 *
 * Conversation-scoped protocol extensions:
 * - When `conversationId` is provided and `ctx.consume` is available, active
 *   `EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID` providers may grant explicit protocol action keys
 *   for that conversation (merged into `baseActions`, still subject to permanent security
 *   denylist, `visibility === 'public'`, active plugin status, and `maxActions` ceiling, while
 *   automatic child plugin expansion still obeys `DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS`).
 *
 * Both tiers permanently enforce:
 * - Only `visibility: 'public'` actions (excluding `'ui'` / `'internal'`);
 * - Permanent security denylist (`credentials.*`, `core:auth.*`, `core:asks.answer`,
 *   `core:asks.cancel`, `CORE_OPERATIONS` `action: false`, and `processAuth: 'forbid'`);
 * - When `conversationId` is provided and `applyConversationGuards !== false`, every extra candidate
 *   action is checked against active `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` providers
 *   (`surface: 'run_action'`); warm ACP conversation slots pass `applyConversationGuards: false`
 *   so transient `/plan` toggles never churn `mcpAllowKey` or kill the warm process while `/api/mcp`
 *   enforces `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` live on every `tools/list` and `tools/call`.
 */
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  CORE_OPERATIONS,
  isPluginSummaryActive,
  isSkillAvailable,
  type ActionManifest,
  type ConversationActionGuardCapability,
  type CoreOperationSpec,
  type HelmxPluginContext,
  type Profile,
} from '@helmx/protocol'
import {
  EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID,
  SWARM_PLUGIN_ID,
  WORKFLOW_PLUGIN_ID,
  WORKTREE_PLUGIN_ID,
  type ExternalMcpExtraActionsCapability,
} from './contracts.js'

export const MAX_EXTERNAL_MCP_ALLOW_ACTIONS = 512

/** Orchestration & parent-session-governance plugins excluded from child external MCP expansion. */
export const DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS: ReadonlyArray<string> = [
  SWARM_PLUGIN_ID,
  WORKFLOW_PLUGIN_ID,
  'builtin:acp',
  'builtin:plan',
  WORKTREE_PLUGIN_ID,
]

const PERMANENTLY_EXCLUDED_ACTION_IDS = new Set<string>([
  'core:asks.answer',
  'core:asks.cancel',
])

const CORE_OPERATION_BY_ACTION: ReadonlyMap<string, CoreOperationSpec> = new Map(
  CORE_OPERATIONS.map((op) => [`core:${op.domain}:${op.id}`, op] as const),
)

export function isBlacklistedExternalMcpAction(pluginId: string, actionId: string): boolean {
  const fullId = `${pluginId}.${actionId}`
  if (PERMANENTLY_EXCLUDED_ACTION_IDS.has(fullId)) return true
  if (pluginId === 'core:credentials' || pluginId === 'credentials' || pluginId === 'builtin:credentials' || pluginId === 'core:auth') {
    return true
  }
  if (actionId === 'asks.answer' || actionId === 'asks.cancel') return true
  if (actionId.startsWith('credentials.') || fullId.includes('.credentials.')) return true
  const coreOp = CORE_OPERATION_BY_ACTION.get(`${pluginId}:${actionId}`)
  if (coreOp !== undefined) {
    if (coreOp.action === false) return true
    if ((coreOp.http.processAuth ?? 'allow') === 'forbid') return true
  }
  return false
}

function isActionAllowedByConversationGuards(
  guards: ReadonlyArray<{ impl: ConversationActionGuardCapability }>,
  conversationId: number,
  pluginId: string,
  actionId: string,
  idempotent: boolean,
): boolean {
  for (const provider of guards) {
    try {
      provider.impl.assertActionAllowed({
        conversationId,
        pluginId,
        actionId,
        idempotent,
        surface: 'run_action',
      })
    } catch {
      return false
    }
  }
  return true
}

export interface SynthesizeExternalAllowActionsOptions {
  /** Target Profile whose `skills` field governs plugin expansion (`undefined` = skip expansion). */
  profile?: Profile
  /** Conversation ID for Plan Mode / read-only `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` filtering. */
  conversationId?: number
  /**
   * Whether this token is minted for a top-level main conversation (`parentConversationId === undefined`).
   * Defaults to `false` (child safety: excludes orchestration/governance plugins).
   */
  isTopLevel?: boolean
  /** Mandatory protocol actions always granted first (e.g. Swarm's 4 worker board actions). */
  baseActions?: readonly string[]
  /** Plugin IDs excluded from automatic expansion (defaults to `[]` when `isTopLevel` else `DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS`). */
  excludePluginIds?: readonly string[]
  /** Hard entry ceiling matching kernel `MAX_SCOPED_ALLOW_ACTIONS` (default 512). */
  maxActions?: number
  /**
   * Whether to statically strip actions blocked by `CONVERSATION_ACTION_GUARD_CAPABILITY_ID`
   * when minting the `hxr~` allowlist (default `true`). Pass `false` for warm ACP conversation
   * slots where `/api/mcp` enforces conversation guards dynamically on every `tools/list` and
   * `tools/call`, keeping `mcpAllowKey` stable across transient read-only toggles.
   */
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
    if (!allowed.has(actionKey)) {
      allowed.add(actionKey)
      baseActions.push(actionKey)
    }
  }

  let cachedActions: ActionManifest[] | undefined
  let cachedActivePluginIds: Set<string> | undefined
  const getAllActions = (): ActionManifest[] => {
    cachedActions ??= ctx.host.listActions()
    return cachedActions
  }
  const getActivePluginIds = (): Set<string> => {
    cachedActivePluginIds ??= new Set(
      ctx.host.listPlugins().filter(isPluginSummaryActive).map((p) => p.id),
    )
    return cachedActivePluginIds
  }

  if (options.conversationId !== undefined && typeof ctx.consume === 'function') {
    const providers = ctx.consume<ExternalMcpExtraActionsCapability>(
      EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID,
    )
    if (providers.length > 0) {
      const actionsByFullId = new Map<string, ActionManifest>()
      for (const action of getAllActions()) {
        actionsByFullId.set(`${action.pluginId}.${action.id}`, action)
      }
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
          const pluginId = actionKey.slice(0, dot)
          const actionId = actionKey.slice(dot + 1)
          if (isBlacklistedExternalMcpAction(pluginId, actionId)) continue
          const manifest = actionsByFullId.get(actionKey)
          if (manifest === undefined) continue
          if (manifest.visibility !== undefined && manifest.visibility !== 'public') continue
          if (!pluginId.startsWith('core:') && !activePluginIds.has(pluginId)) continue
          if (!allowed.has(actionKey)) {
            allowed.add(actionKey)
            capabilityExtras.push(actionKey)
          }
        }
      }
      capabilityExtras.sort()
      baseActions.push(...capabilityExtras)
    }
  }

  const profile = options.profile

  if (profile === undefined) {
    return baseActions.slice(0, maxActions)
  }

  const skillsEmpty = Array.isArray(profile.skills) && profile.skills.length === 0
  // Child conversations with `skills: []` skip all expansion; top-level still allows public `core:*` (minus denylist).
  if (!isTopLevel && skillsEmpty) {
    return baseActions.slice(0, maxActions)
  }

  const excludeSet = new Set<string>(
    options.excludePluginIds ?? (isTopLevel ? [] : DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS),
  )
  const activePluginIds = getActivePluginIds()
  const allowedPluginIds = new Set<string>()

  if (!skillsEmpty) {
    if (isTopLevel && profile.skills === undefined) {
      // Top-level default Profile (`skills: undefined`): all active non-excluded plugins (including
      // orchestration/governance plugins and non-skill plugins such as `builtin:steps`).
      for (const pluginId of activePluginIds) {
        if (!excludeSet.has(pluginId)) allowedPluginIds.add(pluginId)
      }
    } else {
      const allSkills = await ctx.host.skills.list()
      for (const skill of allSkills) {
        if (!skill.managedByPlugin || excludeSet.has(skill.managedByPlugin)) continue
        if (isSkillAvailable(skill, profile, activePluginIds)) {
          allowedPluginIds.add(skill.managedByPlugin)
        }
      }
    }
  }

  const extras: string[] = []
  if (isTopLevel || allowedPluginIds.size > 0) {
    const applyGuards = options.applyConversationGuards !== false
    const guards =
      applyGuards && options.conversationId !== undefined && typeof ctx.consume === 'function'
        ? ctx.consume<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)
        : []

    for (const action of getAllActions()) {
      const isCoreAction = action.pluginId.startsWith('core:')
      const permittedByScope =
        (isTopLevel && isCoreAction && !excludeSet.has(action.pluginId)) ||
        allowedPluginIds.has(action.pluginId)
      if (!permittedByScope) continue
      if (action.visibility !== undefined && action.visibility !== 'public') continue
      if (isBlacklistedExternalMcpAction(action.pluginId, action.id)) continue

      const coreOp = isCoreAction ? CORE_OPERATION_BY_ACTION.get(`${action.pluginId}:${action.id}`) : undefined
      const effectiveIdempotent =
        action.idempotent === true || (coreOp !== undefined && coreOp.http.method === 'GET')

      if (
        options.conversationId !== undefined &&
        guards.length > 0 &&
        !isActionAllowedByConversationGuards(
          guards,
          options.conversationId,
          action.pluginId,
          action.id,
          effectiveIdempotent,
        )
      ) {
        continue
      }
      const fullId = `${action.pluginId}.${action.id}`
      if (!allowed.has(fullId)) {
        allowed.add(fullId)
        extras.push(fullId)
      }
    }
  }

  extras.sort()
  const combined = [...baseActions, ...extras]
  return combined.length > maxActions ? combined.slice(0, maxActions) : combined
}
