/**
 * Server-only TypeBox schemas for kernel event payload boundary validation.
 * Exported ONLY from `@helmx/protocol` (never `@helmx/protocol/browser`).
 */
import { Type, type TProperties, type TSchema } from 'typebox'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { SIDEBAR_VIEWS_PREFERENCE_SCHEMA, TB } from './typebox-primitives.js'

const STREAM_BLOCK_TYPE = Type.Enum(['text', 'thinking', 'toolCall'] as const)
const STREAM_POSITIVE_OUTPUT = Type.Number({ exclusiveMinimum: 0 })
const STREAM_NON_NEGATIVE_TIME = Type.Number({ minimum: 0 })

const LIVE_CONTENT_BLOCK_SCHEMA = Type.Union([
  TB.strictObj({ type: Type.Literal('text'), text: Type.String() }),
  TB.strictObj({ type: Type.Literal('thinking'), thinking: Type.String() }),
  TB.strictObj({ type: Type.Literal('toolCall'), name: Type.String(), arguments: Type.Optional(Type.Unknown()) }),
])

const LIVE_GENERATION_MODEL_SCHEMA = TB.strictObj({
  provider: TB.nonEmpty,
  model: TB.nonEmpty,
  thinkingLevel: Type.Optional(TB.nonEmpty),
})

const LIVE_GENERATION_SCHEMA = TB.strictObj({
  taskId: Type.Integer({ minimum: 1 }),
  attempt: Type.Integer({ minimum: 1 }),
  model: Type.Optional(LIVE_GENERATION_MODEL_SCHEMA),
  message: Type.Optional(
    TB.strictObj({
      content: Type.Array(LIVE_CONTENT_BLOCK_SCHEMA),
      usage: Type.Optional(TB.strictObj({ output: STREAM_POSITIVE_OUTPUT })),
    }),
  ),
})

const CONVERSATION_LIVE_SCHEMA = Type.Object({
  conversationId: TB.safePosInt,
  text: Type.String(),
  tools: Type.Array(Type.Unknown()),
  updatedAt: Type.Number(),
  thinking: Type.Optional(Type.String()),
  queuedInputs: Type.Optional(Type.Array(Type.Unknown())),
  generation: Type.Optional(LIVE_GENERATION_SCHEMA),
  rev: Type.Optional(TB.safePosInt),
})

const streamVariant = <K extends string, E extends TProperties>(kind: K, extra: E) =>
  TB.strictObj({
    type: Type.Literal('conversation.stream'),
    kind: Type.Literal(kind),
    conversationId: TB.safePosInt,
    taskId: TB.safePosInt,
    attempt: TB.safePosInt,
    ...extra,
    at: STREAM_NON_NEGATIVE_TIME,
  })

const CONVERSATION_STREAM_SCHEMA = Type.Union([
  streamVariant('request_start', {}),
  streamVariant('block_start', {
    blockType: STREAM_BLOCK_TYPE,
    chars: Type.Optional(TB.safeNonNegInt),
    cjkChars: Type.Optional(TB.safeNonNegInt),
    usageOutput: Type.Optional(STREAM_POSITIVE_OUTPUT),
  }),
  streamVariant('delta', {
    blockType: STREAM_BLOCK_TYPE,
    chars: TB.safeNonNegInt,
    cjkChars: TB.safeNonNegInt,
    usageOutput: Type.Optional(STREAM_POSITIVE_OUTPUT),
  }),
  streamVariant('block_end', {
    blockType: STREAM_BLOCK_TYPE,
    usageOutput: Type.Optional(STREAM_POSITIVE_OUTPUT),
  }),
  streamVariant('response_end', {
    stopReason: TB.nonEmpty,
    usageOutput: Type.Optional(STREAM_POSITIVE_OUTPUT),
  }),
])

const TURN_CONTEXT_SECTION_SCHEMA = TB.strictObj({
  id: TB.nonEmpty,
  chars: TB.safeNonNegInt,
  sha256: TB.sha256Hex,
  tone: Type.Optional(Type.Literal('warn')),
})

const CONVERSATION_TURN_CONTEXT_SCHEMA = TB.strictObj({
  type: Type.Literal('conversation.turn_context'),
  conversationId: TB.safePosInt,
  taskId: TB.safePosInt,
  attempt: TB.safePosInt,
  model: TB.nonEmpty,
  at: STREAM_NON_NEGATIVE_TIME,
  baseSystemChars: TB.safeNonNegInt,
  baseSystemSha256: TB.sha256Hex,
  sections: Type.Array(TURN_CONTEXT_SECTION_SCHEMA),
  sectionsChars: TB.safeNonNegInt,
  sectionsSha256: TB.sha256Hex,
  toolCount: TB.safeNonNegInt,
  toolNames: Type.Array(TB.nonEmpty),
  toolsChars: TB.safeNonNegInt,
  toolsSha256: TB.sha256Hex,
  prefixSha256: TB.sha256Hex,
  historyMessageCount: TB.safeNonNegInt,
  historyChars: TB.safeNonNegInt,
  historyEstimatedTokens: TB.safeNonNegInt,
  totalEstimatedTokens: TB.safeNonNegInt,
})

const localizedTextOf = <S extends TSchema>(str: S) =>
  Type.Union([str, TB.strictObj({ en: Type.Optional(str), 'zh-CN': Type.Optional(str) }, { minProperties: 1 })])

const LOCALIZED_TEXT_SCHEMA = localizedTextOf(Type.String())
const NON_EMPTY_LOCALIZED_TEXT_SCHEMA = localizedTextOf(TB.nonEmpty)

const ASK_FIELD_OPTION_SCHEMA = Type.Object({
  label: NON_EMPTY_LOCALIZED_TEXT_SCHEMA,
  value: TB.nonEmpty,
  description: Type.Optional(LOCALIZED_TEXT_SCHEMA),
  recommended: Type.Optional(Type.Boolean()),
})

const ASK_FIELD_BASE = {
  name: Type.String(),
  label: NON_EMPTY_LOCALIZED_TEXT_SCHEMA,
  required: Type.Optional(Type.Boolean()),
}

const askFieldVariant = <K extends string, E extends TProperties>(type: K, extra: E) =>
  TB.strictObj({ ...ASK_FIELD_BASE, type: Type.Literal(type), ...extra })

const ASK_FIELD_SCHEMA = Type.Union([
  askFieldVariant('text', {
    defaultValue: Type.Optional(Type.String()),
    multiline: Type.Optional(Type.Boolean()),
    placeholder: Type.Optional(LOCALIZED_TEXT_SCHEMA),
  }),
  askFieldVariant('select', {
    options: Type.Array(ASK_FIELD_OPTION_SCHEMA, { minItems: 1 }),
    defaultValue: Type.Optional(Type.String()),
  }),
  askFieldVariant('confirm', {
    defaultValue: Type.Optional(Type.String()),
    confirmLabel: Type.Optional(NON_EMPTY_LOCALIZED_TEXT_SCHEMA),
    rejectLabel: Type.Optional(NON_EMPTY_LOCALIZED_TEXT_SCHEMA),
  }),
  askFieldVariant('choice', {
    options: Type.Array(ASK_FIELD_OPTION_SCHEMA, { minItems: 1 }),
    defaultValue: Type.Optional(Type.Union([Type.String(), Type.Array(TB.nonEmpty)])),
    multiple: Type.Optional(Type.Boolean()),
    allowCustom: Type.Optional(Type.Boolean()),
    placeholder: Type.Optional(LOCALIZED_TEXT_SCHEMA),
  }),
  askFieldVariant('model', {
    defaultValue: Type.Optional(Type.String()),
    thinkingLevelField: Type.Optional(TB.nonWhitespace),
  }),
])

const ASK_SPEC_SCHEMA = Type.Object({
  id: TB.nonEmpty,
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
})

const NODE_AUTO_UPGRADE_SCHEMA = Type.Object({
  status: Type.Enum(['pending', 'upgrading', 'failed', 'source_skipped', 'unknown_mode', 'not_supported'] as const),
  targetVersion: TB.nonEmpty,
  attempts: TB.safeNonNegInt,
  updatedAt: Type.Number(),
  nextRetryAt: Type.Optional(Type.Number()),
  exhausted: Type.Optional(Type.Boolean()),
  reason: Type.Optional(Type.String()),
})

export const EVENT_PAYLOAD_SCHEMAS = Object.freeze({
  conversationSummary: CONVERSATION_DTO_SCHEMAS.summary,
  conversationLive: CONVERSATION_LIVE_SCHEMA,
  conversationStream: CONVERSATION_STREAM_SCHEMA,
  conversationTurnContext: CONVERSATION_TURN_CONTEXT_SCHEMA,
  askSpec: ASK_SPEC_SCHEMA,
  conversationDeleted: Type.Object({ conversationId: Type.Integer() }),
  conversationEntry: Type.Object({
    conversationId: Type.Integer(),
    entry: Type.Object({ id: Type.String(), kind: Type.String(), taskId: Type.Optional(Type.Integer({ minimum: 1 })) }),
  }),
  askResolved: Type.Object({
    askId: Type.String(),
    status: Type.Enum(['answered', 'cancelled', 'superseded'] as const),
    answers: Type.Optional(TB.dictOf(Type.Union([Type.String(), Type.Array(Type.String())]))),
  }),
  pluginChanged: Type.Object({ plugin: Type.Object({ id: Type.String() }), ui: Type.Array(Type.Unknown()) }),
  pluginDocUpdated: Type.Object({
    doc: Type.Object({ pluginId: Type.String(), name: Type.String(), value: Type.Unknown() }),
  }),
  nodeChanged: Type.Object({
    node: Type.Object({
      id: TB.nonEmpty,
      kind: Type.Enum(['local', 'byom'] as const),
      online: Type.Boolean(),
      installMode: Type.Optional(Type.Enum(['source', 'release'] as const)),
      autoUpgrade: Type.Optional(NODE_AUTO_UPGRADE_SCHEMA),
    }),
    removed: Type.Optional(Type.Boolean()),
  }),
  profileChanged: Type.Object({
    profile: Type.Object({
      id: TB.nonEmpty,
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
  templatesChanged: Type.Object({
    template: Type.Object({
      id: TB.nonEmpty,
      label: TB.nonEmpty,
      prompt: Type.String(),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.String()),
    }),
    removed: Type.Optional(Type.Boolean()),
  }),
  uiPreferencesChanged: Type.Object({ preferences: TB.strictObj({ sidebarViews: SIDEBAR_VIEWS_PREFERENCE_SCHEMA }) }),
  notification: Type.Object({
    level: Type.Enum(['info', 'warning', 'error'] as const),
    title: NON_EMPTY_LOCALIZED_TEXT_SCHEMA,
    body: Type.Optional(LOCALIZED_TEXT_SCHEMA),
    conversationId: Type.Optional(Type.Integer()),
    view: Type.Optional(TB.nonEmpty),
    tag: Type.Optional(TB.nonEmpty),
    browser: Type.Optional(Type.Boolean()),
    suppressWhenViewing: Type.Optional(Type.Boolean()),
  }),
  sessionDocUpdate: Type.Object({
    pluginId: TB.nonEmpty,
    name: TB.nonEmpty,
    conversationId: TB.safePosInt,
    value: Type.Unknown(),
    deleted: Type.Optional(Type.Literal(true)),
  }),
})
