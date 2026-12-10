/**
 * Event payload boundary validation (pure functions split out from events.ts for isolated unit testing).
 *
 * All 15 wire payload schemas live in `@helmx/protocol`'s `EVENT_PAYLOAD_SCHEMAS` and compile
 * through the shared `compileValidator` cache. Publish-side validation applies recursive JSON
 * redaction (both values and keys) and rejects malformed shapes explicitly with `500 invalid_event`.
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

/**
 * Recursively strip optional fields whose value is undefined.
 * Recurses only into `Object.prototype` objects and arrays so `redactJsonValue` rejects non-plain values explicitly.
 */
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

function diagnoseAskFieldShapeFailure(value: unknown): void {
  if (!isPlainObject(value) || !Array.isArray(value['fields'])) return
  for (const raw of value['fields']) {
    if (!isPlainObject(raw)) continue
    const type = raw['type']
    if ((type === 'select' || type === 'choice') && (!Array.isArray(raw['options']) || raw['options'].length === 0)) {
      failEvent(`ask.upsert ${type} field requires non-empty options (consistent with createAsk validation)`)
    }
    const thinking = raw['thinkingLevelField']
    if (thinking !== undefined && (type !== 'model' || typeof thinking !== 'string' || thinking.trim() === '')) {
      failEvent('ask.upsert field.thinkingLevelField must be a non-empty string on a model field')
    }
  }
}

function assertAskSpecShape(value: unknown): AskSpec {
  if (!VALIDATORS.askSpec.check(value)) {
    diagnoseAskFieldShapeFailure(value)
  }
  const ask = parseEventShape(
    VALIDATORS.askSpec,
    value,
    'ask.upsert requires an AskSpec-shaped ask (id/conversationId/title/fields/status/createdAt)',
  )
  if (parseNonEmptyLocalizedText(ask.title) === undefined) {
    failEvent('ask.upsert requires a non-empty LocalizedText title (no blank strings or blank locale entries)')
  }
  if (ask.description !== undefined && parseLocalizedText(ask.description) === undefined) {
    failEvent('ask.upsert description must be a valid LocalizedText')
  }
  if (ask.hint !== undefined && parseLocalizedText(ask.hint) === undefined) {
    failEvent('ask.upsert hint must be a valid LocalizedText')
  }
  for (const field of ask.fields) {
    if (parseNonEmptyLocalizedText(field.label) === undefined) {
      failEvent('ask.upsert field.label must be a non-empty LocalizedText (no blank strings or blank locale entries)')
    }
    if (field.type === 'choice') {
      if (field.placeholder !== undefined && field.allowCustom !== true) {
        failEvent('ask.upsert field.placeholder is only allowed on text or allowCustom choice fields')
      }
      if (Array.isArray(field.defaultValue) && field.multiple !== true) {
        failEvent('ask.upsert array defaultValue is only allowed on multi-choice fields')
      }
    }
    if (field.type === 'confirm') {
      if (field.confirmLabel !== undefined && parseNonEmptyLocalizedText(field.confirmLabel) === undefined) {
        failEvent('ask.upsert field.confirmLabel must be a non-empty LocalizedText on a confirm field')
      }
      if (field.rejectLabel !== undefined && parseNonEmptyLocalizedText(field.rejectLabel) === undefined) {
        failEvent('ask.upsert field.rejectLabel must be a non-empty LocalizedText on a confirm field')
      }
    }
    if (field.type === 'select' || field.type === 'choice') {
      if (
        (field.options ?? []).some(
          (opt) =>
            parseNonEmptyLocalizedText(opt.label) === undefined ||
            (opt.description !== undefined && parseLocalizedText(opt.description) === undefined),
        )
      ) {
        failEvent(
          `ask.upsert ${field.type} option label must be a non-empty LocalizedText (and description, when set, a valid LocalizedText)`,
        )
      }
    }
  }
  return ask
}

type CoreEventAssembler = (source: Record<string, unknown> | undefined) => HelmxEvent

const transientOnly = (eventType: string, method: string): CoreEventAssembler => () =>
  failEvent(`${eventType} is transient and cannot enter the durable EventHub.publish stream (use ${method})`)

/** Table-driven core event assemblers; custom/unknown event types pass through outside this table. */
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
    const parsed = parseEventShape(
      VALIDATORS.conversationEntry,
      source,
      'conversation.entry requires { conversationId: integer, entry: { id: string, kind: string, taskId?: positive integer } }',
    )
    return { type: 'conversation.entry', conversationId: parsed.conversationId, entry: parsed.entry }
  },
  'conversation.live': transientOnly('conversation.live', 'publishTransientLive'),
  'conversation.stream': transientOnly('conversation.stream', 'dispatchTransientStream'),
  'conversation.turn_context': transientOnly('conversation.turn_context', 'dispatchTransientTurnContext'),
  'ask.upsert': (source) => ({
    type: 'ask.upsert',
    ask: assertAskSpecShape(source?.['ask'] ?? source),
  }),
  'ask.resolved': (source) => {
    const parsed = parseEventShape(VALIDATORS.askResolved, source, 'ask.resolved requires string askId and valid status')
    return {
      type: 'ask.resolved',
      askId: parsed.askId,
      status: parsed.status,
      ...(parsed.answers !== undefined ? { answers: parsed.answers } : {}),
    }
  },
  'plugin.changed': (source) => {
    const parsed = parseEventShape(
      VALIDATORS.pluginChanged,
      source,
      'plugin.changed requires { plugin: PluginSummary; ui: PluginUiContribution[] } (ui is [] when disabled/uninstalled)',
    )
    return { type: 'plugin.changed', plugin: parsed.plugin, ui: parsed.ui }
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
    return { type: 'node.changed', node: parsed.node, ...(parsed.removed !== undefined ? { removed: parsed.removed } : {}) }
  },
  'profile.changed': (source) => {
    const parsed = parseEventShape(
      VALIDATORS.profileChanged,
      source,
      'profile.changed requires { profile: Profile (non-empty id); removed?: boolean }',
    )
    return {
      type: 'profile.changed',
      profile: parsed.profile,
      ...(parsed.removed !== undefined ? { removed: parsed.removed } : {}),
    }
  },
  'templates.changed': (source) => {
    const parsed = parseEventShape(
      VALIDATORS.templatesChanged,
      source,
      'templates.changed requires { template: PromptTemplate (non-empty id/label); removed?: boolean }',
    )
    return {
      type: 'templates.changed',
      template: parsed.template,
      ...(parsed.removed !== undefined ? { removed: parsed.removed } : {}),
    }
  },
  'ui_preferences.changed': (source) => {
    const parsed = parseEventShape(
      VALIDATORS.uiPreferencesChanged,
      source,
      'ui_preferences.changed requires { preferences: UiPreferences }',
    )
    return {
      type: 'ui_preferences.changed',
      preferences: parsed.preferences,
    }
  },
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
      ...(parsed.body !== undefined ? { body: parsed.body } : {}),
      ...(parsed.conversationId !== undefined ? { conversationId: parsed.conversationId } : {}),
      ...(parsed.view !== undefined ? { view: parsed.view } : {}),
      ...(parsed.tag !== undefined ? { tag: parsed.tag } : {}),
      ...(parsed.browser !== undefined ? { browser: parsed.browser } : {}),
      ...(parsed.suppressWhenViewing !== undefined ? { suppressWhenViewing: parsed.suppressWhenViewing } : {}),
    }
  },
}

/**
 * Assemble (type, payload) into a protocol HelmxEvent with recursive JSON redaction; unknown types pass
 * through verbatim as CustomHelmxEvent. Invalid JSON values or mismatched core shapes throw `500 invalid_event`.
 */
export function assembleHelmxEvent(type: string, payload: unknown, redact: (text: string) => string): HelmxEvent {
  if (typeof type !== 'string' || type.length === 0) failEvent('event type must be a non-empty string')
  const redacted = redactJsonValue(payload, (t) => redact(t), { stripUndefined: 'object-proto-only' })
  const record = redacted !== null && typeof redacted === 'object' ? (redacted as Record<string, unknown>) : undefined
  const envelope = record !== undefined && record['type'] === type ? record : undefined
  const assembler = Object.hasOwn(CORE_EVENT_ASSEMBLERS, type) ? CORE_EVENT_ASSEMBLERS[type] : undefined
  if (assembler !== undefined) return assembler(envelope ?? record)
  const custom: CustomHelmxEvent = { type: String(type), payload: redacted }
  return custom
}

/** Boundary validation for `plugin.session_doc.updated` payloads (used by `SessionDocEventHub.dispatch`). */
export function assertSessionDocUpdateShape(payload: unknown): PublicPluginSessionDoc {
  const source = (payload ?? undefined) as { doc?: unknown } | undefined
  return parseEventShape(
    VALIDATORS.sessionDocUpdate,
    source?.['doc'],
    'plugin.session_doc.updated requires { pluginId: string; name: string; conversationId: number; value }-shaped doc',
  )
}

/** Transient `conversation.live` boundary validation and secret redaction (memoizes large duplicate strings). */
export function validateAndRedactConversationLive(
  payload: unknown,
  redact: (text: string) => string,
): ConversationLive {
  const largeStringCache = new Map<string, string>()
  const memoizedRedact = (text: string): string => {
    if (text.length < 128) return redact(text)
    const hit = largeStringCache.get(text)
    if (hit !== undefined) return hit
    const out = redact(text)
    largeStringCache.set(text, out)
    return out
  }
  const redacted = redactJsonValue(payload, memoizedRedact, { stripUndefined: 'object-proto-only' })
  return parseEventShape(
    VALIDATORS.conversationLive,
    redacted,
    'conversation.live requires a { conversationId, text, tools, updatedAt, generation? }-shaped live payload',
  )
}

/** In-process `conversation.stream` boundary validation (finite bounds and `0 <= cjkChars <= chars`). */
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
  if (parsed.kind === 'block_start' && parsed.cjkChars !== undefined) {
    if (parsed.chars === undefined || parsed.cjkChars > parsed.chars) {
      failEvent('conversation.stream block_start requires chars >= cjkChars >= 0')
    }
  }
  if (parsed.kind === 'delta' && parsed.cjkChars > parsed.chars) {
    failEvent('conversation.stream delta requires chars >= cjkChars >= 0')
  }
  return parsed
}

/** In-process `conversation.turn_context` boundary validation (SHA-256 digests, tool count & section char sum). */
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
