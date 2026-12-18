/**
 * Event payload boundary validation (pure functions split out from events.ts for isolated unit testing).
 */
import {
  EVENT_PAYLOAD_SCHEMAS,
  HelmxError,
  compileValidator,
  isPlainObject,
  parseLocalizedText,
  parseNonEmptyLocalizedText,
  redactJsonValue,
  type AskAnswers,
  type AskSpec,
  type CompiledSchemaValidator,
  type ConversationEntry,
  type ConversationLive,
  type ConversationStreamEvent,
  type ConversationSummary,
  type ConversationTurnContextEvent,
  type CustomHelmxEvent,
  type HelmxEvent,
  type HelmxSnapshot,
  type LocalizedText,
  type NodeInfo,
  type Profile,
  type PromptTemplate,
  type PublicPluginDoc,
  type PublicPluginSessionDoc,
  type UiPreferences,
} from '@helmx/protocol'
import { stripUndefinedProperties } from '../shared/json.js'
import { validateAskSpecCommon } from './ask-validation.js'

export function pruneUndefined(value: unknown, visiting: WeakSet<object>): unknown {
  return stripUndefinedProperties(value, {
    seen: visiting,
    objectFilter: 'object-proto-only',
    onCycle: 'keep',
  })
}

function parseEventShape<T>(validator: CompiledSchemaValidator<T>, value: unknown, what: string): T {
  return validator.parse(value, what, 'invalid_event', 500)
}

function failEvent(message: string): never {
  throw new HelmxError('invalid_event', message, 500)
}

function pickDefined<T extends Record<string, unknown>, K extends keyof T>(obj: T, keys: readonly K[]): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {}
  for (const key of keys) {
    if (obj[key] !== undefined) out[key] = obj[key]
  }
  return out
}

const VALIDATORS = {
  conversationSummary: compileValidator<ConversationSummary>(EVENT_PAYLOAD_SCHEMAS.conversationSummary),
  conversationLive: compileValidator<ConversationLive>(EVENT_PAYLOAD_SCHEMAS.conversationLive),
  conversationStream: compileValidator<ConversationStreamEvent>(EVENT_PAYLOAD_SCHEMAS.conversationStream),
  conversationTurnContext: compileValidator<ConversationTurnContextEvent>(EVENT_PAYLOAD_SCHEMAS.conversationTurnContext),
  askSpec: compileValidator<AskSpec>(EVENT_PAYLOAD_SCHEMAS.askSpec),
  conversationDeleted: compileValidator<{ conversationId: number }>(EVENT_PAYLOAD_SCHEMAS.conversationDeleted),
  conversationEntry: compileValidator<{ conversationId: number; entry: ConversationEntry }>(
    EVENT_PAYLOAD_SCHEMAS.conversationEntry,
  ),
  askResolved: compileValidator<{
    askId: string
    status: 'answered' | 'cancelled' | 'superseded'
    answers?: AskAnswers
  }>(EVENT_PAYLOAD_SCHEMAS.askResolved),
  pluginChanged: compileValidator<{ plugin: HelmxSnapshot['plugins'][number]; ui: HelmxSnapshot['ui'] }>(
    EVENT_PAYLOAD_SCHEMAS.pluginChanged,
  ),
  pluginDocUpdated: compileValidator<{ doc: PublicPluginDoc }>(EVENT_PAYLOAD_SCHEMAS.pluginDocUpdated),
  nodeChanged: compileValidator<{ node: NodeInfo; removed?: boolean }>(EVENT_PAYLOAD_SCHEMAS.nodeChanged),
  profileChanged: compileValidator<{ profile: Profile; removed?: boolean }>(EVENT_PAYLOAD_SCHEMAS.profileChanged),
  templatesChanged: compileValidator<{ template: PromptTemplate; removed?: boolean }>(
    EVENT_PAYLOAD_SCHEMAS.templatesChanged,
  ),
  uiPreferencesChanged: compileValidator<{ preferences: UiPreferences }>(
    EVENT_PAYLOAD_SCHEMAS.uiPreferencesChanged,
  ),
  notification: compileValidator<{
    level: 'info' | 'warning' | 'error'
    title: LocalizedText
    body?: LocalizedText
    conversationId?: number
    view?: string
    tag?: string
    browser?: boolean
    suppressWhenViewing?: boolean
  }>(EVENT_PAYLOAD_SCHEMAS.notification),
  sessionDocUpdate: compileValidator<PublicPluginSessionDoc>(EVENT_PAYLOAD_SCHEMAS.sessionDocUpdate),
} as const

function assertAskSpecShape(value: unknown): AskSpec {
  const failAsk = (reason: string): never => failEvent(`ask.upsert: ${reason}`)
  if (!VALIDATORS.askSpec.check(value) && isPlainObject(value)) {
    validateAskSpecCommon(value, { mode: 'event', fail: failAsk })
  }
  const ask = parseEventShape(
    VALIDATORS.askSpec,
    value,
    'ask.upsert requires an AskSpec-shaped ask (id/conversationId/title/fields/status/createdAt)',
  )
  validateAskSpecCommon(ask as unknown as Record<string, unknown>, { mode: 'event', fail: failAsk })
  return ask
}

type CoreEventAssembler = (source: Record<string, unknown> | undefined) => HelmxEvent

const transientOnly = (eventType: string, method: string): CoreEventAssembler => () =>
  failEvent(`${eventType} is transient and cannot enter the durable EventHub.publish stream (use ${method})`)

const CORE_EVENT_ASSEMBLERS: Readonly<Record<string, CoreEventAssembler>> = {
  'conversation.upsert': (source) => ({
    type: 'conversation.upsert',
    conversation: parseEventShape(
      VALIDATORS.conversationSummary,
      source?.['conversation'] ?? source,
      'conversation.upsert requires a ConversationSummary-shaped conversation',
    ),
  }),
  'conversation.deleted': (source) => ({
    type: 'conversation.deleted',
    conversationId: parseEventShape(
      VALIDATORS.conversationDeleted,
      source,
      'conversation.deleted requires numeric conversationId',
    ).conversationId,
  }),
  'conversation.entry': (source) => {
    const { conversationId, entry } = parseEventShape(
      VALIDATORS.conversationEntry,
      source,
      'conversation.entry requires { conversationId: integer, entry: { id: positive integer, kind: string, taskId?: positive integer } }',
    )
    return { type: 'conversation.entry', conversationId, entry }
  },
  'conversation.live': transientOnly('conversation.live', 'publishTransientLive'),
  'conversation.stream': transientOnly('conversation.stream', 'dispatchTransientStream'),
  'conversation.turn_context': transientOnly('conversation.turn_context', 'dispatchTransientTurnContext'),
  'ask.upsert': (source) => ({ type: 'ask.upsert', ask: assertAskSpecShape(source?.['ask'] ?? source) }),
  'ask.resolved': (source) => {
    const parsed = parseEventShape(VALIDATORS.askResolved, source, 'ask.resolved requires string askId and valid status')
    return { type: 'ask.resolved', askId: parsed.askId, status: parsed.status, ...pickDefined(parsed, ['answers']) }
  },
  'plugin.changed': (source) => {
    const { plugin, ui } = parseEventShape(
      VALIDATORS.pluginChanged,
      source,
      'plugin.changed requires { plugin: PluginSummary; ui: PluginUiContribution[] } (ui is [] when disabled/uninstalled)',
    )
    return { type: 'plugin.changed', plugin, ui }
  },
  'plugin.doc.updated': (source) => ({
    type: 'plugin.doc.updated',
    doc: parseEventShape(
      VALIDATORS.pluginDocUpdated,
      source,
      'plugin.doc.updated requires { pluginId: string; name: string; value }-shaped doc',
    ).doc,
  }),
  'plugin.session_doc.updated': () =>
    failEvent('plugin.session_doc.updated cannot enter the global event stream (dedicated session-doc SSE stream only)'),
  'node.changed': (source) => {
    const parsed = parseEventShape(
      VALIDATORS.nodeChanged,
      source,
      "node.changed requires { node: { id: string; kind: 'local' | 'byom'; online: boolean }; removed?: boolean }",
    )
    return { type: 'node.changed', node: parsed.node, ...pickDefined(parsed, ['removed']) }
  },
  'profile.changed': (source) => {
    const parsed = parseEventShape(
      VALIDATORS.profileChanged,
      source,
      'profile.changed requires { profile: Profile (non-empty id); removed?: boolean }',
    )
    return { type: 'profile.changed', profile: parsed.profile, ...pickDefined(parsed, ['removed']) }
  },
  'templates.changed': (source) => {
    const parsed = parseEventShape(
      VALIDATORS.templatesChanged,
      source,
      'templates.changed requires { template: PromptTemplate (non-empty id/label); removed?: boolean }',
    )
    return { type: 'templates.changed', template: parsed.template, ...pickDefined(parsed, ['removed']) }
  },
  'ui_preferences.changed': (source) => ({
    type: 'ui_preferences.changed',
    preferences: parseEventShape(
      VALIDATORS.uiPreferencesChanged,
      source,
      'ui_preferences.changed requires { preferences: UiPreferences }',
    ).preferences,
  }),
  notification: (source) => {
    const parsed = parseEventShape(
      VALIDATORS.notification,
      source,
      "notification requires { level: 'info' | 'warning' | 'error'; title: non-empty LocalizedText; body?: LocalizedText; conversationId?: integer; view?: non-empty string; tag?: non-empty string; browser?: boolean; suppressWhenViewing?: boolean }",
    )
    if (parseNonEmptyLocalizedText(parsed.title) === undefined) {
      failEvent('notification requires a non-empty LocalizedText title (no blank strings or blank locale entries)')
    }
    if (parsed.body !== undefined && parseLocalizedText(parsed.body) === undefined) {
      failEvent('notification body must be a valid LocalizedText')
    }
    return {
      type: 'notification',
      level: parsed.level,
      title: parsed.title,
      ...pickDefined(parsed, ['body', 'conversationId', 'view', 'tag', 'browser', 'suppressWhenViewing']),
    }
  },
}

export function assembleHelmxEvent(type: string, payload: unknown, redact: (text: string) => string): HelmxEvent {
  if (typeof type !== 'string' || type.length === 0) failEvent('event type must be a non-empty string')
  const redacted = redactJsonValue(payload, (t) => redact(t), { stripUndefined: 'object-proto-only' })
  const record = isPlainObject(redacted) ? redacted : undefined
  const envelope = record !== undefined && record['type'] === type ? record : undefined
  const assembler = Object.hasOwn(CORE_EVENT_ASSEMBLERS, type) ? CORE_EVENT_ASSEMBLERS[type] : undefined
  if (assembler !== undefined) return assembler(envelope ?? record)
  const custom: CustomHelmxEvent = { type: String(type), payload: redacted }
  return custom
}

export function assertSessionDocUpdateShape(payload: unknown): PublicPluginSessionDoc {
  const source = (payload ?? undefined) as { doc?: unknown } | undefined
  return parseEventShape(
    VALIDATORS.sessionDocUpdate,
    source?.['doc'],
    'plugin.session_doc.updated requires { pluginId: string; name: string; conversationId: number; value }-shaped doc',
  )
}

export function validateConversationLive(payload: unknown): ConversationLive {
  return parseEventShape(
    VALIDATORS.conversationLive,
    payload,
    'conversation.live requires a { conversationId, text, tools, updatedAt, generation? }-shaped live payload',
  )
}

export function validateAndRedactConversationLive(
  payload: unknown,
  redact: (text: string) => string,
): ConversationLive {
  const cache = new Map<string, string>()
  const memoRedact = (text: string): string => {
    if (text.length < 128) return redact(text)
    const hit = cache.get(text)
    if (hit !== undefined) return hit
    const out = redact(text)
    cache.set(text, out)
    return out
  }
  return validateConversationLive(redactJsonValue(payload, memoRedact, { stripUndefined: 'object-proto-only' }))
}

export function validateConversationStreamEvent(payload: unknown): ConversationStreamEvent {
  const parsed = parseEventShape(
    VALIDATORS.conversationStream,
    pruneUndefined(payload, new WeakSet()),
    'conversation.stream requires a valid content-free ConversationStreamEvent payload',
  )
  if (!Number.isFinite(parsed.at)) failEvent('conversation.stream requires finite non-negative at')
  if ('usageOutput' in parsed && parsed.usageOutput !== undefined && !Number.isFinite(parsed.usageOutput)) {
    failEvent('conversation.stream usageOutput must be a finite positive number')
  }
  if (parsed.kind === 'block_start' && parsed.cjkChars !== undefined && (parsed.chars === undefined || parsed.cjkChars > parsed.chars)) {
    failEvent('conversation.stream block_start requires chars >= cjkChars >= 0')
  }
  if (parsed.kind === 'delta' && parsed.cjkChars > parsed.chars) {
    failEvent('conversation.stream delta requires chars >= cjkChars >= 0')
  }
  return parsed
}

export function validateConversationTurnContextEvent(payload: unknown): ConversationTurnContextEvent {
  const parsed = parseEventShape(
    VALIDATORS.conversationTurnContext,
    pruneUndefined(payload, new WeakSet()),
    'conversation.turn_context requires a valid content-free ConversationTurnContextEvent payload',
  )
  if (!Number.isFinite(parsed.at)) failEvent('conversation.turn_context requires finite non-negative at')
  if (parsed.toolNames.length !== parsed.toolCount) {
    failEvent('conversation.turn_context requires toolNames.length === toolCount')
  }
  if (parsed.sections.reduce((sum, s) => sum + s.chars, 0) !== parsed.sectionsChars) {
    failEvent('conversation.turn_context requires sectionsChars to equal sum of section chars')
  }
  return parsed
}
