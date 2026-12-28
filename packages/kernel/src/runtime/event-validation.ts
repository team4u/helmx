/**
 * Event payload boundary validation (pure functions split out from events.ts for isolated unit testing).
 */
import {
  CORE_EVENT_PAYLOADS,
  EVENT_PAYLOAD_SCHEMAS,
  HelmxError,
  compileValidator,
  isPlainObject,
  parseLocalizedText,
  parseNonEmptyLocalizedText,
  redactJsonValue,
  type AskResult,
  type AskSpec,
  type CompiledSchemaValidator,
  type ConversationLive,
  type ConversationStreamEvent,
  type ConversationSummary,
  type ConversationTurnContextEvent,
  type CustomHelmxEvent,
  type HelmxEvent,
  type PublicPluginSessionDoc,
} from '@helmx/protocol'
import { stripUndefinedProperties } from '../shared/json.js'
import { normalizeAskResponse, normalizeAskSpec } from './ask-validation.js'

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

const VALIDATORS = {
  conversationSummary: compileValidator<ConversationSummary>(EVENT_PAYLOAD_SCHEMAS.conversationSummary),
  conversationLive: compileValidator<ConversationLive>(EVENT_PAYLOAD_SCHEMAS.conversationLive),
  conversationStream: compileValidator<ConversationStreamEvent>(EVENT_PAYLOAD_SCHEMAS.conversationStream),
  conversationTurnContext: compileValidator<ConversationTurnContextEvent>(EVENT_PAYLOAD_SCHEMAS.conversationTurnContext),
  askSpec: compileValidator<AskSpec>(EVENT_PAYLOAD_SCHEMAS.askSpec),
  sessionDocUpdate: compileValidator<PublicPluginSessionDoc>(EVENT_PAYLOAD_SCHEMAS.sessionDocUpdate),
} as const

const CORE_EVENT_VALIDATORS = new Map(Object.entries(CORE_EVENT_PAYLOADS).map(([type, { schema, message }]) => [type, {
  validator: compileValidator<Record<string, unknown>>(schema),
  fields: Object.keys(schema.properties),
  message,
}]))

function assertAskSpecShape(value: unknown, redact: (text: string) => string): AskSpec {
  try {
    const ask = parseEventShape(VALIDATORS.askSpec, value, 'ask.upsert requires an AskSpec with inputSchema and initialValues')
    return normalizeAskSpec(ask as unknown as Record<string, unknown>, false, redact) as unknown as AskSpec
  } catch (error) {
    return failEvent(`ask.upsert: ${error instanceof Error ? redact(error.message) : 'invalid AskDoc'}`)
  }
}

type CoreEventAssembler = (source: Record<string, unknown> | undefined) => HelmxEvent

const transientOnly = (eventType: string, method: string): CoreEventAssembler => () =>
  failEvent(`${eventType} is transient and cannot enter the durable EventHub.publish stream (use ${method})`)

const SPECIAL_EVENT_ASSEMBLERS: Readonly<Record<string, CoreEventAssembler>> = {
  'conversation.upsert': (source) => ({
    type: 'conversation.upsert',
    conversation: parseEventShape(
      VALIDATORS.conversationSummary,
      source?.['conversation'] ?? source,
      'conversation.upsert requires a ConversationSummary-shaped conversation',
    ),
  }),
  'conversation.live': transientOnly('conversation.live', 'publishTransientLive'),
  'conversation.stream': transientOnly('conversation.stream', 'dispatchTransientStream'),
  'conversation.turn_context': transientOnly('conversation.turn_context', 'dispatchTransientTurnContext'),
  'plugin.session_doc.updated': () =>
    failEvent('plugin.session_doc.updated cannot enter the global event stream (dedicated session-doc SSE stream only)'),
}

function validateNotification({ title, body }: Record<string, unknown>): void {
  if (parseNonEmptyLocalizedText(title) === undefined) {
    failEvent('notification requires a non-empty LocalizedText title (no blank strings or blank locale entries)')
  }
  if (body !== undefined && parseLocalizedText(body) === undefined) {
    failEvent('notification body must be a valid LocalizedText')
  }
}

export function assembleHelmxEvent(type: string, payload: unknown, redact: (text: string) => string): HelmxEvent {
  if (typeof type !== 'string' || type.length === 0) failEvent('event type must be a non-empty string')
  // Ask values can drive a confirmed action. Validate them against the current redactor before changing any copy.
  const data = type === 'ask.upsert' || type === 'ask.resolved'
    ? payload
    : redactJsonValue(payload, redact, { stripUndefined: 'object-proto-only' })
  const source = isPlainObject(data) ? data : undefined
  if (type === 'ask.upsert') return { type, ask: assertAskSpecShape(source?.['ask'] ?? source, redact) }
  if (Object.hasOwn(SPECIAL_EVENT_ASSEMBLERS, type)) return SPECIAL_EVENT_ASSEMBLERS[type]!(source)
  const core = CORE_EVENT_VALIDATORS.get(type)
  if (core !== undefined) {
    const parsed = parseEventShape(core.validator, source, core.message)
    if (type === 'notification') validateNotification(parsed)
    if (type === 'ask.resolved') {
      try {
        const response = normalizeAskResponse({ answers: parsed.answers, decision: parsed.decision }, redact)
        if (parsed.status !== 'answered' && (response.decision !== undefined || Object.keys(response.answers).length > 0)) {
          failEvent('ask.resolved requires empty answers for cancellation or supersession')
        }
        return { type, askId: redact(parsed.askId as string), status: parsed.status as AskResult['status'], ...response }
      } catch (error) { failEvent(`ask.resolved: ${error instanceof Error ? redact(error.message) : 'invalid answer'}`) }
    }
    const event: Record<string, unknown> = { type }
    for (const field of core.fields) {
      if (Object.hasOwn(parsed, field) && parsed[field] !== undefined) event[field] = parsed[field]
    }
    return event as HelmxEvent
  }
  const custom: CustomHelmxEvent = { type, payload: data }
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
  if (parsed.kind === 'response_end' && parsed.usageReasoning !== undefined &&
      (parsed.usageOutput === undefined || parsed.usageReasoning > parsed.usageOutput)) {
    failEvent('conversation.stream response_end requires usageReasoning within usageOutput')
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
