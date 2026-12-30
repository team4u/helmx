/**
 * triggers/delivery.ts: shared delivery, overlap inspection, and isolated-run retention for cron and webhook.
 * Text passes through raw (kernel `dispatchTrigger` applies unified defang anti-escape wrapping once).
 */
import { HelmxError, pickDefinedFields, type ConversationSummary, type ExternalTriggerEnvelope, type HelmxHostTriggerApi } from '@helmx/protocol'
import type { RecheckDelivery } from './access.js'
import { errorMessageOf, getConversationOrUndefined, isConversationNotFoundError } from '../shared-helpers.js'
import {
  DEFAULT_TRIGGER_KEEP_LAST, DEFAULT_TRIGGER_PROFILE_ID, TRIGGER_DEDICATED_TAG, TRIGGER_ISOLATED_TAG, TRIGGER_TAG,
  assertTriggerProfileId, triggerSourceTag,
  type ConversationLookup, type ProfileLookup, type TriggerKind, type TriggerTargetState,
} from './contracts.js'

export type TriggerDeliveryTarget =
  | { kind: 'conversation'; conversationId: number; replyToConversationId?: number }
  | { kind: 'isolated'; triggerKind: TriggerKind; triggerId: string; label?: string; timezone?: string; profileId?: string; keepLast?: number }
  | {
      kind: 'dedicated'; triggerKind: TriggerKind; triggerId: string; label?: string; profileId?: string
      dedicatedConversationId?: number; onDedicatedConversationId?: (conversationId: number) => Promise<void> | void
    }

export interface TriggerDispatchResult { conversationId: number }
export type TriggerPayload = Omit<ExternalTriggerEnvelope, 'targetConversationId' | 'replyToConversationId'>
export type DispatchTriggerHelper = (event: TriggerPayload, target: TriggerDeliveryTarget, recheck: RecheckDelivery) => Promise<TriggerDispatchResult>

export interface TriggerDeliverySource extends TriggerTargetState {
  triggerKind: TriggerKind; id: string; description?: string; timezone?: string
  onDedicatedConversationId: (conversationId: number) => Promise<void>
}

const PRUNE_BENIGN_ERROR_CODES = new Set([
  'not_found', 'ownership_conflict', 'conversation_active', 'conversation_managed_by_plugin',
  'runtime_closing', 'plugin_disabled', 'not_supported',
])

export function formatRunTimestamp(epochMs: number, timezone = 'UTC'): string {
  const date = new Date(epochMs)
  if (Number.isNaN(date.getTime())) return ''
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(date)
    const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? ''
    const month = get('month')
    const day = get('day')
    const hour = get('hour') === '24' ? '00' : get('hour')
    const minute = get('minute')
    if (month && day && hour && minute) return `${month}-${day} ${hour}:${minute}`
  } catch { /* fall back to ISO UTC slice when timezone formatting is unavailable */ }
  return date.toISOString().slice(5, 16).replace('T', ' ')
}

export function formatTriggerConversationTitle(input: {
  triggerKind: TriggerKind; triggerId: string; label?: string; isolatedAt?: number; timezone?: string
}): string {
  const rawName = input.label?.trim() || input.triggerId
  const name = rawName.length > 48 ? `${rawName.slice(0, 47)}…` : rawName
  const prefix = `[${input.triggerKind}] ${name}`
  if (input.isolatedAt === undefined) return prefix
  const stamp = formatRunTimestamp(input.isolatedAt, input.timezone)
  return stamp ? `${prefix} · ${stamp}` : prefix
}

export function findActiveTriggerRun(host: ConversationLookup, triggerKind: TriggerKind, triggerId: string) {
  let active: ConversationSummary | undefined
  host.visitConversations({ tag: triggerSourceTag(triggerKind, triggerId), level: 'top', sort: 'createdAt', requireComplete: true, visit({ id }) {
    const c = host.getConversation(id)
    if (c.parentConversationId !== undefined || (c.status !== 'working' && c.status !== 'blocked' && !c.pendingAskCount)) return
    active = c
    return false
  } })
  return active
}

export async function pruneIsolatedRuns(
  host: ConversationLookup,
  triggerKind: TriggerKind,
  triggerId: string,
  keepLast: number,
  options?: { excludeConversationId?: number; reserveSlotForActive?: boolean },
): Promise<number> {
  if (!host.deleteConversationGuarded) return 0
  const sourceTag = triggerSourceTag(triggerKind, triggerId)
  let keep = Math.max(0, options?.reserveSlotForActive ? keepLast - 1 : keepLast)
  const toDelete: number[] = []
  host.visitConversations({ tag: sourceTag, ownedBy: 'helmx', level: 'top', sort: 'createdAt', requireComplete: true, visit({ id, tags }) {
    if (id === options?.excludeConversationId || !tags.includes(TRIGGER_ISOLATED_TAG) || tags.includes(TRIGGER_DEDICATED_TAG)) return
    const { status, pendingAskCount, parentConversationId, ownedBy } = host.getConversation(id)
    if (parentConversationId !== undefined || ownedBy !== 'helmx' || status === 'working' || status === 'blocked' || status === 'error' || pendingAskCount !== 0) return
    if (keep > 0) keep--
    else toDelete.push(id)
  } })

  let deleted = 0
  for (const id of toDelete) {
    try {
      await host.deleteConversationGuarded(id, { expectedOwnership: 'helmx' })
      deleted += 1
    } catch (err) {
      if (err instanceof HelmxError && PRUNE_BENIGN_ERROR_CODES.has(err.code)) continue
      console.error(`[triggers] failed to prune old ${sourceTag} run #${id}: ${errorMessageOf(err)}`)
    }
  }
  return deleted
}

export async function assertTriggerProfileExists(
  profiles: ProfileLookup | undefined,
  profileId: string | undefined,
  reason: string,
): Promise<void> {
  if (profileId !== undefined && profiles !== undefined && (await profiles.get(profileId)) === undefined) {
    throw new HelmxError('validation_error', `profileId does not exist: ${profileId} (${reason})`, 400, { profileId })
  }
}

export function buildTriggerDeliveryTarget(source: TriggerDeliverySource): TriggerDeliveryTarget {
  if (source.workflowPresetId !== undefined) throw new HelmxError('validation_error', 'Workflow targets cannot receive conversation events', 400)
  if (source.targetConversationId !== undefined) return { kind: 'conversation', conversationId: source.targetConversationId, ...pickDefinedFields(source, 'replyToConversationId') }
  if (source.mode === 'dedicated') {
    return {
      kind: 'dedicated', triggerKind: source.triggerKind, triggerId: source.id, label: source.description,
      profileId: source.profileId, dedicatedConversationId: source.dedicatedConversationId,
      onDedicatedConversationId: source.onDedicatedConversationId,
    }
  }
  return {
    kind: 'isolated', triggerKind: source.triggerKind, triggerId: source.id, label: source.description,
    ...(source.timezone !== undefined ? { timezone: source.timezone } : {}),
    profileId: source.profileId, keepLast: source.keepLast ?? DEFAULT_TRIGGER_KEEP_LAST,
  }
}

function assertConversationExists(host: ConversationLookup, id: number): void {
  if (!Number.isSafeInteger(id) || id <= 0) {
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

const isDedicatedMatch = (c: Pick<ConversationSummary, 'parentConversationId' | 'ownedBy' | 'profileId' | 'tags'>, sourceTag: string, profileId: string): boolean =>
  c.parentConversationId === undefined && (c.ownedBy ?? 'human') === 'helmx' && c.profileId === profileId &&
  c.tags.includes(sourceTag) && c.tags.includes(TRIGGER_DEDICATED_TAG) && !c.tags.includes(TRIGGER_ISOLATED_TAG)

/** Coalesce same-key work only for the lifetime of the original promise. */
export function runOnce<T>(tasks: Map<string, Promise<T>>, key: string, start: () => Promise<T>): Promise<T> {
  const pending = tasks.get(key)
  if (pending) return pending
  const task = start().finally(() => {
    if (tasks.get(key) === task) tasks.delete(key)
  })
  tasks.set(key, task)
  return task
}

async function resolveDedicatedConversation(
  host: ConversationLookup,
  target: Extract<TriggerDeliveryTarget, { kind: 'dedicated' }>,
  profileId: string,
  inflightMap: Map<string, Promise<number>>,
  recheck: RecheckDelivery,
): Promise<number> {
  const sourceTag = triggerSourceTag(target.triggerKind, target.triggerId)
  if (target.dedicatedConversationId !== undefined) {
    const existing = getConversationOrUndefined(host, target.dedicatedConversationId)
    if (existing && isDedicatedMatch(existing, sourceTag, profileId)) return existing.id
  }

  let discovered: number | undefined
  host.visitConversations({ tag: sourceTag, ownedBy: 'helmx', level: 'top', profileId, requireComplete: true, visit(c) {
    if (isDedicatedMatch(c, sourceTag, profileId)) discovered = c.id
  } })
  if (discovered !== undefined) {
    recheck(discovered)
    if (target.dedicatedConversationId !== discovered) await target.onDedicatedConversationId?.(discovered)
    return discovered
  }

  return runOnce(inflightMap, sourceTag, async () => {
    const created = await host.createConversation({
      title: formatTriggerConversationTitle({ triggerKind: target.triggerKind, triggerId: target.triggerId, label: target.label }),
      profileId, tags: [TRIGGER_TAG, sourceTag, TRIGGER_DEDICATED_TAG], ownedBy: 'helmx',
    })
    recheck(created.id)
    await target.onDedicatedConversationId?.(created.id)
    return created.id
  })
}

export function createDeliveryDispatch(options: {
  host: HelmxHostTriggerApi & ConversationLookup
  profiles: ProfileLookup
  isClosing(): boolean
}): DispatchTriggerHelper {
  const { host, profiles, isClosing } = options
  const dedicatedInflight = new Map<string, Promise<number>>()

  const assertNotClosing = (source: string): void => {
    if (isClosing()) throw new HelmxError('runtime_closing', 'the runtime is closing; new trigger deliveries are rejected', 409, { source })
  }
  const dispatchTo = async (event: TriggerPayload, conversationId: number, replyToConversationId?: number): Promise<void> => {
    assertNotClosing(event.source)
    await host.dispatchTrigger({ ...event, targetConversationId: conversationId, ...(replyToConversationId && { replyToConversationId }) })
  }

  return async (event, target, recheck) => {
    assertNotClosing(event.source)
    if (target.kind === 'conversation') {
      assertConversationExists(host, target.conversationId)
      recheck(target.conversationId)
      await dispatchTo(event, target.conversationId, target.replyToConversationId)
      return { conversationId: target.conversationId }
    }

    const automation: TriggerPayload = { ...event, whenBusy: event.whenBusy ?? 'followUp' }
    const effectiveProfileId = assertTriggerProfileId(target.profileId ?? DEFAULT_TRIGGER_PROFILE_ID)
    await assertTriggerProfileExists(profiles, effectiveProfileId, 'refusing to deliver to the wrong role')
    assertNotClosing(event.source)

    recheck()
    if (target.kind === 'isolated') {
      const sourceTag = triggerSourceTag(target.triggerKind, target.triggerId)
      const created = await host.createConversation({
        title: formatTriggerConversationTitle({
          triggerKind: target.triggerKind, triggerId: target.triggerId, label: target.label,
          isolatedAt: event.createdAt, timezone: target.timezone,
        }),
        profileId: effectiveProfileId, tags: [TRIGGER_TAG, sourceTag, TRIGGER_ISOLATED_TAG], ownedBy: 'helmx',
      })
      try {
        recheck(created.id)
        await dispatchTo(automation, created.id)
      } catch (err) {
        await host.deleteConversationGuarded?.(created.id, { expectedOwnership: 'helmx' }).catch(() => {})
        throw err
      }
      // Delivery is committed. A restricted retention scan must not invite a duplicate webhook retry.
      try {
        recheck(created.id)
        await pruneIsolatedRuns(host, target.triggerKind, target.triggerId, target.keepLast ?? DEFAULT_TRIGGER_KEEP_LAST, {
          excludeConversationId: created.id, reserveSlotForActive: true,
        })
      } catch (error) {
        console.error(`[triggers] post-delivery retention failed: ${errorMessageOf(error)}`)
      }
      return { conversationId: created.id }
    }

    const conversationId = await resolveDedicatedConversation(host, target, effectiveProfileId, dedicatedInflight, recheck)
    recheck(conversationId)
    await dispatchTo(automation, conversationId)
    return { conversationId }
  }
}
