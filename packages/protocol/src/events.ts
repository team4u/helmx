/** `GET /api/events` SSE and multiplexed SessionDoc stream contracts (browser-safe). */
import type { AskSpec } from './ask.js'
import type { ConversationLive, ConversationSummary } from './conversation.js'
import type { NodeInfo } from './env-rpc.js'
import { HelmxError } from './error.js'
import { isPlainObject } from './utils.js'
import type { ConversationLiveDelta } from './live-delta.js'
import type { CoreEventPayloadMap } from './event-payloads.js'
import type { PluginSummary, PublicPluginDoc, PublicPluginSessionDoc } from './plugin-dto.js'
import type { PluginUiContribution } from './ui.js'
import type { UiPreferences } from './ui-preferences.js'

export type HelmxEventSeq = number
export type HelmxBootId = string

export interface HelmxSnapshot {
  bootId: HelmxBootId
  seq: HelmxEventSeq
  conversations: ConversationSummary[]
  pendingAsks: AskSpec[]
  plugins: PluginSummary[]
  ui: PluginUiContribution[]
  pluginDocs?: PublicPluginDoc[]
  conversationLives?: ConversationLive[]
  nodes?: NodeInfo[]
  serverTime?: number
  uiPreferences?: UiPreferences
}

export const EVENT_SNAPSHOT_LISTS = [
  'conversations', 'pendingAsks', 'plugins', 'ui', 'pluginDocs', 'conversationLives', 'nodes',
] as const

/** Assemble a logical snapshot before applying or persisting its sequence watermark. */
export function createEventSnapshotAssembler(): (event: string, payload: unknown) => { event: string; payload: unknown } | undefined {
  let pending: { event: string; payload: Record<string, unknown> } | undefined
  return (event, payload) => {
    if (event === 'snapshot.part' || event === 'snapshot.end') {
      if (!pending || !isPlainObject(payload) || payload['seq'] !== pending.payload['seq']) {
        throw new Error('Unexpected SSE snapshot continuation')
      }
      if (event === 'snapshot.end') {
        const complete = pending
        pending = undefined
        return complete
      }
      for (const key of EVENT_SNAPSHOT_LISTS) {
        const items = payload[key]
        if (items === undefined) continue
        if (!Array.isArray(items) || (pending.event === 'resumed' && key !== 'conversationLives')) {
          throw new Error('Invalid SSE snapshot continuation')
        }
        const target = pending.payload[key]
        if (Array.isArray(target)) {
          for (const item of items) target.push(item)
        } else if (target === undefined) pending.payload[key] = items
        else throw new Error('Invalid SSE snapshot list')
      }
      return undefined
    }
    if (pending) throw new Error('SSE snapshot ended before its final frame')
    if ((event === 'snapshot' || event === 'resumed') && isPlainObject(payload) && payload['more'] === true) {
      const { more: _, ...header } = payload
      pending = { event, payload: header }
      return undefined
    }
    return { event, payload }
  }
}

type CoreEvent<K extends keyof CoreEventPayloadMap> = CoreEventPayloadMap[K]

export interface ConversationUpsertEvent extends CoreEvent<'conversation.upsert'> {}
export interface ConversationDeletedEvent extends CoreEvent<'conversation.deleted'> {}
export interface ConversationEntryEvent extends CoreEvent<'conversation.entry'> {}

export interface HelmxTransientLiveFrame {
  live: ConversationLive
}

export interface HelmxTransientLiveDeltaFrame {
  delta: ConversationLiveDelta
}

export interface ConversationLiveEvent extends HelmxTransientLiveFrame {
  type: 'conversation.live'
}

export type ConversationStreamBlockType = 'text' | 'thinking' | 'toolCall'

type StreamBase = { type: 'conversation.stream'; conversationId: number; taskId: number; attempt: number; at: number }

export type ConversationStreamEvent =
  | (StreamBase & { kind: 'request_start' })
  | (StreamBase & { kind: 'block_start'; blockType: ConversationStreamBlockType; chars?: number; cjkChars?: number; usageOutput?: number })
  | (StreamBase & { kind: 'delta'; blockType: ConversationStreamBlockType; chars: number; cjkChars: number; usageOutput?: number })
  | (StreamBase & { kind: 'block_end'; blockType: ConversationStreamBlockType; usageOutput?: number })
  | (StreamBase & { kind: 'response_end'; stopReason: string; usageOutput?: number })

export interface ConversationTurnContextSection {
  readonly id: string
  readonly chars: number
  readonly sha256: string
  readonly tone?: 'warn'
}

export interface ConversationTurnContextEvent {
  readonly type: 'conversation.turn_context'
  readonly conversationId: number
  readonly taskId: number
  readonly attempt: number
  readonly model: string
  readonly at: number
  readonly baseSystemChars: number
  readonly baseSystemSha256: string
  readonly sections: ReadonlyArray<ConversationTurnContextSection>
  readonly sectionsChars: number
  readonly sectionsSha256: string
  readonly toolCount: number
  readonly toolNames: ReadonlyArray<string>
  readonly toolsChars: number
  readonly toolsSha256: string
  readonly prefixSha256: string
  readonly historyMessageCount: number
  readonly historyChars: number
  readonly historyEstimatedTokens: number
  readonly totalEstimatedTokens: number
}

export interface AskUpsertEvent extends CoreEvent<'ask.upsert'> {}
export interface AskResolvedEvent extends CoreEvent<'ask.resolved'> {}
export interface PluginChangedEvent extends CoreEvent<'plugin.changed'> {}
export interface PluginDocUpdatedEvent extends CoreEvent<'plugin.doc.updated'> {}

export interface PluginSessionDocUpdatedEvent {
  type: 'plugin.session_doc.updated'
  doc: PublicPluginSessionDoc
}

export interface PluginSessionDocSnapshot {
  seq: HelmxEventSeq
  doc: PublicPluginSessionDoc
}

export interface ModelsChangedEvent {
  type: 'models.changed'
  payload: { providers: string[] }
}

export interface NodeChangedEvent extends CoreEvent<'node.changed'> {}
export interface ProfileChangedEvent extends CoreEvent<'profile.changed'> {}
export interface TemplatesChangedEvent extends CoreEvent<'templates.changed'> {}
export interface UiPreferencesChangedEvent extends CoreEvent<'ui_preferences.changed'> {}
export interface NotificationEvent extends CoreEvent<'notification'> {}

export interface CustomHelmxEvent {
  type: string
  payload: unknown
}

type DurableEventMap = CoreEventPayloadMap & {
  'models.changed': ModelsChangedEvent
  'plugin.session_doc.updated': PluginSessionDocUpdatedEvent
}

export type HelmxEventType = keyof DurableEventMap
export type HelmxEvent = DurableEventMap[HelmxEventType] | CustomHelmxEvent

export interface HostEventMap extends DurableEventMap {
  'conversation.live': ConversationLiveEvent
  'conversation.stream': ConversationStreamEvent
  'conversation.turn_context': ConversationTurnContextEvent
}

export type HostEventEmitPayload<K extends keyof HostEventMap> = HostEventMap[K] | Omit<HostEventMap[K], 'type'>

export interface HelmxEventFrame {
  seq: HelmxEventSeq
  event: HelmxEvent
}

export interface HelmxResumedFrame {
  bootId: HelmxBootId
  seq: HelmxEventSeq
  headSeq: HelmxEventSeq
  conversationLives?: ConversationLive[]
  serverTime?: number
}

export interface SessionDocSubscription {
  pluginId: string
  name: string
  conversationId: number
}

export type SessionDocMultiplexAction = 'snapshot' | 'updated' | 'deleted'

export interface SessionDocMultiplexFrame extends SessionDocSubscription, PluginSessionDocSnapshot {
  action: SessionDocMultiplexAction
}

const SUB_PLUGIN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SUB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SUB_CONV_RE = /^[1-9]\d{0,15}$/
const SUB_MAX_LEN = 274

function assertValidSessionDocSubscription(sub: SessionDocSubscription): void {
  if (sub === null || typeof sub !== 'object' || Array.isArray(sub)) {
    throw new HelmxError('validation_error', 'session doc subscription must be an object', 400)
  }
  const { pluginId, name, conversationId } = sub
  if (typeof pluginId !== 'string' || !SUB_PLUGIN_RE.test(pluginId) || pluginId.includes('..')) {
    throw new HelmxError('validation_error', 'session doc subscription pluginId is invalid', 400)
  }
  if (typeof name !== 'string' || !SUB_NAME_RE.test(name) || name.includes('..')) {
    throw new HelmxError('validation_error', 'session doc subscription name is invalid', 400)
  }
  if (typeof conversationId !== 'number' || !Number.isSafeInteger(conversationId) || conversationId <= 0) {
    throw new HelmxError('validation_error', 'session doc subscription conversationId must be a positive safe integer', 400)
  }
}

/** Encode a `SessionDocSubscription` into `?sub=<pluginId>/<name>/<conversationId>`. */
export function encodeSessionDocSubParam(sub: SessionDocSubscription): string {
  assertValidSessionDocSubscription(sub)
  return `${sub.pluginId}/${sub.name}/${sub.conversationId}`
}

/** Parse and validate a `?sub=<pluginId>/<name>/<conversationId>` query parameter. */
export function parseSessionDocSubParam(raw: string): SessionDocSubscription {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > SUB_MAX_LEN) {
    throw new HelmxError('validation_error', 'sub query parameter must be a non-empty string within length limit', 400)
  }
  const parts = raw.split('/')
  if (parts.length !== 3) {
    throw new HelmxError('validation_error', 'sub query parameter must have format <pluginId>/<name>/<conversationId>', 400)
  }
  const [pluginId, name, convRaw] = parts as [string, string, string]
  if (!SUB_CONV_RE.test(convRaw)) {
    throw new HelmxError('validation_error', 'session doc subscription conversationId must be a positive safe integer', 400)
  }
  const sub: SessionDocSubscription = { pluginId, name, conversationId: Number(convRaw) }
  assertValidSessionDocSubscription(sub)
  return sub
}
