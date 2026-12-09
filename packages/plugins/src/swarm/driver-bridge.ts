/**
 * Plugin-agnostic external member driver bridge for builtin:swarm.
 * Discovers drivers strictly via `ctx.consume(SWARM_MEMBER_DRIVER_CAPABILITY_ID)` with zero runtime-specific hardcoding.
 */
import {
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
  DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS,
  MAX_EXTERNAL_MCP_ALLOW_ACTIONS,
  synthesizeExternalProfileAllowActions,
} from '../external-mcp-allowlist.js'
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

/**
 * Synthesize the exact scoped-token `allowActions` whitelist for an external Swarm member:
 * 4 Swarm worker board actions ∪ public actions of plugins referenced by target `Profile.skills`
 * (`undefined` = all active skill-bearing plugins, `[]` = none, `[...]` = explicit allowlist),
 * excluding orchestration/governance plugins, permanent blacklist, and Plan Mode read-only violations.
 */
export async function synthesizeExternalAllowActions(
  ctx: Pick<HelmxPluginContext, 'host' | 'consume'>,
  profile: Profile,
  conversationId?: number,
): Promise<string[]> {
  return synthesizeExternalProfileAllowActions(ctx, {
    profile,
    ...(conversationId !== undefined ? { conversationId } : {}),
    baseActions: SWARM_EXTERNAL_WORKER_BASE_ACTIONS,
    excludePluginIds: DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS,
    maxActions: MAX_EXTERNAL_MCP_ALLOW_ACTIONS,
  })
}

/** Synthesize `allowActions` by `profileId` (used on cold-resume wakeups / nudges; falls back to base 4 Swarm actions if profile was deleted). */
export async function synthesizeExternalAllowActionsByProfileId(
  ctx: Pick<HelmxPluginContext, 'host' | 'consume'>,
  profileId: string,
  conversationId?: number,
): Promise<string[]> {
  const profile = await ctx.host.profiles.get(profileId)
  if (!profile) return [...SWARM_EXTERNAL_WORKER_BASE_ACTIONS]
  return synthesizeExternalAllowActions(ctx, profile, conversationId)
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
