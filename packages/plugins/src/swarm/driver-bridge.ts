/**
 * Plugin-agnostic external member driver bridge for builtin:swarm.
 * Discovers drivers strictly via `ctx.consume(SWARM_MEMBER_DRIVER_CAPABILITY_ID)` with zero runtime-specific hardcoding.
 */
import {
  HelmxError,
  MODEL_TIER_PREFIX,
  parseModelTierRef,
  type HelmxPluginContext,
  type ModelCatalog,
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

export interface ParsedNamespacedAgentModelRef {
  readonly provider: string
  readonly agentId: string
  readonly modelId: string
}

/**
 * Parse a concrete `<provider>/<agentId>/<modelId>` model ref (e.g. `acp/codex/gpt-5` or
 * `acp/codex/default`). Returns `undefined` for `tier/*` refs or standard 2-segment `provider/model` refs.
 */
export function parseNamespacedAgentModelRef(modelRef: string): ParsedNamespacedAgentModelRef | undefined {
  const trimmed = modelRef.trim()
  if (trimmed === '' || /\s/.test(trimmed)) return undefined
  const firstSlash = trimmed.indexOf('/')
  if (firstSlash <= 0 || firstSlash >= trimmed.length - 1) return undefined
  const provider = trimmed.slice(0, firstSlash)
  if (provider === MODEL_TIER_PREFIX) return undefined
  const secondSlash = trimmed.indexOf('/', firstSlash + 1)
  if (secondSlash <= firstSlash + 1 || secondSlash >= trimmed.length - 1) return undefined
  const agentId = trimmed.slice(firstSlash + 1, secondSlash)
  const modelId = trimmed.slice(secondSlash + 1)
  if (agentId === '' || modelId === '') return undefined
  return { provider, agentId, modelId }
}

export interface ResolvedExternalModelDriverMatch {
  /** Driver lookup key synthesized from `<provider>/<agentId>/<modelId>` (e.g. `acp:<agentId>`). */
  readonly agentType: string
  /** Concrete catalog model ref after `tier/*` dereferencing (e.g. `acp/<agentId>/<modelId>`). */
  readonly canonicalModel: string
  /** Upstream model ID stripped for the driver (`undefined` when `<modelId> === 'default'`). */
  readonly driverModel?: string
  /** Preset thinking level inherited from a `tier/*` binding when caller omitted explicit `effort`. */
  readonly tierThinkingLevel?: string
  /** Matched external member driver capability. */
  readonly driver: SwarmMemberDriverCapability
}

export interface EffectiveSwarmModelCandidates {
  readonly explicitModel?: string
  readonly profileModel?: string
  readonly forkSourceModel?: string
}

async function tryListModels(ctx: Pick<HelmxPluginContext, 'host'>): Promise<ModelCatalog | undefined> {
  if (typeof ctx.host.listModels !== 'function') return undefined
  try {
    return await ctx.host.listModels()
  } catch (err) {
    if (err instanceof HelmxError && err.status === 501 && (err.code === 'unsupported' || err.code === 'not_supported')) return undefined
    throw err
  }
}

/**
 * Dereference an optional `tier/<id>` reference against `ModelCatalog`.
 * Returns `{ canonicalModel, tierThinkingLevel? }` (passing concrete refs through unchanged).
 */
export async function resolveTierModelRef(
  ctx: Pick<HelmxPluginContext, 'host'>,
  rawModel: string,
  preloadedCatalog?: ModelCatalog,
): Promise<{ canonicalModel: string; tierThinkingLevel?: string; catalog?: ModelCatalog }> {
  const trimmed = rawModel.trim()
  const tierId = parseModelTierRef(trimmed)
  if (tierId === undefined) {
    return { canonicalModel: trimmed, ...(preloadedCatalog !== undefined ? { catalog: preloadedCatalog } : {}) }
  }
  const catalog = preloadedCatalog ?? (await tryListModels(ctx))
  const tier = catalog?.modelTiers?.find((entry) => entry.id === tierId)
  if (tier === undefined) {
    return { canonicalModel: trimmed, ...(catalog !== undefined ? { catalog } : {}) }
  }
  return {
    canonicalModel: tier.model.trim(),
    ...(tier.thinkingLevel !== undefined && tier.thinkingLevel.trim() !== ''
      ? { tierThinkingLevel: tier.thinkingLevel.trim() }
      : {}),
    ...(catalog !== undefined ? { catalog } : {}),
  }
}

/**
 * Resolve the effective worker model along the Helmx inheritance chain
 * (`explicitModel` -> `profileModel` -> `forkSourceModel` -> `catalog.defaultModel`),
 * dereference `tier/*`, and match any registered external `SwarmMemberDriverCapability`.
 */
export async function resolveExternalDriverForModel(
  ctx: Pick<HelmxPluginContext, 'host'>,
  drivers: SwarmDriverBridge,
  candidates: EffectiveSwarmModelCandidates,
): Promise<ResolvedExternalModelDriverMatch | undefined> {
  if (!drivers.hasDrivers()) return undefined

  let rawModel =
    candidates.explicitModel?.trim() ||
    candidates.profileModel?.trim() ||
    candidates.forkSourceModel?.trim() ||
    undefined

  let catalog: ModelCatalog | undefined
  if (rawModel === undefined) {
    catalog = await tryListModels(ctx)
    rawModel = catalog?.defaultModel?.trim() || undefined
  }
  if (rawModel === undefined) return undefined

  const resolved = await resolveTierModelRef(ctx, rawModel, catalog)
  return drivers.findDriverForModel(resolved.canonicalModel, resolved.tierThinkingLevel)
}

export interface SwarmDriverBridge {
  /** Whether at least one external member driver capability is currently registered. */
  hasDrivers(): boolean
  /** Discover a registered external member driver supporting `agentType` (and subscribe its lifecycle events lazily). */
  findDriver(agentType: string): SwarmMemberDriverCapability | undefined
  /** Match a registered external member driver from a concrete `<provider>/<agentId>/<modelId>` model ref. */
  findDriverForModel(
    canonicalModel: string,
    tierThinkingLevel?: string,
  ): ResolvedExternalModelDriverMatch | undefined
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

  const hasDrivers = (): boolean => listDrivers().length > 0

  const findDriver = (agentType: string): SwarmMemberDriverCapability | undefined => {
    for (const driver of listDrivers()) {
      if (driver.supportsAgentType(agentType)) return driver
    }
    return undefined
  }

  const findDriverForModel = (
    canonicalModel: string,
    tierThinkingLevel?: string,
  ): ResolvedExternalModelDriverMatch | undefined => {
    const parsed = parseNamespacedAgentModelRef(canonicalModel)
    if (parsed === undefined) return undefined
    const syntheticAgentType = `${parsed.provider}:${parsed.agentId}`
    const driver = findDriver(syntheticAgentType)
    if (driver === undefined) return undefined
    return {
      agentType: syntheticAgentType,
      canonicalModel: canonicalModel.trim(),
      ...(parsed.modelId !== 'default' ? { driverModel: parsed.modelId } : {}),
      ...(tierThinkingLevel !== undefined ? { tierThinkingLevel } : {}),
      driver,
    }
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
    hasDrivers,
    findDriver,
    findDriverForModel,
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
