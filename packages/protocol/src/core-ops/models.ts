/** Core Operation specifications for `models`, `providers`, and `credentials` (`providers.*`/`credentials.*` keep `action: false`). */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import { field } from '../wire.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_ID_INPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  defineCoreOp,
  reqPos,
  withIdSchema,
  type CoreOperationSpec,
} from './types.js'

export const MODEL_CORE_OPERATIONS = [
  defineCoreOp('models.list', {
    description: 'List the available model catalog, thinking levels, and current defaults (supports optional keyword filter q)',
    inputSchema: s.object({
      q: s.optional(s.string({ minLength: 1, description: 'Optional case-insensitive whitespace-tokenized AND filter matching provider, modelId, provider/modelId or display label' })),
    }),
    action: { idempotent: true },
  }),
  defineCoreOp('models.providers', {
    description: 'List sanitized model provider summaries (never exposes plaintext API keys or tokens)',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    action: { idempotent: true },
  }),
  defineCoreOp('models.refresh', {
    description: 'Refresh dynamic model catalogs for all or specified providers',
    inputSchema: REQUEST_SCHEMAS.modelsRefresh,
    cli: { http: { bodyMode: 'required' }, description: 'Refresh dynamic model catalog (POST /api/models/refresh; supports --provider, --providers, --force)' },
  }),
  defineCoreOp('models.test', {
    description: 'Run a read-only connection, authentication, and model catalog availability check for a configured provider (never probes arbitrary URLs or modifies config)',
    inputSchema: REQUEST_SCHEMAS.modelsTest,
    cli: { description: 'Run a read-only connection and model availability check for a configured provider (POST /api/models/test)', positional: reqPos('provider') },
    action: { idempotent: true },
  }),
  defineCoreOp('models.override_counts', {
    description: 'Count permanent and temporary model overrides in unarchived conversations, optionally filtered by profileId.',
    inputSchema: s.object({ profileId: field.optNonWhitespace }),
    outputSchema: s.object({ sessionOverrideCount: SCHEMA_PRIMITIVES.safeNonNegativeInt, tempOverrideCount: SCHEMA_PRIMITIVES.safeNonNegativeInt }),
    http: { strictQuery: true },
    cli: { flagAliases: { profileId: 'profile' } },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('models.default_get', {
    description: 'Get global default model, thinking level, compaction defaults, and per-model thinking defaults',
    cli: { command: ['models', 'default'], sharedCommand: true },
    action: { idempotent: true },
  }),
  defineCoreOp('models.default', {
    description: 'Set global default model, thinking level, compaction defaults, or per-model thinking defaults',
    inputSchema: REQUEST_SCHEMAS.modelsDefaultPut,
    cli: {
      description: 'View or set global default model, per-model thinking defaults, and compaction model (GET/PUT /api/models/default)',
      flagAliases: { model: 'set', thinkingLevel: 'thinking', compactionModel: 'compaction', compactionThinkingLevel: 'compaction-thinking', modelThinkingLevel: 'model-thinking' },
      sharedCommand: true,
    },
  }),
  defineCoreOp('models.filter', {
    description: 'Set disabled models for a provider or clear all disabled model filters',
    inputSchema: REQUEST_SCHEMAS.modelsFilterPut,
    cli: { description: 'View or set disabled models (GET/PUT /api/models/filter)', flagAliases: { disabledModels: 'disable' }, sharedCommand: true },
  }),
] as const satisfies readonly CoreOperationSpec[]

export const PROVIDER_CORE_OPERATIONS = [
  defineCoreOp('providers.list', {
    description: 'List configured custom model providers',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { methodNotAllowed: true },
    action: false,
  }),
  defineCoreOp('providers.set', {
    description: 'Replace the full model provider list (complete array, must not contain secrets)',
    inputSchema: REQUEST_SCHEMAS.providersPut,
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { methodNotAllowed: true },
    cli: { description: 'Replace the full model provider list (PUT /api/providers; complete array, must not contain secrets)', flagAliases: { providers: 'input' } },
    action: false,
  }),
] as const satisfies readonly CoreOperationSpec[]

export const CREDENTIAL_CORE_OPERATIONS = [
  defineCoreOp('credentials.list', {
    description: 'List server-side credentials (returns keys and configured flags only)',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    action: false,
  }),
  defineCoreOp('credentials.set', {
    description: 'Set a server-side credential (write-only, plaintext cannot be read back)',
    inputSchema: withIdSchema(REQUEST_SCHEMAS.credentialPut),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { pathValidators: { id: 'id' }, bodySchema: REQUEST_SCHEMAS.credentialPut },
    cli: { description: 'Set a server-side credential (PUT /api/credentials/:id; write-only, plaintext cannot be read back)', positional: reqPos('id') },
    action: false,
  }),
  defineCoreOp('credentials.delete', {
    description: 'Delete a server-side credential',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { pathValidators: { id: 'id' } },
    cli: { positional: reqPos('id') },
    action: false,
  }),
] as const satisfies readonly CoreOperationSpec[]

export type ModelCoreOperation = (typeof MODEL_CORE_OPERATIONS)[number]
export type ModelCoreOperationKey = ModelCoreOperation['key']
export type ProviderCoreOperation = (typeof PROVIDER_CORE_OPERATIONS)[number]
export type ProviderCoreOperationKey = ProviderCoreOperation['key']
export type CredentialCoreOperation = (typeof CREDENTIAL_CORE_OPERATIONS)[number]
export type CredentialCoreOperationKey = CredentialCoreOperation['key']
