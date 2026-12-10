/**
 * Server-only TypeBox schemas for kernel event payload boundary validation.
 * Exported ONLY from `@helmx/protocol` (never `@helmx/protocol/browser`).
 */
import { Type } from 'typebox'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { MAX_SIDEBAR_VIEW_PREF_ENTRIES, SIDEBAR_VIEW_SCREEN_KEY_PATTERN } from './ui-preferences.js'

const NonEmptyString = Type.String({ minLength: 1 })
const NonWhitespaceString = Type.String({ pattern: /\S/.source })
const SafePositiveInt = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const SafeNonNegativeInt = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const Sha256Hex = Type.String({ pattern: '^[0-9a-f]{64}$' })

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

const CONVERSATION_LIVE_SCHEMA = Type.Object({
  conversationId: SafePositiveInt,
  text: Type.String(),
  tools: Type.Array(Type.Unknown()),
  updatedAt: Type.Number(),
  thinking: Type.Optional(Type.String()),
  queuedInputs: Type.Optional(Type.Array(Type.Unknown())),
  generation: Type.Optional(LIVE_GENERATION_SCHEMA),
  rev: Type.Optional(SafePositiveInt),
})

const STREAM_BLOCK_TYPE_SCHEMA = Type.Enum(['text', 'thinking', 'toolCall'] as const)
const STREAM_POSITIVE_OUTPUT_SCHEMA = Type.Number({ exclusiveMinimum: 0 })
const STREAM_NON_NEGATIVE_TIME_SCHEMA = Type.Number({ minimum: 0 })

const CONVERSATION_STREAM_SCHEMA = Type.Union([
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
])

const TURN_CONTEXT_SECTION_SCHEMA = Type.Object(
  {
    id: NonEmptyString,
    chars: SafeNonNegativeInt,
    sha256: Sha256Hex,
    tone: Type.Optional(Type.Literal('warn')),
  },
  { additionalProperties: false },
)

const CONVERSATION_TURN_CONTEXT_SCHEMA = Type.Object(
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

const ASK_FIELD_OPTION_SCHEMA = Type.Object({
  label: NON_EMPTY_LOCALIZED_TEXT_SCHEMA,
  value: NonEmptyString,
  description: Type.Optional(LOCALIZED_TEXT_SCHEMA),
  recommended: Type.Optional(Type.Boolean()),
})

const ASK_FIELD_BASE = {
  name: Type.String(),
  label: NON_EMPTY_LOCALIZED_TEXT_SCHEMA,
  required: Type.Optional(Type.Boolean()),
}

const ASK_FIELD_SCHEMA = Type.Union([
  Type.Object(
    {
      ...ASK_FIELD_BASE,
      type: Type.Literal('text'),
      defaultValue: Type.Optional(Type.String()),
      multiline: Type.Optional(Type.Boolean()),
      placeholder: Type.Optional(LOCALIZED_TEXT_SCHEMA),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...ASK_FIELD_BASE,
      type: Type.Literal('select'),
      options: Type.Array(ASK_FIELD_OPTION_SCHEMA, { minItems: 1 }),
      defaultValue: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...ASK_FIELD_BASE,
      type: Type.Literal('confirm'),
      defaultValue: Type.Optional(Type.String()),
      confirmLabel: Type.Optional(NON_EMPTY_LOCALIZED_TEXT_SCHEMA),
      rejectLabel: Type.Optional(NON_EMPTY_LOCALIZED_TEXT_SCHEMA),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...ASK_FIELD_BASE,
      type: Type.Literal('choice'),
      options: Type.Array(ASK_FIELD_OPTION_SCHEMA, { minItems: 1 }),
      defaultValue: Type.Optional(Type.Union([Type.String(), Type.Array(NonEmptyString)])),
      multiple: Type.Optional(Type.Boolean()),
      allowCustom: Type.Optional(Type.Boolean()),
      placeholder: Type.Optional(LOCALIZED_TEXT_SCHEMA),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...ASK_FIELD_BASE,
      type: Type.Literal('model'),
      defaultValue: Type.Optional(Type.String()),
      thinkingLevelField: Type.Optional(NonWhitespaceString),
    },
    { additionalProperties: false },
  ),
])

const ASK_SPEC_SCHEMA = Type.Object({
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
})

const CONVERSATION_DELETED_SCHEMA = Type.Object({ conversationId: Type.Integer() })

const CONVERSATION_ENTRY_SCHEMA = Type.Object({
  conversationId: Type.Integer(),
  entry: Type.Object({
    id: Type.String(),
    kind: Type.String(),
    taskId: Type.Optional(Type.Integer({ minimum: 1 })),
  }),
})

const ASK_RESOLVED_SCHEMA = Type.Object({
  askId: Type.String(),
  status: Type.Enum(['answered', 'cancelled', 'superseded'] as const),
  answers: Type.Optional(
    Type.Object({}, { additionalProperties: Type.Union([Type.String(), Type.Array(Type.String())]) }),
  ),
})

const PLUGIN_CHANGED_SCHEMA = Type.Object({
  plugin: Type.Object({ id: Type.String() }),
  ui: Type.Array(Type.Unknown()),
})

const PLUGIN_DOC_UPDATED_SCHEMA = Type.Object({
  doc: Type.Object({
    pluginId: Type.String(),
    name: Type.String(),
    value: Type.Unknown(),
  }),
})

const NODE_AUTO_UPGRADE_SCHEMA = Type.Object({
  status: Type.Enum(['pending', 'upgrading', 'failed', 'source_skipped', 'unknown_mode', 'not_supported'] as const),
  targetVersion: NonEmptyString,
  attempts: SafeNonNegativeInt,
  updatedAt: Type.Number(),
  nextRetryAt: Type.Optional(Type.Number()),
  exhausted: Type.Optional(Type.Boolean()),
  reason: Type.Optional(Type.String()),
})

const NODE_CHANGED_SCHEMA = Type.Object({
  node: Type.Object({
    id: NonEmptyString,
    kind: Type.Enum(['local', 'byom'] as const),
    online: Type.Boolean(),
    installMode: Type.Optional(Type.Enum(['source', 'release'] as const)),
    autoUpgrade: Type.Optional(NODE_AUTO_UPGRADE_SCHEMA),
  }),
  removed: Type.Optional(Type.Boolean()),
})

const PROFILE_CHANGED_SCHEMA = Type.Object({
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
})

const TEMPLATES_CHANGED_SCHEMA = Type.Object({
  template: Type.Object({
    id: NonEmptyString,
    label: NonEmptyString,
    prompt: Type.String(),
    model: Type.Optional(Type.String()),
    thinkingLevel: Type.Optional(Type.String()),
  }),
  removed: Type.Optional(Type.Boolean()),
})

const UI_PREFERENCES_CHANGED_SCHEMA = Type.Object({
  preferences: Type.Object(
    {
      sidebarViews: Type.Object(
        {
          pinnedOverrides: Type.Object(
            {},
            {
              propertyNames: { pattern: SIDEBAR_VIEW_SCREEN_KEY_PATTERN },
              additionalProperties: Type.Boolean(),
              maxProperties: MAX_SIDEBAR_VIEW_PREF_ENTRIES,
            },
          ),
          pinnedOrder: Type.Array(Type.String({ pattern: SIDEBAR_VIEW_SCREEN_KEY_PATTERN }), {
            maxItems: MAX_SIDEBAR_VIEW_PREF_ENTRIES,
            uniqueItems: true,
          }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
})

const NOTIFICATION_SCHEMA = Type.Object({
  level: Type.Enum(['info', 'warning', 'error'] as const),
  title: NON_EMPTY_LOCALIZED_TEXT_SCHEMA,
  body: Type.Optional(LOCALIZED_TEXT_SCHEMA),
  conversationId: Type.Optional(Type.Integer()),
  view: Type.Optional(NonEmptyString),
  tag: Type.Optional(NonEmptyString),
  browser: Type.Optional(Type.Boolean()),
  suppressWhenViewing: Type.Optional(Type.Boolean()),
})

const SESSION_DOC_UPDATE_SCHEMA = Type.Object({
  pluginId: NonEmptyString,
  name: NonEmptyString,
  conversationId: SafePositiveInt,
  value: Type.Unknown(),
  deleted: Type.Optional(Type.Literal(true)),
})

export const EVENT_PAYLOAD_SCHEMAS = Object.freeze({
  conversationSummary: CONVERSATION_DTO_SCHEMAS.summary,
  conversationLive: CONVERSATION_LIVE_SCHEMA,
  conversationStream: CONVERSATION_STREAM_SCHEMA,
  conversationTurnContext: CONVERSATION_TURN_CONTEXT_SCHEMA,
  askSpec: ASK_SPEC_SCHEMA,
  conversationDeleted: CONVERSATION_DELETED_SCHEMA,
  conversationEntry: CONVERSATION_ENTRY_SCHEMA,
  askResolved: ASK_RESOLVED_SCHEMA,
  pluginChanged: PLUGIN_CHANGED_SCHEMA,
  pluginDocUpdated: PLUGIN_DOC_UPDATED_SCHEMA,
  nodeChanged: NODE_CHANGED_SCHEMA,
  profileChanged: PROFILE_CHANGED_SCHEMA,
  templatesChanged: TEMPLATES_CHANGED_SCHEMA,
  uiPreferencesChanged: UI_PREFERENCES_CHANGED_SCHEMA,
  notification: NOTIFICATION_SCHEMA,
  sessionDocUpdate: SESSION_DOC_UPDATE_SCHEMA,
})
