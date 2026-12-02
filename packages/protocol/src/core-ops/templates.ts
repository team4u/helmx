/**
 * Declarative Core Operation specifications for the `templates` domain.
 * Drives HTTP (`/api/templates*`), `core:templates.*` actions, and static `helmx templates *` CLI commands.
 */
import { TEMPLATE_ID_PATTERN } from '../assets.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_EMPTY_INPUT_SCHEMA,
  CORE_HOST_GOVERNANCE_SCOPE,
  CORE_OBJECT_OUTPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  extendCoreObjectSchema,
  type CoreOperationSpec,
} from './types.js'
import type { JsonSchema } from '../plugin-contract-types.js'

const TEMPLATE_ID_SCHEMA: JsonSchema = {
  type: 'string',
  pattern: TEMPLATE_ID_PATTERN.source,
}

export const TEMPLATE_CORE_OPERATIONS = [
  {
    key: 'templates.list',
    domain: 'templates',
    id: 'list',
    description: 'List prompt templates',
    inputSchema: CORE_EMPTY_INPUT_SCHEMA,
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      method: 'GET',
      path: '/api/templates',
      bodyMode: 'none',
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
      method: 'PUT',
      path: '/api/templates/:id',
      pathParams: { id: 'id' },
      pathValidators: { id: 'id' },
      bodyMode: 'required',
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.templateSave),
      methodNotAllowed: true,
      processAuth: 'local-human-governance',
    },
    cli: {
      command: ['templates', 'save'],
      description: 'Create or replace a global prompt template (PUT /api/templates/:id)',
      positional: [{ field: 'id', required: true }],
      flagAliases: { thinkingLevel: 'thinking' },
    },
    action: {
      exposeToPrompt: false,
      scope: CORE_HOST_GOVERNANCE_SCOPE,
    },
  },
  {
    key: 'templates.delete',
    domain: 'templates',
    id: 'delete',
    description: 'Delete prompt template',
    inputSchema: {
      type: 'object',
      properties: { id: TEMPLATE_ID_SCHEMA },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: {
      method: 'DELETE',
      path: '/api/templates/:id',
      pathParams: { id: 'id' },
      pathValidators: { id: 'id' },
      bodyMode: 'none',
      methodNotAllowed: true,
      processAuth: 'local-human-governance',
    },
    cli: {
      command: ['templates', 'delete'],
      positional: [{ field: 'id', required: true }],
    },
    action: {
      exposeToPrompt: false,
      scope: CORE_HOST_GOVERNANCE_SCOPE,
    },
  },
] as const satisfies readonly CoreOperationSpec[]

export type TemplateCoreOperation = (typeof TEMPLATE_CORE_OPERATIONS)[number]
export type TemplateCoreOperationKey = TemplateCoreOperation['key']
