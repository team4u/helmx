/** Core Operation specifications for `conversations` (incl. `search` and `artifacts_list`). */
import type { JsonSchema } from '../plugin-contract-types.js'
import { CONVERSATION_DTO_SCHEMAS } from '../conversation-schemas.js'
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

const POS_INT = SCHEMA_PRIMITIVES.safePositiveInt
const NON_NEG_INT = SCHEMA_PRIMITIVES.safeNonNegativeInt
const NON_EMPTY = SCHEMA_PRIMITIVES.nonEmptyString
const SUBMISSION_ACCEPTED = s.object({ status: s.literal('accepted'), submissionId: POS_INT })
const INPUT_HANDLED = s.object({ status: s.literal('handled') })
const INPUT_COMPLETED = s.object({ status: s.literal('completed'), conversationId: POS_INT, submissionId: POS_INT, entryId: POS_INT, text: s.string() })
const SEND_OUTPUT = s.union([SUBMISSION_ACCEPTED, INPUT_HANDLED, INPUT_COMPLETED])
const SUMMARY_OUTPUT = cloneProtocolJsonSchema(CONVERSATION_DTO_SCHEMAS.summary)
const ENTRY_PLACEMENT = { entryId: s.optional(POS_INT) }

const CONV_PATH = { pathValidators: { id: 'positiveInt' as const } }
const CONV_POS = optPos('conversationId', 'id')

const withConvId = (body: unknown, extra: Record<string, JsonSchema> = {}): JsonSchema =>
  extendCoreObjectSchema(body, { conversationId: POS_INT, ...extra }, ['conversationId'])

const convMutationInput = (body: unknown = CORE_EMPTY_INPUT_SCHEMA, controls: Record<string, JsonSchema> = {}, required: string[] = []) =>
  extendCoreObjectSchema(body, { conversationId: POS_INT, ...controls, expectedStateSeq: NON_NEG_INT }, ['conversationId', ...required])

const WAIT = s.boolean({ description: 'Wait for the reply. Defaults to returning after admission.' })

export const CONVERSATION_CORE_OPERATIONS = [
  defineCoreOp('conversations.search', {
    description:
      'Full-text FTS5 search across conversation titles and message bodies (supports optional conversationId, profileId, ownedBy, topLevelOnly, tag, updatedAfter, updatedBefore, limit, offset, maxPerConversation; returns { hits, hasMore })',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationSearchQuery),
    cli: { command: ['search'], positional: reqPos('q', 'query'), flagAliases: { conversationId: 'conversation', profileId: 'profile', topLevelOnly: 'top-level' } },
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
        conversationId: POS_INT,
        limit: s.optional(s.integer({ minimum: 1, maximum: 500 })),
        turns: s.optional(s.integer({ minimum: 1, maximum: 50 })),
        cursor: s.optional(NON_EMPTY),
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
    inputSchema: s.object({ conversationId: POS_INT, entryId: POS_INT }),
    http: { pathValidators: { id: 'positiveInt', entryId: 'positiveInt' } },
    cli: { command: ['conversations', 'entry'], positional: [{ field: 'conversationId', required: false, label: 'id' }, { field: 'entryId', required: true, label: 'entryId' }] },
    action: { idempotent: true },
  }),
  defineCoreOp('conversations.create', {
    description: 'Create a new conversation (defaults to ownedBy="human" unless explicitly specified)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationInit),
    http: { status: 201, methodNotAllowed: true },
    cli: { command: ['conversations', 'create'], flagAliases: { nodeId: 'node' } },
    outputSchema: SUMMARY_OUTPUT,
  }),
  defineCoreOp('conversations.update', {
    description: 'Partially update conversation metadata, profile, model, thinking level, node, or cwd; or acknowledge the latest turn failure',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationPatch),
    outputSchema: SUMMARY_OUTPUT,
    http: { ...CONV_PATH, methodNotAllowed: true },
    cli: { command: ['conversations', 'update'], positional: CONV_POS, flagAliases: { nodeId: 'node', thinkingLevel: 'thinking' } },
  }),
  defineCoreOp('conversations.runtime_model', {
    description:
      'Set or clear a transient runtime model/thinkingLevel override on a conversation (model: null restores baseline; setting an override fails while an ask is pending)',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationRuntimeModel),
    outputSchema: SUMMARY_OUTPUT,
    http: { ...CONV_PATH, methodNotAllowed: true },
    cli: {
      command: ['conversations', 'runtime-model'],
      description: 'Set or clear a transient runtime model/thinkingLevel override on a conversation (PUT /api/conversations/:id/runtime-model)',
      positional: CONV_POS,
      flagAliases: { thinkingLevel: 'thinking' },
    },
  }),
  defineCoreOp('conversations.send', {
    description: 'Send input to a conversation. By default returns after admission. Set wait to receive the reply. The caller determines the input origin.',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationInput, { wait: WAIT }),
    outputSchema: SEND_OUTPUT,
    http: { ...CONV_PATH, status: 202, bodySchema: extendCoreObjectSchema(REQUEST_SCHEMAS.conversationInput, { expectedStateSeq: NON_NEG_INT }) },
    cli: {
      command: ['send'],
      positional: [{ field: 'conversationId', required: false, label: 'id' }, { field: 'text', required: false, label: 'text' }],
      flagAliases: { attachments: 'attach', thinkingLevel: 'thinking' },
      jsonFileFields: ['references'],
    },
  }),
  defineCoreOp('conversations.rewrite', {
    description: 'Replace an editable human input and its subsequent history in an idle conversation, then run the replacement. Requires the observed stateChangeSeq.',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationRewrite, { wait: WAIT }, ['expectedStateSeq']),
    outputSchema: SEND_OUTPUT,
    http: { ...CONV_PATH, status: 202, bodySchema: extendCoreObjectSchema(REQUEST_SCHEMAS.conversationRewrite, { expectedStateSeq: NON_NEG_INT }, ['expectedStateSeq']) },
    cli: {
      command: ['conversations', 'rewrite'],
      positional: CONV_POS,
      flagAliases: { attachments: 'attach', thinkingLevel: 'thinking' },
      jsonFileFields: ['references'],
    },
  }),
  defineCoreOp('conversations.continue', {
    description: 'Continue an idle conversation from its current context without adding a user message. Optionally wait for the reply. Self-continue is forbidden.',
    inputSchema: convMutationInput(CORE_EMPTY_INPUT_SCHEMA, { wait: WAIT }),
    outputSchema: s.union([SUBMISSION_ACCEPTED, INPUT_COMPLETED]),
    http: { status: 202, ...CONV_PATH },
    cli: { command: ['conversations', 'continue'], positional: CONV_POS },
  }),
  defineCoreOp('conversations.withdraw', {
    description: 'Withdraw a queued input submission from a conversation',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationWithdraw),
    outputSchema: s.object({ status: s.enum(['withdrawn', 'already_placed', 'settled'] as const), ...ENTRY_PLACEMENT, input: s.optional(s.object({ text: s.string(), attachments: s.optional(s.array(s.anyObject())), references: s.optional(s.array(s.anyObject())) })) }),
    http: { ...CONV_PATH },
    cli: { command: ['conversations', 'withdraw'], positional: CONV_POS },
  }),
  defineCoreOp('conversations.promote', {
    description: 'Promote a queued followUp submission to steer so it injects at the next step boundary',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationPromote),
    outputSchema: s.object({ status: s.enum(['promoted', 'already_steer', 'already_placed', 'settled'] as const), ...ENTRY_PLACEMENT }),
    http: { ...CONV_PATH },
    cli: { command: ['conversations', 'promote'], positional: CONV_POS },
  }),
  defineCoreOp('conversations.abort', {
    description: 'Abort the currently running turn of another conversation (self-abort forbidden)',
    inputSchema: convMutationInput(),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: CONV_PATH,
    cli: { command: ['abort'], positional: CONV_POS },
  }),
  defineCoreOp('conversations.reset', {
    description: 'Reset context of another conversation with optional handoff text (self-reset forbidden)',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationReset),
    outputSchema: SUMMARY_OUTPUT,
    http: { ...CONV_PATH },
    cli: { command: ['conversations', 'reset'], positional: CONV_POS },
  }),
  defineCoreOp('conversations.compact', {
    description: 'Enqueue manual context compaction for a conversation with optional instructions',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationCompact),
    outputSchema: { type: 'object', properties: { taskId: POS_INT, conversation: SUMMARY_OUTPUT }, required: ['taskId', 'conversation'], additionalProperties: false },
    http: { ...CONV_PATH, status: 202 },
    cli: { command: ['conversations', 'compact'], positional: CONV_POS },
  }),
  defineCoreOp('conversations.fork', {
    description:
      'Fork a peer conversation from an entry or the latest clean anchor. The fork records its source. Defaults to human ownership for direct user HTTP and source ownership for agent callers.',
    inputSchema: withConvId(REQUEST_SCHEMAS.conversationFork),
    outputSchema: SUMMARY_OUTPUT,
    http: { ...CONV_PATH, status: 201 },
    cli: { command: ['conversations', 'fork'], positional: CONV_POS },
  }),
  defineCoreOp('conversations.delete', {
    description: 'Delete another conversation and its derived child subtree (self-delete forbidden)',
    inputSchema: convMutationInput(),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { ...CONV_PATH, methodNotAllowed: true },
    cli: { command: ['conversations', 'delete'], sharedCommand: true },
  }),
  defineCoreOp('conversations.bulk_delete', {
    description:
      'Delete one or more conversations (POST /api/conversations/bulk-delete; cascades derived child conversations; plugin-managed conversations are protected and reported per item)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationBulkDelete),
    outputSchema: s.object({ deleted: s.array(POS_INT), failures: s.array(s.object({ id: POS_INT, code: s.string(), message: s.string() })) }),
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
      conversationId: POS_INT,
      pattern: s.string({ minLength: 1, maxLength: 500 }),
      regex: s.optional(s.boolean()),
      ignoreCase: s.optional(s.boolean()),
      scope: s.optional(s.string({ minLength: 1, maxLength: 100 })),
      afterResetOnly: s.optional(s.boolean()),
      limit: s.optional(s.integer({ minimum: 1, maximum: 100 })),
      cursor: s.optional(NON_EMPTY),
    }),
    http: CONV_PATH,
    cli: { command: ['conversations', 'grep'], positional: [{ field: 'conversationId', required: false, label: 'id' }, { field: 'pattern', required: true, label: 'pattern' }] },
    action: { idempotent: true },
  }),
] as const satisfies readonly CoreOperationSpec[]

export type ConversationCoreOperation = (typeof CONVERSATION_CORE_OPERATIONS)[number]
export type ConversationCoreOperationKey = ConversationCoreOperation['key']
