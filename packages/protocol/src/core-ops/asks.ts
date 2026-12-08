/**
 * Declarative Core Operation specifications for the `asks` domain.
 * Drives HTTP (`/api/asks*`), `core:asks.*` actions, and static `helmx asks *` CLI commands.
 */
import { CORE_HTTP_ROUTES } from '../core-rpc-routes.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_ID_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  extendCoreObjectSchema,
  type CoreOperationSpec,
} from './types.js'

export const ASK_CORE_OPERATIONS = [
  {
    key: 'asks.list',
    domain: 'asks',
    id: 'list',
    description: 'List AskDoc approval requests, optionally filtered by conversationId and/or status',
    inputSchema: s.object({
      conversationId: s.optional(SCHEMA_PRIMITIVES.safePositiveInt),
      status: s.optional(s.enum(['pending', 'answered', 'cancelled', 'superseded'] as const)),
    }),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['asks.list'],
    },
    cli: {
      command: ['asks', 'list'],
      flagAliases: { conversationId: 'conversation' },
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'asks.cancel',
    domain: 'asks',
    id: 'cancel',
    description: 'Cancel a pending AskDoc approval request',
    inputSchema: s.object({ id: CORE_ID_SCHEMA }),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['asks.cancel'],
      pathValidators: { askId: 'id' },
    },
    cli: {
      command: ['asks', 'cancel'],
      positional: [{ field: 'id', required: true, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'asks.answer',
    domain: 'asks',
    id: 'answer',
    description:
      'Answer a pending AskDoc approval request (supports optional CAS expectedStateSeq; self-approval of caller conversation is forbidden)',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.askAnswer, { id: CORE_ID_SCHEMA }, ['id']),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['asks.answer'],
      pathValidators: { askId: 'id' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.askAnswer),
    },
    cli: {
      command: ['asks', 'answer'],
      positional: [{ field: 'id', required: true, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
    },
  },
] as const satisfies readonly CoreOperationSpec[]

export type AskCoreOperation = (typeof ASK_CORE_OPERATIONS)[number]
export type AskCoreOperationKey = AskCoreOperation['key']
