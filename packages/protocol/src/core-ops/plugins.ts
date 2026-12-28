/** Core Operation specifications for the `plugins` domain. */
import { CONVERSATION_GROUP_MEMBERSHIP_LIMIT } from '../conversation-group-memberships.js'
import { REQUEST_SCHEMAS, REQUEST_SCHEMA_PATTERNS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_ID_INPUT_SCHEMA,
  CORE_ID_SCHEMA,
  CORE_OBJECT_OUTPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  defineCoreOp,
  extendCoreObjectSchema,
  optPos,
  reqPos,
  withIdSchema,
  type CoreOperationSpec,
} from './types.js'

const DOC_NAME_SCHEMA = s.string({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' })
const NON_WHITESPACE_STRING_SCHEMA = s.string({ pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace })
const ID_PATH = { pathValidators: { id: 'id' as const } }
const ID_POS = reqPos('id', 'id')

export const PLUGIN_CORE_OPERATIONS = [
  defineCoreOp('plugins.list', {
    description: 'List installed built-in and external plugins with status and capabilities',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    action: { idempotent: true },
  }),
  defineCoreOp('plugins.config_catalog', {
    description: 'List static secret-stripped configuration schemas for all loaded plugins declaring configSchema',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { methodNotAllowed: true },
    action: { idempotent: true },
  }),
  defineCoreOp('plugins.manifest', {
    description: 'Inspect read-only extension contract manifest for one plugin (by id) or all plugins',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: s.union([CORE_OBJECT_OUTPUT_SCHEMA, CORE_ARRAY_OUTPUT_SCHEMA]),
    http: { ...ID_PATH, methodNotAllowed: true },
    cli: { positional: ID_POS },
    action: { idempotent: true, inputSchema: s.object({ id: s.optional(CORE_ID_SCHEMA) }) },
  }),
  defineCoreOp('plugins.doc', {
    description: 'Read a public global or session-scoped plugin document',
    inputSchema: s.object({ pluginId: CORE_ID_SCHEMA, name: DOC_NAME_SCHEMA, conversationId: s.optional(SCHEMA_PRIMITIVES.safePositiveInt) }),
    http: ID_PATH,
    cli: {
      positional: [{ field: 'pluginId', required: true, label: 'pluginId' }, { field: 'name', required: true, label: 'name' }],
      flagAliases: { conversationId: 'conversation' },
    },
    action: { idempotent: true },
  }),
  defineCoreOp('plugins.group_memberships', {
    description: 'Read the group IDs for selected root conversations from a public session-backed directory. A known root can have a null groupId. Missing conversations and children have explicit statuses.',
    inputSchema: s.object({
      pluginId: CORE_ID_SCHEMA, name: DOC_NAME_SCHEMA,
      conversationIds: s.array(SCHEMA_PRIMITIVES.safePositiveInt, { minItems: 1, maxItems: CONVERSATION_GROUP_MEMBERSHIP_LIMIT, uniqueItems: true }),
    }),
    outputSchema: s.object({ items: s.array(s.union([
      s.object({ conversationId: SCHEMA_PRIMITIVES.safePositiveInt, status: s.literal('known'), groupId: s.nullable(NON_WHITESPACE_STRING_SCHEMA) }),
      s.object({ conversationId: SCHEMA_PRIMITIVES.safePositiveInt, status: s.enum(['missing', 'child'] as const) }),
    ]), { maxItems: CONVERSATION_GROUP_MEMBERSHIP_LIMIT }) }),
    http: { methodNotAllowed: true },
    cli: {
      positional: [{ field: 'pluginId', required: true, label: 'pluginId' }, { field: 'name', required: true, label: 'name' }],
    },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('plugins.config_get', {
    description: 'Read plugin configuration schema, sources, and masked values (secret fields are never exposed)',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: s.object({ values: s.anyObject(), schema: s.anyObject(), sources: s.optional(s.anyObject()) }, { additionalProperties: true }),
    http: { ...ID_PATH, methodNotAllowed: true },
    cli: { command: ['plugins', 'config'], positional: ID_POS, sharedCommand: true },
    action: { idempotent: true },
  }),
  defineCoreOp('plugins.doctor', {
    description: 'Run static dry-run diagnostics on an external plugin directory or registered external plugin ID',
    inputSchema: REQUEST_SCHEMAS.pluginDoctor,
    action: { idempotent: true, inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.pluginDoctor, { target: NON_WHITESPACE_STRING_SCHEMA }) },
  }),
  defineCoreOp('plugins.config_set', {
    description: 'Patch plugin config',
    inputSchema: withIdSchema(REQUEST_SCHEMAS.pluginConfigPut),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { ...ID_PATH, bodySchema: REQUEST_SCHEMAS.pluginConfigPut, methodNotAllowed: true },
    cli: { command: ['plugins', 'config'], positional: ID_POS, flagAliases: { values: 'input' }, sharedCommand: true },
  }),
  defineCoreOp('plugins.enable', {
    description: 'Enable a registered plugin',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: ID_PATH,
    cli: { positional: ID_POS },
  }),
  defineCoreOp('plugins.disable', {
    description: 'Disable a registered plugin (pass force: true to bypass persistent resource-in-use warnings; live tasks still block)',
    inputSchema: withIdSchema(REQUEST_SCHEMAS.pluginDisable),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { ...ID_PATH, bodySchema: REQUEST_SCHEMAS.pluginDisable },
    cli: { positional: ID_POS, http: { queryParams: [] } },
  }),
  defineCoreOp('plugins.reload', {
    description: 'Hot-reload an external plugin with doctor preflight',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    http: ID_PATH,
    cli: { positional: ID_POS },
  }),
  defineCoreOp('plugins.rescan', {
    description: 'Incrementally rescan the external plugins directory and register newly discovered plugins as disabled',
  }),
  defineCoreOp('plugins.install', {
    description: 'Install and register an external plugin package from npm, git, or local path',
    inputSchema: REQUEST_SCHEMAS.pluginInstall,
    cli: { positional: reqPos('source', 'source') },
    action: false,
  }),
  defineCoreOp('plugins.update', {
    description: 'Update an installed external plugin package and reload when files changed',
    inputSchema: withIdSchema(REQUEST_SCHEMAS.pluginUpdate),
    http: { ...ID_PATH, bodySchema: REQUEST_SCHEMAS.pluginUpdate },
    cli: { positional: optPos('id', 'id'), sharedCommand: true, http: { bodyMode: 'required' } },
    action: false,
  }),
  defineCoreOp('plugins.remove', {
    description: 'Remove a managed external plugin package and delete its Hub install directory',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    http: ID_PATH,
    cli: { positional: ID_POS },
    action: false,
  }),
] as const satisfies readonly CoreOperationSpec[]

export type PluginCoreOperation = (typeof PLUGIN_CORE_OPERATIONS)[number]
export type PluginCoreOperationKey = PluginCoreOperation['key']
