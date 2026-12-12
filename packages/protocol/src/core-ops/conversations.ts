/**
 * Declarative Core Operation specifications for the `conversations` (incl. `search` and `artifacts_list`) domain.
 */
import type { JsonSchema } from '../plugin-contract-types.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_CONV_ID_INPUT_SCHEMA,
  CORE_EMPTY_INPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  defineCoreOp,
  extendCoreObjectSchema,
  optPos,
  reqPos,
  type CoreOperationSpec,
} from './types.js'

const SAFE_POSITIVE_INT = SCHEMA_PRIMITIVES.safePositiveInt
const SAFE_NON_NEGATIVE_INT = SCHEMA_PRIMITIVES.safeNonNegativeInt
const OWNERSHIP_SCHEMA = s.enum(['human', 'helmx'] as const)
const NON_EMPTY_STRING = SCHEMA_PRIMITIVES.nonEmptyString
const SUBMISSION_OUTPUT_SCHEMA = s.object({ submissionId: s.string() }, { additionalProperties: true })
const CONV_PATH = { pathValidators: { id: 'positiveInt' as const } }
const CONV_POS = optPos('conversationId', 'id')

const withConvId = (body: unknown, extra: Record<string, JsonSchema> = {}): JsonSchema =>
  extendCoreObjectSchema(body, { conversationId: SAFE_POSITIVE_INT, ...extra }, ['conversationId'])

/**
 * Compose an action-only mutation request schema: required `conversationId`, optional controls,
 * optional CAS `expectedStateSeq`, then body.
 */
const convMutationAction = (body: unknown = CORE_EMPTY_INPUT_SCHEMA, controls: Record<string, JsonSchema> = {}) => ({
  inputSchema: extendCoreObjectSchema(
    body,
    { conversationId: SAFE_POSITIVE_INT, ...controls, expectedStateSeq: SAFE_NON_NEGATIVE_INT },
    ['conversationId'],
  ),
})

export const CONVERSATION_CORE_OPERATIONS = [
  // Note: the first 14 actionable entries preserve the exact `core:conversations` manifest registration order.
  defineCoreOp('conversations.search', {
    description:
      'Full-text FTS5 search across conversation titles and message bodies (supports optional conversationId, profileId, ownedBy, topLevelOnly, tag, updatedAfter, updatedBefore, limit, offset, maxPerConversation; returns { hits, hasMore })',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationSearchQuery),
    cli: {
      command: ['search'],
      positional: reqPos('q', 'query'),
      flagAliases: { conversationId: 'conversation', profileId: 'profile', topLevelOnly: 'top-level' },
    },
    action: { idempotent: true },
  }),
  defineCoreOp('conversations.list', {
    description:
      'List conversations with optional filters (defaults to top-level human conversations unless all/parentConversationId/tag/ownedBy/topLevelOnly=false is specified; supports optional q, nodeId, cwd, sort, limit, offset)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationListQuery),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { methodNotAllowed: true },
    cli: {
      command: ['conversations', 'list'],
      description:
        'List conversations (top-level human conversations by default; --owned-by helmx lists automated sessions, --all includes everything, --parent filters direct children; supports --q, --node, --cwd, --sort, --limit, --offset)',
      flagAliases: { profileId: 'profile', parentConversationId: 'parent', topLevelOnly: 'top-level', nodeId: 'node' },
    },
    action: { idempotent: true },
  }),
  defineCoreOp('conversations.get', {
    description:
      'Get conversation summary and paginated timeline entries (limit 1..500 or turn-aligned turns 1..50, mutually exclusive; view "full" [default] or "compact" for timing/tool metadata; use nextCursor for older pages)',
    inputSchema: s.object(
      {
        conversationId: SAFE_POSITIVE_INT,
        limit: s.optional(s.integer({ minimum: 1, maximum: 500 })),
        turns: s.optional(s.integer({ minimum: 1, maximum: 50 })),
        cursor: s.optional(NON_EMPTY_STRING),
        view: s.optional(s.enum(['full', 'compact'] as const)),
      },
      { not: { type: 'object', required: ['limit', 'turns'] } },
    ),
    http: { ...CONV_PATH, methodNotAllowed: true },
    cli: { command: ['conversations', 'get'], positional: CONV_POS },
    action: { idempotent: true },
  }),
  defineCoreOp('conversations.entry', {
    description: 'Read a single untruncated timeline entry from a conversation',
    inputSchema: s.object({ conversationId: SAFE_POSITIVE_INT, entryId: SAFE_POSITIVE_INT }),
    http: { pathValidators: { id: 'positiveInt', entryId: 'positiveInt' } },
    cli: {
      command: ['conversations', 'entry'],
      positional: [
        { field: 'conversationId', required: false, label: 'id' },
        { field: 'entryId', required: true, label: 'entryId' },
      ],
    },
    action: { idempotent: true },
  }),
  defineCoreOp('conversations.create', {
    description: 'Create a new conversation (defaults to ownedBy="human" unless explicitly specified)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationInit),
    http: { status: 201, methodNotAllowed: true },
    cli: { command: ['conversations', 'create'], flagAliases: { nodeId: 'node' } },
    action: { inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.conversationInit, { ownedBy: OWNERSHIP_SCHEMA }) },
  }),
  defineCoreOp('conversations.update', {
    description: 'Partially update conversation metadata, profile, model, thinking level, node, or cwd; or acknowledge the latest turn failure',
    inputSchema: withConvId(REQUEST_SCHEMAS.conversationPatch),
    http: {
      ...CONV_PATH,
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationPatch),
      methodNotAllowed: true,
    },
    cli: {
      command: ['conversations', 'update'],
      positional: CONV_POS,
      flagAliases: { nodeId: 'node', thinkingLevel: 'thinking' },
    },
    action: convMutationAction(REQUEST_SCHEMAS.conversationPatch),
  }),
  defineCoreOp('conversations.runtime_model', {
    description:
      'Set or clear a transient runtime model/thinkingLevel override on a conversation (clear: true restores baseline; 409 ask_pending if blocked)',
    inputSchema: withConvId(REQUEST_SCHEMAS.conversationRuntimeModel),
    http: {
      ...CONV_PATH,
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationRuntimeModel),
      methodNotAllowed: true,
    },
    cli: {
      command: ['conversations', 'runtime-model'],
      description:
        'Set or clear a transient runtime model/thinkingLevel override on a conversation (PUT /api/conversations/:id/runtime-model)',
      positional: CONV_POS,
      flagAliases: { thinkingLevel: 'thinking' },
    },
    action: convMutationAction(REQUEST_SCHEMAS.conversationRuntimeModel),
  }),
  defineCoreOp('conversations.send', {
    description:
      'Submit input to a conversation (optionally waiting for the reply); forces origin="agent" in session or process-token context and supports optional CAS expectedStateSeq',
    inputSchema: withConvId(REQUEST_SCHEMAS.conversationInput, { wait: s.boolean() }),
    outputSchema: SUBMISSION_OUTPUT_SCHEMA,
    http: { status: 202, ...CONV_PATH, bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationInput) },
    cli: {
      command: ['send'],
      positional: [
        { field: 'conversationId', required: false, label: 'id' },
        { field: 'text', required: false, label: 'text' },
      ],
      flagAliases: { attachments: 'attach', replaceFromEntryId: 'replace-from', thinkingLevel: 'thinking' },
      jsonFileFields: ['references'],
    },
    action: convMutationAction(REQUEST_SCHEMAS.conversationInput, { wait: s.boolean() }),
  }),
  defineCoreOp('conversations.continue', {
    description:
      'Continue an idle conversation from its current context without rewinding or adding a new user message (optionally waiting for the reply); self-continue forbidden',
    inputSchema: withConvId(CORE_EMPTY_INPUT_SCHEMA, { wait: s.boolean() }),
    outputSchema: SUBMISSION_OUTPUT_SCHEMA,
    http: { status: 202, ...CONV_PATH },
    cli: { command: ['conversations', 'continue'], positional: CONV_POS },
    action: convMutationAction(CORE_EMPTY_INPUT_SCHEMA, { wait: s.boolean() }),
  }),
  defineCoreOp('conversations.withdraw', {
    description: 'Withdraw a queued input submission from a conversation',
    inputSchema: withConvId(REQUEST_SCHEMAS.conversationWithdraw),
    http: { ...CONV_PATH, bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationWithdraw) },
    cli: { command: ['conversations', 'withdraw'], positional: CONV_POS },
    action: convMutationAction(REQUEST_SCHEMAS.conversationWithdraw),
  }),
  defineCoreOp('conversations.promote', {
    description: 'Promote a queued followUp submission to steer so it injects at the next step boundary',
    inputSchema: withConvId(REQUEST_SCHEMAS.conversationPromote),
    http: { ...CONV_PATH, bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationPromote) },
    cli: { command: ['conversations', 'promote'], positional: CONV_POS },
    action: convMutationAction(REQUEST_SCHEMAS.conversationPromote),
  }),
  defineCoreOp('conversations.abort', {
    description: 'Abort the currently running turn of another conversation (self-abort forbidden)',
    inputSchema: CORE_CONV_ID_INPUT_SCHEMA,
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: CONV_PATH,
    cli: { command: ['abort'], positional: CONV_POS },
    action: convMutationAction(),
  }),
  defineCoreOp('conversations.reset', {
    description: 'Reset context of another conversation with optional handoff text (self-reset forbidden)',
    inputSchema: withConvId(REQUEST_SCHEMAS.conversationReset),
    http: { ...CONV_PATH, bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationReset) },
    cli: { command: ['conversations', 'reset'], positional: CONV_POS },
    action: convMutationAction(REQUEST_SCHEMAS.conversationReset),
  }),
  defineCoreOp('conversations.compact', {
    description: 'Enqueue manual context compaction for a conversation with optional instructions',
    inputSchema: withConvId(REQUEST_SCHEMAS.conversationCompact),
    http: { status: 202, ...CONV_PATH, bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationCompact) },
    cli: { command: ['conversations', 'compact'], positional: CONV_POS },
    action: convMutationAction(REQUEST_SCHEMAS.conversationCompact),
  }),
  defineCoreOp('conversations.fork', {
    description:
      'Fork a new conversation from a specified entry or latest clean anchor (inherits source ownership by default; peer-level unless parentConversationId is set)',
    inputSchema: withConvId(REQUEST_SCHEMAS.conversationFork),
    http: { status: 201, ...CONV_PATH, bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationFork) },
    cli: { command: ['conversations', 'fork'], positional: CONV_POS },
    action: { inputSchema: withConvId(REQUEST_SCHEMAS.conversationFork, { ownedBy: OWNERSHIP_SCHEMA }) },
  }),
  defineCoreOp('conversations.delete', {
    description: 'Delete another conversation and its derived child subtree (self-delete forbidden)',
    inputSchema: CORE_CONV_ID_INPUT_SCHEMA,
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { ...CONV_PATH, methodNotAllowed: true },
    cli: { command: ['conversations', 'delete'], sharedCommand: true },
    action: convMutationAction(),
  }),
  defineCoreOp('conversations.bulk_delete', {
    description:
      'Delete one or more conversations (POST /api/conversations/bulk-delete; cascades derived child conversations; plugin-managed conversations are protected and reported per item)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationBulkDelete),
    http: { methodNotAllowed: true },
    cli: { command: ['conversations', 'delete'], positional: optPos('ids', 'id...'), sharedCommand: true },
  }),
  defineCoreOp('conversations.artifacts_list', {
    description: 'List conversation artifacts metadata (GET /api/conversations/:id/artifacts)',
    inputSchema: CORE_CONV_ID_INPUT_SCHEMA,
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: CONV_PATH,
    cli: { command: ['artifacts', 'list'], positional: CONV_POS },
    action: { idempotent: true },
  }),
  defineCoreOp('conversations.grep', {
    description:
      'Grep within a single conversation across redacted visible entries (user, assistant, tool calls/outputs, and thinking); supports literal substring or safe regex, scope filter, afterResetOnly, chronological order, and cursor pagination',
    inputSchema: s.object({
      conversationId: SAFE_POSITIVE_INT,
      pattern: s.string({ minLength: 1, maxLength: 500 }),
      regex: s.optional(s.boolean()),
      ignoreCase: s.optional(s.boolean()),
      scope: s.optional(s.string({ minLength: 1, maxLength: 100 })),
      afterResetOnly: s.optional(s.boolean()),
      limit: s.optional(s.integer({ minimum: 1, maximum: 100 })),
      cursor: s.optional(NON_EMPTY_STRING),
    }),
    http: CONV_PATH,
    cli: {
      command: ['conversations', 'grep'],
      positional: [
        { field: 'conversationId', required: false, label: 'id' },
        { field: 'pattern', required: true, label: 'pattern' },
      ],
    },
    action: { idempotent: true },
  }),
] as const satisfies readonly CoreOperationSpec[]

export type ConversationCoreOperation = (typeof CONVERSATION_CORE_OPERATIONS)[number]
export type ConversationCoreOperationKey = ConversationCoreOperation['key']
