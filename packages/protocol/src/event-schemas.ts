/** Server-only TypeBox schemas for kernel event payload boundary validation. */
import { Type, type TProperties, type TSchema } from 'typebox'
import type { ConversationEntry } from './conversation.js'
import type { LocalizedText } from './locale.js'
import type { UiPreferences } from './ui-preferences.js'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { defineEventPayloads } from './event-payloads.js'
import type { Schema } from './schema-builder.js'
import { SIDEBAR_VIEWS_PREFERENCE_SCHEMA, TB } from './typebox-primitives.js'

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

// Reuse the host's nested DTO checks without pulling TypeBox into the browser
// or offline SDK event type graph.
const { schemas, payloads } = defineEventPayloads({
  entry: CONVERSATION_DTO_SCHEMAS.entry as unknown as Schema<ConversationEntry>,
  preferences: TB.strictObj({ sidebarViews: SIDEBAR_VIEWS_PREFERENCE_SCHEMA }) as unknown as Schema<UiPreferences>,
  localizedTitle: LOC_NON_EMPTY as unknown as Schema<LocalizedText>,
  localizedBody: LOC_STR as unknown as Schema<LocalizedText>,
})

export const CORE_EVENT_PAYLOADS: ReturnType<typeof defineEventPayloads>['payloads'] = payloads

const specialPayloads = {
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
  sessionDocUpdate: TB.obj({
    pluginId: TB.nonEmpty,
    name: TB.nonEmpty,
    conversationId: TB.safePosInt,
    value: TB.unk,
    deleted: TB.opt(TB.lit(true)),
  }),
}

export const EVENT_PAYLOAD_SCHEMAS: Readonly<typeof specialPayloads & ReturnType<typeof defineEventPayloads>['schemas']> =
  Object.freeze({ ...specialPayloads, ...schemas })
