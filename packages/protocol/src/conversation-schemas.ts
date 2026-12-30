/** Server-only runtime wire-shape schemas for conversation DTOs (never exported from `@helmx/protocol/browser`). */
import { s, type Infer } from './schema-builder.js'
import { MAX_CONTEXT_REFERENCES_PER_INPUT, contextReferenceSchema } from './context-reference.js'
import { CONVERSATION_STATUSES } from './conversation.js'
import { field, openObject, patternMap } from './wire.js'

const BoundedNonWhitespace = s.string({ pattern: /\S/.source, maxLength: 256 })
const attachmentRef = openObject({ id: field.nonWhitespace, name: field.nonEmpty, mimeType: field.nonEmpty, size: field.safeNonNegInt })

// A published background answer is its own reading anchor, never an editable input.
const replySource = s.optional(s.object({
  label: BoundedNonWhitespace,
  // Project only public references. The renderer resolves their bodies under the current conversation scope.
  detail: s.optional(s.object({
    renderer: BoundedNonWhitespace, ids: s.array(BoundedNonWhitespace, { minItems: 1, maxItems: 16, uniqueItems: true }),
    summary: s.optional(BoundedNonWhitespace), model: field.optNonWhitespace, thinkingLevel: field.optStr, durationMs: field.optNonNegInt,
  })),
}))
const entry = s.object({
  id: field.safePosInt,
  kind: field.str,
  readingTurnId: field.optPosInt,
  replySource,
  /** An answer or card and hidden process blocks may share the same durable entry ID. */
  process: s.optional(s.object({
    throughEntryId: field.safePosInt, toolCount: field.safeNonNegInt, thinkingCount: field.safeNonNegInt,
    startedAt: field.optNonNegInt, endedAt: field.optNonNegInt,
  })),
  /** Internal agent input or assistant reply, retained for history. */
  quiet: s.optional(s.literal(true)),
  data: s.optional(field.unk),
  model: s.optional(s.array(field.unk)),
  taskId: field.optPosInt,
  createdAt: field.optNonNegInt,
})

/** Validated runtime shapes of the conversation DTOs. */
export const CONVERSATION_DTO_SCHEMAS = Object.freeze({
  entry,
  replySource,
  attachmentRef,
  contextReference: contextReferenceSchema,
  input: openObject({
    id: field.nonEmpty,
    text: field.str,
    origin: field.choice(['human', 'agent', 'trigger'] as const),
    /** Host-stamped on internal agent reports only. */
    quiet: s.optional(s.literal(true)),
    quietCompletion: s.optional(s.literal(true)),
    whenBusy: s.optional(field.choice(['steer', 'followUp', 'reject'] as const)),
    whenPendingAsk: s.optional(field.choice(['supersede', 'reject'] as const)),
    createdAt: field.safeNonNegInt,
    meta: s.optional(patternMap('^.*$', field.unk)),
    attachments: s.optional(s.array(attachmentRef)),
    references: s.optional(s.array(contextReferenceSchema, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT })),
    channel: s.optional(s.object({
      pluginId: field.nonWhitespace,
      externalMessageId: s.optional(BoundedNonWhitespace),
      externalThreadId: s.optional(BoundedNonWhitespace),
      senderName: s.optional(BoundedNonWhitespace),
    })),
  }),
  summary: openObject({
    id: field.safePosInt,
    title: field.str,
    profileId: field.nonEmpty,
    tags: s.array(field.str),
    /** A durable membership can survive an offline directory. */
    hasGroupMembership: field.optBool,
    inDefaultGroup: field.optBool,
    /** The current tool policy can only be enforced by a host-managed tool loop. */
    requiresHostTools: field.optBool,
    parentConversationId: field.optPosInt,
    parentToolCallId: field.optStr,
    forkedFrom: s.optional(s.object({ conversationId: field.safePosInt, entryId: field.optPosInt })),
    ownedBy: s.optional(field.choice(['human', 'helmx'] as const)),
    nodeId: field.optStr,
    cwd: field.nonEmpty,
    model: field.str,
    modelOverride: field.optStr,
    effectiveModelRef: field.optStr,
    runtimeModelOverride: field.optBool,
    thinkingLevel: field.str,
    thinkingLevelOverride: field.optStr,
    status: field.choice(CONVERSATION_STATUSES),
    doing: field.optStr,
    lastError: field.optStr,
    /** Identity of the currently reported turn failure. */
    failureTaskId: field.optPosInt,
    stateChangeSeq: field.safeNonNegInt,
    completionSeq: field.safeNonNegInt,
    lastEntryId: field.optNonNegInt,
    contextUsage: s.optional(s.object({
      tokens: s.union([s.number({ minimum: 0 }), s.null()]),
      contextWindow: s.optional(s.number({ exclusiveMinimum: 0 })),
      compacting: field.optBool,
    })),
    /** Transient hint for the current run or its latest successful settlement. */
    quiet: s.optional(s.literal(true)),
    /** The latest visible turn settled without a user-facing completion alert. */
    quietCompletion: s.optional(s.literal(true)),
    unread: field.bool,
    pinned: field.bool,
    pendingAskCount: field.safeNonNegInt,
    runDurationMs: field.optNonNegInt,
    /** Submissions consumed by this run, including promoted steers but excluding queued inputs. */
    runSubmissionIds: s.optional(s.array(field.safePosInt)),
    runStartedAt: field.optNonNegInt,
    pendingAskSince: field.optNonNegInt,
    createdAt: field.safeNonNegInt,
    touchedAt: field.safeNonNegInt,
    updatedAt: field.safeNonNegInt,
  }),
})

const summary = s.object(CONVERSATION_DTO_SCHEMAS.summary.properties)
const detail = s.object({
  ...CONVERSATION_DTO_SCHEMAS.summary.properties,
  entries: s.array(entry), nextCursor: field.optNonEmpty, newerCursor: field.optNonEmpty, latestResetEntryId: field.optPosInt,
  outline: s.optional(s.array(s.object({
    replySource, entryId: field.safePosInt, question: field.str, answerEntryId: field.optPosInt, answer: field.optStr,
    hasChildren: field.bool, origin: CONVERSATION_DTO_SCHEMAS.input.properties.origin, turnIndex: field.safePosInt,
    createdAt: field.optNonNegInt, matchEntryId: field.optPosInt,
  }))),
})
const listPage = s.object({
  conversations: s.array(summary),
  nextCursor: field.optNonEmpty,
  watermark: s.optional(s.object({ bootId: field.nonEmpty, seq: field.safeNonNegInt })),
  revision: s.optional(field.nonEmpty),
})

const queuedInput = s.object({
  conversationId: field.safePosInt,
  submissionId: field.safePosInt,
  input: CONVERSATION_DTO_SCHEMAS.input,
  mode: field.choice(['steer', 'followUp'] as const),
})

export const CONVERSATION_READ_OUTPUT_SCHEMAS = Object.freeze({
  search: s.object({
    hits: s.array(s.object({
      conversationId: field.safePosInt,
      entryId: field.optPosInt,
      snippet: field.str,
      title: field.optStr,
      profileId: field.optStr,
      ownedBy: s.optional(field.choice(['human', 'helmx'] as const)),
      updatedAt: field.optNonNegInt,
      highlights: s.optional(s.array(s.object({ start: field.safeNonNegInt, end: field.safeNonNegInt }))),
    })),
    hasMore: field.bool,
  }),
  list: listPage,
  get: s.union([summary, detail]),
  entry,
  queuedInput,
})

export type ConversationDto<K extends keyof typeof CONVERSATION_DTO_SCHEMAS> = Infer<(typeof CONVERSATION_DTO_SCHEMAS)[K]>
export type ConversationRead<K extends keyof typeof CONVERSATION_READ_OUTPUT_SCHEMAS> = Infer<(typeof CONVERSATION_READ_OUTPUT_SCHEMAS)[K]>
