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
import { TB, type AssertExact } from './typebox-primitives.js'

const BoundedNonWhitespace = Type.String({ pattern: /\S/.source, maxLength: 256 })
/** Non-empty trimmed single-line string with no ASCII control characters (0x00-0x1f, 0x7f). */
const TrimmedNoControl = /^[^\s\x00-\x1f\x7f](?:[^\x00-\x1f\x7f]*[^\s\x00-\x1f\x7f])?$/
/** String with no ASCII control characters (0x00-0x1f, 0x7f). */
const NoControlChars = /^[^\x00-\x1f\x7f]*$/

const ConversationAttachmentRefSchema = Type.Object({
  id: TB.nonWhitespace,
  name: TB.nonEmpty,
  mimeType: TB.nonEmpty,
  size: TB.safeNonNegInt,
})

const ContextReferenceSchema = TB.strictObj({
  provider: TB.pattern(TrimmedNoControl, { minLength: 1, maxLength: 128 }),
  id: TB.pattern(TrimmedNoControl, { minLength: 1, maxLength: 1024 }),
  label: TB.pattern(TrimmedNoControl, { minLength: 1, maxLength: 256 }),
  hint: Type.Optional(TB.pattern(NoControlChars, { maxLength: 512 })),
  icon: Type.Optional(TB.pattern(NoControlChars, { maxLength: 64 })),
  target: Type.Optional(TB.pattern(NoControlChars, { maxLength: 512 })),
})

const ConversationInputChannelSchema = TB.strictObj({
  pluginId: TB.nonWhitespace,
  externalMessageId: Type.Optional(BoundedNonWhitespace),
  externalThreadId: Type.Optional(BoundedNonWhitespace),
  senderName: Type.Optional(BoundedNonWhitespace),
})

const ConversationInputDtoSchema = Type.Object({
  id: TB.nonEmpty,
  text: Type.String(),
  origin: Type.Enum(['human', 'agent', 'trigger'] as const),
  whenBusy: Type.Optional(Type.Enum(['steer', 'followUp', 'reject'] as const)),
  whenPendingAsk: Type.Optional(Type.Enum(['supersede', 'reject'] as const)),
  createdAt: TB.safeNonNegInt,
  meta: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  attachments: Type.Optional(Type.Array(ConversationAttachmentRefSchema)),
  references: Type.Optional(Type.Array(ContextReferenceSchema, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT })),
  channel: Type.Optional(ConversationInputChannelSchema),
})

const CONVERSATION_CONTEXT_USAGE_SCHEMA = TB.strictObj({
  tokens: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  contextWindow: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
  compacting: Type.Optional(Type.Boolean()),
})

const ConversationForkSourceSchema = TB.strictObj({
  conversationId: TB.safePosInt,
  entryId: Type.Optional(TB.safePosInt),
})

const ConversationSummarySchema = Type.Object({
  id: TB.safePosInt,
  title: Type.String(),
  profileId: TB.nonEmpty,
  tags: Type.Array(Type.String()),
  parentConversationId: Type.Optional(TB.safePosInt),
  parentToolCallId: Type.Optional(Type.String()),
  forkedFrom: Type.Optional(ConversationForkSourceSchema),
  ownedBy: Type.Optional(Type.Enum(['human', 'helmx'] as const)),
  nodeId: Type.Optional(Type.String()),
  cwd: TB.nonEmpty,
  model: Type.String(),
  modelOverride: Type.Optional(Type.String()),
  effectiveModelRef: Type.Optional(Type.String()),
  runtimeModelOverride: Type.Optional(Type.Boolean()),
  thinkingLevel: Type.String(),
  thinkingLevelOverride: Type.Optional(Type.String()),
  status: Type.Enum(CONVERSATION_STATUSES),
  doing: Type.Optional(Type.String()),
  lastError: Type.Optional(Type.String()),
  stateChangeSeq: TB.safeNonNegInt,
  completionSeq: TB.safeNonNegInt,
  lastEntryId: Type.Optional(TB.safeNonNegInt),
  contextUsage: Type.Optional(CONVERSATION_CONTEXT_USAGE_SCHEMA),
  unread: Type.Boolean(),
  pinned: Type.Boolean(),
  pendingAskCount: TB.safeNonNegInt,
  runDurationMs: Type.Optional(TB.safeNonNegInt),
  runStartedAt: Type.Optional(TB.safeNonNegInt),
  pendingAskSince: Type.Optional(TB.safeNonNegInt),
  createdAt: TB.safeNonNegInt,
  updatedAt: TB.safeNonNegInt,
})

/** Validated runtime shapes of the conversation DTOs (distinct from `REQUEST_SCHEMAS`, the HTTP request bodies). */
export const CONVERSATION_DTO_SCHEMAS = Object.freeze({
  attachmentRef: ConversationAttachmentRefSchema,
  contextReference: ContextReferenceSchema,
  input: ConversationInputDtoSchema,
  summary: ConversationSummarySchema,
})

const _conversationDtoSchemaParityLocks: [
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.attachmentRef>, ConversationAttachmentRef>,
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.contextReference>, ContextReference>,
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.input>, ConversationInput>,
  AssertExact<Static<typeof CONVERSATION_DTO_SCHEMAS.summary>, ConversationSummary>,
] = [true, true, true, true]
void _conversationDtoSchemaParityLocks
