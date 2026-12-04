/**
 * Runtime wire-shape schemas for the conversation DTOs (`ConversationAttachmentRef`, `ConversationInput`,
 * `ConversationSummary`): the single source of truth shared by every kernel boundary that validates these
 * shapes against in-process plugin output — hook payloads (input / before_turn / turn_settled entry and
 * post-transform), the `conversation.upsert` event boundary, and the post-transform input defense-in-depth.
 *
 * Exported ONLY from `@helmx/protocol` (never from `@helmx/protocol/browser`) like `REQUEST_SCHEMAS`, so
 * browser bundles do not pull in TypeBox schema builders.
 *
 * Drift adjudication (the strict version wins at every historical divergence between the former hand-written
 * hook predicates and the former event-only schema; no boundary gets laxer):
 * - `id` is a positive integer; `stateChangeSeq` / `completionSeq` / `pendingAskCount` and the epoch-ms
 *   `createdAt` / `updatedAt` are non-negative integers; `tags` is an array of strings; `thinkingLevel` is
 *   required — the kernel only ever produces these shapes (SQLite rowid, monotonic counters, `Date.now()`).
 * - `profileId` and `cwd` are non-empty: a summary always references an existing Profile and an absolute cwd.
 * - `title` is a plain string: a fresh conversation legitimately carries `''` until its first input is
 *   auto-titled, so `conversation.upsert` must accept it (the hook boundary overlays a non-empty title).
 * - Optional fields follow "may be omitted, must never be wrong" and are typed whenever present.
 * - Extra fields stay allowed at every DTO level except `contextUsage` (previously enforced by the event
 *   boundary only); hook transforms may carry additional in-process fields.
 */
import { Type, type Static } from 'typebox'
import type { ConversationAttachmentRef } from './artifact.js'
import { MAX_CONTEXT_REFERENCES_PER_INPUT, type ContextReference } from './context-reference.js'
import { CONVERSATION_STATUSES, type ConversationInput, type ConversationSummary } from './conversation.js'

const NonEmptyString = Type.String({ minLength: 1 })
/** At least one non-whitespace character (attachment ids must not be blank). */
const NonWhitespaceString = Type.String({ pattern: /\S/.source })
const BoundedNonWhitespaceString = Type.String({ pattern: /\S/.source, maxLength: 256 })
const SafePositiveInt = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const SafeNonNegativeInt = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
/** Non-empty trimmed single-line string with no ASCII control characters (0x00-0x1f, 0x7f). */
const TrimmedSingleLineNoControlPattern = /^[^\s\x00-\x1f\x7f](?:[^\x00-\x1f\x7f]*[^\s\x00-\x1f\x7f])?$/
/** String with no ASCII control characters (0x00-0x1f, 0x7f). */
const NoControlCharsPattern = /^[^\x00-\x1f\x7f]*$/

/** Status enum derived from the protocol's canonical `CONVERSATION_STATUSES` (never a second copy). */
const CONVERSATION_STATUS_SCHEMA = Type.Enum(CONVERSATION_STATUSES)
const CONVERSATION_OWNERSHIP_SCHEMA = Type.Enum(['human', 'helmx'] as const)
const INPUT_ORIGIN_SCHEMA = Type.Enum(['human', 'agent', 'trigger'] as const)
const WHEN_BUSY_SCHEMA = Type.Enum(['steer', 'followUp', 'reject'] as const)
const WHEN_PENDING_ASK_SCHEMA = Type.Enum(['supersede', 'reject'] as const)

const ConversationAttachmentRefSchema = Type.Object({
  id: NonWhitespaceString,
  name: NonEmptyString,
  mimeType: NonEmptyString,
  size: SafeNonNegativeInt,
})

const ContextReferenceSchema = Type.Object(
  {
    provider: Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: TrimmedSingleLineNoControlPattern.source,
    }),
    id: Type.String({
      minLength: 1,
      maxLength: 1024,
      pattern: TrimmedSingleLineNoControlPattern.source,
    }),
    label: Type.String({
      minLength: 1,
      maxLength: 256,
      pattern: TrimmedSingleLineNoControlPattern.source,
    }),
    hint: Type.Optional(Type.String({ maxLength: 512, pattern: NoControlCharsPattern.source })),
    icon: Type.Optional(Type.String({ maxLength: 64, pattern: NoControlCharsPattern.source })),
    target: Type.Optional(Type.String({ maxLength: 512, pattern: NoControlCharsPattern.source })),
  },
  { additionalProperties: false },
)

const ConversationInputChannelSchema = Type.Object(
  {
    pluginId: NonWhitespaceString,
    externalMessageId: Type.Optional(BoundedNonWhitespaceString),
    externalThreadId: Type.Optional(BoundedNonWhitespaceString),
    senderName: Type.Optional(BoundedNonWhitespaceString),
  },
  { additionalProperties: false },
)

const ConversationInputDtoSchema = Type.Object({
  id: NonEmptyString,
  text: Type.String(),
  origin: INPUT_ORIGIN_SCHEMA,
  whenBusy: Type.Optional(WHEN_BUSY_SCHEMA),
  whenPendingAsk: Type.Optional(WHEN_PENDING_ASK_SCHEMA),
  createdAt: SafeNonNegativeInt,
  meta: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  attachments: Type.Optional(Type.Array(ConversationAttachmentRefSchema)),
  references: Type.Optional(Type.Array(ContextReferenceSchema, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT })),
  channel: Type.Optional(ConversationInputChannelSchema),
})

const CONVERSATION_CONTEXT_USAGE_SCHEMA = Type.Object(
  {
    tokens: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
    contextWindow: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    compacting: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

const ConversationForkSourceSchema = Type.Object(
  {
    conversationId: SafePositiveInt,
    entryId: Type.Optional(SafePositiveInt),
  },
  { additionalProperties: false },
)

const ConversationSummarySchema = Type.Object({
  id: SafePositiveInt,
  title: Type.String(),
  profileId: NonEmptyString,
  tags: Type.Array(Type.String()),
  parentConversationId: Type.Optional(SafePositiveInt),
  parentToolCallId: Type.Optional(Type.String()),
  forkedFrom: Type.Optional(ConversationForkSourceSchema),
  ownedBy: Type.Optional(CONVERSATION_OWNERSHIP_SCHEMA),
  nodeId: Type.Optional(Type.String()),
  cwd: NonEmptyString,
  model: Type.String(),
  modelOverride: Type.Optional(Type.String()),
  effectiveModelRef: Type.Optional(Type.String()),
  runtimeModelOverride: Type.Optional(Type.Boolean()),
  thinkingLevel: Type.String(),
  thinkingLevelOverride: Type.Optional(Type.String()),
  status: CONVERSATION_STATUS_SCHEMA,
  doing: Type.Optional(Type.String()),
  lastError: Type.Optional(Type.String()),
  stateChangeSeq: SafeNonNegativeInt,
  completionSeq: SafeNonNegativeInt,
  lastEntryId: Type.Optional(SafeNonNegativeInt),
  contextUsage: Type.Optional(CONVERSATION_CONTEXT_USAGE_SCHEMA),
  unread: Type.Boolean(),
  pinned: Type.Boolean(),
  pendingAskCount: SafeNonNegativeInt,
  runDurationMs: Type.Optional(SafeNonNegativeInt),
  runStartedAt: Type.Optional(SafeNonNegativeInt),
  pendingAskSince: Type.Optional(SafeNonNegativeInt),
  createdAt: SafeNonNegativeInt,
  updatedAt: SafeNonNegativeInt,
})

/** Validated runtime shapes of the conversation DTOs (distinct from `REQUEST_SCHEMAS`, the HTTP request bodies). */
export const CONVERSATION_DTO_SCHEMAS = Object.freeze({
  attachmentRef: ConversationAttachmentRefSchema,
  contextReference: ContextReferenceSchema,
  input: ConversationInputDtoSchema,
  summary: ConversationSummarySchema,
})

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never

// Bi-directional compile-time lock: the DTO interfaces and their runtime schemas can never drift again.
const _conversationDtoSchemaParityLocks: [
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.attachmentRef>, ConversationAttachmentRef>,
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.contextReference>, ContextReference>,
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.input>, ConversationInput>,
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.summary>, ConversationSummary>,
] = [true, true, true, true]
void _conversationDtoSchemaParityLocks
