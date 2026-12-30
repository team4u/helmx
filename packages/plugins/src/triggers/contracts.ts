/**
 * builtin:triggers shared contracts: dependency ports, persisted doc shapes, session modes, and boundary validation.
 */
import {
  contentReferences, pickDefinedFields, HelmxError, isJsonObject, s, type HelmxPluginContext, type PluginActionSpec, type Schema,
  type HelmxHostApi,
} from '@helmx/protocol'
import { actionResource } from '../resource-access.js'
import type { StoredTrigger } from './access.js'
import { WORKFLOW_NOTIFY_POLICIES } from '../contracts-types.js'
import { hasControlChar } from '../shared-helpers.js'

export const TRIGGERS_PLUGIN_ID = 'builtin:triggers'
export const TRIGGERS_SKILL_ID = 'triggers'
export const TRIGGER_TAG = 'trigger'
export const TRIGGER_ISOLATED_TAG = 'trigger:isolated'
export const TRIGGER_DEDICATED_TAG = 'trigger:dedicated'
export const DEFAULT_TRIGGER_PROFILE_ID = 'assistant'
export const DEFAULT_TRIGGER_KEEP_LAST = 10
export const MAX_TRIGGER_KEEP_LAST = 100
export const MAX_DESCRIPTION = 500

export type TriggerSessionMode = 'isolated' | 'dedicated'
export type TriggerKind = 'cron' | 'webhook'

export const TRIGGER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
export const TRIGGER_ID_SCHEMA = s.string({ pattern: TRIGGER_ID_RE.source })
export const TRIGGER_ID_INPUT = s.object({ id: TRIGGER_ID_SCHEMA })
export const replyAddress = s.optional(s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
  description: 'Optional return address paired with targetConversationId. Resubmit the target alone to remove the address.' }))
const NOTIFY_OPTIONS = ['inherit', ...WORKFLOW_NOTIFY_POLICIES] as const
export const EXPECTED_TRIGGER_REV = s.optional(s.string({ minLength: 1, description: 'Update only if the current trigger revision still matches this rev from the list action.' }))

export function assertTriggerRevision(current: { id: string; rev: string }, expectedRev?: string): void {
  if (expectedRev !== undefined && expectedRev !== current.rev) {
    throw new HelmxError('trigger_revision_conflict', `Trigger ${current.id} has changed. Reopen it before saving.`, 409, { id: current.id })
  }
}

export const WORKFLOW_TARGET_INPUT = {
  workflowPresetId: s.optional(s.string({ minLength: 1, maxLength: 64, description: 'Bind the current workflow preset and definition for standalone execution. Mutually exclusive with conversation settings and cron text. Resubmit to reauthorize after changes.' })),
  notify: s.optional(s.enum(NOTIFY_OPTIONS, { description: 'Workflow settlement notifications. inherit (default) follows the preset or uses auto. Override with auto (failure, abort or result.notify=true), always or never. Approvals still notify.' })),
}
export const TRIGGER_DELETE_OUTPUT = s.object({ deleted: s.boolean() })

export function triggerActions(ctx: HelmxPluginContext, kind: TriggerKind) {
  return function register<I, O>(
    command: 'create' | 'update' | 'delete' | 'trigger' | 'list', inputSchema: Schema<I>, outputSchema: Schema<O>,
    spec: Pick<PluginActionSpec<NoInfer<I>, NoInfer<O>>, 'description' | 'idempotent' | 'handler'>,
  ): void {
    ctx.action<I, O>({
      id: `${kind}_${command}`,
      exposeToPrompt: false,
      cli: { command: [kind, command] },
      ...(command !== 'list' && {
        resource: actionResource<I>(TRIGGERS_PLUGIN_ID, kind,
          command === 'trigger' ? 'run' : command === 'delete' ? 'manage' : 'write',
          input => (input as { id: string }).id),
      }),
      inputSchema, outputSchema,
      ...spec,
    })
  }
}

export const isValidProfileId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64 && !/\s|[/\\]/.test(v)
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isFiniteTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

export const triggerSourceTag = (kind: TriggerKind, id: string): string => `${kind}:${id}`
// helmx.input retains origin and requestId across restarts, independently of text transformations.
export const triggerRequestPrefix = (kind: TriggerKind, id: string): string => `trigger:${triggerSourceTag(kind, id)}:`
export const webhookSecretKey = (id: string): string => `webhook:${id}`

export function parseTriggerSourceTag(tags: readonly string[]): { kind: TriggerKind; id: string } | undefined {
  for (const tag of tags) {
    const kind: TriggerKind | undefined = tag.startsWith('cron:') ? 'cron' : tag.startsWith('webhook:') ? 'webhook' : undefined
    if (kind === undefined) continue
    const id = tag.slice(kind.length + 1)
    if (TRIGGER_ID_RE.test(id)) return { kind, id }
  }
  return undefined
}

export function assertWebhookSecret(secret: string): string {
  if (typeof secret !== 'string' || secret.length === 0) throw new HelmxError('validation_error', 'the webhook secret must not be empty', 400, {})
  if (contentReferences(secret).length) throw new HelmxError('validation_error', 'Webhook secret contains an unresolved privacy reference', 400)
  if (secret.length > 512) throw new HelmxError('validation_error', `webhook secret too long (<=512 chars, got ${secret.length})`, 400, {})
  if (hasControlChar(secret)) throw new HelmxError('validation_error', 'the webhook secret must not contain control characters', 400, {})
  return secret
}

export function assertTriggerId(kind: TriggerKind, id: string): string {
  if (typeof id !== 'string' || !TRIGGER_ID_RE.test(id)) {
    throw new HelmxError('validation_error', `invalid ${kind} id (1..64 chars; only alphanumeric _ - allowed; got: ${JSON.stringify(id)})`, 400, { kind, id: String(id) })
  }
  return id
}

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
  workflowPresetId?: string
  notify?: typeof NOTIFY_OPTIONS[number]
  passPayload?: boolean
  targetConversationId?: number
  replyToConversationId?: number
  mode?: TriggerSessionMode
  profileId?: string
  keepLast?: number
}

export interface TriggerTargetState extends NormalizedTriggerTarget {
  workflowFingerprint?: string
  dedicatedConversationId?: number
}

export type TriggerTargetPatch = NormalizedTriggerTarget

export const pickTriggerTarget = (src: TriggerTargetState): TriggerTargetState =>
  pickDefinedFields(src, 'workflowPresetId', 'workflowFingerprint', 'notify', 'passPayload', 'targetConversationId', 'replyToConversationId', 'mode', 'profileId', 'keepLast', 'dedicatedConversationId')

export const bindsTarget = (patch: TriggerTargetPatch): boolean =>
  patch.workflowPresetId !== undefined || patch.targetConversationId !== undefined || patch.mode !== undefined ||
  patch.profileId !== undefined || patch.keepLast !== undefined

export const hasTargetPatch = (patch: TriggerTargetPatch): boolean =>
  bindsTarget(patch) || patch.notify !== undefined || patch.passPayload !== undefined || patch.replyToConversationId !== undefined

export function assertTriggerTargetPatchSyntax(patch: TriggerTargetPatch): void {
  const hasConv = patch.targetConversationId !== undefined
  const hasAutomated = patch.mode !== undefined || patch.profileId !== undefined || patch.keepLast !== undefined
  if (patch.workflowPresetId !== undefined || patch.notify !== undefined || patch.passPayload !== undefined) {
    if (hasConv || hasAutomated || patch.replyToConversationId !== undefined) {
      throw new HelmxError('validation_error', 'Workflow and conversation targets are mutually exclusive', 400)
    }
    if (patch.workflowPresetId !== undefined && !patch.workflowPresetId.trim()) throw new HelmxError('validation_error', 'Empty workflowPresetId', 400)
    return
  }
  if (patch.replyToConversationId !== undefined && (!hasConv || !isPosInt(patch.replyToConversationId) || patch.replyToConversationId === patch.targetConversationId)) {
    throw new HelmxError('validation_error', 'Specify both a target conversation and a distinct reply address', 400, { field: 'replyToConversationId' })
  }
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
  return resolveTriggerTarget({}, input)
}

export function mergeTriggerTargetPatch(existing: TriggerTargetState, patch: TriggerTargetPatch): TriggerTargetState {
  assertTriggerTargetPatchSyntax(patch)
  if (!hasTargetPatch(patch)) return pickTriggerTarget(existing)
  return resolveTriggerTarget(existing.targetConversationId === undefined ? existing : {}, patch)
}

function resolveTriggerTarget(existing: TriggerTargetState, patch: TriggerTargetPatch): TriggerTargetState {
  if (patch.workflowPresetId !== undefined || patch.notify !== undefined || patch.passPayload !== undefined) {
    const workflowPresetId = patch.workflowPresetId ?? existing.workflowPresetId
    if (!workflowPresetId) throw new HelmxError('validation_error', 'Specify workflowPresetId to configure workflow delivery', 400)
    const same = workflowPresetId === existing.workflowPresetId
    if (patch.workflowPresetId === undefined && patch.passPayload !== undefined && patch.passPayload !== !!existing.passPayload) {
      throw new HelmxError('validation_error', 'Resubmit workflowPresetId to change passPayload', 400)
    }
    const passPayload = patch.passPayload ?? (same && existing.passPayload)
    return {
      workflowPresetId,
      notify: patch.notify ?? (same ? existing.notify : undefined) ?? 'inherit',
      ...(passPayload ? { passPayload } : {}),
      ...(patch.workflowPresetId === undefined ? pickDefinedFields(existing, 'workflowFingerprint') : {}),
    }
  }
  if (patch.targetConversationId !== undefined) return { targetConversationId: patch.targetConversationId, ...pickDefinedFields(patch, 'replyToConversationId') }
  const previousMode = existing.mode ?? 'isolated'
  const mode = patch.mode ?? previousMode
  const profileId = patch.profileId ?? existing.profileId
  const target = { mode, ...(profileId !== undefined ? { profileId } : {}) }
  if (mode === 'isolated') {
    const keepLast = patch.keepLast ?? (previousMode === mode ? existing.keepLast : undefined) ?? DEFAULT_TRIGGER_KEEP_LAST
    return { ...target, keepLast }
  }
  if (patch.keepLast !== undefined) {
    throw new HelmxError('validation_error', 'keepLast is only valid when mode is "isolated"', 400, { field: 'keepLast' })
  }
  return previousMode === mode && profileId === existing.profileId && existing.dedicatedConversationId !== undefined
    ? { ...target, dedicatedConversationId: existing.dedicatedConversationId } : target
}

/** Shared strict validation of persisted target fields for both `webhooks` and `crons` docs. */
export function assertStoredTriggerTarget(
  raw: Record<string, unknown>,
  fail: (detail: string) => never,
): void {
  if ('targetProfileId' in raw) fail('uses removed targetProfileId field (use mode + profileId)')
  if (raw.workflowPresetId !== undefined) {
    if (typeof raw.workflowPresetId !== 'string' || !raw.workflowPresetId.trim() || raw.workflowPresetId.length > 64 ||
        typeof raw.workflowFingerprint !== 'string' || !raw.workflowFingerprint || !NOTIFY_OPTIONS.some(n => raw.notify === n) ||
        (raw.passPayload !== undefined && typeof raw.passPayload !== 'boolean')) fail('has an invalid workflow binding')
    if (['mode', 'profileId', 'keepLast', 'dedicatedConversationId', 'targetConversationId', 'replyToConversationId'].some(k => raw[k] !== undefined)) {
      fail('cannot combine workflow and conversation targets')
    }
    return
  }
  if (raw.notify !== undefined || raw.workflowFingerprint !== undefined || raw.passPayload !== undefined) fail('workflow settings require a preset')
  const hasConv = raw.targetConversationId !== undefined
  if (raw.replyToConversationId !== undefined && (!hasConv || !isPosInt(raw.replyToConversationId) || raw.replyToConversationId === raw.targetConversationId))
    fail('has an invalid replyToConversationId')
  if (hasConv && !isPosInt(raw.targetConversationId)) fail('has an invalid targetConversationId')
  if (raw.mode !== undefined && raw.mode !== 'isolated' && raw.mode !== 'dedicated') fail("mode must be 'isolated' or 'dedicated'")
  if (raw.profileId !== undefined && !isValidProfileId(raw.profileId)) fail('has an invalid profileId')
  if (raw.keepLast !== undefined && (!isPosInt(raw.keepLast) || raw.keepLast > MAX_TRIGGER_KEEP_LAST)) {
    fail(`keepLast must be an integer 1..${MAX_TRIGGER_KEEP_LAST}`)
  }
  if (raw.dedicatedConversationId !== undefined && !isPosInt(raw.dedicatedConversationId)) {
    fail('has an invalid dedicatedConversationId')
  }
  if (hasConv) {
    if (raw.mode !== undefined || raw.profileId !== undefined || raw.keepLast !== undefined || raw.dedicatedConversationId !== undefined) {
      fail('targetConversationId is mutually exclusive with mode/profileId/keepLast/dedicatedConversationId')
    }
    return
  }
  if (raw.mode !== 'isolated' && raw.mode !== 'dedicated') {
    fail("must declare mode ('isolated' | 'dedicated') when targetConversationId is unset")
  }
  if (raw.mode === 'isolated' && raw.dedicatedConversationId !== undefined) fail('dedicatedConversationId is forbidden in isolated mode')
  if (raw.mode === 'dedicated' && raw.keepLast !== undefined) fail('keepLast is forbidden in dedicated mode')
}

export interface ProfileLookup { get(id: string): Promise<{ id: string } | undefined> }

export interface WebhookMeta extends TriggerTargetState {
  id: string
  rev: string
  hasSecret: boolean
  lastError?: string
  description?: string
  createdAt: number
}

export interface WebhooksDoc { webhooks: (WebhookMeta & StoredTrigger)[] }

const docCorrupt = (detail: string): HelmxError =>
  new HelmxError('triggers_doc_corrupt', `plugin doc webhooks ${detail}`, 500, { pluginId: TRIGGERS_PLUGIN_ID })

function assertWebhookMeta(raw: unknown): void {
  if (!isJsonObject(raw)) throw docCorrupt('contains a non-object entry')
  if (typeof raw.id !== 'string' || !TRIGGER_ID_RE.test(raw.id)) throw docCorrupt(`invalid entry id: ${JSON.stringify(raw.id)}`)
  const id = raw.id
  if (typeof raw.rev !== 'string' || raw.rev.length === 0) throw docCorrupt(`entry ${id} is missing rev (old dev docs are incompatible, no migration)`)
  if (raw.hasSecret !== true) throw docCorrupt(`entry ${id} is missing hasSecret: true (the doc expresses secret-configured as a boolean; old dev docs are incompatible, no migration)`)
  if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > MAX_DESCRIPTION)) {
    throw docCorrupt(`entry ${id} description is not a string or exceeds ${MAX_DESCRIPTION} chars`)
  }
  if (raw.lastError !== undefined && typeof raw.lastError !== 'string') throw docCorrupt(`entry ${id} has an invalid lastError`)
  assertStoredTriggerTarget(raw, (detail) => { throw docCorrupt(`entry ${id} ${detail}`) })
  if (!isFiniteTime(raw.createdAt)) throw docCorrupt(`entry ${id} createdAt is invalid`)
  if ('secret' in raw) throw docCorrupt(`entry ${id} contains a secret field (the doc stores metadata only; secrets live in credentials.json)`)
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
  ...pickTriggerTarget(meta),
  ...pickDefinedFields(meta, 'lastError'),
  createdAt: meta.createdAt,
})

/** Conversation query/mutation port (minimal face of ctx.host consumed by delivery/retention). */
export interface ConversationLookup extends Pick<HelmxHostApi, 'visitConversations' | 'getConversation' | 'createConversation'> {
  deleteConversationGuarded?: HelmxHostApi['deleteConversationGuarded']
  markConversationOwnership?: HelmxHostApi['markConversationOwnership']
}
