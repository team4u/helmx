/**
 * Declarative Core Operation specifications for the `profiles` domain.
 */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_ID_INPUT_SCHEMA,
  CORE_ID_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  defineCoreOp,
  extendCoreObjectSchema,
  optPos,
  reqPos,
  type CoreOperationSpec,
} from './types.js'

export const PROFILE_CORE_OPERATIONS = [
  defineCoreOp('profiles.list', {
    description: 'List all configured Profiles (summary metadata without SYSTEM.md body)',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { methodNotAllowed: true },
    cli: { command: ['profiles', 'list'] },
    action: { idempotent: true },
  }),
  defineCoreOp('profiles.get', {
    description: 'Get a Profile by ID including its full SYSTEM.md text',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    http: { pathValidators: { id: 'id' }, methodNotAllowed: true },
    cli: { command: ['profiles', 'get'], positional: reqPos('id') },
    action: { idempotent: true },
  }),
  defineCoreOp('profiles.create', {
    description: 'Create a new Profile (rejects managedByPlugin spoofing and disabled models)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.profileCreate),
    http: { status: 201, methodNotAllowed: true },
    cli: {
      command: ['profiles', 'create'],
      description: 'Create a Profile (POST /api/profiles; semantic flags or --input)',
      positional: optPos('id'),
      flagAliases: { nodeId: 'node', thinkingLevel: 'thinking' },
    },
  }),
  defineCoreOp('profiles.update', {
    description:
      'Partially update an existing Profile (merges provided fields onto current config; managedByPlugin is immutable)',
    // HTTP PUT binds `:id` to `profileId` so optional `body.id` remains validated by `bodySchema` and checked against `profileId`.
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.profileUpdate, { profileId: CORE_ID_SCHEMA }, ['profileId']),
    http: {
      pathValidators: { id: 'id' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.profileUpdate),
      methodNotAllowed: true,
    },
    cli: {
      command: ['profiles', 'update'],
      description:
        'Update a Profile (PUT /api/profiles/:id full replacement; semantic flags auto-GET and merge to preserve untouched fields, --input alone replaces in full)',
      positional: reqPos('id'),
      flagAliases: { nodeId: 'node', thinkingLevel: 'thinking' },
    },
    action: { inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.profileUpdate, { id: CORE_ID_SCHEMA }, ['id']) },
  }),
  defineCoreOp('profiles.delete', {
    description: 'Delete an unused, non-managed Profile by ID',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { pathValidators: { id: 'id' }, methodNotAllowed: true },
    cli: { command: ['profiles', 'delete'], positional: reqPos('id') },
  }),
] as const satisfies readonly CoreOperationSpec[]

export type ProfileCoreOperation = (typeof PROFILE_CORE_OPERATIONS)[number]
export type ProfileCoreOperationKey = ProfileCoreOperation['key']
