/** Server-only TypeBox schemas for kernel event payload boundary validation. */
import { Type, type Static, type TProperties, type TSchema, type TUnsafe } from 'typebox'
import type { AskAnswers, AskSpec } from './ask.js'
import type { Profile, PromptTemplate } from './assets.js'
import type { ConversationEntry, ConversationSummary } from './conversation.js'
import type { NodeInfo } from './env-rpc.js'
import type { PluginSummary } from './plugin-dto.js'
import type { PluginUiContribution } from './ui.js'
import type { UiPreferences } from './ui-preferences.js'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { SIDEBAR_VIEWS_PREFERENCE_SCHEMA, TB } from './typebox-primitives.js'

// Some nested DTOs are already produced by the host. Event validation checks their
// boundary shape while the published event keeps the full DTO type and fields.
const eventDto = <T>(schema: TSchema): TUnsafe<T> => schema as TUnsafe<T>

const STREAM_BLOCK = TB.en(['text', 'thinking', 'toolCall'] as const)
const POS_OUTPUT = Type.Number({ exclusiveMinimum: 0 })
const NON_NEG_TIME = Type.Number({ minimum: 0 })

const streamVariant = <K extends string, E extends TProperties>(kind: K, extra: E) =>
  TB.strictObj({
    type: TB.lit('conversation.stream'),
    kind: TB.lit(kind),
    conversationId: TB.safePosInt,
    taskId: TB.safePosInt,
    attempt: TB.safePosInt,
    ...extra,
    at: NON_NEG_TIME,
  })

const localizedOf = <S extends TSchema>(str: S) =>
  TB.union([str, TB.strictObj({ en: TB.opt(str), 'zh-CN': TB.opt(str) }, { minProperties: 1 })])

const LOC_STR = localizedOf(TB.str)
const LOC_NON_EMPTY = localizedOf(TB.nonEmpty)

const ASK_OPT = TB.obj({
  label: LOC_NON_EMPTY,
  value: TB.nonEmpty,
  description: TB.opt(LOC_STR),
  recommended: TB.optBool,
})

const askField = <K extends string, E extends TProperties>(type: K, extra: E) =>
  TB.strictObj({ name: TB.str, label: LOC_NON_EMPTY, required: TB.optBool, type: TB.lit(type), ...extra })

export const EVENT_PAYLOAD_SCHEMAS = Object.freeze({
  conversationSummary: CONVERSATION_DTO_SCHEMAS.summary,
  conversationLive: TB.obj({
    conversationId: TB.safePosInt,
    text: TB.str,
    tools: TB.arr(TB.unk),
    updatedAt: TB.num,
    thinking: TB.optStr,
    queuedInputs: TB.opt(TB.arr(TB.unk)),
    generation: TB.opt(TB.strictObj({
      taskId: Type.Integer({ minimum: 1 }),
      attempt: Type.Integer({ minimum: 1 }),
      model: TB.opt(TB.strictObj({ provider: TB.nonEmpty, model: TB.nonEmpty, thinkingLevel: TB.optNonEmpty })),
      message: TB.opt(TB.strictObj({
        content: TB.arr(TB.union([
          TB.strictObj({ type: TB.lit('text'), text: TB.str }),
          TB.strictObj({ type: TB.lit('thinking'), thinking: TB.str }),
          TB.strictObj({ type: TB.lit('toolCall'), name: TB.str, arguments: TB.opt(TB.unk) }),
        ])),
        usage: TB.opt(TB.strictObj({ output: POS_OUTPUT })),
      })),
    })),
    rev: TB.optPosInt,
  }),
  conversationStream: TB.union([
    streamVariant('request_start', {}),
    streamVariant('block_start', { blockType: STREAM_BLOCK, chars: TB.optNonNegInt, cjkChars: TB.optNonNegInt, usageOutput: TB.opt(POS_OUTPUT) }),
    streamVariant('delta', { blockType: STREAM_BLOCK, chars: TB.safeNonNegInt, cjkChars: TB.safeNonNegInt, usageOutput: TB.opt(POS_OUTPUT) }),
    streamVariant('block_end', { blockType: STREAM_BLOCK, usageOutput: TB.opt(POS_OUTPUT) }),
    streamVariant('response_end', { stopReason: TB.nonEmpty, usageOutput: TB.opt(POS_OUTPUT) }),
  ]),
  conversationTurnContext: TB.strictObj({
    type: TB.lit('conversation.turn_context'),
    conversationId: TB.safePosInt,
    taskId: TB.safePosInt,
    attempt: TB.safePosInt,
    model: TB.nonEmpty,
    at: NON_NEG_TIME,
    baseSystemChars: TB.safeNonNegInt,
    baseSystemSha256: TB.sha256Hex,
    sections: TB.arr(TB.strictObj({ id: TB.nonEmpty, chars: TB.safeNonNegInt, sha256: TB.sha256Hex, tone: TB.opt(TB.lit('warn')) })),
    sectionsChars: TB.safeNonNegInt,
    sectionsSha256: TB.sha256Hex,
    toolCount: TB.safeNonNegInt,
    toolNames: TB.arr(TB.nonEmpty),
    toolsChars: TB.safeNonNegInt,
    toolsSha256: TB.sha256Hex,
    prefixSha256: TB.sha256Hex,
    historyMessageCount: TB.safeNonNegInt,
    historyChars: TB.safeNonNegInt,
    historyEstimatedTokens: TB.safeNonNegInt,
    totalEstimatedTokens: TB.safeNonNegInt,
  }),
  askSpec: TB.obj({
    id: TB.nonEmpty,
    conversationId: Type.Integer(),
    kind: TB.opt(TB.en(['question', 'approval'] as const)),
    title: LOC_NON_EMPTY,
    fields: TB.arr(TB.union([
      askField('text', { defaultValue: TB.optStr, multiline: TB.optBool, placeholder: TB.opt(LOC_STR) }),
      askField('select', { options: TB.arr(ASK_OPT, { minItems: 1 }), defaultValue: TB.optStr }),
      askField('confirm', { defaultValue: TB.optStr, confirmLabel: TB.opt(LOC_NON_EMPTY), rejectLabel: TB.opt(LOC_NON_EMPTY) }),
      askField('choice', {
        options: TB.arr(ASK_OPT, { minItems: 1 }),
        defaultValue: TB.opt(TB.union([TB.str, TB.arr(TB.nonEmpty)])),
        multiple: TB.optBool,
        allowCustom: TB.optBool,
        placeholder: TB.opt(LOC_STR),
      }),
      askField('model', { defaultValue: TB.optStr, thinkingLevelField: TB.optNonWhitespace }),
    ]), { minItems: 1 }),
    status: TB.en(['pending', 'answered', 'cancelled', 'superseded'] as const),
    createdAt: TB.num,
    ownerPluginId: TB.optStr,
    description: TB.opt(LOC_STR),
    hint: TB.opt(LOC_STR),
    expectedStateSeq: TB.opt(Type.Integer()),
  }),
  conversationDeleted: TB.obj({ conversationId: Type.Integer() }),
  conversationEntry: TB.obj({
    conversationId: Type.Integer(),
    entry: eventDto<ConversationEntry>(CONVERSATION_DTO_SCHEMAS.entry),
  }),
  askResolved: TB.obj({
    askId: TB.str,
    status: TB.en(['answered', 'cancelled', 'superseded'] as const),
    answers: TB.opt(eventDto<AskAnswers>(TB.dictOf(TB.union([TB.str, TB.arr(TB.str)])))),
  }),
  pluginChanged: TB.obj({ plugin: eventDto<PluginSummary>(TB.obj({ id: TB.str })), ui: TB.arr(eventDto<PluginUiContribution>(TB.unk)) }),
  pluginDocUpdated: TB.obj({ doc: TB.obj({ pluginId: TB.str, name: TB.str, value: TB.unk }) }),
  nodeChanged: TB.obj({
    node: eventDto<NodeInfo>(TB.obj({
      id: TB.nonEmpty,
      kind: TB.en(['local', 'byom'] as const),
      online: TB.bool,
      installMode: TB.opt(TB.en(['source', 'release'] as const)),
      autoUpgrade: TB.opt(TB.obj({
        status: TB.en(['pending', 'upgrading', 'failed', 'source_skipped', 'unknown_mode', 'not_supported'] as const),
        targetVersion: TB.nonEmpty,
        attempts: TB.safeNonNegInt,
        updatedAt: TB.num,
        nextRetryAt: TB.opt(TB.num),
        exhausted: TB.optBool,
        reason: TB.optStr,
      })),
    })),
    removed: TB.optBool,
  }),
  profileChanged: TB.obj({
    profile: eventDto<Profile>(TB.obj({
      id: TB.nonEmpty,
      name: TB.optStr,
      model: TB.optStr,
      thinkingLevel: TB.optStr,
      nodeId: TB.optStr,
      cwd: TB.optStr,
      tags: TB.opt(TB.arr(TB.str)),
      skills: TB.opt(TB.arr(TB.str)),
      managedByPlugin: TB.optStr,
      restrictToCwd: TB.optBool,
    })),
    removed: TB.optBool,
  }),
  templatesChanged: TB.obj({
    template: eventDto<PromptTemplate>(TB.obj({ id: TB.nonEmpty, label: TB.nonEmpty, prompt: TB.str, model: TB.optStr, thinkingLevel: TB.optStr })),
    removed: TB.optBool,
  }),
  uiPreferencesChanged: TB.obj({ preferences: eventDto<UiPreferences>(TB.strictObj({ sidebarViews: SIDEBAR_VIEWS_PREFERENCE_SCHEMA })) }),
  notification: TB.obj({
    level: TB.en(['info', 'warning', 'error'] as const),
    title: LOC_NON_EMPTY,
    body: TB.opt(LOC_STR),
    conversationId: TB.opt(Type.Integer()),
    view: TB.optNonEmpty,
    tag: TB.optNonEmpty,
    browser: TB.optBool,
    suppressWhenViewing: TB.optBool,
  }),
  sessionDocUpdate: TB.obj({
    pluginId: TB.nonEmpty,
    name: TB.nonEmpty,
    conversationId: TB.safePosInt,
    value: TB.unk,
    deleted: TB.opt(TB.lit(true)),
  }),
})

/** Ordinary EventHub payloads accept extra input fields but publish only schema properties. */
export const CORE_EVENT_PAYLOADS = {
  'conversation.deleted': {
    schema: EVENT_PAYLOAD_SCHEMAS.conversationDeleted,
    message: 'conversation.deleted requires numeric conversationId',
  },
  'conversation.entry': {
    schema: EVENT_PAYLOAD_SCHEMAS.conversationEntry,
    message: 'conversation.entry requires { conversationId: integer, entry: { id: positive integer, kind: string, taskId?: positive integer } }',
  },
  'ask.resolved': {
    schema: EVENT_PAYLOAD_SCHEMAS.askResolved,
    message: 'ask.resolved requires string askId and valid status',
  },
  'plugin.changed': {
    schema: EVENT_PAYLOAD_SCHEMAS.pluginChanged,
    message: 'plugin.changed requires { plugin: PluginSummary; ui: PluginUiContribution[] } (ui is [] when disabled/uninstalled)',
  },
  'plugin.doc.updated': {
    schema: EVENT_PAYLOAD_SCHEMAS.pluginDocUpdated,
    message: 'plugin.doc.updated requires { pluginId: string; name: string; value }-shaped doc',
  },
  'node.changed': {
    schema: EVENT_PAYLOAD_SCHEMAS.nodeChanged,
    message: "node.changed requires { node: { id: string; kind: 'local' | 'byom'; online: boolean }; removed?: boolean }",
  },
  'profile.changed': {
    schema: EVENT_PAYLOAD_SCHEMAS.profileChanged,
    message: 'profile.changed requires { profile: Profile (non-empty id); removed?: boolean }',
  },
  'templates.changed': {
    schema: EVENT_PAYLOAD_SCHEMAS.templatesChanged,
    message: 'templates.changed requires { template: PromptTemplate (non-empty id/label); removed?: boolean }',
  },
  'ui_preferences.changed': {
    schema: EVENT_PAYLOAD_SCHEMAS.uiPreferencesChanged,
    message: 'ui_preferences.changed requires { preferences: UiPreferences }',
  },
  notification: {
    schema: EVENT_PAYLOAD_SCHEMAS.notification,
    message: "notification requires { level: 'info' | 'warning' | 'error'; title: non-empty LocalizedText; body?: LocalizedText; conversationId?: integer; view?: non-empty string; tag?: non-empty string; browser?: boolean; suppressWhenViewing?: boolean }",
  },
} as const

export type CoreEventPayloadMap = {
  [K in keyof typeof CORE_EVENT_PAYLOADS]: { type: K } & Static<(typeof CORE_EVENT_PAYLOADS)[K]['schema']>
} & {
  'conversation.upsert': { type: 'conversation.upsert'; conversation: ConversationSummary }
  'ask.upsert': { type: 'ask.upsert'; ask: AskSpec }
}
