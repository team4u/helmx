/**
 * Declarative Core Operation specifications for the `asks` domain.
 * Drives HTTP (`/api/asks*`), `core:asks.*` actions, and static `helmx asks *` CLI commands.
 */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_ID_INPUT_SCHEMA,
  CORE_ID_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  defineCoreOp,
  extendCoreObjectSchema,
  reqPos,
  type CoreOperationSpec,
} from './types.js'

export const ASK_CORE_OPERATIONS = [
  defineCoreOp('asks.list', {
    description: 'List AskDoc approval requests, optionally filtered by conversationId and/or status',
    inputSchema: s.object({
      conversationId: s.optional(SCHEMA_PRIMITIVES.safePositiveInt),
      status: s.optional(s.enum(['pending', 'answered', 'cancelled', 'superseded'] as const)),
    }),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    cli: { command: ['asks', 'list'], flagAliases: { conversationId: 'conversation' } },
    action: { idempotent: true },
  }),
  defineCoreOp('asks.cancel', {
    description: 'Cancel a pending AskDoc approval request',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { pathValidators: { askId: 'id' } },
    cli: { command: ['asks', 'cancel'], positional: reqPos('id', 'id') },
  }),
  defineCoreOp('asks.answer', {
    description:
      'Answer a pending AskDoc approval request (supports optional CAS expectedStateSeq; self-approval of caller conversation is forbidden)',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.askAnswer, { id: CORE_ID_SCHEMA }, ['id']),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { pathValidators: { askId: 'id' }, bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.askAnswer) },
    cli: { command: ['asks', 'answer'], positional: reqPos('id', 'id') },
  }),
] as const satisfies readonly CoreOperationSpec[]

export type AskCoreOperation = (typeof ASK_CORE_OPERATIONS)[number]
export type AskCoreOperationKey = AskCoreOperation['key']
