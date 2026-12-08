/**
 * Declarative Core Operation specifications for the `templates` domain.
 * Drives HTTP (`/api/templates*`), `core:templates.*` actions, and static `helmx templates *` CLI commands.
 */
import { TEMPLATE_ID_PATTERN } from '../assets.js'
import { CORE_HTTP_ROUTES } from '../core-rpc-routes.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_EMPTY_INPUT_SCHEMA,
  CORE_OBJECT_OUTPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  extendCoreObjectSchema,
  type CoreOperationSpec,
} from './types.js'

const TEMPLATE_ID_SCHEMA = s.string({ pattern: TEMPLATE_ID_PATTERN })

export const TEMPLATE_CORE_OPERATIONS = [
  {
    key: 'templates.list',
    domain: 'templates',
    id: 'list',
    description: 'List prompt templates',
    inputSchema: CORE_EMPTY_INPUT_SCHEMA,
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['templates.list'],
      methodNotAllowed: true,
    },
    cli: {
      command: ['templates', 'list'],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'templates.save',
    domain: 'templates',
    id: 'save',
    description: 'Save prompt template',
    inputSchema: extendCoreObjectSchema(
      REQUEST_SCHEMAS.templateSave,
      { id: TEMPLATE_ID_SCHEMA },
      ['id'],
    ),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['templates.save'],
      pathValidators: { id: 'id' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.templateSave),
      methodNotAllowed: true,
    },
    cli: {
      command: ['templates', 'save'],
      description: 'Create or replace a global prompt template (PUT /api/templates/:id)',
      positional: [{ field: 'id', required: true }],
      flagAliases: { thinkingLevel: 'thinking' },
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'templates.delete',
    domain: 'templates',
    id: 'delete',
    description: 'Delete prompt template',
    inputSchema: s.object({ id: TEMPLATE_ID_SCHEMA }),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['templates.delete'],
      pathValidators: { id: 'id' },
      methodNotAllowed: true,
    },
    cli: {
      command: ['templates', 'delete'],
      positional: [{ field: 'id', required: true }],
    },
    action: {
      exposeToPrompt: false,
    },
  },
] as const satisfies readonly CoreOperationSpec[]

export type TemplateCoreOperation = (typeof TEMPLATE_CORE_OPERATIONS)[number]
export type TemplateCoreOperationKey = TemplateCoreOperation['key']
