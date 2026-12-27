/** Core Operation specifications for the `profiles` domain. */
import { resourcePageSchema, resourceReadFields } from '../resources.js'
import { s } from '../schema-builder.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_ID_INPUT_SCHEMA,
  CORE_ID_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  defineCoreOp,
  optPos,
  reqPos,
  withIdSchema,
  type CoreOperationSpec,
} from './types.js'

const ID_PATH = { pathValidators: { id: 'id' as const }, methodNotAllowed: true }
const PROFILE_FLAGS = { nodeId: 'node', thinkingLevel: 'thinking' } as const

export const PROFILE_CORE_OPERATIONS = [
  defineCoreOp('profiles.list', {
    description: 'List all configured Profiles (summary metadata without SYSTEM.md body)',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: { methodNotAllowed: true },
    action: { idempotent: true },
  }),
  defineCoreOp('profiles.get', {
    description: 'Get a Profile by ID including its full SYSTEM.md text',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    http: ID_PATH,
    cli: { positional: reqPos('id') },
    action: { idempotent: true },
  }),
  defineCoreOp('profiles.read_resource', {
    description: 'Read a Profile file or provider reference by resourceId. Supply conversationId for references outside a conversation. Page by line using offset (starts at 1) and limit.',
    inputSchema: s.object({ id: CORE_ID_SCHEMA, ...resourceReadFields }),
    outputSchema: resourcePageSchema,
    http: { ...ID_PATH, strictQuery: true },
    cli: { positional: [...reqPos('id'), ...reqPos('resourceId')], flagAliases: { conversationId: 'conversation' } },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('profiles.create', {
    description: 'Create a new Profile (rejects managedByPlugin spoofing and disabled models)',
    inputSchema: REQUEST_SCHEMAS.profileCreate,
    http: { status: 201, methodNotAllowed: true },
    cli: { description: 'Create a Profile (POST /api/profiles; semantic flags or --input)', positional: optPos('id'), flagAliases: PROFILE_FLAGS },
  }),
  defineCoreOp('profiles.update', {
    description: 'Partially update an existing Profile (merges provided fields onto current config; managedByPlugin is immutable)',
    inputSchema: withIdSchema(REQUEST_SCHEMAS.profileUpdate, CORE_ID_SCHEMA, 'profileId'),
    http: { ...ID_PATH, bodySchema: REQUEST_SCHEMAS.profileUpdate },
    cli: {
      description: 'Update a Profile (PUT /api/profiles/:id full replacement; semantic flags auto-GET and merge to preserve untouched fields, --input alone replaces in full)',
      positional: reqPos('id'),
      flagAliases: PROFILE_FLAGS,
    },
    action: { inputSchema: withIdSchema(REQUEST_SCHEMAS.profileUpdate) },
  }),
  defineCoreOp('profiles.delete', {
    description: 'Delete an unused, non-managed Profile by ID',
    inputSchema: CORE_ID_INPUT_SCHEMA,
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: ID_PATH,
    cli: { positional: reqPos('id') },
  }),
] as const satisfies readonly CoreOperationSpec[]

export type ProfileCoreOperation = (typeof PROFILE_CORE_OPERATIONS)[number]
export type ProfileCoreOperationKey = ProfileCoreOperation['key']
