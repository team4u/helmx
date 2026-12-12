/**
 * Declarative Core Operation specifications for the `plugins` domain.
 */
import { REQUEST_SCHEMAS, REQUEST_SCHEMA_PATTERNS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_ID_INPUT_SCHEMA,
  CORE_ID_SCHEMA,
  CORE_OBJECT_OUTPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  defineCoreOp,
  extendCoreObjectSchema,
  optPos,
  reqPos,
  type CoreOperationSpec,
} from './types.js'

const DOC_NAME_SCHEMA = s.string({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' })
const NON_WHITESPACE_STRING_SCHEMA = s.string({ pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace })
const ID_PATH = { pathValidators: { id: 'id' as const } }

export const PLUGIN_CORE_OPERATIONS = [
  defineCoreOp('plugins.list', {
    description: 'List installed built-in and external plugins with status and capabilities',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    cli: { command: ['plugins', 'list'] },
    action: { idempotent: true },
  }),
  defineCoreOp('plugins.config_catalog', {
    description: 'List static secret-stripped configuration schemas for all loaded plugins declaring configSchema',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { methodNotAllowed: true },
    cli: { command: ['plugins', 'config-catalog'] },
    action: { idempotent: true },
  }),
  defineCoreOp('plugins.manifest', {
    description: 'Inspect read-only extension contract manifest for one plugin (by id) or all plugins',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: s.union([CORE_OBJECT_OUTPUT_SCHEMA, CORE_ARRAY_OUTPUT_SCHEMA]),
    http: { ...ID_PATH, methodNotAllowed: true },
    cli: { command: ['plugins', 'manifest'], positional: reqPos('id', 'id') },
    action: { idempotent: true, inputSchema: s.object({ id: s.optional(CORE_ID_SCHEMA) }) },
  }),
  defineCoreOp('plugins.doc', {
    description: 'Read a public global or session-scoped plugin document',
    inputSchema: s.object({
      pluginId: CORE_ID_SCHEMA,
      name: DOC_NAME_SCHEMA,
      conversationId: s.optional(SCHEMA_PRIMITIVES.safePositiveInt),
    }),
    http: ID_PATH,
    cli: {
      command: ['plugins', 'doc'],
      positional: [
        { field: 'pluginId', required: true, label: 'pluginId' },
        { field: 'name', required: true, label: 'name' },
      ],
      flagAliases: { conversationId: 'conversation' },
    },
    action: { idempotent: true },
  }),
  defineCoreOp('plugins.config_get', {
    description: 'Read plugin configuration schema, sources, and masked values (secret fields are never exposed)',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: s.object(
      { values: s.anyObject(), schema: s.anyObject(), sources: s.optional(s.anyObject()) },
      { additionalProperties: true },
    ),
    http: { ...ID_PATH, methodNotAllowed: true },
    cli: { command: ['plugins', 'config'], positional: reqPos('id', 'id'), sharedCommand: true },
    action: { idempotent: true },
  }),
  defineCoreOp('plugins.doctor', {
    description: 'Run static dry-run diagnostics on an external plugin directory or registered external plugin ID',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.pluginDoctor),
    cli: { command: ['plugins', 'doctor'] },
    action: {
      idempotent: true,
      inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.pluginDoctor, { target: NON_WHITESPACE_STRING_SCHEMA }),
    },
  }),
  defineCoreOp('plugins.config_set', {
    description: 'Update plugin configuration values (pass null for a key to reset to default)',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.pluginConfigPut, { id: CORE_ID_SCHEMA }, ['id']),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { ...ID_PATH, bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.pluginConfigPut), methodNotAllowed: true },
    cli: {
      command: ['plugins', 'config'],
      positional: reqPos('id', 'id'),
      flagAliases: { values: 'input' },
      sharedCommand: true,
    },
  }),
  defineCoreOp('plugins.enable', {
    description: 'Enable a registered plugin',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: ID_PATH,
    cli: { command: ['plugins', 'enable'], positional: reqPos('id', 'id') },
  }),
  defineCoreOp('plugins.disable', {
    description: 'Disable a registered plugin (pass force: true to bypass persistent resource-in-use warnings; live tasks still block)',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.pluginDisable, { id: CORE_ID_SCHEMA }, ['id']),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { ...ID_PATH, bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.pluginDisable) },
    cli: { command: ['plugins', 'disable'], positional: reqPos('id', 'id') },
  }),
  defineCoreOp('plugins.reload', {
    description: 'Hot-reload an external plugin with doctor preflight',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    http: ID_PATH,
    cli: { command: ['plugins', 'reload'], positional: reqPos('id', 'id') },
  }),
  defineCoreOp('plugins.rescan', {
    description: 'Incrementally rescan the external plugins directory and register newly discovered plugins as disabled',
    cli: { command: ['plugins', 'rescan'] },
  }),
  defineCoreOp('plugins.install', {
    description: 'Install and register an external plugin package from npm, git, or local path',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.pluginInstall),
    cli: { command: ['plugins', 'install'], positional: reqPos('source', 'source') },
    action: false,
  }),
  defineCoreOp('plugins.update', {
    description: 'Update an installed external plugin package and reload when files changed',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.pluginUpdate, { id: CORE_ID_SCHEMA }, ['id']),
    http: { ...ID_PATH, bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.pluginUpdate) },
    cli: { command: ['plugins', 'update'], positional: optPos('id', 'id'), sharedCommand: true },
    action: false,
  }),
  defineCoreOp('plugins.remove', {
    description: 'Remove a managed external plugin package and delete its Hub install directory',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    http: ID_PATH,
    cli: { command: ['plugins', 'remove'], positional: reqPos('id', 'id') },
    action: false,
  }),
] as const satisfies readonly CoreOperationSpec[]

export type PluginCoreOperation = (typeof PLUGIN_CORE_OPERATIONS)[number]
export type PluginCoreOperationKey = PluginCoreOperation['key']
