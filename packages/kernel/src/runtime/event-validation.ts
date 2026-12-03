/**
 * Event payload boundary validation (pure functions split out from events.ts for isolated unit testing).
 *
 * Discipline (original semantics preserved):
 * - Publish side performs unified JSON validation + redaction (both strings and keys are redacted); invalid payloads
 *   throw HelmxError immediately without silent fallbacks. Core types accept either a raw payload or a full event envelope
 *   (e.g., PluginHost emitEvent('plugin.changed', {type, plugin})), unwrapping envelopes without double-nesting.
 *   Unknown event types pass through verbatim as CustomHelmxEvent {type, payload} without masquerading as notifications.
 * - "May be omitted, must never be wrong": optional fields are validated whenever present via precompiled TypeBox
 *   schemas + explicit semantic checks and fail rather than being silently coerced.
 * - `conversation.upsert` validates the shared `ConversationSummary` DTO schema (`CONVERSATION_DTO_SCHEMAS`,
 *   the same base the hook payload validators use), so the two boundaries cannot drift apart again.
 */
import { Type, type Static, type TSchema } from 'typebox'
import { Compile, type Validator } from 'typebox/compile'
import type { TLocalizedValidationError } from 'typebox/error'
import { CONVERSATION_DTO_SCHEMAS, HelmxError, parseLocalizedText, parseNonEmptyLocalizedText } from '@helmx/protocol'
import type {
  AskAnswers,
  AskSpec,
  ConversationEntry,
  ConversationLive,
  ConversationStreamEvent,
  ConversationSummary,
  ConversationTurnContextEvent,
  CustomHelmxEvent,
  HelmxEvent,
  HelmxSnapshot,
  NodeInfo,
  Profile,
  PromptTemplate,
  PublicPluginDoc,
  PublicPluginSessionDoc,
} from '@helmx/protocol'
import { redactJsonValue } from '../redact.js'
import { stripUndefinedProperties } from '../shared/json.js'

const NonEmptyString = Type.String({ minLength: 1 })
const SafePositiveInt = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const SafeNonNegativeInt = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })

/**
 * Recursively strip optional fields whose value is undefined.
 * Recurses only into `Object.prototype` objects and arrays; all other values are returned verbatim
 * so `redactJsonValue` rejects them explicitly at the JSON boundary without silent conversion.
 */
export function pruneUndefined(value: unknown, visiting: WeakSet<object>): unknown {
  return stripUndefinedProperties(value, {
    seen: visiting,
    objectFilter: 'object-proto-only',
    onCycle: 'keep',
  })
}

function formatTypeBoxErrors(errors: readonly TLocalizedValidationError[]): string {
  if (errors.length === 0) return 'invalid shape'
  return errors
    .slice(0, 5)
    .map((e) => `${e.instancePath || '(root)'} ${e.message}`.trim())
    .join('; ')
}

function parseEventShape<T extends TSchema>(
  validator: Validator<Record<string, never>, T>,
  value: unknown,
  what: string,
): Static<T> {
  if (!validator.Check(value)) {
    throw new HelmxError('invalid_event', `${what}: ${formatTypeBoxErrors(validator.Errors(value))}`, 500)
  }
  return value as Static<T>
}

// ---------------------------------------------------------------------------
// Precompiled TypeBox event payload schemas
// ---------------------------------------------------------------------------

const CONVERSATION_SUMMARY_CHECKER = Compile(CONVERSATION_DTO_SCHEMAS.summary)

const LIVE_CONTENT_BLOCK_SCHEMA = Type.Union([
  Type.Object({ type: Type.Literal('text'), text: Type.String() }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('thinking'), thinking: Type.String() }, { additionalProperties: false }),
  Type.Object(
    { type: Type.Literal('toolCall'), name: Type.String(), arguments: Type.Optional(Type.Unknown()) },
    { additionalProperties: false },
  ),
])

const LIVE_GENERATION_SCHEMA = Type.Object(
  {
    taskId: Type.Integer({ minimum: 1 }),
    attempt: Type.Integer({ minimum: 1 }),
    message: Type.Optional(
      Type.Object(
        {
          content: Type.Array(LIVE_CONTENT_BLOCK_SCHEMA),
          usage: Type.Optional(
            Type.Object({ output: Type.Number({ exclusiveMinimum: 0 }) }, { additionalProperties: false }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
)

const CONVERSATION_LIVE_CHECKER = Compile(
  Type.Object({
    conversationId: SafePositiveInt,
    text: Type.String(),
    tools: Type.Array(Type.Unknown()),
    updatedAt: Type.Number(),
    thinking: Type.Optional(Type.String()),
    queuedInputs: Type.Optional(Type.Array(Type.Unknown())),
    generation: Type.Optional(LIVE_GENERATION_SCHEMA),
    rev: Type.Optional(SafePositiveInt),
  }),
)

const STREAM_BLOCK_TYPE_SCHEMA = Type.Enum(['text', 'thinking', 'toolCall'] as const)
const STREAM_POSITIVE_OUTPUT_SCHEMA = Type.Number({ exclusiveMinimum: 0 })
const STREAM_NON_NEGATIVE_TIME_SCHEMA = Type.Number({ minimum: 0 })

const CONVERSATION_STREAM_CHECKER = Compile(
  Type.Union([
    Type.Object(
      {
        type: Type.Literal('conversation.stream'),
        kind: Type.Literal('request_start'),
        conversationId: SafePositiveInt,
        taskId: SafePositiveInt,
        attempt: SafePositiveInt,
        at: STREAM_NON_NEGATIVE_TIME_SCHEMA,
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        type: Type.Literal('conversation.stream'),
        kind: Type.Literal('block_start'),
        conversationId: SafePositiveInt,
        taskId: SafePositiveInt,
        attempt: SafePositiveInt,
        blockType: STREAM_BLOCK_TYPE_SCHEMA,
        chars: Type.Optional(SafeNonNegativeInt),
        cjkChars: Type.Optional(SafeNonNegativeInt),
        usageOutput: Type.Optional(STREAM_POSITIVE_OUTPUT_SCHEMA),
        at: STREAM_NON_NEGATIVE_TIME_SCHEMA,
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        type: Type.Literal('conversation.stream'),
        kind: Type.Literal('delta'),
        conversationId: SafePositiveInt,
        taskId: SafePositiveInt,
        attempt: SafePositiveInt,
        blockType: STREAM_BLOCK_TYPE_SCHEMA,
        chars: SafeNonNegativeInt,
        cjkChars: SafeNonNegativeInt,
        usageOutput: Type.Optional(STREAM_POSITIVE_OUTPUT_SCHEMA),
        at: STREAM_NON_NEGATIVE_TIME_SCHEMA,
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        type: Type.Literal('conversation.stream'),
        kind: Type.Literal('block_end'),
        conversationId: SafePositiveInt,
        taskId: SafePositiveInt,
        attempt: SafePositiveInt,
        blockType: STREAM_BLOCK_TYPE_SCHEMA,
        usageOutput: Type.Optional(STREAM_POSITIVE_OUTPUT_SCHEMA),
        at: STREAM_NON_NEGATIVE_TIME_SCHEMA,
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        type: Type.Literal('conversation.stream'),
        kind: Type.Literal('response_end'),
        conversationId: SafePositiveInt,
        taskId: SafePositiveInt,
        attempt: SafePositiveInt,
        stopReason: NonEmptyString,
        usageOutput: Type.Optional(STREAM_POSITIVE_OUTPUT_SCHEMA),
        at: STREAM_NON_NEGATIVE_TIME_SCHEMA,
      },
      { additionalProperties: false },
    ),
  ]),
)

const Sha256Hex = Type.String({ pattern: '^[0-9a-f]{64}$' })

const TURN_CONTEXT_SECTION_SCHEMA = Type.Object(
  {
    id: NonEmptyString,
    chars: SafeNonNegativeInt,
    sha256: Sha256Hex,
    tone: Type.Optional(Type.Literal('warn')),
  },
  { additionalProperties: false },
)

const CONVERSATION_TURN_CONTEXT_CHECKER = Compile(
  Type.Object(
    {
      type: Type.Literal('conversation.turn_context'),
      conversationId: SafePositiveInt,
      taskId: SafePositiveInt,
      attempt: SafePositiveInt,
      model: NonEmptyString,
      at: STREAM_NON_NEGATIVE_TIME_SCHEMA,
      baseSystemChars: SafeNonNegativeInt,
      baseSystemSha256: Sha256Hex,
      sections: Type.Array(TURN_CONTEXT_SECTION_SCHEMA),
      sectionsChars: SafeNonNegativeInt,
      sectionsSha256: Sha256Hex,
      toolCount: SafeNonNegativeInt,
      toolNames: Type.Array(NonEmptyString),
      toolsChars: SafeNonNegativeInt,
      toolsSha256: Sha256Hex,
      prefixSha256: Sha256Hex,
      historyMessageCount: SafeNonNegativeInt,
      historyChars: SafeNonNegativeInt,
      historyEstimatedTokens: SafeNonNegativeInt,
      totalEstimatedTokens: SafeNonNegativeInt,
    },
    { additionalProperties: false },
  ),
)

const LOCALIZED_TEXT_SCHEMA = Type.Union([
  Type.String(),
  Type.Object(
    {
      en: Type.Optional(Type.String()),
      'zh-CN': Type.Optional(Type.String()),
    },
    { additionalProperties: false, minProperties: 1 },
  ),
])
const NON_EMPTY_LOCALIZED_TEXT_SCHEMA = Type.Union([
  NonEmptyString,
  Type.Object(
    {
      en: Type.Optional(NonEmptyString),
      'zh-CN': Type.Optional(NonEmptyString),
    },
    { additionalProperties: false, minProperties: 1 },
  ),
])

const ASK_FIELD_SCHEMA = Type.Object({
  name: Type.String(),
  label: NON_EMPTY_LOCALIZED_TEXT_SCHEMA,
  type: Type.Enum(['text', 'select', 'confirm', 'choice', 'model'] as const),
  options: Type.Optional(
    Type.Array(
      Type.Object({
        label: NON_EMPTY_LOCALIZED_TEXT_SCHEMA,
        value: NonEmptyString,
        description: Type.Optional(LOCALIZED_TEXT_SCHEMA),
        recommended: Type.Optional(Type.Boolean()),
      }),
    ),
  ),
  required: Type.Optional(Type.Boolean()),
  defaultValue: Type.Optional(Type.Union([Type.String(), Type.Array(NonEmptyString)])),
  multiple: Type.Optional(Type.Boolean()),
  allowCustom: Type.Optional(Type.Boolean()),
  multiline: Type.Optional(Type.Boolean()),
  placeholder: Type.Optional(LOCALIZED_TEXT_SCHEMA),
  confirmLabel: Type.Optional(NON_EMPTY_LOCALIZED_TEXT_SCHEMA),
  rejectLabel: Type.Optional(NON_EMPTY_LOCALIZED_TEXT_SCHEMA),
  thinkingLevelField: Type.Optional(NonEmptyString),
})

const ASK_SPEC_CHECKER = Compile(
  Type.Object({
    id: NonEmptyString,
    conversationId: Type.Integer(),
    kind: Type.Optional(Type.Enum(['question', 'approval'] as const)),
    title: NON_EMPTY_LOCALIZED_TEXT_SCHEMA,
    fields: Type.Array(ASK_FIELD_SCHEMA, { minItems: 1 }),
    status: Type.Enum(['pending', 'answered', 'cancelled', 'superseded'] as const),
    createdAt: Type.Number(),
    ownerPluginId: Type.Optional(Type.String()),
    description: Type.Optional(LOCALIZED_TEXT_SCHEMA),
    hint: Type.Optional(LOCALIZED_TEXT_SCHEMA),
    expectedStateSeq: Type.Optional(Type.Integer()),
  }),
)

function assertAskSpecShape(value: unknown): AskSpec {
  const ask = parseEventShape(
    ASK_SPEC_CHECKER,
    value,
    'ask.upsert requires an AskSpec-shaped ask (id/conversationId/title/fields/status/createdAt)',
  )
  if (parseNonEmptyLocalizedText(ask.title) === undefined) {
    throw new HelmxError(
      'invalid_event',
      'ask.upsert requires a non-empty LocalizedText title (no blank strings or blank locale entries)',
      500,
    )
  }
  if (ask.description !== undefined && parseLocalizedText(ask.description) === undefined) {
    throw new HelmxError('invalid_event', 'ask.upsert description must be a valid LocalizedText', 500)
  }
  if (ask.hint !== undefined && parseLocalizedText(ask.hint) === undefined) {
    throw new HelmxError('invalid_event', 'ask.upsert hint must be a valid LocalizedText', 500)
  }
  for (const field of ask.fields) {
    if (parseNonEmptyLocalizedText(field.label) === undefined) {
      throw new HelmxError(
        'invalid_event',
        'ask.upsert field.label must be a non-empty LocalizedText (no blank strings or blank locale entries)',
        500,
      )
    }
    if (field.multiple !== undefined && field.type !== 'choice') {
      throw new HelmxError('invalid_event', 'ask.upsert field.multiple is only allowed on choice fields', 500)
    }
    if (field.allowCustom !== undefined && field.type !== 'choice') {
      throw new HelmxError('invalid_event', 'ask.upsert field.allowCustom is only allowed on choice fields', 500)
    }
    if (field.multiline !== undefined && field.type !== 'text') {
      throw new HelmxError('invalid_event', 'ask.upsert field.multiline is only allowed on text fields', 500)
    }
    if (field.placeholder !== undefined) {
      if (field.type !== 'text' && !(field.type === 'choice' && field.allowCustom === true)) {
        throw new HelmxError(
          'invalid_event',
          'ask.upsert field.placeholder is only allowed on text or allowCustom choice fields',
          500,
        )
      }
      if (parseLocalizedText(field.placeholder) === undefined) {
        throw new HelmxError('invalid_event', 'ask.upsert field.placeholder must be a valid LocalizedText', 500)
      }
    }
    if (field.confirmLabel !== undefined) {
      if (field.type !== 'confirm' || parseNonEmptyLocalizedText(field.confirmLabel) === undefined) {
        throw new HelmxError(
          'invalid_event',
          'ask.upsert field.confirmLabel must be a non-empty LocalizedText on a confirm field',
          500,
        )
      }
    }
    if (field.rejectLabel !== undefined) {
      if (field.type !== 'confirm' || parseNonEmptyLocalizedText(field.rejectLabel) === undefined) {
        throw new HelmxError(
          'invalid_event',
          'ask.upsert field.rejectLabel must be a non-empty LocalizedText on a confirm field',
          500,
        )
      }
    }
    if (field.defaultValue !== undefined) {
      if (Array.isArray(field.defaultValue)) {
        if (!(field.type === 'choice' && field.multiple === true)) {
          throw new HelmxError(
            'invalid_event',
            'ask.upsert array defaultValue is only allowed on multi-choice fields',
            500,
          )
        }
      }
    }
    if (field.thinkingLevelField !== undefined && (field.type !== 'model' || field.thinkingLevelField.trim() === '')) {
      throw new HelmxError(
        'invalid_event',
        'ask.upsert field.thinkingLevelField must be a non-empty string on a model field',
        500,
      )
    }
    if (field.type === 'select' || field.type === 'choice') {
      if (!field.options || field.options.length === 0) {
        throw new HelmxError(
          'invalid_event',
          `ask.upsert ${field.type} field requires non-empty options (consistent with createAsk validation)`,
          500,
        )
      }
      if (
        field.options.some(
          (opt) =>
            parseNonEmptyLocalizedText(opt.label) === undefined ||
            (opt.description !== undefined && parseLocalizedText(opt.description) === undefined),
        )
      ) {
        throw new HelmxError(
          'invalid_event',
          `ask.upsert ${field.type} option label must be a non-empty LocalizedText (and description, when set, a valid LocalizedText)`,
          500,
        )
      }
    }
  }
  return ask as unknown as AskSpec
}

const CONVERSATION_DELETED_CHECKER = Compile(Type.Object({ conversationId: Type.Integer() }))

const CONVERSATION_ENTRY_CHECKER = Compile(
  Type.Object({
    conversationId: Type.Integer(),
    entry: Type.Object({
      id: Type.String(),
      kind: Type.String(),
      taskId: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
  }),
)

const ASK_RESOLVED_CHECKER = Compile(
  Type.Object({
    askId: Type.String(),
    status: Type.Enum(['answered', 'cancelled', 'superseded'] as const),
    answers: Type.Optional(
      Type.Object({}, { additionalProperties: Type.Union([Type.String(), Type.Array(Type.String())]) }),
    ),
  }),
)

const PLUGIN_CHANGED_CHECKER = Compile(
  Type.Object({
    plugin: Type.Object({ id: Type.String() }),
    ui: Type.Array(Type.Unknown()),
  }),
)

const PLUGIN_DOC_UPDATED_CHECKER = Compile(
  Type.Object({
    doc: Type.Object({
      pluginId: Type.String(),
      name: Type.String(),
      value: Type.Unknown(),
    }),
  }),
)

const NODE_AUTO_UPGRADE_SCHEMA = Type.Object({
  status: Type.Enum(['pending', 'upgrading', 'failed', 'source_skipped', 'unknown_mode', 'not_supported'] as const),
  targetVersion: NonEmptyString,
  attempts: SafeNonNegativeInt,
  updatedAt: Type.Number(),
  nextRetryAt: Type.Optional(Type.Number()),
  exhausted: Type.Optional(Type.Boolean()),
  reason: Type.Optional(Type.String()),
})

const NODE_CHANGED_CHECKER = Compile(
  Type.Object({
    node: Type.Object({
      id: NonEmptyString,
      kind: Type.Enum(['local', 'byom'] as const),
      online: Type.Boolean(),
      installMode: Type.Optional(Type.Enum(['source', 'release'] as const)),
      autoUpgrade: Type.Optional(NODE_AUTO_UPGRADE_SCHEMA),
    }),
    removed: Type.Optional(Type.Boolean()),
  }),
)

/**
 * profile.changed shape: the profile payload itself is normalized by the platform Profile store before publishing
 * (same discipline as plugin.changed's loose plugin object); the checker pins the identity field and
 * the optional scalar/array fields that clients rely on ("may be omitted, must never be wrong").
 */
const PROFILE_CHANGED_CHECKER = Compile(
  Type.Object({
    profile: Type.Object({
      id: NonEmptyString,
      name: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.String()),
      nodeId: Type.Optional(Type.String()),
      cwd: Type.Optional(Type.String()),
      tags: Type.Optional(Type.Array(Type.String())),
      skills: Type.Optional(Type.Array(Type.String())),
      managedByPlugin: Type.Optional(Type.String()),
      restrictToCwd: Type.Optional(Type.Boolean()),
    }),
    removed: Type.Optional(Type.Boolean()),
  }),
)

const TEMPLATES_CHANGED_CHECKER = Compile(
  Type.Object({
    template: Type.Object({
      id: NonEmptyString,
      label: NonEmptyString,
      prompt: Type.String(),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.String()),
    }),
    removed: Type.Optional(Type.Boolean()),
  }),
)

const NOTIFICATION_CHECKER = Compile(
  Type.Object({
    level: Type.Enum(['info', 'warning', 'error'] as const),
    title: NonEmptyString,
    body: Type.Optional(Type.String()),
    conversationId: Type.Optional(Type.Integer()),
    view: Type.Optional(NonEmptyString),
  }),
)

const SESSION_DOC_UPDATE_CHECKER = Compile(
  Type.Object({
    pluginId: NonEmptyString,
    name: NonEmptyString,
    conversationId: SafePositiveInt,
    value: Type.Unknown(),
    deleted: Type.Optional(Type.Literal(true)),
  }),
)

type CoreEventAssembler = (source: Record<string, unknown> | undefined) => HelmxEvent

/** Table-driven core event assemblers; custom/unknown event types pass through outside this table. */
const CORE_EVENT_ASSEMBLERS: Readonly<Record<string, CoreEventAssembler>> = {
  'conversation.upsert': (source) => {
    const conversation = parseEventShape(
      CONVERSATION_SUMMARY_CHECKER,
      source?.['conversation'] ?? source,
      'conversation.upsert requires a ConversationSummary-shaped conversation',
    )
    return { type: 'conversation.upsert', conversation: conversation as unknown as ConversationSummary }
  },
  'conversation.deleted': (source) => {
    const parsed = parseEventShape(
      CONVERSATION_DELETED_CHECKER,
      source,
      'conversation.deleted requires numeric conversationId',
    )
    return { type: 'conversation.deleted', conversationId: parsed.conversationId }
  },
  'conversation.entry': (source) => {
    const parsed = parseEventShape(
      CONVERSATION_ENTRY_CHECKER,
      source,
      'conversation.entry requires { conversationId: integer, entry: { id: string, kind: string, taskId?: positive integer } }',
    )
    return { type: 'conversation.entry', conversationId: parsed.conversationId, entry: parsed.entry as ConversationEntry }
  },
  'conversation.live': () => {
    // Transient live frames bypass EventHub.publish / seq / replay ring; callers must use publishTransientLive().
    throw new HelmxError(
      'invalid_event',
      'conversation.live is transient and cannot enter the durable EventHub.publish stream (use publishTransientLive)',
      500,
    )
  },
  'conversation.stream': () => {
    // In-process stream facts bypass EventHub.publish / seq / replay ring / SSE; callers must use dispatchTransientStream().
    throw new HelmxError(
      'invalid_event',
      'conversation.stream is transient and cannot enter the durable EventHub.publish stream (use dispatchTransientStream)',
      500,
    )
  },
  'conversation.turn_context': () => {
    // In-process turn context facts bypass EventHub.publish / seq / replay ring / SSE; callers must use dispatchTransientTurnContext().
    throw new HelmxError(
      'invalid_event',
      'conversation.turn_context is transient and cannot enter the durable EventHub.publish stream (use dispatchTransientTurnContext)',
      500,
    )
  },
  'ask.upsert': (source) => ({
    type: 'ask.upsert',
    ask: assertAskSpecShape(source?.['ask'] ?? source),
  }),
  'ask.resolved': (source) => {
    const parsed = parseEventShape(ASK_RESOLVED_CHECKER, source, 'ask.resolved requires string askId and valid status')
    return {
      type: 'ask.resolved',
      askId: parsed.askId,
      status: parsed.status,
      ...(parsed.answers !== undefined ? { answers: parsed.answers as AskAnswers } : {}),
    }
  },
  'plugin.changed': (source) => {
    const parsed = parseEventShape(
      PLUGIN_CHANGED_CHECKER,
      source,
      'plugin.changed requires { plugin: PluginSummary; ui: PluginUiContribution[] } (ui is [] when disabled/uninstalled)',
    )
    return {
      type: 'plugin.changed',
      plugin: parsed.plugin as HelmxSnapshot['plugins'][number],
      ui: parsed.ui as HelmxSnapshot['ui'],
    }
  },
  'plugin.doc.updated': (source) => {
    const parsed = parseEventShape(
      PLUGIN_DOC_UPDATED_CHECKER,
      source,
      'plugin.doc.updated requires { pluginId: string; name: string; value }-shaped doc',
    )
    return { type: 'plugin.doc.updated', doc: parsed.doc as PublicPluginDoc }
  },
  'plugin.session_doc.updated': () => {
    // Defensive rejection on the global stream: session doc events belong exclusively on SessionDocEventHub.
    throw new HelmxError(
      'invalid_event',
      'plugin.session_doc.updated cannot enter the global event stream (dedicated session-doc SSE stream only)',
      500,
    )
  },
  'node.changed': (source) => {
    const parsed = parseEventShape(
      NODE_CHANGED_CHECKER,
      source,
      "node.changed requires { node: { id: string; kind: 'local' | 'byom'; online: boolean }; removed?: boolean }",
    )
    return {
      type: 'node.changed',
      node: parsed.node as NodeInfo,
      ...(parsed.removed !== undefined ? { removed: parsed.removed } : {}),
    }
  },
  'profile.changed': (source) => {
    const parsed = parseEventShape(
      PROFILE_CHANGED_CHECKER,
      source,
      "profile.changed requires { profile: Profile (non-empty id); removed?: boolean }",
    )
    return {
      type: 'profile.changed',
      profile: parsed.profile as Profile,
      ...(parsed.removed !== undefined ? { removed: parsed.removed } : {}),
    }
  },
  'templates.changed': (source) => {
    const parsed = parseEventShape(
      TEMPLATES_CHANGED_CHECKER,
      source,
      "templates.changed requires { template: PromptTemplate (non-empty id/label); removed?: boolean }",
    )
    return {
      type: 'templates.changed',
      template: parsed.template as PromptTemplate,
      ...(parsed.removed !== undefined ? { removed: parsed.removed } : {}),
    }
  },
  notification: (source) => {
    const parsed = parseEventShape(
      NOTIFICATION_CHECKER,
      source,
      "notification requires { level: 'info' | 'warning' | 'error'; title: non-empty string; body?: string; conversationId?: integer; view?: non-empty string }",
    )
    return {
      type: 'notification',
      level: parsed.level,
      title: parsed.title,
      ...(parsed.body !== undefined ? { body: parsed.body } : {}),
      ...(parsed.conversationId !== undefined ? { conversationId: parsed.conversationId } : {}),
      ...(parsed.view !== undefined ? { view: parsed.view } : {}),
    }
  },
}

/**
 * Assemble (type, payload) into a protocol HelmxEvent; prunes optional undefined values first, then applies recursive
 * JSON redaction across both string values and keys. Core types accept a raw payload or a full event envelope;
 * unknown types pass through verbatim as CustomHelmxEvent {type, payload} (never masquerading as notification);
 * any invalid JSON value (cycles, Date, Map, etc.) or mismatched core shape throws HelmxError with no silent fallback or coercion.
 */
export function assembleHelmxEvent(
  type: string,
  payload: unknown,
  redact: (text: string) => string,
): HelmxEvent {
  if (typeof type !== 'string' || type.length === 0) {
    throw new HelmxError('invalid_event', 'event type must be a non-empty string', 500)
  }
  const clean = pruneUndefined(payload, new WeakSet())
  const redacted = redactJsonValue(clean, (t) => redact(t))
  const record =
    redacted !== null && typeof redacted === 'object' ? (redacted as Record<string, unknown>) : undefined
  const envelope = record !== undefined && record['type'] === type ? record : undefined

  const assembler = Object.hasOwn(CORE_EVENT_ASSEMBLERS, type) ? CORE_EVENT_ASSEMBLERS[type] : undefined
  if (assembler !== undefined) {
    return assembler(envelope ?? record)
  }
  // CustomHelmxEvent: pass unknown types through verbatim without masquerading as notifications.
  const custom: CustomHelmxEvent = { type: String(type), payload: redacted }
  return custom
}

/**
 * Boundary validation for plugin.session_doc.updated payloads (used by SessionDocEventHub.dispatch):
 * validates the triple key and deleted constraint, returning the doc unchanged (redaction is handled by caller).
 */
export function assertSessionDocUpdateShape(payload: unknown): PublicPluginSessionDoc {
  const source = (payload ?? undefined) as { doc?: unknown } | undefined
  const doc = parseEventShape(
    SESSION_DOC_UPDATE_CHECKER,
    source?.['doc'],
    'plugin.session_doc.updated requires { pluginId: string; name: string; conversationId: number; value }-shaped doc',
  )
  return doc as PublicPluginSessionDoc
}

/**
 * Transient `conversation.live` boundary validation and secret redaction (shared by
 * `EventHub.publishTransientLive`). Prunes optional `undefined` fields, applies recursive
 * JSON redaction, and rejects malformed `ConversationLive` shapes without falling back.
 */
export function validateAndRedactConversationLive(
  payload: unknown,
  redact: (text: string) => string,
): ConversationLive {
  const clean = pruneUndefined(payload, new WeakSet())
  // Per-frame memo for large strings: `live.text` / `live.thinking` often share the exact string value
  // with `live.generation.message.content` blocks, so memoizing avoids running regex redaction twice.
  const largeStringCache = new Map<string, string>()
  const memoizedRedact = (text: string): string => {
    if (text.length < 128) return redact(text)
    const hit = largeStringCache.get(text)
    if (hit !== undefined) return hit
    const out = redact(text)
    largeStringCache.set(text, out)
    return out
  }
  const redacted = redactJsonValue(clean, memoizedRedact)
  const live = parseEventShape(
    CONVERSATION_LIVE_CHECKER,
    redacted,
    'conversation.live requires a { conversationId, text, tools, updatedAt, generation? }-shaped live payload',
  )
  return live as unknown as ConversationLive
}

/**
 * In-process `conversation.stream` boundary validation (used by `EventHub.dispatchTransientStream`).
 * Carries zero free-form content strings, so no regex redaction is needed; validates finite bounds
 * and `0 <= cjkChars <= chars`.
 */
export function validateConversationStreamEvent(payload: unknown): ConversationStreamEvent {
  const clean = pruneUndefined(payload, new WeakSet())
  const parsed = parseEventShape(
    CONVERSATION_STREAM_CHECKER,
    clean,
    'conversation.stream requires a valid content-free ConversationStreamEvent payload',
  ) as ConversationStreamEvent
  if (!Number.isFinite(parsed.at)) {
    throw new HelmxError('invalid_event', 'conversation.stream requires finite non-negative at', 500)
  }
  if ('usageOutput' in parsed && parsed.usageOutput !== undefined && !Number.isFinite(parsed.usageOutput)) {
    throw new HelmxError('invalid_event', 'conversation.stream usageOutput must be a finite positive number', 500)
  }
  if (parsed.kind === 'block_start' && parsed.cjkChars !== undefined) {
    if (parsed.chars === undefined || parsed.cjkChars > parsed.chars) {
      throw new HelmxError('invalid_event', 'conversation.stream block_start requires chars >= cjkChars >= 0', 500)
    }
  }
  if (parsed.kind === 'delta' && parsed.cjkChars > parsed.chars) {
    throw new HelmxError('invalid_event', 'conversation.stream delta requires chars >= cjkChars >= 0', 500)
  }
  return parsed
}

/**
 * In-process `conversation.turn_context` boundary validation (used by
 * `EventHub.dispatchTransientTurnContext`). Validates content-free metrics,
 * SHA-256 hex digests, `toolNames.length === toolCount`, and `sum(sections.chars) === sectionsChars`.
 */
export function validateConversationTurnContextEvent(payload: unknown): ConversationTurnContextEvent {
  const clean = pruneUndefined(payload, new WeakSet())
  const parsed = parseEventShape(
    CONVERSATION_TURN_CONTEXT_CHECKER,
    clean,
    'conversation.turn_context requires a valid content-free ConversationTurnContextEvent payload',
  ) as ConversationTurnContextEvent
  if (!Number.isFinite(parsed.at)) {
    throw new HelmxError('invalid_event', 'conversation.turn_context requires finite non-negative at', 500)
  }
  if (parsed.toolNames.length !== parsed.toolCount) {
    throw new HelmxError('invalid_event', 'conversation.turn_context requires toolNames.length === toolCount', 500)
  }
  const sectionsCharSum = parsed.sections.reduce((sum, s) => sum + s.chars, 0)
  if (sectionsCharSum !== parsed.sectionsChars) {
    throw new HelmxError(
      'invalid_event',
      'conversation.turn_context requires sectionsChars to equal sum of section chars',
      500,
    )
  }
  return parsed
}
