/** Server-only JSON schemas for kernel event payload boundary validation. */
import { s, type Schema, type Infer } from './schema-builder.js'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { defineEventPayloads } from './event-payloads.js'
import { field, openObject, UI_PREFERENCES_SCHEMA } from './wire.js'

const STREAM_BLOCK = field.choice(['text', 'thinking', 'toolCall'] as const)
const POS_OUTPUT = s.number({ exclusiveMinimum: 0 })
const NON_NEG_TIME = s.number({ minimum: 0 })

const streamVariant = <K extends string, E extends Record<string, Schema>>(kind: K, extra: E) =>
  s.object({
    type: s.literal('conversation.stream'),
    kind: s.literal(kind),
    conversationId: field.safePosInt,
    taskId: field.safePosInt,
    attempt: field.safePosInt,
    ...extra,
    at: NON_NEG_TIME,
  })

const localizedOf = <S extends Schema>(str: S) =>
  s.union([str, s.object({ en: s.optional(str), 'zh-CN': s.optional(str) }, { minProperties: 1 })])

const LOC_STR = localizedOf(field.str)
const LOC_NON_EMPTY = localizedOf(field.nonEmpty)

const ASK_DECISION = s.object({
  label: LOC_NON_EMPTY,
  value: field.nonEmpty,
  description: s.optional(LOC_STR),
  recommended: field.optBool,
  validateAnswers: field.bool,
})

const { schemas, payloads } = defineEventPayloads({
  entry: CONVERSATION_DTO_SCHEMAS.entry,
  preferences: UI_PREFERENCES_SCHEMA,
  localizedTitle: LOC_NON_EMPTY,
  localizedBody: LOC_STR,
})

export const CORE_EVENT_PAYLOADS: ReturnType<typeof defineEventPayloads>['payloads'] = payloads

const specialPayloads = {
  conversationSummary: CONVERSATION_DTO_SCHEMAS.summary,
  conversationLive: openObject({
    conversationId: field.safePosInt,
    text: field.str,
    tools: s.array(s.object({
      callId: field.str, toolName: field.str, status: field.choice(['running', 'done', 'error']),
      input: s.optional(field.unk), result: s.optional(field.unk),
      startedAt: field.optNonNegInt,
    })),
    updatedAt: field.num,
    thinking: field.optStr,
    queuedInputs: s.optional(s.array(field.unk)),
    generation: s.optional(s.object({
      taskId: s.integer({ minimum: 1 }),
      attempt: s.integer({ minimum: 1 }),
      model: s.optional(s.object({ provider: field.nonEmpty, model: field.nonEmpty, thinkingLevel: field.optNonEmpty })),
      message: s.optional(s.object({
        content: s.array(s.union([
          s.object({ type: s.literal('text'), text: field.str }),
          s.object({ type: s.literal('thinking'), thinking: field.str }),
          s.object({ type: s.literal('toolCall'), name: field.str, arguments: s.optional(field.unk) }),
        ])),
        usage: s.optional(s.object({ output: POS_OUTPUT })),
      })),
    })),
    rev: field.optPosInt,
  }),
  conversationStream: s.union([
    streamVariant('request_start', {}),
    streamVariant('block_start', { blockType: STREAM_BLOCK, chars: field.optNonNegInt, cjkChars: field.optNonNegInt, usageOutput: s.optional(POS_OUTPUT) }),
    streamVariant('delta', { blockType: STREAM_BLOCK, chars: field.safeNonNegInt, cjkChars: field.safeNonNegInt, usageOutput: s.optional(POS_OUTPUT) }),
    streamVariant('block_end', { blockType: STREAM_BLOCK, usageOutput: s.optional(POS_OUTPUT) }),
    streamVariant('response_end', { stopReason: field.nonEmpty, usageOutput: s.optional(POS_OUTPUT), usageReasoning: field.optNonNegInt }),
  ]),
  conversationTurnContext: s.object({
    type: s.literal('conversation.turn_context'),
    conversationId: field.safePosInt,
    taskId: field.safePosInt,
    attempt: field.safePosInt,
    model: field.nonEmpty,
    at: NON_NEG_TIME,
    baseSystemChars: field.safeNonNegInt,
    baseSystemSha256: field.sha256Hex,
    sections: s.array(s.object({ id: field.nonEmpty, chars: field.safeNonNegInt, sha256: field.sha256Hex, tone: s.optional(s.literal('warn')) })),
    sectionsChars: field.safeNonNegInt,
    sectionsSha256: field.sha256Hex,
    toolCount: field.safeNonNegInt,
    toolNames: s.array(field.nonEmpty),
    toolsChars: field.safeNonNegInt,
    toolsSha256: field.sha256Hex,
    prefixSha256: field.sha256Hex,
    historyMessageCount: field.safeNonNegInt,
    historyChars: field.safeNonNegInt,
    historyEstimatedTokens: field.safeNonNegInt,
    totalEstimatedTokens: field.safeNonNegInt,
  }),
  askSpec: s.object({
    id: field.nonEmpty,
    conversationId: s.integer(),
    kind: field.choice(['question', 'approval'] as const),
    title: LOC_NON_EMPTY,
    inputSchema: field.dictOf(field.unk),
    initialValues: field.dictOf(field.unk),
    decisions: s.optional(s.array(ASK_DECISION, { minItems: 1, maxItems: 32 })),
    cancelOnRestart: field.optBool,
    status: field.choice(['pending', 'answered', 'cancelled', 'superseded'] as const),
    createdAt: field.num,
    ownerPluginId: field.optStr,
    humanDecisionRequired: s.optional(s.literal(true)),
    description: s.optional(LOC_STR),
    hint: s.optional(LOC_STR),
    context: s.optional(s.object({ terminalSnapshot: field.str })),
    expectedStateSeq: s.optional(s.integer()),
  }),
  sessionDocUpdate: openObject({
    pluginId: field.nonEmpty,
    name: field.nonEmpty,
    conversationId: field.safePosInt,
    value: field.unk,
    deleted: s.optional(s.literal(true)),
  }),
}

export const EVENT_PAYLOAD_SCHEMAS: Readonly<typeof specialPayloads & ReturnType<typeof defineEventPayloads>['schemas']> =
  Object.freeze({ ...specialPayloads, ...schemas })

export type EventBody<K extends keyof typeof specialPayloads> = Infer<(typeof specialPayloads)[K]>
