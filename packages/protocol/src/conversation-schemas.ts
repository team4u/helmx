/** Server-only runtime wire-shape schemas for conversation DTOs (never exported from `@helmx/protocol/browser`). */
import { Type, type Static } from 'typebox'
import type { ConversationAttachmentRef } from './artifact.js'
import { MAX_CONTEXT_REFERENCES_PER_INPUT, type ContextReference } from './context-reference.js'
import { CONVERSATION_STATUSES, type ConversationDetail, type ConversationEntry, type ConversationInput, type ConversationListPage, type ConversationQueuedInput, type ConversationSummary } from './conversation.js'
import type { ConversationSearchResponse } from './http.js'
import { TB, type AssertExact } from './typebox-primitives.js'

const BoundedNonWhitespace = Type.String({ pattern: /\S/.source, maxLength: 256 })
const TrimmedNoControl = /^[^\s\x00-\x1f\x7f](?:[^\x00-\x1f\x7f]*[^\s\x00-\x1f\x7f])?$/
const NoControlChars = /^[^\x00-\x1f\x7f]*$/

const attachmentRef = TB.obj({ id: TB.nonWhitespace, name: TB.nonEmpty, mimeType: TB.nonEmpty, size: TB.safeNonNegInt })
const contextReference = TB.strictObj({
  provider: TB.pattern(TrimmedNoControl, { minLength: 1, maxLength: 128 }),
  id: TB.pattern(TrimmedNoControl, { minLength: 1, maxLength: 1024 }),
  label: TB.pattern(TrimmedNoControl, { minLength: 1, maxLength: 256 }),
  hint: TB.opt(TB.pattern(NoControlChars, { maxLength: 512 })),
  icon: TB.opt(TB.pattern(NoControlChars, { maxLength: 64 })),
  target: TB.opt(TB.pattern(NoControlChars, { maxLength: 512 })),
})

const entry = TB.strictObj({
  id: TB.safePosInt,
  kind: TB.str,
  data: TB.opt(TB.unk),
  model: TB.opt(TB.arr(TB.unk)),
  taskId: TB.optPosInt,
  createdAt: TB.optNonNegInt,
})

/** Validated runtime shapes of the conversation DTOs. */
export const CONVERSATION_DTO_SCHEMAS = Object.freeze({
  entry,
  attachmentRef,
  contextReference,
  input: TB.obj({
    id: TB.nonEmpty,
    text: TB.str,
    origin: TB.en(['human', 'agent', 'trigger'] as const),
    whenBusy: TB.opt(TB.en(['steer', 'followUp', 'reject'] as const)),
    whenPendingAsk: TB.opt(TB.en(['supersede', 'reject'] as const)),
    createdAt: TB.safeNonNegInt,
    meta: TB.opt(Type.Record(TB.str, TB.unk)),
    attachments: TB.opt(TB.arr(attachmentRef)),
    references: TB.opt(TB.arr(contextReference, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT })),
    channel: TB.opt(TB.strictObj({
      pluginId: TB.nonWhitespace,
      externalMessageId: TB.opt(BoundedNonWhitespace),
      externalThreadId: TB.opt(BoundedNonWhitespace),
      senderName: TB.opt(BoundedNonWhitespace),
    })),
  }),
  summary: TB.obj({
    id: TB.safePosInt,
    title: TB.str,
    profileId: TB.nonEmpty,
    tags: TB.arr(TB.str),
    hasGroupMembership: TB.optBool,
    parentConversationId: TB.optPosInt,
    parentToolCallId: TB.optStr,
    forkedFrom: TB.opt(TB.strictObj({ conversationId: TB.safePosInt, entryId: TB.optPosInt })),
    ownedBy: TB.opt(TB.en(['human', 'helmx'] as const)),
    nodeId: TB.optStr,
    cwd: TB.nonEmpty,
    model: TB.str,
    modelOverride: TB.optStr,
    effectiveModelRef: TB.optStr,
    runtimeModelOverride: TB.optBool,
    thinkingLevel: TB.str,
    thinkingLevelOverride: TB.optStr,
    status: TB.en(CONVERSATION_STATUSES),
    doing: TB.optStr,
    lastError: TB.optStr,
    failureTaskId: TB.optPosInt,
    stateChangeSeq: TB.safeNonNegInt,
    completionSeq: TB.safeNonNegInt,
    lastEntryId: TB.optNonNegInt,
    contextUsage: TB.opt(TB.strictObj({
      tokens: TB.union([Type.Number({ minimum: 0 }), Type.Null()]),
      contextWindow: TB.opt(Type.Number({ exclusiveMinimum: 0 })),
      compacting: TB.optBool,
    })),
    unread: TB.bool,
    pinned: TB.bool,
    pendingAskCount: TB.safeNonNegInt,
    runDurationMs: TB.optNonNegInt,
    runSubmissionId: TB.optPosInt,
    runStartedAt: TB.optNonNegInt,
    pendingAskSince: TB.optNonNegInt,
    createdAt: TB.safeNonNegInt,
    updatedAt: TB.safeNonNegInt,
  }),
})

const summary = TB.strictObj(CONVERSATION_DTO_SCHEMAS.summary.properties)
const detail = TB.strictObj({ ...summary.properties, entries: TB.arr(entry), nextCursor: TB.optNonEmpty, newerCursor: TB.optNonEmpty, latestResetEntryId: TB.optPosInt })
const listPage = TB.strictObj({ conversations: TB.arr(summary), nextCursor: TB.optNonEmpty })

const queuedInput = TB.strictObj({
  conversationId: TB.safePosInt,
  submissionId: TB.safePosInt,
  input: CONVERSATION_DTO_SCHEMAS.input,
  mode: TB.en(['steer', 'followUp'] as const),
})

export const CONVERSATION_READ_OUTPUT_SCHEMAS = Object.freeze({
  search: TB.strictObj({
    hits: TB.arr(TB.strictObj({
      conversationId: TB.safePosInt,
      entryId: TB.optPosInt,
      snippet: TB.str,
      title: TB.optStr,
      profileId: TB.optStr,
      ownedBy: TB.opt(TB.en(['human', 'helmx'] as const)),
      updatedAt: TB.optNonNegInt,
      highlights: TB.opt(TB.arr(TB.strictObj({ start: TB.safeNonNegInt, end: TB.safeNonNegInt }))),
    })),
    hasMore: TB.bool,
  }),
  list: listPage,
  get: TB.union([summary, detail]),
  entry,
  queuedInput,
})

type _DtoLocks = [
  AssertExact<Static<typeof entry>, ConversationEntry>,
  AssertExact<Static<typeof detail>, ConversationDetail>,
  AssertExact<Static<typeof CONVERSATION_READ_OUTPUT_SCHEMAS.search>, ConversationSearchResponse>,
  AssertExact<Static<typeof listPage>, ConversationListPage>,
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.attachmentRef>, ConversationAttachmentRef>,
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.contextReference>, ContextReference>,
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.input>, ConversationInput>,
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.summary>, ConversationSummary>,
  AssertExact<Static<typeof queuedInput>, ConversationQueuedInput>,
]
const _assertDtoLocks: _DtoLocks = [true, true, true, true, true, true, true, true, true]
void _assertDtoLocks
