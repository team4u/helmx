/**
 * triggers/delivery.ts: shared delivery, overlap inspection, and isolated-run retention for cron and webhook.
 *
 * Text passes through raw (kernel `dispatchTrigger` applies the unified defang anti-escape wrapping once).
 */
import { HelmxError, type ConversationSummary, type ExternalTriggerEnvelope } from '@helmx/protocol'
import { errorMessageOf, isConversationNotFoundError } from '../shared-helpers.js'
import {
  DEFAULT_TRIGGER_KEEP_LAST,
  DEFAULT_TRIGGER_PROFILE_ID,
  TRIGGER_DEDICATED_TAG,
  TRIGGER_ISOLATED_TAG,
  TRIGGER_TAG,
  assertTriggerProfileId,
  triggerSourceTag,
  type ConversationLookup,
  type ProfileLookup,
  type TriggerKind,
  type TriggerSessionMode,
} from './contracts.js'

export type TriggerDeliveryTarget =
  | { kind: 'conversation'; conversationId: number }
  | {
      kind: 'isolated'
      triggerKind: TriggerKind
      triggerId: string
      label?: string
      timezone?: string
      profileId?: string
      keepLast?: number
    }
  | {
      kind: 'dedicated'
      triggerKind: TriggerKind
      triggerId: string
      label?: string
      profileId?: string
      dedicatedConversationId?: number
      onDedicatedConversationId?: (conversationId: number) => Promise<void> | void
    }

export interface TriggerDispatchResult {
  conversationId: number
}

export type DispatchTriggerHelper = (
  event: ExternalTriggerEnvelope,
  target: TriggerDeliveryTarget,
) => Promise<TriggerDispatchResult>

export interface TriggerDeliverySource {
  triggerKind: TriggerKind
  id: string
  description?: string
  timezone?: string
  targetConversationId?: number
  mode?: TriggerSessionMode
  profileId?: string
  keepLast?: number
  dedicatedConversationId?: number
  onDedicatedConversationId: (conversationId: number) => Promise<void>
}

const PRUNE_BENIGN_ERROR_CODES = new Set([
  'not_found',
  'ownership_conflict',
  'conversation_active',
  'conversation_managed_by_plugin',
  'runtime_closing',
  'plugin_disabled',
  'not_supported',
])

export function formatRunTimestamp(epochMs: number, timezone = 'UTC'): string {
  const date = new Date(epochMs)
  if (Number.isNaN(date.getTime())) return ''
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date)
    const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? ''
    const month = get('month')
    const day = get('day')
    const hour = get('hour') === '24' ? '00' : get('hour')
    const minute = get('minute')
    if (month && day && hour && minute) return `${month}-${day} ${hour}:${minute}`
  } catch {
    // Fall back to ISO UTC slice when timezone formatting is unavailable.
  }
  return date.toISOString().slice(5, 16).replace('T', ' ')
}

export function formatTriggerConversationTitle(input: {
  triggerKind: TriggerKind
  triggerId: string
  label?: string
  isolatedAt?: number
  timezone?: string
}): string {
  const rawName = input.label?.trim() || input.triggerId
  const name = rawName.length > 48 ? `${rawName.slice(0, 47)}…` : rawName
  const prefix = `[${input.triggerKind}] ${name}`
  if (input.isolatedAt === undefined) return prefix
  const stamp = formatRunTimestamp(input.isolatedAt, input.timezone)
  return stamp ? `${prefix} · ${stamp}` : prefix
}

export function findActiveTriggerRun(
  host: Pick<ConversationLookup, 'listConversations'>,
  triggerKind: TriggerKind,
  triggerId: string,
): ConversationSummary | undefined {
  return host
    .listConversations({ tag: triggerSourceTag(triggerKind, triggerId), topLevelOnly: true })
    .filter(
      (c) =>
        c.parentConversationId === undefined &&
        (c.status === 'working' || c.status === 'blocked' || c.pendingAskCount > 0),
    )
    .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)[0]
}

export async function pruneIsolatedRuns(
  host: Pick<ConversationLookup, 'listConversations' | 'deleteConversationGuarded'>,
  triggerKind: TriggerKind,
  triggerId: string,
  keepLast: number,
  options?: { excludeConversationId?: number; reserveSlotForActive?: boolean },
): Promise<number> {
  if (!host.deleteConversationGuarded) return 0
  const sourceTag = triggerSourceTag(triggerKind, triggerId)
  const cap = Math.max(0, options?.reserveSlotForActive ? keepLast - 1 : keepLast)
  const toDelete = host
    .listConversations({ tag: sourceTag, ownedBy: 'helmx', topLevelOnly: true })
    .filter(
      (c) =>
        c.parentConversationId === undefined &&
        (c.ownedBy ?? 'human') === 'helmx' &&
        c.tags.includes(TRIGGER_ISOLATED_TAG) &&
        !c.tags.includes(TRIGGER_DEDICATED_TAG) &&
        c.id !== options?.excludeConversationId &&
        c.status !== 'working' &&
        c.status !== 'blocked' &&
        c.status !== 'error' &&
        c.pendingAskCount === 0,
    )
    .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
    .slice(cap)

  let deleted = 0
  for (const conv of toDelete) {
    try {
      await host.deleteConversationGuarded(conv.id, { expectedOwnership: 'helmx' })
      deleted += 1
    } catch (err) {
      if (err instanceof HelmxError && PRUNE_BENIGN_ERROR_CODES.has(err.code)) continue
      console.error(`[triggers] failed to prune old ${sourceTag} run #${conv.id}: ${errorMessageOf(err)}`)
    }
  }
  return deleted
}

export async function assertTriggerProfileExists(
  profiles: ProfileLookup | undefined,
  profileId: string | undefined,
  reason: string,
): Promise<void> {
  if (profileId === undefined || profiles === undefined) return
  if ((await profiles.get(profileId)) === undefined) {
    throw new HelmxError('validation_error', `profileId does not exist: ${profileId} (${reason})`, 400, { profileId })
  }
}

export function buildTriggerDeliveryTarget(source: TriggerDeliverySource): TriggerDeliveryTarget {
  if (source.targetConversationId !== undefined) {
    return { kind: 'conversation', conversationId: source.targetConversationId }
  }
  if (source.mode === 'dedicated') {
    return {
      kind: 'dedicated',
      triggerKind: source.triggerKind,
      triggerId: source.id,
      label: source.description,
      profileId: source.profileId,
      dedicatedConversationId: source.dedicatedConversationId,
      onDedicatedConversationId: source.onDedicatedConversationId,
    }
  }
  return {
    kind: 'isolated',
    triggerKind: source.triggerKind,
    triggerId: source.id,
    label: source.description,
    ...(source.timezone !== undefined ? { timezone: source.timezone } : {}),
    profileId: source.profileId,
    keepLast: source.keepLast ?? DEFAULT_TRIGGER_KEEP_LAST,
  }
}

export function createDeliveryDispatch(options: {
  host: { dispatchTrigger(event: ExternalTriggerEnvelope): Promise<void> } & ConversationLookup
  profiles: ProfileLookup
  isClosing(): boolean
}): DispatchTriggerHelper {
  const { host, profiles, isClosing } = options
  const dedicatedInflight = new Map<string, Promise<number>>()

  const assertNotClosing = (source: string): void => {
    if (isClosing()) {
      throw new HelmxError('runtime_closing', 'the runtime is closing; new trigger deliveries are rejected', 409, { source })
    }
  }

  const dispatchTo = async (event: ExternalTriggerEnvelope, conversationId: number): Promise<void> => {
    assertNotClosing(event.source)
    await host.dispatchTrigger({ ...event, targetConversationId: conversationId, whenBusy: event.whenBusy ?? 'followUp' })
  }

  return async (event, target) => {
    assertNotClosing(event.source)

    if (target.kind === 'conversation') {
      assertConversationExists(host, target.conversationId)
      await dispatchTo(event, target.conversationId)
      return { conversationId: target.conversationId }
    }

    const effectiveProfileId = assertTriggerProfileId(target.profileId ?? DEFAULT_TRIGGER_PROFILE_ID)
    await assertTriggerProfileExists(profiles, effectiveProfileId, 'refusing to deliver to the wrong role')
    assertNotClosing(event.source)

    if (target.kind === 'isolated') {
      const sourceTag = triggerSourceTag(target.triggerKind, target.triggerId)
      const created = await host.createConversation({
        title: formatTriggerConversationTitle({
          triggerKind: target.triggerKind,
          triggerId: target.triggerId,
          label: target.label,
          isolatedAt: event.createdAt,
          timezone: target.timezone,
        }),
        profileId: effectiveProfileId,
        tags: [TRIGGER_TAG, sourceTag, TRIGGER_ISOLATED_TAG],
        ownedBy: 'helmx',
      })
      try {
        await dispatchTo(event, created.id)
      } catch (err) {
        await host.deleteConversationGuarded?.(created.id, { expectedOwnership: 'helmx' }).catch(() => {})
        throw err
      }
      await pruneIsolatedRuns(host, target.triggerKind, target.triggerId, target.keepLast ?? DEFAULT_TRIGGER_KEEP_LAST, {
        excludeConversationId: created.id,
        reserveSlotForActive: true,
      })
      return { conversationId: created.id }
    }

    const conversationId = await resolveDedicatedConversation(host, target, effectiveProfileId, dedicatedInflight)
    await dispatchTo(event, conversationId)
    return { conversationId }
  }
}

function assertConversationExists(host: ConversationLookup, id: number): void {
  if (!Number.isInteger(id) || id <= 0) {
    throw new HelmxError('validation_error', `targetConversationId is not a positive integer (${String(id)})`, 400, {})
  }
  try {
    host.getConversation(id)
  } catch (err) {
    if (isConversationNotFoundError(err)) {
      throw new HelmxError(
        'not_found',
        `the trigger target conversation #${id} does not exist (possibly deleted; please update the trigger target)`,
        404,
        { targetConversationId: id },
      )
    }
    throw err
  }
}

const isDedicatedMatch = (c: ConversationSummary, sourceTag: string, profileId: string): boolean =>
  c.parentConversationId === undefined &&
  (c.ownedBy ?? 'human') === 'helmx' &&
  c.profileId === profileId &&
  c.tags.includes(sourceTag) &&
  c.tags.includes(TRIGGER_DEDICATED_TAG) &&
  !c.tags.includes(TRIGGER_ISOLATED_TAG)

async function resolveDedicatedConversation(
  host: ConversationLookup,
  target: Extract<TriggerDeliveryTarget, { kind: 'dedicated' }>,
  profileId: string,
  inflightMap: Map<string, Promise<number>>,
): Promise<number> {
  const sourceTag = triggerSourceTag(target.triggerKind, target.triggerId)
  if (target.dedicatedConversationId !== undefined) {
    try {
      const existing = host.getConversation(target.dedicatedConversationId)
      if (isDedicatedMatch(existing, sourceTag, profileId)) return existing.id
    } catch (err) {
      if (!isConversationNotFoundError(err)) throw err
    }
  }

  const discovered = host
    .listConversations({ tag: sourceTag, ownedBy: 'helmx', topLevelOnly: true })
    .filter((c) => isDedicatedMatch(c, sourceTag, profileId))
    .sort((a, b) => a.id - b.id)[0]
  if (discovered) {
    if (target.dedicatedConversationId !== discovered.id) await target.onDedicatedConversationId?.(discovered.id)
    return discovered.id
  }

  const inflight = inflightMap.get(sourceTag)
  if (inflight) return inflight

  const creation = (async () => {
    const created = await host.createConversation({
      title: formatTriggerConversationTitle({ triggerKind: target.triggerKind, triggerId: target.triggerId, label: target.label }),
      profileId,
      tags: [TRIGGER_TAG, sourceTag, TRIGGER_DEDICATED_TAG],
      ownedBy: 'helmx',
    })
    await target.onDedicatedConversationId?.(created.id)
    return created.id
  })()
  inflightMap.set(sourceTag, creation)
  try {
    return await creation
  } finally {
    if (inflightMap.get(sourceTag) === creation) inflightMap.delete(sourceTag)
  }
}
