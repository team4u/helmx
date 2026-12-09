/**
 * Shared Profile-driven external MCP `allowActions` synthesis (plugin-agnostic helper used by
 * both `builtin:acp` subagents and `builtin:swarm` external workers with zero cross-plugin coupling).
 *
 * Semantics:
 * - `profile.skills === []`: explicitly disables all skill-backed plugin actions (only `baseActions` remain);
 * - `profile.skills === undefined`: honors native Helmx default ("all active skill-bearing plugins enabled");
 * - `profile.skills === [...]`: explicit skill allowlist;
 * - Excludes orchestration / parent-session-mutating plugins (`swarm`, `workflow`, `acp`, `plan`, `worktree`),
 *   non-public (`ui`/`internal`) actions, and permanent security blacklist (`credentials.*`, `core:auth`,
 *   `asks.answer`, `asks.cancel`);
 * - When `conversationId` is provided, runs every extra candidate action through active
 *   `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` providers (`surface: 'run_action'`) so read-only Plan Mode
 *   or `/btw` sessions strip non-idempotent mutations before minting the `hxr~` token.
 */
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  isPluginSummaryActive,
  isSkillAvailable,
  type ConversationActionGuardCapability,
  type HelmxPluginContext,
  type Profile,
} from '@helmx/protocol'
import { SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID, WORKTREE_PLUGIN_ID } from './contracts.js'

export const MAX_EXTERNAL_MCP_ALLOW_ACTIONS = 128

/** Orchestration & parent-session-governance plugins excluded from automatic external MCP expansion. */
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

export function isBlacklistedExternalMcpAction(pluginId: string, actionId: string): boolean {
  const fullId = `${pluginId}.${actionId}`
  if (PERMANENTLY_EXCLUDED_ACTION_IDS.has(fullId)) return true
  if (pluginId === 'core:credentials' || pluginId === 'credentials' || pluginId === 'builtin:credentials' || pluginId === 'core:auth') {
    return true
  }
  if (actionId === 'asks.answer' || actionId === 'asks.cancel') return true
  if (actionId.startsWith('credentials.') || fullId.includes('.credentials.')) return true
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
  /** Target Profile whose `skills` field governs skill-backed plugin expansion (`undefined` = skip expansion). */
  profile?: Profile
  /** Parent/coordinator conversation ID for Plan Mode / read-only `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` filtering. */
  conversationId?: number
  /** Mandatory protocol actions always granted first (e.g. Swarm's 4 worker board actions). */
  baseActions?: readonly string[]
  /** Plugin IDs excluded from automatic skill-based expansion (defaults to `DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS`). */
  excludePluginIds?: readonly string[]
  /** Hard entry ceiling matching kernel `MAX_SCOPED_ALLOW_ACTIONS` (default 128). */
  maxActions?: number
}

export async function synthesizeExternalProfileAllowActions(
  ctx: Pick<HelmxPluginContext, 'host' | 'consume'>,
  options: SynthesizeExternalAllowActionsOptions,
): Promise<string[]> {
  const baseActions = options.baseActions ?? []
  const maxActions = options.maxActions ?? MAX_EXTERNAL_MCP_ALLOW_ACTIONS
  const allowed = new Set<string>(baseActions)
  const profile = options.profile

  // `skills: []` explicitly disables all skill-backed plugin actions; `skills: undefined` means all active skills.
  if (profile === undefined || (Array.isArray(profile.skills) && profile.skills.length === 0)) {
    return [...allowed].slice(0, maxActions)
  }

  const excludeSet = new Set<string>(options.excludePluginIds ?? DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS)
  const allSkills = await ctx.host.skills.list()
  const activePluginIds = new Set(ctx.host.listPlugins().filter(isPluginSummaryActive).map((p) => p.id))
  const skillPluginIds = new Set<string>()
  for (const skill of allSkills) {
    if (!skill.managedByPlugin || excludeSet.has(skill.managedByPlugin)) continue
    if (isSkillAvailable(skill, profile, activePluginIds)) {
      skillPluginIds.add(skill.managedByPlugin)
    }
  }

  const extras: string[] = []
  if (skillPluginIds.size > 0) {
    const guards =
      options.conversationId !== undefined && typeof ctx.consume === 'function'
        ? ctx.consume<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)
        : []

    for (const action of ctx.host.listActions()) {
      if (!skillPluginIds.has(action.pluginId)) continue
      if (action.visibility === 'ui' || action.visibility === 'internal') continue
      if (isBlacklistedExternalMcpAction(action.pluginId, action.id)) continue
      if (
        options.conversationId !== undefined &&
        guards.length > 0 &&
        !isActionAllowedByConversationGuards(
          guards,
          options.conversationId,
          action.pluginId,
          action.id,
          action.idempotent === true,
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
