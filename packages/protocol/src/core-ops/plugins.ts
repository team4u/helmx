/**
 * Declarative Core Operation specifications for the `plugins` domain.
 * Drives HTTP (`/api/plugins*`), `core:plugins.*` actions, and static `helmx plugins *` CLI commands.
 */
import { CORE_HTTP_ROUTES } from '../core-rpc-routes.js'
import { REQUEST_SCHEMAS, REQUEST_SCHEMA_PATTERNS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_EMPTY_INPUT_SCHEMA,
  CORE_ID_SCHEMA,
  CORE_OBJECT_OUTPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  extendCoreObjectSchema,
  type CoreOperationSpec,
} from './types.js'

const DOC_NAME_SCHEMA = s.string({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' })
const NON_WHITESPACE_STRING_SCHEMA = s.string({ pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace })

export const PLUGIN_CORE_OPERATIONS = [
  {
    key: 'plugins.list',
    domain: 'plugins',
    id: 'list',
    description: 'List installed built-in and external plugins with status and capabilities',
    inputSchema: CORE_EMPTY_INPUT_SCHEMA,
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.list'],
    },
    cli: {
      command: ['plugins', 'list'],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'plugins.config_catalog',
    domain: 'plugins',
    id: 'config_catalog',
    description: 'List static secret-stripped configuration schemas for all loaded plugins declaring configSchema',
    inputSchema: CORE_EMPTY_INPUT_SCHEMA,
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.config_catalog'],
      methodNotAllowed: true,
    },
    cli: {
      command: ['plugins', 'config-catalog'],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'plugins.manifest',
    domain: 'plugins',
    id: 'manifest',
    description: 'Inspect read-only extension contract manifest for one plugin (by id) or all plugins',
    inputSchema: s.object({ id: CORE_ID_SCHEMA }),
    outputSchema: s.union([CORE_OBJECT_OUTPUT_SCHEMA, CORE_ARRAY_OUTPUT_SCHEMA]),
    http: {
      ...CORE_HTTP_ROUTES['plugins.manifest'],
      pathValidators: { id: 'id' },
      methodNotAllowed: true,
    },
    cli: {
      command: ['plugins', 'manifest'],
      positional: [{ field: 'id', required: true, label: 'id' }],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
      inputSchema: s.object({ id: s.optional(CORE_ID_SCHEMA) }),
    },
  },
  {
    key: 'plugins.doc',
    domain: 'plugins',
    id: 'doc',
    description: 'Read a public global or session-scoped plugin document',
    inputSchema: s.object({
      pluginId: CORE_ID_SCHEMA,
      name: DOC_NAME_SCHEMA,
      conversationId: s.optional(SCHEMA_PRIMITIVES.safePositiveInt),
    }),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.doc'],
      pathValidators: { id: 'id' },
    },
    cli: {
      command: ['plugins', 'doc'],
      positional: [
        { field: 'pluginId', required: true, label: 'pluginId' },
        { field: 'name', required: true, label: 'name' },
      ],
      flagAliases: { conversationId: 'conversation' },
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'plugins.config_get',
    domain: 'plugins',
    id: 'config_get',
    description: 'Read plugin configuration schema, sources, and masked values (secret fields are never exposed)',
    inputSchema: s.object({ id: CORE_ID_SCHEMA }),
    outputSchema: s.object(
      {
        values: s.anyObject(),
        schema: s.anyObject(),
        sources: s.optional(s.anyObject()),
      },
      { additionalProperties: true },
    ),
    http: {
      ...CORE_HTTP_ROUTES['plugins.config_get'],
      pathValidators: { id: 'id' },
      methodNotAllowed: true,
    },
    cli: {
      command: ['plugins', 'config'],
      positional: [{ field: 'id', required: true, label: 'id' }],
      sharedCommand: true,
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'plugins.doctor',
    domain: 'plugins',
    id: 'doctor',
    description: 'Run static dry-run diagnostics on an external plugin directory or registered external plugin ID',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.pluginDoctor),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.doctor'],
    },
    cli: {
      command: ['plugins', 'doctor'],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
      inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.pluginDoctor, {
        target: NON_WHITESPACE_STRING_SCHEMA,
      }),
    },
  },
  {
    key: 'plugins.config_set',
    domain: 'plugins',
    id: 'config_set',
    description: 'Update plugin configuration values (pass null for a key to reset to default)',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.pluginConfigPut, { id: CORE_ID_SCHEMA }, ['id']),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.config_set'],
      pathValidators: { id: 'id' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.pluginConfigPut),
      methodNotAllowed: true,
    },
    cli: {
      command: ['plugins', 'config'],
      positional: [{ field: 'id', required: true, label: 'id' }],
      flagAliases: { values: 'input' },
      sharedCommand: true,
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'plugins.enable',
    domain: 'plugins',
    id: 'enable',
    description: 'Enable a registered plugin',
    inputSchema: s.object({ id: CORE_ID_SCHEMA }),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.enable'],
      pathValidators: { id: 'id' },
    },
    cli: {
      command: ['plugins', 'enable'],
      positional: [{ field: 'id', required: true, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'plugins.disable',
    domain: 'plugins',
    id: 'disable',
    description: 'Disable a registered plugin (pass force: true to bypass persistent resource-in-use warnings; live tasks still block)',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.pluginDisable, { id: CORE_ID_SCHEMA }, ['id']),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.disable'],
      pathValidators: { id: 'id' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.pluginDisable),
    },
    cli: {
      command: ['plugins', 'disable'],
      positional: [{ field: 'id', required: true, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'plugins.reload',
    domain: 'plugins',
    id: 'reload',
    description: 'Hot-reload an external plugin with doctor preflight',
    inputSchema: s.object({ id: CORE_ID_SCHEMA }),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.reload'],
      pathValidators: { id: 'id' },
    },
    cli: {
      command: ['plugins', 'reload'],
      positional: [{ field: 'id', required: true, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'plugins.rescan',
    domain: 'plugins',
    id: 'rescan',
    description: 'Incrementally rescan the external plugins directory and register newly discovered plugins as disabled',
    inputSchema: CORE_EMPTY_INPUT_SCHEMA,
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.rescan'],
    },
    cli: {
      command: ['plugins', 'rescan'],
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'plugins.install',
    domain: 'plugins',
    id: 'install',
    description: 'Install and register an external plugin package from npm, git, or local path',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.pluginInstall),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.install'],
    },
    cli: {
      command: ['plugins', 'install'],
      positional: [{ field: 'source', required: true, label: 'source' }],
    },
    action: false,
  },
  {
    key: 'plugins.update',
    domain: 'plugins',
    id: 'update',
    description: 'Update an installed external plugin package and reload when files changed',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.pluginUpdate, { id: CORE_ID_SCHEMA }, ['id']),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.update'],
      pathValidators: { id: 'id' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.pluginUpdate),
    },
    cli: {
      command: ['plugins', 'update'],
      positional: [{ field: 'id', required: false, label: 'id' }],
      sharedCommand: true,
    },
    action: false,
  },
  {
    key: 'plugins.remove',
    domain: 'plugins',
    id: 'remove',
    description: 'Remove a managed external plugin package and delete its Hub install directory',
    inputSchema: s.object({ id: CORE_ID_SCHEMA }),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['plugins.remove'],
      pathValidators: { id: 'id' },
    },
    cli: {
      command: ['plugins', 'remove'],
      positional: [{ field: 'id', required: true, label: 'id' }],
    },
    action: false,
  },
] as const satisfies readonly CoreOperationSpec[]

export type PluginCoreOperation = (typeof PLUGIN_CORE_OPERATIONS)[number]
export type PluginCoreOperationKey = PluginCoreOperation['key']
