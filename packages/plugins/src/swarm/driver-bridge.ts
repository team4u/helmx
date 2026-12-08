/**
 * Plugin-agnostic external member driver bridge for builtin:swarm.
 * Discovers drivers strictly via `ctx.consume(SWARM_MEMBER_DRIVER_CAPABILITY_ID)` with zero runtime-specific hardcoding.
 */
import {
  isPluginSummaryActive,
  isSkillAvailable,
  type HelmxPluginContext,
  type Profile,
} from '@helmx/protocol'
import {
  SWARM_MEMBER_DRIVER_CAPABILITY_ID,
  SWARM_PLUGIN_ID,
  type SwarmMemberDriverCapability,
  type SwarmMemberDriverLiveSnapshot,
  type SwarmMemberDriverSettledEvent,
} from '../contracts.js'
import {
  isExternalMember,
  swarmError,
  type GroupMemberState,
  type MemberRuntimeSummary,
} from './contracts.js'

/** Core Swarm worker blackboard actions always granted to external Swarm members. */
export const SWARM_EXTERNAL_WORKER_BASE_ACTIONS = [
  `${SWARM_PLUGIN_ID}.board_read`,
  `${SWARM_PLUGIN_ID}.board_post`,
  `${SWARM_PLUGIN_ID}.board_status`,
  `${SWARM_PLUGIN_ID}.inspect_worker`,
] as const

const MAX_EXTERNAL_ALLOW_ACTIONS = 128

const PERMANENTLY_EXCLUDED_ACTION_IDS = new Set<string>([
  'core:asks.answer',
  'core:asks.cancel',
])

function isBlacklistedExternalAction(pluginId: string, actionId: string): boolean {
  const fullId = `${pluginId}.${actionId}`
  if (PERMANENTLY_EXCLUDED_ACTION_IDS.has(fullId)) return true
  if (pluginId === 'core:credentials' || pluginId === 'core:auth') return true
  if (actionId === 'asks.answer' || actionId === 'asks.cancel') return true
  if (actionId.startsWith('credentials.') || fullId.includes('.credentials.')) return true
  return false
}

/**
 * Synthesize the exact scoped-token `allowActions` whitelist for an external Swarm member:
 * 4 Swarm worker board actions ∪ public actions of plugins referenced by target `Profile.skills` (`managedByPlugin`),
 * permanently excluding `ui`/`internal`/`credentials`/`asks.answer`/`asks.cancel` and non-worker `builtin:swarm.*` actions.
 */
export async function synthesizeExternalAllowActions(
  ctx: Pick<HelmxPluginContext, 'host'>,
  profile: Profile,
): Promise<string[]> {
  const allowed = new Set<string>(SWARM_EXTERNAL_WORKER_BASE_ACTIONS)
  // Least-privilege opt-in: only expand beyond the 4 core Swarm board actions when the Profile
  // explicitly declares a `skills` allowlist (default `skills: undefined` keeps the narrow 4-tool
  // flat MCP projection so external workers directly see `swarm_board_post` without leaking 90+ actions).
  if (!Array.isArray(profile.skills) || profile.skills.length === 0) {
    return [...SWARM_EXTERNAL_WORKER_BASE_ACTIONS]
  }
  const allSkills = await ctx.host.skills.list()
  const activePluginIds = new Set(ctx.host.listPlugins().filter(isPluginSummaryActive).map((p) => p.id))
  const skillPluginIds = new Set<string>()
  for (const skill of allSkills) {
    if (!skill.managedByPlugin || skill.managedByPlugin === SWARM_PLUGIN_ID) continue
    if (isSkillAvailable(skill, profile, activePluginIds)) {
      skillPluginIds.add(skill.managedByPlugin)
    }
  }

  const extras: string[] = []
  if (skillPluginIds.size > 0) {
    for (const action of ctx.host.listActions()) {
      if (!skillPluginIds.has(action.pluginId)) continue
      if (action.visibility === 'ui' || action.visibility === 'internal') continue
      if (isBlacklistedExternalAction(action.pluginId, action.id)) continue
      const fullId = `${action.pluginId}.${action.id}`
      if (!allowed.has(fullId)) {
        allowed.add(fullId)
        extras.push(fullId)
      }
    }
  }
  extras.sort()
  const combined = [...SWARM_EXTERNAL_WORKER_BASE_ACTIONS, ...extras]
  return combined.length > MAX_EXTERNAL_ALLOW_ACTIONS ? combined.slice(0, MAX_EXTERNAL_ALLOW_ACTIONS) : combined
}

/** Synthesize `allowActions` by `profileId` (used on cold-resume wakeups / nudges; falls back to base 4 Swarm actions if profile was deleted). */
export async function synthesizeExternalAllowActionsByProfileId(
  ctx: Pick<HelmxPluginContext, 'host'>,
  profileId: string,
): Promise<string[]> {
  const profile = await ctx.host.profiles.get(profileId)
  if (!profile) return [...SWARM_EXTERNAL_WORKER_BASE_ACTIONS]
  return synthesizeExternalAllowActions(ctx, profile)
}

export interface SwarmDriverBridge {
  /** Discover a registered external member driver supporting `agentType` (and subscribe its lifecycle events lazily). */
  findDriver(agentType: string): SwarmMemberDriverCapability | undefined
  /** Same as `findDriver`, throwing `400 unsupported_runtime` when no driver claims `agentType`. */
  requireDriver(agentType: string): SwarmMemberDriverCapability
  /** Read unified live runtime summary for an external member (undefined if driver or execution missing). */
  readExternalRuntime(
    member: Pick<GroupMemberState, 'driver' | 'agentType' | 'executionId'>,
  ): MemberRuntimeSummary | undefined
  /** Best-effort idempotent disposal of an external member execution (never throws if already disposed or driver disabled). */
  disposeExternalMember(
    member: Pick<GroupMemberState, 'name' | 'driver' | 'agentType' | 'executionId'>,
    onError?: (err: unknown) => void,
  ): Promise<void>
  /** Subscribe to all currently registered external member drivers. */
  syncSubscriptions(): void
  /** Unsubscribe from all external member drivers on plugin stop. */
  stop(): void
}

export interface SwarmDriverBridgeCallbacks {
  readonly onSettled: (event: SwarmMemberDriverSettledEvent) => void
  readonly onSnapshotChange: (snapshot: SwarmMemberDriverLiveSnapshot) => void
}

export function createSwarmDriverBridge(
  ctx: Pick<HelmxPluginContext, 'consume'>,
  callbacks: SwarmDriverBridgeCallbacks,
): SwarmDriverBridge {
  const subscriptions = new Map<SwarmMemberDriverCapability, Array<() => void>>()
  let stopped = false

  const ensureSubscribed = (driver: SwarmMemberDriverCapability): void => {
    if (stopped || subscriptions.has(driver)) return
    const unsubs: Array<() => void> = []
    if (typeof driver.onSettled === 'function') {
      unsubs.push(driver.onSettled((event) => {
        if (!stopped) callbacks.onSettled(event)
      }))
    }
    if (typeof driver.onSnapshotChange === 'function') {
      unsubs.push(driver.onSnapshotChange((snapshot) => {
        if (!stopped) callbacks.onSnapshotChange(snapshot)
      }))
    }
    subscriptions.set(driver, unsubs)
  }

  const listDrivers = (): SwarmMemberDriverCapability[] => {
    const out: SwarmMemberDriverCapability[] = []
    for (const entry of ctx.consume<SwarmMemberDriverCapability>(SWARM_MEMBER_DRIVER_CAPABILITY_ID)) {
      const impl = entry.impl
      if (impl && typeof impl.supportsAgentType === 'function') {
        ensureSubscribed(impl)
        out.push(impl)
      }
    }
    return out
  }

  const findDriver = (agentType: string): SwarmMemberDriverCapability | undefined => {
    for (const driver of listDrivers()) {
      if (driver.supportsAgentType(agentType)) return driver
    }
    return undefined
  }

  const requireDriver = (agentType: string): SwarmMemberDriverCapability => {
    const driver = findDriver(agentType)
    if (!driver) {
      throw swarmError(
        'unsupported_runtime',
        `未找到支持外部运行时 '${agentType}' 的 Swarm 成员驱动插件（请确认对应运行时插件已启用）`,
        400,
        { agentType },
      )
    }
    return driver
  }

  return {
    findDriver,
    requireDriver,
    readExternalRuntime(member) {
      if (!isExternalMember(member) || !member.agentType || !member.executionId) return undefined
      const driver = findDriver(member.agentType)
      if (!driver) return undefined
      const snap = driver.getLiveSnapshot(member.executionId)
      if (!snap) return undefined
      return {
        status: snap.status,
        stateChangeSeq: snap.stateChangeSeq,
        completionSeq: snap.completionSeq,
        ...(snap.model !== undefined ? { model: snap.model } : {}),
        ...(snap.thinkingLevel !== undefined ? { thinkingLevel: snap.thinkingLevel } : {}),
        ...(snap.doing !== undefined ? { doing: snap.doing } : {}),
        ...(snap.lastError !== undefined ? { lastError: snap.lastError } : {}),
        ...(snap.runDurationMs !== undefined ? { runDurationMs: snap.runDurationMs } : {}),
        ...(snap.runStartedAt !== undefined ? { runStartedAt: snap.runStartedAt } : {}),
        ...(snap.pendingAskSince !== undefined ? { pendingAskSince: snap.pendingAskSince } : {}),
      }
    },
    async disposeExternalMember(member, onError) {
      if (!isExternalMember(member) || !member.agentType || !member.executionId) return
      const driver = findDriver(member.agentType)
      if (!driver) return
      try {
        await driver.dispose(member.executionId)
      } catch (err) {
        onError?.(err)
      }
    },
    syncSubscriptions() {
      stopped = false
      listDrivers()
    },
    stop() {
      stopped = true
      for (const unsubs of subscriptions.values()) {
        for (const unsub of unsubs) {
          try { unsub() } catch {}
        }
      }
      subscriptions.clear()
    },
  }
}
