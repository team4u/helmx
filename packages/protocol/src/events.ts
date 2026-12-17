/** `GET /api/events` SSE and multiplexed SessionDoc stream contracts (browser-safe). */
import type { AskAnswers, AskSpec } from './ask.js'
import type { Profile, PromptTemplate } from './assets.js'
import type { ConversationEntry, ConversationLive, ConversationSummary } from './conversation.js'
import type { NodeInfo } from './env-rpc.js'
import { HelmxError } from './error.js'
import { isPlainObject } from './utils.js'
import type { ConversationLiveDelta } from './live-delta.js'
import type { LocalizedText } from './locale.js'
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

export type HelmxEventType =
  | 'conversation.upsert'
  | 'conversation.deleted'
  | 'conversation.entry'
  | 'ask.upsert'
  | 'ask.resolved'
  | 'plugin.changed'
  | 'plugin.doc.updated'
  | 'plugin.session_doc.updated'
  | 'models.changed'
  | 'node.changed'
  | 'profile.changed'
  | 'templates.changed'
  | 'ui_preferences.changed'
  | 'notification'

export interface ConversationUpsertEvent {
  type: 'conversation.upsert'
  conversation: ConversationSummary
}

export interface ConversationDeletedEvent {
  type: 'conversation.deleted'
  conversationId: number
}

export interface ConversationEntryEvent {
  type: 'conversation.entry'
  conversationId: number
  entry: ConversationEntry
}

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

export interface AskUpsertEvent {
  type: 'ask.upsert'
  ask: AskSpec
}

export interface AskResolvedEvent {
  type: 'ask.resolved'
  askId: string
  status: 'answered' | 'cancelled' | 'superseded'
  answers?: AskAnswers
}

export interface PluginChangedEvent {
  type: 'plugin.changed'
  plugin: PluginSummary
  ui: PluginUiContribution[]
}

export interface PluginDocUpdatedEvent {
  type: 'plugin.doc.updated'
  doc: PublicPluginDoc
}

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

export interface NodeChangedEvent {
  type: 'node.changed'
  node: NodeInfo
  removed?: boolean
}

export interface ProfileChangedEvent {
  type: 'profile.changed'
  profile: Profile
  removed?: boolean
}

export interface TemplatesChangedEvent {
  type: 'templates.changed'
  template: PromptTemplate
  removed?: boolean
}

export interface UiPreferencesChangedEvent {
  type: 'ui_preferences.changed'
  preferences: UiPreferences
}

export interface NotificationEvent {
  type: 'notification'
  level: 'info' | 'warning' | 'error'
  title: LocalizedText
  body?: LocalizedText
  conversationId?: number
  view?: string
  tag?: string
  browser?: boolean
  suppressWhenViewing?: boolean
}

export interface CustomHelmxEvent {
  type: string
  payload: unknown
}

export type HelmxEvent =
  | ConversationUpsertEvent
  | ConversationDeletedEvent
  | ConversationEntryEvent
  | AskUpsertEvent
  | AskResolvedEvent
  | PluginChangedEvent
  | PluginDocUpdatedEvent
  | PluginSessionDocUpdatedEvent
  | ModelsChangedEvent
  | NodeChangedEvent
  | ProfileChangedEvent
  | TemplatesChangedEvent
  | UiPreferencesChangedEvent
  | NotificationEvent
  | CustomHelmxEvent

export interface HostEventMap {
  'conversation.upsert': ConversationUpsertEvent
  'conversation.deleted': ConversationDeletedEvent
  'conversation.entry': ConversationEntryEvent
  'conversation.live': ConversationLiveEvent
  'conversation.stream': ConversationStreamEvent
  'conversation.turn_context': ConversationTurnContextEvent
  'ask.upsert': AskUpsertEvent
  'ask.resolved': AskResolvedEvent
  'plugin.changed': PluginChangedEvent
  'plugin.doc.updated': PluginDocUpdatedEvent
  'plugin.session_doc.updated': PluginSessionDocUpdatedEvent
  'models.changed': ModelsChangedEvent
  'node.changed': NodeChangedEvent
  'profile.changed': ProfileChangedEvent
  'templates.changed': TemplatesChangedEvent
  'ui_preferences.changed': UiPreferencesChangedEvent
  notification: NotificationEvent
}

export type HostEventEmitPayload<K extends keyof HostEventMap> = HostEventMap[K] | Omit<HostEventMap[K], 'type'>

type _AssertAllCoreEventsInHostEventMap = Exclude<HelmxEventType, keyof HostEventMap> extends never ? true : never
const _assertAllCoreEventsInHostEventMap: _AssertAllCoreEventsInHostEventMap = true
void _assertAllCoreEventsInHostEventMap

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
