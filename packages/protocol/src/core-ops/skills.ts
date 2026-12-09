/**
 * Declarative Core Operation specifications for the `skills` domain.
 * Drives HTTP (`/api/skills*`), `core:skills.*` actions, and static `helmx skills *` CLI commands.
 *
 * Companion Skill Kit sync / export (`skills.kits_*`) keeps its original action identity, HTTP contract and
 * static CLI commands, while the implementation is delegated (`delegate`) to the `builtin:skill-kits` plugin
 * actions — the only owner of kit policy. Delegated operations register their `core:*` action without a kernel
 * handler; the action catalog gates them on the delegate plugin's lifecycle (disabled -> gone from every catalog
 * and `409 plugin_disabled` on invocation), so no kernel code special-cases the plugin.
 */
import { CORE_HTTP_ROUTES } from '../core-rpc-routes.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES } from '../schema-builder.js'
import { SKILL_KITS_ACTION_EXPORT, SKILL_KITS_ACTION_RECORD, SKILL_KITS_ACTION_STATUS, SKILL_KITS_PLUGIN_ID } from '../skill-kits.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_ID_SCHEMA,
  CORE_NODE_ID_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  CORE_SKILL_ID_SCHEMA,
  cloneProtocolJsonSchema,
  extendCoreObjectSchema,
  type CoreOperationSpec,
} from './types.js'

const NON_EMPTY = SCHEMA_PRIMITIVES.nonEmptyString

const SKILL_SUMMARY_JSON_SCHEMA = s.object({
  id: s.string(),
  name: s.string(),
  description: s.optional(s.string()),
  references: s.array(s.string()),
  managedByPlugin: s.optional(s.string()),
  source: s.optional(s.enum(['data', 'agents', 'node'] as const)),
})

const SKILL_KITS_STATUS_OPERATION = {
  key: 'skills.kits_status',
  domain: 'skills',
  id: 'kits_status',
  description:
    'Scan visible skills for helmx/kit.json companion kits and return baseline reconciliation diffs, plugin status, and 3-way conflict payloads',
  inputSchema: s.object({
    nodeId: s.optional(CORE_NODE_ID_SCHEMA),
    cwd: s.optional(NON_EMPTY),
  }),
  outputSchema: s.object({
    kits: s.array(s.anyObject()),
  }),
  http: {
    ...CORE_HTTP_ROUTES['skills.kits_status'],
    methodNotAllowed: true,
  },
  cli: {
    command: ['skills', 'kits'],
    description:
      'List discovered companion skill kits (helmx/kit.json) and their profile/template/plugin sync status (GET /api/skills/kits)',
  },
  action: {
    idempotent: true,
    exposeToPrompt: false,
  },
  delegate: { pluginId: SKILL_KITS_PLUGIN_ID, actionId: SKILL_KITS_ACTION_STATUS },
} as const satisfies CoreOperationSpec

const SKILL_KITS_RECORD_OPERATION = {
  key: 'skills.kits_record',
  domain: 'skills',
  id: 'kits_record',
  description:
    'Verify on-disk assets and record synchronized upstream companion kit baselines into kits-state.json (or pass remove: true to untrack)',
  inputSchema: extendCoreObjectSchema(
    REQUEST_SCHEMAS.skillKitRecord,
    { id: CORE_SKILL_ID_SCHEMA },
    ['id'],
  ),
  outputSchema: s.object({
    ok: s.boolean(),
    skillId: s.string(),
    removed: s.optional(s.boolean()),
    state: s.optional(s.anyObject()),
  }),
  http: {
    ...CORE_HTTP_ROUTES['skills.kits_record'],
    pathValidators: { id: 'id' },
    bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.skillKitRecord),
    methodNotAllowed: true,
  },
  cli: {
    command: ['skills', 'kits-record'],
    description:
      'Record synchronized companion skill kit baseline into kits-state.json (POST /api/skills/kits/:id/record; pass --remove to clear)',
    positional: [{ field: 'id', required: true, label: 'id' }],
  },
  action: {
    exposeToPrompt: false,
  },
  delegate: { pluginId: SKILL_KITS_PLUGIN_ID, actionId: SKILL_KITS_ACTION_RECORD },
} as const satisfies CoreOperationSpec

const SKILL_KITS_EXPORT_OPERATION = {
  key: 'skills.kits_export',
  domain: 'skills',
  id: 'kits_export',
  description:
    'Sanitize local profiles, global templates, and plugins (bundle/source/reference) with two-tier secret scanning and return UTF-8 skill kit files',
  inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.skillKitExport),
  outputSchema: s.object({
    files: s.record(s.string()),
    totalBytes: s.integer(),
    warnings: s.array(s.string()),
  }),
  http: {
    ...CORE_HTTP_ROUTES['skills.kits_export'],
    bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.skillKitExport),
    methodNotAllowed: true,
  },
  cli: {
    command: ['skills', 'export-kit'],
    description:
      'Export sanitized local profiles, templates, and plugins into a local Skill kit directory (POST /api/skills/kits/export)',
  },
  action: {
    idempotent: true,
    exposeToPrompt: false,
  },
  delegate: { pluginId: SKILL_KITS_PLUGIN_ID, actionId: SKILL_KITS_ACTION_EXPORT },
} as const satisfies CoreOperationSpec

export const SKILL_CORE_OPERATIONS = [
  {
    key: 'skills.list',
    domain: 'skills',
    id: 'list',
    description: 'List installed skills (supports optional keyword filter q; in-session agents can also use load_skill)',
    inputSchema: s.object({
      q: s.optional(
        s.string({
          minLength: 1,
          description:
            'Optional case-insensitive whitespace-tokenized AND filter matching id, name, description, source, or managedByPlugin',
        }),
      ),
    }),
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['skills.list'],
    },
    cli: {
      command: ['skills', 'list'],
      sharedCommand: true,
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'skills.catalog',
    domain: 'skills',
    id: 'catalog',
    description:
      'List merged skill catalog for an explicit target node and optional workspace cwd (Hub > Hub agents > node machine > workspace; supports optional keyword filter q)',
    inputSchema: s.object({
      nodeId: NON_EMPTY,
      cwd: s.optional(NON_EMPTY),
      q: s.optional(
        s.string({
          minLength: 1,
          description:
            'Optional case-insensitive whitespace-tokenized AND filter matching id, name, description, source, or managedByPlugin',
        }),
      ),
    }),
    outputSchema: s.object({
      nodeId: s.string(),
      cwd: s.optional(s.string()),
      skills: s.array(SKILL_SUMMARY_JSON_SCHEMA),
      shadowedNodeSkillIds: s.array(s.string()),
      nodeUnavailable: s.optional(s.string()),
    }),
    http: {
      ...CORE_HTTP_ROUTES['skills.catalog'],
    },
    cli: {
      command: ['skills', 'list'],
      sharedCommand: true,
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'skills.read',
    domain: 'skills',
    id: 'read',
    description:
      'Read a skill SKILL.md or relative reference file, optionally scoped to an explicit node and workspace cwd (in-session agents can also use load_skill)',
    inputSchema: s.object({
      id: CORE_ID_SCHEMA,
      path: s.optional(NON_EMPTY),
      nodeId: s.optional(NON_EMPTY),
      cwd: s.optional(NON_EMPTY),
    }),
    outputSchema: s.object({ text: s.string() }, { additionalProperties: true }),
    http: {
      ...CORE_HTTP_ROUTES['skills.read'],
      pathValidators: { id: 'id' },
    },
    cli: {
      command: ['skills', 'read'],
      positional: [{ field: 'id', required: true, label: 'id' }],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'skills.save',
    domain: 'skills',
    id: 'save',
    description:
      'Create or update a Hub custom skill (<dataDir>/skills/<id>/SKILL.md + optional references; rejects managed skills)',
    inputSchema: extendCoreObjectSchema(
      REQUEST_SCHEMAS.skillSave,
      { id: CORE_SKILL_ID_SCHEMA },
      ['id'],
    ),
    outputSchema: SKILL_SUMMARY_JSON_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['skills.save'],
      pathValidators: { id: 'id' },
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.skillSave),
      methodNotAllowed: true,
    },
    cli: {
      command: ['skills', 'save'],
      description:
        'Create or update a Hub custom skill bundle (PUT /api/skills/:id; pass --skill-md/--skill-md-file and optional --references/--reference-file)',
      positional: [{ field: 'id', required: true, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'skills.delete',
    domain: 'skills',
    id: 'delete',
    description:
      'Delete a Hub custom skill (<dataDir>/skills/<id>; rejects managed skills and read-only external/node skills)',
    inputSchema: s.object({ id: CORE_SKILL_ID_SCHEMA }),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['skills.delete'],
      pathValidators: { id: 'id' },
      methodNotAllowed: true,
    },
    cli: {
      command: ['skills', 'delete'],
      description:
        'Delete a Hub custom skill directory (DELETE /api/skills/:id; rejects managed and read-only external skills)',
      positional: [{ field: 'id', required: true, label: 'id' }],
    },
    action: {
      exposeToPrompt: false,
    },
  },
  // Delegated to `builtin:skill-kits` (see the constants above): original identity/contract, plugin-owned policy.
  SKILL_KITS_STATUS_OPERATION,
  SKILL_KITS_RECORD_OPERATION,
  SKILL_KITS_EXPORT_OPERATION,
] as const satisfies readonly CoreOperationSpec[]

export { SKILL_KITS_EXPORT_OPERATION, SKILL_KITS_RECORD_OPERATION, SKILL_KITS_STATUS_OPERATION }

export type SkillCoreOperation = (typeof SKILL_CORE_OPERATIONS)[number]
export type SkillCoreOperationKey = SkillCoreOperation['key']
