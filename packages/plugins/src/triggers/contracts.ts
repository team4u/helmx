/**
 * builtin:triggers shared contracts: dependency ports, public doc shapes, session modes, and boundary validation.
 *
 * Design:
 * - cron and webhook share one delivery helper (`delivery.ts`): automated runs (`mode: 'isolated' | 'dedicated'`)
 *   create `ownedBy: 'helmx'` conversations tagged `[TRIGGER_TAG, triggerSourceTag(kind, id), TRIGGER_ISOLATED_TAG | TRIGGER_DEDICATED_TAG]` so they stay
 *   completely separated from human conversations while retaining full Conversation timeline/AskDoc/artifact power;
 * - explicit `targetConversationId` delivers with `whenBusy: 'followUp'` to an existing conversation (mutually
 *   exclusive with automated mode fields `mode`/`profileId`/`keepLast`/`dedicatedConversationId`);
 * - The public doc stores metadata only (never the secret); the HMAC secret lands in credentials.json
 *   pluginSecrets['builtin:triggers']['webhook:<id>'] (0600, bound to this plugin's ID via ctx.host.secrets)
 *   and is globally redacted via secrets.addRedaction.
 */
import { HelmxError, isJsonObject } from '@helmx/protocol'
import type {
  ConversationInit,
  ConversationListFilter,
  ConversationSummary,
  HelmxHostApi,
} from '@helmx/protocol'

export const TRIGGERS_PLUGIN_ID = 'builtin:triggers'
export const TRIGGERS_SKILL_ID = 'triggers'

/** Umbrella tag placed on every automated conversation created by builtin:triggers. */
export const TRIGGER_TAG = 'trigger'

/** Mode-distinguishing tags separating isolated runs from persistent dedicated sessions. */
export const TRIGGER_ISOLATED_TAG = 'trigger:isolated'
export const TRIGGER_DEDICATED_TAG = 'trigger:dedicated'

/** Default target Profile when automated triggers omit `profileId`. */
export const DEFAULT_TRIGGER_PROFILE_ID = 'assistant'

/** Default and upper bound for retained settled runs in `isolated` mode. */
export const DEFAULT_TRIGGER_KEEP_LAST = 10
export const MAX_TRIGGER_KEEP_LAST = 100

/** Automated session lifecycle mode when `targetConversationId` is omitted. */
export type TriggerSessionMode = 'isolated' | 'dedicated'

export type TriggerKind = 'cron' | 'webhook'

const TRIGGER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const isValidProfileId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64 && !/\s|[/\\]/.test(v)
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0
const isFiniteTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

export const triggerSourceTag = (kind: TriggerKind, id: string): string => `${kind}:${id}`

export function parseTriggerSourceTag(tags: readonly string[]): { kind: TriggerKind; id: string } | undefined {
  for (const tag of tags) {
    const kind: TriggerKind | undefined = tag.startsWith('cron:') ? 'cron' : tag.startsWith('webhook:') ? 'webhook' : undefined
    if (kind === undefined) continue
    const id = tag.slice(kind.length + 1)
    if (TRIGGER_ID_RE.test(id)) return { kind, id }
  }
  return undefined
}

export const webhookSecretKey = (id: string): string => `webhook:${id}`

export function assertWebhookSecret(secret: string): string {
  if (typeof secret !== 'string' || secret.length === 0) throw new HelmxError('validation_error', 'the webhook secret must not be empty', 400, {})
  if (secret.length > 512) throw new HelmxError('validation_error', `webhook secret too long (<=512 chars, got ${secret.length})`, 400, {})
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(secret)) throw new HelmxError('validation_error', 'the webhook secret must not contain control characters', 400, {})
  return secret
}

export function assertTriggerId(kind: TriggerKind, id: string): string {
  if (typeof id !== 'string' || !TRIGGER_ID_RE.test(id)) {
    throw new HelmxError('validation_error', `invalid ${kind} id (1..64 chars; only alphanumeric _ - allowed; got: ${JSON.stringify(id)})`, 400, { kind, id: String(id) })
  }
  return id
}

export const MAX_DESCRIPTION = 500

export function assertDescription(description: string): string {
  if (typeof description !== 'string' || description.length > MAX_DESCRIPTION) {
    throw new HelmxError('validation_error', `description must be a string of at most ${MAX_DESCRIPTION} chars`, 400, { field: 'description' })
  }
  return description
}

export function assertTriggerProfileId(profileId: unknown): string {
  if (!isValidProfileId(profileId)) {
    throw new HelmxError('validation_error', `invalid profileId (1..64 non-whitespace chars, got: ${String(profileId)})`, 400, { field: 'profileId' })
  }
  return profileId
}

export function assertTriggerMode(mode: unknown): TriggerSessionMode {
  if (mode !== 'isolated' && mode !== 'dedicated') {
    throw new HelmxError('validation_error', `mode must be 'isolated' or 'dedicated' (got: ${String(mode)})`, 400, { field: 'mode' })
  }
  return mode
}

export function assertTriggerKeepLast(keepLast: unknown): number {
  if (!isPosInt(keepLast) || keepLast > MAX_TRIGGER_KEEP_LAST) {
    throw new HelmxError('validation_error', `keepLast must be an integer between 1 and ${MAX_TRIGGER_KEEP_LAST} (got: ${String(keepLast)})`, 400, { field: 'keepLast' })
  }
  return keepLast
}

export interface NormalizedTriggerTarget {
  targetConversationId?: number
  mode?: TriggerSessionMode
  profileId?: string
  keepLast?: number
}

export interface TriggerTargetState extends NormalizedTriggerTarget {
  dedicatedConversationId?: number
}

export type TriggerTargetPatch = NormalizedTriggerTarget

export function assertTriggerTargetPatchSyntax(patch: TriggerTargetPatch): void {
  const hasConv = patch.targetConversationId !== undefined
  const hasAutomated = patch.mode !== undefined || patch.profileId !== undefined || patch.keepLast !== undefined
  if (hasConv && hasAutomated) {
    throw new HelmxError('validation_error', 'targetConversationId is mutually exclusive with mode, profileId, and keepLast', 400, { field: 'targetConversationId' })
  }
  if (hasConv) {
    if (!isPosInt(patch.targetConversationId)) {
      throw new HelmxError('validation_error', `targetConversationId must be a positive integer conversation ID (got: ${String(patch.targetConversationId)})`, 400, { field: 'targetConversationId' })
    }
    return
  }
  if (patch.mode !== undefined) assertTriggerMode(patch.mode)
  if (patch.profileId !== undefined) assertTriggerProfileId(patch.profileId)
  if (patch.keepLast !== undefined) assertTriggerKeepLast(patch.keepLast)
}

export function normalizeTriggerTargetInput(input: TriggerTargetPatch): NormalizedTriggerTarget {
  assertTriggerTargetPatchSyntax(input)
  if (input.targetConversationId !== undefined) return { targetConversationId: input.targetConversationId }
  const mode: TriggerSessionMode = input.mode ?? 'isolated'
  const profileId = input.profileId
  if (mode === 'dedicated') {
    if (input.keepLast !== undefined) {
      throw new HelmxError('validation_error', 'keepLast is only valid when mode is "isolated"', 400, { field: 'keepLast' })
    }
    return { mode, ...(profileId !== undefined ? { profileId } : {}) }
  }
  return { mode, ...(profileId !== undefined ? { profileId } : {}), keepLast: input.keepLast ?? DEFAULT_TRIGGER_KEEP_LAST }
}

export function mergeTriggerTargetPatch(existing: TriggerTargetState, patch: TriggerTargetPatch): TriggerTargetState {
  assertTriggerTargetPatchSyntax(patch)
  const hasConv = patch.targetConversationId !== undefined
  const hasAutomated = patch.mode !== undefined || patch.profileId !== undefined || patch.keepLast !== undefined
  if (!hasConv && !hasAutomated) {
    return {
      ...(existing.targetConversationId !== undefined ? { targetConversationId: existing.targetConversationId } : {}),
      ...(existing.mode !== undefined ? { mode: existing.mode } : {}),
      ...(existing.profileId !== undefined ? { profileId: existing.profileId } : {}),
      ...(existing.keepLast !== undefined ? { keepLast: existing.keepLast } : {}),
      ...(existing.dedicatedConversationId !== undefined ? { dedicatedConversationId: existing.dedicatedConversationId } : {}),
    }
  }
  if (hasConv) return { targetConversationId: patch.targetConversationId }
  if (existing.targetConversationId !== undefined) return normalizeTriggerTargetInput(patch)
  const existingMode: TriggerSessionMode = existing.mode ?? 'isolated'
  const nextMode: TriggerSessionMode = patch.mode ?? existingMode
  const nextProfileId = patch.profileId ?? existing.profileId
  if (nextMode === 'dedicated') {
    if (patch.keepLast !== undefined) {
      throw new HelmxError('validation_error', 'keepLast is only valid when mode is "isolated"', 400, { field: 'keepLast' })
    }
    const preserveDedicated = existingMode === 'dedicated' && nextProfileId === existing.profileId && existing.dedicatedConversationId !== undefined
    return {
      mode: 'dedicated',
      ...(nextProfileId !== undefined ? { profileId: nextProfileId } : {}),
      ...(preserveDedicated ? { dedicatedConversationId: existing.dedicatedConversationId } : {}),
    }
  }
  const nextKeepLast = patch.keepLast ?? (existingMode === 'isolated' && existing.keepLast !== undefined ? existing.keepLast : DEFAULT_TRIGGER_KEEP_LAST)
  return { mode: 'isolated', ...(nextProfileId !== undefined ? { profileId: nextProfileId } : {}), keepLast: nextKeepLast }
}

export interface ProfileLookup {
  get(id: string): Promise<{ id: string } | undefined>
}

export interface WebhookMeta {
  id: string
  rev: string
  hasSecret: boolean
  description?: string
  targetConversationId?: number
  mode?: TriggerSessionMode
  profileId?: string
  keepLast?: number
  dedicatedConversationId?: number
  createdAt: number
}

export interface WebhooksDoc {
  webhooks: WebhookMeta[]
}

const docCorrupt = (detail: string): HelmxError =>
  new HelmxError('triggers_doc_corrupt', `plugin doc webhooks ${detail}`, 500, { pluginId: TRIGGERS_PLUGIN_ID })

function assertWebhookMeta(raw: unknown): void {
  if (!isJsonObject(raw)) throw docCorrupt('contains a non-object entry')
  if (typeof raw.id !== 'string' || !TRIGGER_ID_RE.test(raw.id)) throw docCorrupt(`invalid entry id: ${JSON.stringify(raw.id)}`)
  if (typeof raw.rev !== 'string' || raw.rev.length === 0) throw docCorrupt(`entry ${raw.id} is missing rev (old dev docs are incompatible, no migration)`)
  if (raw.hasSecret !== true) throw docCorrupt(`entry ${raw.id} is missing hasSecret: true (the doc expresses secret-configured as a boolean; old dev docs are incompatible, no migration)`)
  if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > MAX_DESCRIPTION)) {
    throw docCorrupt(`entry ${raw.id} description is not a string or exceeds ${MAX_DESCRIPTION} chars`)
  }
  if ('targetProfileId' in raw) throw docCorrupt(`entry ${raw.id} uses removed targetProfileId field (use mode + profileId; old dev docs are incompatible, no migration)`)
  const hasConv = raw.targetConversationId !== undefined
  if (hasConv && !isPosInt(raw.targetConversationId)) throw docCorrupt(`entry ${raw.id} targetConversationId is not a positive integer`)
  if (raw.mode !== undefined && raw.mode !== 'isolated' && raw.mode !== 'dedicated') throw docCorrupt(`entry ${raw.id} mode must be 'isolated' or 'dedicated'`)
  if (raw.profileId !== undefined && !isValidProfileId(raw.profileId)) throw docCorrupt(`entry ${raw.id} profileId is invalid (1..64 non-whitespace chars)`)
  if (raw.keepLast !== undefined && (!isPosInt(raw.keepLast) || raw.keepLast > MAX_TRIGGER_KEEP_LAST)) throw docCorrupt(`entry ${raw.id} keepLast must be an integer 1..${MAX_TRIGGER_KEEP_LAST}`)
  if (raw.dedicatedConversationId !== undefined && !isPosInt(raw.dedicatedConversationId)) throw docCorrupt(`entry ${raw.id} dedicatedConversationId is not a positive integer`)
  if (hasConv) {
    if (raw.mode !== undefined || raw.profileId !== undefined || raw.keepLast !== undefined || raw.dedicatedConversationId !== undefined) {
      throw docCorrupt(`entry ${raw.id} targetConversationId is mutually exclusive with mode/profileId/keepLast/dedicatedConversationId`)
    }
  } else {
    if (raw.mode !== 'isolated' && raw.mode !== 'dedicated') throw docCorrupt(`entry ${raw.id} must declare mode ('isolated' | 'dedicated') when targetConversationId is unset`)
    if (raw.mode === 'isolated' && raw.dedicatedConversationId !== undefined) throw docCorrupt(`entry ${raw.id} dedicatedConversationId is forbidden in isolated mode`)
    if (raw.mode === 'dedicated' && raw.keepLast !== undefined) throw docCorrupt(`entry ${raw.id} keepLast is forbidden in dedicated mode`)
  }
  if (!isFiniteTime(raw.createdAt)) throw docCorrupt(`entry ${raw.id} createdAt is invalid`)
  if ('secret' in raw) throw docCorrupt(`entry ${raw.id} contains a secret field (the doc stores metadata only; secrets live in credentials.json)`)
}

export function assertWebhooksDoc(value: unknown): WebhooksDoc {
  if (!isJsonObject(value) || !Array.isArray(value.webhooks)) throw docCorrupt('invalid structure (expected { webhooks: [] })')
  const seen = new Set<string>()
  for (const item of value.webhooks) {
    assertWebhookMeta(item)
    const id = (item as WebhookMeta).id
    if (seen.has(id)) throw docCorrupt(`duplicate entry id '${id}'`)
    seen.add(id)
  }
  return value as unknown as WebhooksDoc
}

export const webhookPublicMeta = (meta: WebhookMeta): WebhookMeta => ({
  id: meta.id,
  rev: meta.rev,
  hasSecret: meta.hasSecret,
  ...(meta.description !== undefined ? { description: meta.description } : {}),
  ...(meta.targetConversationId !== undefined ? { targetConversationId: meta.targetConversationId } : {}),
  ...(meta.mode !== undefined ? { mode: meta.mode } : {}),
  ...(meta.profileId !== undefined ? { profileId: meta.profileId } : {}),
  ...(meta.keepLast !== undefined ? { keepLast: meta.keepLast } : {}),
  ...(meta.dedicatedConversationId !== undefined ? { dedicatedConversationId: meta.dedicatedConversationId } : {}),
  createdAt: meta.createdAt,
})

/** Conversation query/mutation port (the minimal face of ctx.host consumed by delivery/retention). */
export interface ConversationLookup {
  listConversations(filter?: ConversationListFilter): ConversationSummary[]
  getConversation(id: number): ConversationSummary
  createConversation(init: ConversationInit): Promise<ConversationSummary>
  deleteConversationGuarded?: HelmxHostApi['deleteConversationGuarded']
  markConversationOwnership?: HelmxHostApi['markConversationOwnership']
}
