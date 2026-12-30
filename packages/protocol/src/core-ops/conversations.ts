/** Core Operation specifications for `conversations` (incl. `search` and `artifacts_list`). */
import { ARTIFACT_KINDS } from '../artifact.js'
import { CONVERSATION_DETAIL_VIEWS, MAX_CONVERSATION_DETAIL_CURSOR_LENGTH, MAX_CONVERSATION_DETAIL_LIMIT, MAX_CONVERSATION_DETAIL_TURNS } from '../conversation.js'
import { CONVERSATION_READ_OUTPUT_SCHEMAS } from '../conversation-schemas.js'
import { conversationGroupScopeSchema, conversationTreeQuerySchema, conversationTreeQueryResultSchema } from '../conversation-tree-schemas.js'
import type { JsonSchema } from '../plugin-contract-types.js'
import { CONVERSATION_DTO_SCHEMAS } from '../conversation-schemas.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import {
  CORE_CONV_ID_INPUT_SCHEMA,
  CORE_EMPTY_INPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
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
const SUMMARY_OUTPUT = CONVERSATION_DTO_SCHEMAS.summary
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
      'Full-text FTS5 search across conversation titles and message bodies (supports conversationId or conversationIds, profileId, ownedBy, topLevelOnly, tag, updatedAfter, updatedBefore, limit, offset, maxPerConversation). Returns { hits, hasMore } (default cap of two hits per conversation unless conversationId is supplied)',
    inputSchema: REQUEST_SCHEMAS.conversationSearchQuery,
    outputSchema: CONVERSATION_READ_OUTPUT_SCHEMAS.search,
    http: { strictQuery: true },
    cli: { command: ['search'], positional: reqPos('q', 'query'), flagAliases: { conversationId: 'conversation', profileId: 'profile', topLevelOnly: 'top-level' } },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('conversations.list', {
    description:
      'List conversation summaries with independent level, ownedBy and direct parent filters. Defaults to all owners and levels, newest updated first, 50 per page. Pass nextCursor as cursor to fetch the next page. With conversationIds, set withWatermark to include the event stream bootId and seq for the page.',
    inputSchema: REQUEST_SCHEMAS.conversationListQuery,
    outputSchema: CONVERSATION_READ_OUTPUT_SCHEMAS.list,
    http: { methodNotAllowed: true, strictQuery: true },
    cli: {
      flagAliases: { profileId: 'profile', parentConversationId: 'parent', nodeId: 'node' },
    },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('conversations.query', {
    description:
      'Read conversation overview trees with exact group counts and one bounded page. Use selectionOnly with groupKey for lightweight batch selection. Cursors require unchanged row membership and order across groups. Filter roots by source, bucket, profile, node, project or a public directory scope. Search titles, visible activity, errors or an exact #id, including child matches. Page by groupKey with after or before, or use anchorRowId. Use recentIdle for a single page of unpinned idle human roots ordered by latest exchange (touchedAt) within the requested scope. Activity covers native conversation state.',
    inputSchema: conversationTreeQuerySchema,
    outputSchema: conversationTreeQueryResultSchema,
    http: { methodNotAllowed: true, strictQuery: true },
    cli: { flagAliases: { profileId: 'profile', nodeId: 'node' } },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('conversations.get', {
    description:
      'Read a conversation summary or its timeline. summary returns metadata only. compact (default) returns up to 30 recent entries by default and omits thinking and provider metadata. full returns the timeline display projection. dialogue pages by question with complete replies, cards and process summaries. outline pages by question with first sentences and optional history search q. process reads an inclusive summary range with limit. Use fromEntryId = entry.id and throughEntryId from helmx.process data or entry.process on mixed records. Use aroundEntryId to open history near a visible entry. Use limit or turns and pass nextCursor for older pages or newerCursor for newer pages.',
    inputSchema: s.object(
      {
        conversationId: POS_INT,
        limit: s.optional(s.integer({ minimum: 1, maximum: MAX_CONVERSATION_DETAIL_LIMIT })),
        turns: s.optional(s.integer({ minimum: 1, maximum: MAX_CONVERSATION_DETAIL_TURNS })),
        cursor: s.optional(s.string({ minLength: 1, maxLength: MAX_CONVERSATION_DETAIL_CURSOR_LENGTH })),
        aroundEntryId: s.optional(POS_INT),
        q: s.optional(s.string({ pattern: /\S/.source, maxLength: 256 })),
        fromEntryId: s.optional(POS_INT),
        throughEntryId: s.optional(POS_INT),
        view: s.optional(s.enum(CONVERSATION_DETAIL_VIEWS)),
      },
      { not: { anyOf: [
        { required: ['limit', 'turns'] },
        { required: ['aroundEntryId', 'cursor'] },
        { required: ['q'], not: { required: ['view'], properties: { view: { const: 'outline' } } } },
        { required: ['view', 'limit'], properties: { view: { enum: ['dialogue', 'outline'] } } },
        { required: ['view'], properties: { view: { const: 'process' } }, anyOf: [
          { required: ['turns'] }, { not: { required: ['fromEntryId', 'throughEntryId'] } },
        ] },
        { anyOf: [{ required: ['fromEntryId'] }, { required: ['throughEntryId'] }],
          not: { required: ['view'], properties: { view: { const: 'process' } } } },
        { required: ['view'], properties: { view: { const: 'summary' } }, anyOf: [
          { required: ['limit'] }, { required: ['turns'] }, { required: ['cursor'] }, { required: ['aroundEntryId'] },
        ] },
      ] } },
    ),
    outputSchema: CONVERSATION_READ_OUTPUT_SCHEMAS.get,
    http: { ...CONV_PATH, methodNotAllowed: true, strictQuery: true },
    cli: { positional: CONV_POS },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('conversations.entry', {
    description: 'Read a single untruncated timeline entry from a conversation',
    inputSchema: s.object({ conversationId: POS_INT, entryId: POS_INT }),
    outputSchema: CONVERSATION_READ_OUTPUT_SCHEMAS.entry,
    http: { pathValidators: { id: 'positiveInt', entryId: 'positiveInt' } },
    cli: { positional: [{ field: 'conversationId', required: false, label: 'id' }, { field: 'entryId', required: true, label: 'entryId' }] },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('conversations.queued_input', {
    description:
      'Read one still-queued input (steer or followUp) by submissionId with its full untruncated text and metadata. Returns null once the submission has left the queue; read the placed entry by entryId instead.',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationQueuedInput),
    outputSchema: { anyOf: [CONVERSATION_READ_OUTPUT_SCHEMAS.queuedInput, { type: 'null' }] },
    cli: { positional: CONV_POS },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('conversations.create', {
    description: 'Create a conversation. Set scope and optionally workspaceId for a specific group. Omit both for the default group. Children inherit their parent’s group. Defaults to ownedBy="human".',
    inputSchema: REQUEST_SCHEMAS.conversationInit,
    http: { status: 201, methodNotAllowed: true },
    cli: { flagAliases: { nodeId: 'node', workspaceId: 'workspace' } },
    outputSchema: SUMMARY_OUTPUT,
  }),
  defineCoreOp('conversations.update', {
    description: 'Partially update conversation metadata, profile, model, thinking level, node, or cwd; or acknowledge the latest turn failure',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationPatch, {
      expectedScope: s.union([conversationGroupScopeSchema, s.array(conversationGroupScopeSchema, { minItems: 1, maxItems: 2, uniqueItems: true })]),
    }),
    outputSchema: SUMMARY_OUTPUT,
    http: { ...CONV_PATH, methodNotAllowed: true },
    cli: { positional: CONV_POS, flagAliases: { nodeId: 'node', thinkingLevel: 'thinking' } },
  }),
  defineCoreOp('conversations.runtime_model', {
    description:
      'Set or clear a transient runtime model/thinkingLevel override on a conversation (model: null restores baseline; setting an override fails while an ask is pending)',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationRuntimeModel),
    outputSchema: SUMMARY_OUTPUT,
    http: { ...CONV_PATH, methodNotAllowed: true },
    cli: {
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
      waitForReply: true,
      positional: [{ field: 'conversationId', required: false, label: 'id' }, { field: 'text', required: false, label: 'text' }],
      flagAliases: { attachments: 'attach', thinkingLevel: 'thinking' },
      jsonFileFields: ['references'],
    },
  }),
  defineCoreOp('conversations.rewrite', {
    description: 'Replace a direct human input and its subsequent history in an idle conversation, then run the replacement. Requires the observed stateChangeSeq. Inherited fork entries and self-rewrite are forbidden.',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationRewrite, { wait: WAIT }, ['expectedStateSeq']),
    outputSchema: SEND_OUTPUT,
    http: { ...CONV_PATH, status: 202, bodySchema: extendCoreObjectSchema(REQUEST_SCHEMAS.conversationRewrite, { expectedStateSeq: NON_NEG_INT }, ['expectedStateSeq']) },
    cli: {
      waitForReply: true,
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
    cli: { positional: CONV_POS, waitForReply: true },
  }),
  defineCoreOp('conversations.withdraw', {
    description: 'Withdraw a queued input submission from a conversation',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationWithdraw),
    outputSchema: s.object({ status: s.enum(['withdrawn', 'already_placed', 'settled'] as const), ...ENTRY_PLACEMENT, input: s.optional(s.object({ text: s.string(), attachments: s.optional(s.array(s.anyObject())), references: s.optional(s.array(s.anyObject())) })) }),
    http: { ...CONV_PATH },
    cli: { positional: CONV_POS },
  }),
  defineCoreOp('conversations.promote', {
    description: 'Promote a queued followUp submission to steer so it injects at the next step boundary',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationPromote),
    outputSchema: s.object({ status: s.enum(['promoted', 'already_steer', 'already_placed', 'settled'] as const), ...ENTRY_PLACEMENT }),
    http: { ...CONV_PATH },
    cli: { positional: CONV_POS },
  }),
  defineCoreOp('conversations.abort', {
    description: 'Request that the target conversation stop its active work. Returns an acknowledgement. Self-abort is forbidden.',
    inputSchema: convMutationInput(),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: CONV_PATH,
    cli: { command: ['abort'], positional: CONV_POS },
  }),
  defineCoreOp('conversations.reset', {
    description: 'Clear the active model context, preserve the conversation history, and optionally supply handoff text. Self-reset is forbidden.',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationReset),
    outputSchema: SUMMARY_OUTPUT,
    http: { ...CONV_PATH },
    cli: { positional: CONV_POS, http: { bodyMode: 'required' } },
  }),
  defineCoreOp('conversations.compact', {
    description: 'Enqueue manual context compaction for a conversation with optional instructions',
    inputSchema: convMutationInput(REQUEST_SCHEMAS.conversationCompact),
    outputSchema: { type: 'object', properties: { taskId: POS_INT, conversation: SUMMARY_OUTPUT }, required: ['taskId', 'conversation'], additionalProperties: false },
    http: { ...CONV_PATH, status: 202 },
    cli: { positional: CONV_POS, http: { bodyMode: 'required' } },
  }),
  defineCoreOp('conversations.fork', {
    description:
      'Fork a peer conversation from an entry or the latest clean anchor. The fork records its source. Defaults to human ownership for direct user HTTP and source ownership for agent callers.',
    inputSchema: withConvId(REQUEST_SCHEMAS.conversationFork),
    outputSchema: SUMMARY_OUTPUT,
    http: { ...CONV_PATH, status: 201 },
    cli: { positional: CONV_POS, http: { bodyMode: 'required' } },
  }),
  defineCoreOp('conversations.delete', {
    description: 'Delete another conversation and its derived child subtree (self-delete forbidden). With expectedScope, recheck the current root membership at reservation.',
    inputSchema: convMutationInput(CORE_EMPTY_INPUT_SCHEMA, { expectedScope: conversationGroupScopeSchema }),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { ...CONV_PATH, methodNotAllowed: true },
    cli: { sharedCommand: true },
  }),
  defineCoreOp('conversations.bulk_delete', {
    description:
      'Delete one or more conversations (POST /api/conversations/bulk-delete; cascades derived child conversations; plugin-managed conversations are protected and reported per item)',
    inputSchema: REQUEST_SCHEMAS.conversationBulkDelete,
    outputSchema: s.object({ deleted: s.array(POS_INT), failures: s.array(s.object({ id: POS_INT, code: s.string(), message: s.string() })) }),
    http: { methodNotAllowed: true },
    cli: { command: ['conversations', 'delete'], positional: optPos('ids', 'id...'), sharedCommand: true },
  }),
  defineCoreOp('conversations.artifacts_list', {
    description: 'List conversation artifacts metadata (GET /api/conversations/:id/artifacts)',
    inputSchema: CORE_CONV_ID_INPUT_SCHEMA,
    outputSchema: s.array(s.object({
      id: NON_EMPTY,
      conversationId: POS_INT,
      kind: s.enum(ARTIFACT_KINDS),
      name: s.string(),
      mimeType: s.string(),
      size: NON_NEG_INT,
      createdAt: NON_NEG_INT,
    })),
    http: CONV_PATH,
    cli: { command: ['artifacts', 'list'], positional: CONV_POS },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('conversations.grep', {
    description:
      'Find visible messages and tool calls or results. Omit conversationIds for the current conversation since its last reset, or specify 1–20 IDs for full visible history. Provide literal pattern or a role/tool filter. Thinking requires an explicit role. Scans newest first within each conversation. Reuse the query with nextCursor to continue.',
    inputSchema: REQUEST_SCHEMAS.conversationGrep,
    cli: { positional: optPos('conversationIds', 'id...') },
    action: { idempotent: true, readOnly: true },
  }),
] as const satisfies readonly CoreOperationSpec[]

export type ConversationCoreOperation = (typeof CONVERSATION_CORE_OPERATIONS)[number]
export type ConversationCoreOperationKey = ConversationCoreOperation['key']
