import { SKILL_ORIGIN_KINDS } from '../assets.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import { SKILL_ID_PATTERN } from '../skill-contract.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_ID_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  CORE_SKILL_ID_SCHEMA,
  defineCoreOp,
  reqPos,
  withIdSchema,
  type CoreOperationSpec,
} from './types.js'

const NON_EMPTY = SCHEMA_PRIMITIVES.nonEmptyString
const CONVERSATION_ID = s.optional(SCHEMA_PRIMITIVES.safePositiveInt)
const SKILL_Q_FILTER = s.optional(s.string({
  minLength: 1,
  description: 'Optional case-insensitive whitespace-tokenized AND filter matching id, name, description, source, or managedByPlugin',
}))
const SKILL_ORIGIN_SCHEMA = s.object({
  kind: s.enum(SKILL_ORIGIN_KINDS),
  nodeId: s.string(),
  path: s.string(),
  resolvedDirectory: s.optional(s.string()),
  owner: s.optional(s.string()),
})
const SKILL_SUMMARY_SCHEMA = s.object({
  id: s.string(),
  name: s.string(),
  description: s.optional(s.string()),
  disableModelInvocation: s.optional(s.boolean()),
  references: s.array(s.string()),
  managedByPlugin: s.optional(s.string()),
  source: s.optional(s.enum(['data', 'agents', 'node'] as const)),
  sourceRoot: s.optional(s.string()),
  origin: s.optional(SKILL_ORIGIN_SCHEMA),
  shadowed: s.optional(s.array(SKILL_ORIGIN_SCHEMA)),
})

export const SKILL_CORE_OPERATIONS = [
  defineCoreOp('skills.list', {
    description: 'List installed skills (supports optional keyword filter q; in-session agents can also use load_skill)',
    inputSchema: s.object({ q: SKILL_Q_FILTER }),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    cli: { sharedCommand: true },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('skills.catalog', {
    description: 'List merged skills by conversation or by explicit node and optional cwd (managed > project > node machine > Hub; supports keyword filter q)',
    inputSchema: s.object({ nodeId: s.optional(NON_EMPTY), cwd: s.optional(NON_EMPTY), conversationId: CONVERSATION_ID, q: SKILL_Q_FILTER }),
    outputSchema: s.object({
      nodeId: s.string(),
      cwd: s.optional(s.string()),
      skills: s.array(SKILL_SUMMARY_SCHEMA),
      shadowedNodeSkillIds: s.array(s.string()),
      shadowedHubSkillIds: s.optional(s.array(s.string())),
      nodeUnavailable: s.optional(s.string()),
      diagnostics: s.optional(s.array(s.string())),
    }),
    cli: { command: ['skills', 'list'], sharedCommand: true },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('skills.read', {
    description: 'Read SKILL.md or a relative reference file from a skill, optionally scoped by conversation or by explicit node and cwd',
    inputSchema: s.object({ id: CORE_ID_SCHEMA, path: s.optional(NON_EMPTY), nodeId: s.optional(NON_EMPTY), cwd: s.optional(NON_EMPTY), conversationId: CONVERSATION_ID }),
    outputSchema: s.object({ text: s.string() }, { additionalProperties: true }),
    http: { pathValidators: { id: 'id' } },
    cli: { positional: reqPos('id', 'id') },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('skills.save', {
    description: 'Create or update a Hub custom skill (<dataDir>/skills/<id>/SKILL.md + optional references; rejects managed skills)',
    inputSchema: withIdSchema(REQUEST_SCHEMAS.skillSave, s.string({
      pattern: SKILL_ID_PATTERN,
      description: 'Custom skill ID (directory name under <dataDir>/skills/; cannot overwrite managed skills)',
    })),
    outputSchema: SKILL_SUMMARY_SCHEMA,
    http: { pathValidators: { id: 'id' }, bodySchema: REQUEST_SCHEMAS.skillSave, methodNotAllowed: true },
    cli: {
      description: 'Create or update a Hub custom skill bundle (PUT /api/skills/:id; pass --skill-md/--skill-md-file and optional --references/--reference-file)',
      positional: reqPos('id', 'id'),
    },
  }),
  defineCoreOp('skills.delete', {
    description: 'Delete a Hub custom skill (<dataDir>/skills/<id>; rejects managed skills and read-only external/node skills)',
    inputSchema: s.object({ id: CORE_SKILL_ID_SCHEMA }),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: { pathValidators: { id: 'id' }, methodNotAllowed: true },
    cli: {
      description: 'Delete a Hub custom skill directory (DELETE /api/skills/:id; rejects managed and read-only external skills)',
      positional: reqPos('id', 'id'),
    },
  }),
] as const satisfies readonly CoreOperationSpec[]

export type SkillCoreOperation = (typeof SKILL_CORE_OPERATIONS)[number]
export type SkillCoreOperationKey = SkillCoreOperation['key']
