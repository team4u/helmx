import { SKILL_ORIGIN_KINDS } from '../assets.js'
/** Core Operation specifications for `skills` (kit sync/export delegated to `builtin:skill-kits`). */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import { SKILL_ID_PATTERN } from '../skill-contract.js'
import { SKILL_KITS_ACTION_EXPORT, SKILL_KITS_ACTION_RECORD, SKILL_KITS_ACTION_STATUS, SKILL_KITS_PLUGIN_ID } from '../skill-kits.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_ID_SCHEMA,
  CORE_NODE_ID_SCHEMA,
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
  references: s.array(s.string()),
  managedByPlugin: s.optional(s.string()),
  source: s.optional(s.enum(['data', 'agents', 'node'] as const)),
  sourceRoot: s.optional(s.string()),
  origin: s.optional(SKILL_ORIGIN_SCHEMA),
  shadowed: s.optional(s.array(SKILL_ORIGIN_SCHEMA)),
})

export const SKILL_KITS_STATUS_OPERATION = defineCoreOp('skills.kits_status', {
  description: 'Scan visible skills for helmx/kit.json companion kits and return baseline reconciliation diffs, plugin status, and 3-way conflict payloads',
  inputSchema: s.object({ nodeId: s.optional(CORE_NODE_ID_SCHEMA), cwd: s.optional(NON_EMPTY), conversationId: CONVERSATION_ID }),
  outputSchema: s.object({ kits: s.array(s.anyObject()) }),
  http: { methodNotAllowed: true },
  cli: { command: ['skills', 'kits'], description: 'List discovered companion skill kits (helmx/kit.json) and their profile/template/plugin sync status (GET /api/skills/kits)' },
  action: { idempotent: true },
  delegate: { pluginId: SKILL_KITS_PLUGIN_ID, actionId: SKILL_KITS_ACTION_STATUS },
})

export const SKILL_KITS_RECORD_OPERATION = defineCoreOp('skills.kits_record', {
  description: 'Verify on-disk assets and record synchronized upstream companion kit baselines into kits-state.json (or pass remove: true to untrack)',
  inputSchema: withIdSchema(REQUEST_SCHEMAS.skillKitRecord, CORE_SKILL_ID_SCHEMA),
  outputSchema: s.object({ ok: s.boolean(), skillId: s.string(), removed: s.optional(s.boolean()), state: s.optional(s.anyObject()) }),
  http: { pathValidators: { id: 'id' }, bodySchema: REQUEST_SCHEMAS.skillKitRecord, methodNotAllowed: true },
  cli: {
    command: ['skills', 'kits-record'],
    description: 'Record synchronized companion skill kit baseline into kits-state.json (POST /api/skills/kits/:id/record; pass --remove to clear)',
    positional: reqPos('id', 'id'),
  },
  delegate: { pluginId: SKILL_KITS_PLUGIN_ID, actionId: SKILL_KITS_ACTION_RECORD },
})

export const SKILL_KITS_EXPORT_OPERATION = defineCoreOp('skills.kits_export', {
  description: 'Sanitize local profiles, global templates, and plugins (bundle/source/reference) with two-tier secret scanning and return UTF-8 skill kit files',
  inputSchema: REQUEST_SCHEMAS.skillKitExport,
  outputSchema: s.object({ files: s.record(s.string()), totalBytes: s.integer(), warnings: s.array(s.string()) }),
  http: { bodySchema: REQUEST_SCHEMAS.skillKitExport, methodNotAllowed: true },
  cli: { command: ['skills', 'export-kit'], description: 'Export sanitized local profiles, templates, and plugins into a local Skill kit directory (POST /api/skills/kits/export)' },
  action: { idempotent: true },
  delegate: { pluginId: SKILL_KITS_PLUGIN_ID, actionId: SKILL_KITS_ACTION_EXPORT },
})

export const SKILL_CORE_OPERATIONS = [
  defineCoreOp('skills.list', {
    description: 'List installed skills (supports optional keyword filter q; in-session agents can also use load_skill)',
    inputSchema: s.object({ q: SKILL_Q_FILTER }),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    cli: { command: ['skills', 'list'], sharedCommand: true },
    action: { idempotent: true },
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
    action: { idempotent: true },
  }),
  defineCoreOp('skills.read', {
    description: 'Read SKILL.md or a relative reference file from a skill, optionally scoped by conversation or by explicit node and cwd',
    inputSchema: s.object({ id: CORE_ID_SCHEMA, path: s.optional(NON_EMPTY), nodeId: s.optional(NON_EMPTY), cwd: s.optional(NON_EMPTY), conversationId: CONVERSATION_ID }),
    outputSchema: s.object({ text: s.string() }, { additionalProperties: true }),
    http: { pathValidators: { id: 'id' } },
    cli: { command: ['skills', 'read'], positional: reqPos('id', 'id') },
    action: { idempotent: true },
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
      command: ['skills', 'save'],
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
      command: ['skills', 'delete'],
      description: 'Delete a Hub custom skill directory (DELETE /api/skills/:id; rejects managed and read-only external skills)',
      positional: reqPos('id', 'id'),
    },
  }),
  SKILL_KITS_STATUS_OPERATION,
  SKILL_KITS_RECORD_OPERATION,
  SKILL_KITS_EXPORT_OPERATION,
] as const satisfies readonly CoreOperationSpec[]

export type SkillCoreOperation = (typeof SKILL_CORE_OPERATIONS)[number]
export type SkillCoreOperationKey = SkillCoreOperation['key']
