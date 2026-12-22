/** Core Operation specifications for the `asks` domain. */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_ID_INPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  defineCoreOp,
  reqPos,
  withIdSchema,
  type CoreOperationSpec,
} from './types.js'

export const ASK_CORE_OPERATIONS = [
  defineCoreOp('asks.list', {
    description: 'List AskDoc questions and approvals, optionally filtered by conversationId and/or status',
    inputSchema: s.object({
      conversationId: s.optional(SCHEMA_PRIMITIVES.safePositiveInt),
      status: s.optional(s.enum(['pending', 'answered', 'cancelled', 'superseded'] as const)),
    }),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    cli: { command: ['asks', 'list'], flagAliases: { conversationId: 'conversation' } },
    action: { idempotent: true },
  }),
  defineCoreOp('asks.cancel', {
    description: 'Cancel a pending AskDoc',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { pathValidators: { askId: 'id' } },
    cli: { command: ['asks', 'cancel'], positional: reqPos('id', 'id') },
  }),
  defineCoreOp('asks.answer', {
    description: 'Answer a pending AskDoc with a JSON object and the selected decision when declared. A stale answer fails with ask_state_conflict. Answering your own conversation is forbidden.',
    inputSchema: withIdSchema(REQUEST_SCHEMAS.askAnswer),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { pathValidators: { askId: 'id' }, bodySchema: REQUEST_SCHEMAS.askAnswer },
    cli: { command: ['asks', 'answer'], positional: reqPos('id', 'id') },
  }),
] as const satisfies readonly CoreOperationSpec[]

export type AskCoreOperation = (typeof ASK_CORE_OPERATIONS)[number]
export type AskCoreOperationKey = AskCoreOperation['key']
