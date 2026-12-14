/**
 * Declarative Core Operation specifications for the `templates` domain.
 */
import { TEMPLATE_ID_PATTERN } from '../assets.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  defineCoreOp,
  extendCoreObjectSchema,
  reqPos,
  type CoreOperationSpec,
} from './types.js'

const TEMPLATE_ID_SCHEMA = s.string({
  pattern: TEMPLATE_ID_PATTERN,
  description: 'Template ID slug (lowercase alphanumeric, hyphen, underscore)',
})

export const TEMPLATE_CORE_OPERATIONS = [
  defineCoreOp('templates.list', {
    description: 'List all saved global prompt templates',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { methodNotAllowed: true },
    cli: { command: ['templates', 'list'] },
    action: { idempotent: true },
  }),
  defineCoreOp('templates.save', {
    description: 'Create or replace a global reusable prompt template (supports interactive {{slot}} controls and optional model override)',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.templateSave, { id: TEMPLATE_ID_SCHEMA }, ['id']),
    http: {
      pathValidators: { id: 'id' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.templateSave),
      methodNotAllowed: true,
    },
    cli: {
      command: ['templates', 'save'],
      description: 'Create or replace a global prompt template (PUT /api/templates/:id)',
      positional: reqPos('id'),
      flagAliases: { thinkingLevel: 'thinking' },
    },
  }),
  defineCoreOp('templates.delete', {
    description: 'Delete a saved global prompt template by ID',
    inputSchema: s.object({ id: TEMPLATE_ID_SCHEMA }),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { pathValidators: { id: 'id' }, methodNotAllowed: true },
    cli: { command: ['templates', 'delete'], positional: reqPos('id') },
  }),
] as const satisfies readonly CoreOperationSpec[]

export type TemplateCoreOperation = (typeof TEMPLATE_CORE_OPERATIONS)[number]
export type TemplateCoreOperationKey = TemplateCoreOperation['key']
