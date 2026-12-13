/**
 * Declarative Core Operation specifications for `models`, `providers`, and `credentials` domains.
 *
 * SECURITY RED LINE: `providers.*` and `credentials.*` keep `action: false` so model/plugin turns
 * can never overwrite gateway endpoints or write/delete plaintext credentials via `core:*` actions.
 */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s } from '../schema-builder.js'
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

export const MODEL_CORE_OPERATIONS = [
  defineCoreOp('models.list', {
    description:
      'List the available model catalog, thinking levels, and current defaults (supports optional keyword filter q)',
    inputSchema: s.object({
      q: s.optional(
        s.string({
          minLength: 1,
          description: 'Optional case-insensitive whitespace-tokenized AND filter matching provider or modelId',
        }),
      ),
    }),
    cli: { command: ['models', 'list'] },
    action: { idempotent: true },
  }),
  defineCoreOp('models.providers', {
    description: 'List sanitized model provider summaries (never exposes plaintext API keys or tokens)',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    cli: { command: ['models', 'providers'] },
    action: { idempotent: true },
  }),
  defineCoreOp('models.refresh', {
    description: 'Refresh dynamic model catalogs for all or specified providers',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.modelsRefresh),
    cli: {
      command: ['models', 'refresh'],
      description: 'Refresh dynamic model catalog (POST /api/models/refresh; supports --provider, --providers, --force)',
    },
  }),
  defineCoreOp('models.test', {
    description:
      'Run a read-only connection, authentication, and model catalog availability check for a configured provider (never probes arbitrary URLs or modifies config)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.modelsTest),
    cli: {
      command: ['models', 'test'],
      description: 'Run a read-only connection and model availability check for a configured provider (POST /api/models/test)',
      positional: reqPos('provider'),
    },
    action: { idempotent: true },
  }),
  defineCoreOp('models.default_get', {
    description: 'Get global default model, thinking level, compaction defaults, and per-model thinking defaults',
    cli: { command: ['models', 'default'], sharedCommand: true },
    action: { idempotent: true },
  }),
  defineCoreOp('models.default', {
    description: 'Set global default model, thinking level, compaction defaults, or per-model thinking defaults',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.modelsDefaultPut),
    cli: {
      command: ['models', 'default'],
      description:
        'View or set global default model, per-model thinking defaults, and compaction model (GET/PUT /api/models/default)',
      flagAliases: {
        model: 'set',
        thinkingLevel: 'thinking',
        compactionModel: 'compaction',
        compactionThinkingLevel: 'compaction-thinking',
        modelThinkingLevel: 'model-thinking',
      },
      sharedCommand: true,
    },
  }),
  defineCoreOp('models.filter', {
    description: 'Set disabled models for a provider or clear all disabled model filters',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.modelsFilterPut),
    cli: {
      command: ['models', 'filter'],
      description: 'View or set disabled models (GET/PUT /api/models/filter)',
      flagAliases: { disabledModels: 'disable' },
      sharedCommand: true,
    },
  }),
] as const satisfies readonly CoreOperationSpec[]

export const PROVIDER_CORE_OPERATIONS = [
  defineCoreOp('providers.list', {
    description: 'List configured custom model providers',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { methodNotAllowed: true },
    cli: { command: ['providers', 'list'] },
    // SECURITY: gateway management is human HTTP/CLI only.
    action: false,
  }),
  defineCoreOp('providers.set', {
    description: 'Replace the full model provider list (complete array, must not contain secrets)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.providersPut),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { methodNotAllowed: true },
    cli: {
      command: ['providers', 'set'],
      description: 'Replace the full model provider list (PUT /api/providers; complete array, must not contain secrets)',
      flagAliases: { providers: 'input' },
    },
    // SECURITY: providers.set must NEVER be exposed as `core:providers.set`.
    action: false,
  }),
] as const satisfies readonly CoreOperationSpec[]

export const CREDENTIAL_CORE_OPERATIONS = [
  defineCoreOp('credentials.list', {
    description: 'List server-side credentials (returns keys and configured flags only)',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    cli: { command: ['credentials', 'list'] },
    // SECURITY: credentials namespace must NEVER be exposed as `core:*` actions.
    action: false,
  }),
  defineCoreOp('credentials.set', {
    description: 'Set a server-side credential (write-only, plaintext cannot be read back)',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.credentialPut, { id: CORE_ID_SCHEMA }, ['id']),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { pathValidators: { id: 'id' }, bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.credentialPut) },
    cli: {
      command: ['credentials', 'set'],
      description: 'Set a server-side credential (PUT /api/credentials/:id; write-only, plaintext cannot be read back)',
      positional: reqPos('id'),
    },
    // SECURITY: credentials.set must NEVER be exposed as `core:credentials.set`.
    action: false,
  }),
  defineCoreOp('credentials.delete', {
    description: 'Delete a server-side credential',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { pathValidators: { id: 'id' } },
    cli: { command: ['credentials', 'delete'], positional: reqPos('id') },
    // SECURITY: credentials.delete must NEVER be exposed as `core:credentials.delete`.
    action: false,
  }),
] as const satisfies readonly CoreOperationSpec[]

export type ModelCoreOperation = (typeof MODEL_CORE_OPERATIONS)[number]
export type ModelCoreOperationKey = ModelCoreOperation['key']
export type ProviderCoreOperation = (typeof PROVIDER_CORE_OPERATIONS)[number]
export type ProviderCoreOperationKey = ProviderCoreOperation['key']
export type CredentialCoreOperation = (typeof CREDENTIAL_CORE_OPERATIONS)[number]
export type CredentialCoreOperationKey = CredentialCoreOperation['key']
