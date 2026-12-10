/**
 * Declarative Core Operation specifications for the `conversations` (incl. `search` and `artifacts_list`) domain.
 * Drives HTTP (`/api/conversations*`, `/api/search`), `core:conversations.*` actions, and static CLI commands.
 */
import { CORE_HTTP_ROUTES } from '../core-rpc-routes.js'
import type { JsonSchema } from '../plugin-contract-types.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_EMPTY_INPUT_SCHEMA,
  CORE_OBJECT_OUTPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  extendCoreObjectSchema,
  type CoreOperationSpec,
} from './types.js'

const SAFE_POSITIVE_INT = SCHEMA_PRIMITIVES.safePositiveInt
const SAFE_NON_NEGATIVE_INT = SCHEMA_PRIMITIVES.safeNonNegativeInt
const OWNERSHIP_SCHEMA = s.enum(['human', 'helmx'] as const)
const NON_EMPTY_STRING = SCHEMA_PRIMITIVES.nonEmptyString
const SUBMISSION_OUTPUT_SCHEMA = s.object(
  { submissionId: s.string() },
  { additionalProperties: true },
)

/**
 * Compose an action-only mutation request schema: required `conversationId`, optional action controls,
 * optional CAS `expectedStateSeq`, then the optional domain body (preserving exact property order).
 */
function conversationMutationActionInputSchema(
  body: unknown = CORE_EMPTY_INPUT_SCHEMA,
  controls: Record<string, JsonSchema> = {},
): JsonSchema {
  return extendCoreObjectSchema(
    body,
    { conversationId: SAFE_POSITIVE_INT, ...controls, expectedStateSeq: SAFE_NON_NEGATIVE_INT },
    ['conversationId'],
  )
}

export const CONVERSATION_CORE_OPERATIONS = [
  // Note: the first 14 actionable entries preserve the exact `core:conversations` manifest registration order.
  {
    key: 'conversations.search',
    domain: 'conversations',
    id: 'search',
    description:
      'Full-text FTS5 search across conversation titles and message bodies (supports optional conversationId, profileId, ownedBy, topLevelOnly, tag, updatedAfter, updatedBefore, limit, offset, maxPerConversation; returns { hits, hasMore })',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationSearchQuery),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.search'],
    },
    cli: {
      command: ['search'],
      positional: [{ field: 'q', required: true, label: 'query' }],
      flagAliases: {
        conversationId: 'conversation',
        profileId: 'profile',
        topLevelOnly: 'top-level',
      },
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'conversations.list',
    domain: 'conversations',
    id: 'list',
    description:
      'List conversations with optional filters (defaults to top-level human conversations unless all/parentConversationId/tag/ownedBy/topLevelOnly=false is specified; supports optional q, nodeId, cwd, sort, limit, offset)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationListQuery),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.list'],
      methodNotAllowed: true,
    },
    cli: {
      command: ['conversations', 'list'],
      description:
        'List conversations (top-level human conversations by default; --owned-by helmx lists automated sessions, --all includes everything, --parent filters direct children; supports --q, --node, --cwd, --sort, --limit, --offset)',
      flagAliases: {
        profileId: 'profile',
        parentConversationId: 'parent',
        topLevelOnly: 'top-level',
        nodeId: 'node',
      },
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'conversations.get',
    domain: 'conversations',
    id: 'get',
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
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.get'],
      pathValidators: { id: 'positiveInt' },
      methodNotAllowed: true,
    },
    cli: {
      command: ['conversations', 'get'],
      positional: [{ field: 'conversationId', required: false, label: 'id' }],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'conversations.entry',
    domain: 'conversations',
    id: 'entry',
    description: 'Read a single untruncated timeline entry from a conversation',
    inputSchema: s.object({
      conversationId: SAFE_POSITIVE_INT,
      entryId: SAFE_POSITIVE_INT,
    }),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.entry'],
      pathValidators: { id: 'positiveInt', entryId: 'positiveInt' },
    },
    cli: {
      command: ['conversations', 'entry'],
      positional: [
        { field: 'conversationId', required: false, label: 'id' },
        { field: 'entryId', required: true, label: 'entryId' },
      ],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'conversations.create',
    domain: 'conversations',
    id: 'create',
    description:
      'Create a new conversation (defaults to ownedBy="human" unless explicitly specified)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationInit),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.create'],
      status: 201,
      methodNotAllowed: true,
    },
    cli: {
      command: ['conversations', 'create'],
      flagAliases: { nodeId: 'node' },
    },
    action: {
      exposeToPrompt: false,
      inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.conversationInit, {
        ownedBy: OWNERSHIP_SCHEMA,
      }),
    },
  },
  {
    key: 'conversations.update',
    domain: 'conversations',
    id: 'update',
    description: 'Partially update conversation metadata, profile, model, thinking level, node, or cwd; or acknowledge the latest turn failure',
    inputSchema: extendCoreObjectSchema(
      REQUEST_SCHEMAS.conversationPatch,
      { conversationId: SAFE_POSITIVE_INT },
      ['conversationId'],
    ),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.update'],
      pathValidators: { id: 'positiveInt' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationPatch),
      methodNotAllowed: true,
    },
    cli: {
      command: ['conversations', 'update'],
      positional: [{ field: 'conversationId', required: false, label: 'id' }],
      flagAliases: { nodeId: 'node', thinkingLevel: 'thinking' },
    },
    action: {
      exposeToPrompt: false,
      inputSchema: conversationMutationActionInputSchema(REQUEST_SCHEMAS.conversationPatch),
    },
  },
  {
    key: 'conversations.runtime_model',
    domain: 'conversations',
    id: 'runtime_model',
    description:
      'Set or clear a transient runtime model/thinkingLevel override on a conversation (clear: true restores baseline; 409 ask_pending if blocked)',
    inputSchema: extendCoreObjectSchema(
      REQUEST_SCHEMAS.conversationRuntimeModel,
      { conversationId: SAFE_POSITIVE_INT },
      ['conversationId'],
    ),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.runtime_model'],
      pathValidators: { id: 'positiveInt' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationRuntimeModel),
      methodNotAllowed: true,
    },
    cli: {
      command: ['conversations', 'runtime-model'],
      description:
        'Set or clear a transient runtime model/thinkingLevel override on a conversation (PUT /api/conversations/:id/runtime-model)',
      positional: [{ field: 'conversationId', required: false, label: 'id' }],
      flagAliases: { thinkingLevel: 'thinking' },
    },
    action: {
      exposeToPrompt: false,
      inputSchema: conversationMutationActionInputSchema(REQUEST_SCHEMAS.conversationRuntimeModel),
    },
  },
  {
    key: 'conversations.send',
    domain: 'conversations',
    id: 'send',
    description:
      'Submit input to a conversation (optionally waiting for the reply); forces origin="agent" in session or process-token context and supports optional CAS expectedStateSeq',
    inputSchema: extendCoreObjectSchema(
      REQUEST_SCHEMAS.conversationInput,
      { conversationId: SAFE_POSITIVE_INT, wait: s.boolean() },
      ['conversationId'],
    ),
    outputSchema: SUBMISSION_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.send'],
      status: 202,
      pathValidators: { id: 'positiveInt' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationInput),
    },
    cli: {
      command: ['send'],
      positional: [
        { field: 'conversationId', required: false, label: 'id' },
        { field: 'text', required: false, label: 'text' },
      ],
      flagAliases: { attachments: 'attach', replaceFromEntryId: 'replace-from', thinkingLevel: 'thinking' },
      jsonFileFields: ['references'],
    },
    action: {
      exposeToPrompt: false,
      inputSchema: conversationMutationActionInputSchema(REQUEST_SCHEMAS.conversationInput, {
        wait: s.boolean(),
      }),
    },
  },
  {
    key: 'conversations.continue',
    domain: 'conversations',
    id: 'continue',
    description:
      'Continue an idle conversation from its current context without rewinding or adding a new user message (optionally waiting for the reply); self-continue forbidden',
    inputSchema: extendCoreObjectSchema(
      CORE_EMPTY_INPUT_SCHEMA,
      { conversationId: SAFE_POSITIVE_INT, wait: s.boolean() },
      ['conversationId'],
    ),
    outputSchema: SUBMISSION_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.continue'],
      status: 202,
      pathValidators: { id: 'positiveInt' },
    },
    cli: {
      command: ['conversations', 'continue'],
      positional: [{ field: 'conversationId', required: false, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
      inputSchema: conversationMutationActionInputSchema(CORE_EMPTY_INPUT_SCHEMA, {
        wait: s.boolean(),
      }),
    },
  },
  {
    key: 'conversations.withdraw',
    domain: 'conversations',
    id: 'withdraw',
    description: 'Withdraw a queued input submission from a conversation',
    inputSchema: extendCoreObjectSchema(
      REQUEST_SCHEMAS.conversationWithdraw,
      { conversationId: SAFE_POSITIVE_INT },
      ['conversationId'],
    ),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.withdraw'],
      pathValidators: { id: 'positiveInt' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationWithdraw),
    },
    cli: {
      command: ['conversations', 'withdraw'],
      positional: [{ field: 'conversationId', required: false, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
      inputSchema: conversationMutationActionInputSchema(REQUEST_SCHEMAS.conversationWithdraw),
    },
  },
  {
    key: 'conversations.promote',
    domain: 'conversations',
    id: 'promote',
    description: 'Promote a queued followUp submission to steer so it injects at the next step boundary',
    inputSchema: extendCoreObjectSchema(
      REQUEST_SCHEMAS.conversationPromote,
      { conversationId: SAFE_POSITIVE_INT },
      ['conversationId'],
    ),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.promote'],
      pathValidators: { id: 'positiveInt' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationPromote),
    },
    cli: {
      command: ['conversations', 'promote'],
      positional: [{ field: 'conversationId', required: false, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
      inputSchema: conversationMutationActionInputSchema(REQUEST_SCHEMAS.conversationPromote),
    },
  },
  {
    key: 'conversations.abort',
    domain: 'conversations',
    id: 'abort',
    description:
      'Abort the currently running turn of another conversation (self-abort forbidden)',
    inputSchema: s.object({ conversationId: SAFE_POSITIVE_INT }),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.abort'],
      pathValidators: { id: 'positiveInt' },
    },
    cli: {
      command: ['abort'],
      positional: [{ field: 'conversationId', required: false, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
      inputSchema: conversationMutationActionInputSchema(),
    },
  },
  {
    key: 'conversations.reset',
    domain: 'conversations',
    id: 'reset',
    description: 'Reset context of another conversation with optional handoff text (self-reset forbidden)',
    inputSchema: extendCoreObjectSchema(
      REQUEST_SCHEMAS.conversationReset,
      { conversationId: SAFE_POSITIVE_INT },
      ['conversationId'],
    ),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.reset'],
      pathValidators: { id: 'positiveInt' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationReset),
    },
    cli: {
      command: ['conversations', 'reset'],
      positional: [{ field: 'conversationId', required: false, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
      inputSchema: conversationMutationActionInputSchema(REQUEST_SCHEMAS.conversationReset),
    },
  },
  {
    key: 'conversations.compact',
    domain: 'conversations',
    id: 'compact',
    description: 'Enqueue manual context compaction for a conversation with optional instructions',
    inputSchema: extendCoreObjectSchema(
      REQUEST_SCHEMAS.conversationCompact,
      { conversationId: SAFE_POSITIVE_INT },
      ['conversationId'],
    ),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.compact'],
      status: 202,
      pathValidators: { id: 'positiveInt' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationCompact),
    },
    cli: {
      command: ['conversations', 'compact'],
      positional: [{ field: 'conversationId', required: false, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
      inputSchema: conversationMutationActionInputSchema(REQUEST_SCHEMAS.conversationCompact),
    },
  },
  {
    key: 'conversations.fork',
    domain: 'conversations',
    id: 'fork',
    description:
      'Fork a new conversation from a specified entry or latest clean anchor (inherits source ownership by default; peer-level unless parentConversationId is set)',
    inputSchema: extendCoreObjectSchema(
      REQUEST_SCHEMAS.conversationFork,
      { conversationId: SAFE_POSITIVE_INT },
      ['conversationId'],
    ),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.fork'],
      status: 201,
      pathValidators: { id: 'positiveInt' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationFork),
    },
    cli: {
      command: ['conversations', 'fork'],
      positional: [{ field: 'conversationId', required: false, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
      inputSchema: extendCoreObjectSchema(
        REQUEST_SCHEMAS.conversationFork,
        { conversationId: SAFE_POSITIVE_INT, ownedBy: OWNERSHIP_SCHEMA },
        ['conversationId'],
      ),
    },
  },
  {
    key: 'conversations.delete',
    domain: 'conversations',
    id: 'delete',
    description: 'Delete another conversation and its derived child subtree (self-delete forbidden)',
    inputSchema: s.object({ conversationId: SAFE_POSITIVE_INT }),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.delete'],
      pathValidators: { id: 'positiveInt' },
      methodNotAllowed: true,
    },
    cli: {
      command: ['conversations', 'delete'],
      sharedCommand: true,
    },
    action: {
      exposeToPrompt: false,
      inputSchema: conversationMutationActionInputSchema(),
    },
  },
  {
    key: 'conversations.bulk_delete',
    domain: 'conversations',
    id: 'bulk_delete',
    description:
      'Delete one or more conversations (POST /api/conversations/bulk-delete; cascades derived child conversations; plugin-managed conversations are protected and reported per item)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.conversationBulkDelete),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.bulk_delete'],
      methodNotAllowed: true,
    },
    cli: {
      command: ['conversations', 'delete'],
      positional: [{ field: 'ids', required: false, label: 'id...' }],
      sharedCommand: true,
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'conversations.artifacts_list',
    domain: 'conversations',
    id: 'artifacts_list',
    description: 'List conversation artifacts metadata (GET /api/conversations/:id/artifacts)',
    inputSchema: s.object({ conversationId: SAFE_POSITIVE_INT }),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.artifacts_list'],
      pathValidators: { id: 'positiveInt' },
    },
    cli: {
      command: ['artifacts', 'list'],
      positional: [{ field: 'conversationId', required: false, label: 'id' }],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'conversations.grep',
    domain: 'conversations',
    id: 'grep',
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
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['conversations.grep'],
      pathValidators: { id: 'positiveInt' },
    },
    cli: {
      command: ['conversations', 'grep'],
      positional: [
        { field: 'conversationId', required: false, label: 'id' },
        { field: 'pattern', required: true, label: 'pattern' },
      ],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
] as const satisfies readonly CoreOperationSpec[]

export type ConversationCoreOperation = (typeof CONVERSATION_CORE_OPERATIONS)[number]
export type ConversationCoreOperationKey = ConversationCoreOperation['key']
