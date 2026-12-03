/**
 * Companion Skill Kit operations (`/api/skills/kits*` + static `helmx skills kits | kits-record | export-kit`).
 *
 * The external HTTP/CLI contract (paths, methods, JSON schemas, status/error semantics, CLI flags) is declared
 * here exactly as before, while the implementation is delegated to the `builtin:skill-kits` plugin actions
 * (`ctx.action`, the only owner of kit policy). These specs are deliberately NOT part of `CORE_OPERATIONS`:
 * no `core:skills.kits_*` action is registered, the HTTP adapter forwards to the delegated plugin action, and
 * a disabled plugin rejects every entry with `409 plugin_disabled` (no fallback, no ghost entry).
 */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { SKILL_KITS_ACTION_EXPORT, SKILL_KITS_ACTION_RECORD, SKILL_KITS_ACTION_STATUS, SKILL_KITS_PLUGIN_ID } from '../skill-kits.js'
import {
  CORE_NODE_ID_SCHEMA,
  CORE_SKILL_ID_SCHEMA,
  cloneProtocolJsonSchema,
  extendCoreObjectSchema,
  type CoreOperationSpec,
} from './types.js'

export const SKILL_KITS_OPERATIONS = [
  {
    key: 'skills.kits_status',
    domain: 'skills',
    id: 'kits_status',
    description:
      'Scan visible skills for helmx/kit.json companion kits and return baseline reconciliation diffs, plugin status, and 3-way conflict payloads',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: CORE_NODE_ID_SCHEMA,
        cwd: { type: 'string', minLength: 1 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        kits: { type: 'array', items: { type: 'object' } },
      },
      required: ['kits'],
      additionalProperties: false,
    },
    http: {
      method: 'GET',
      path: '/api/skills/kits',
      queryParams: ['nodeId', 'cwd'],
      bodyMode: 'none',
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
  },
  {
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
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        skillId: { type: 'string' },
        removed: { type: 'boolean' },
        state: { type: 'object' },
      },
      required: ['ok', 'skillId'],
      additionalProperties: false,
    },
    http: {
      method: 'POST',
      path: '/api/skills/kits/:id/record',
      pathParams: { id: 'id' },
      pathValidators: { id: 'id' },
      bodyMode: 'optional',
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
  },
  {
    key: 'skills.kits_export',
    domain: 'skills',
    id: 'kits_export',
    description:
      'Sanitize local profiles, global templates, and plugins (bundle/source/reference) with two-tier secret scanning and return UTF-8 skill kit files',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.skillKitExport),
    outputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'object',
          additionalProperties: { type: 'string' },
        },
        totalBytes: { type: 'integer' },
        warnings: { type: 'array', items: { type: 'string' } },
      },
      required: ['files', 'totalBytes', 'warnings'],
      additionalProperties: false,
    },
    http: {
      method: 'POST',
      path: '/api/skills/kits/export',
      bodyMode: 'required',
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
  },
] as const satisfies readonly CoreOperationSpec[]

export type SkillKitsOperation = (typeof SKILL_KITS_OPERATIONS)[number]
export type SkillKitsOperationKey = SkillKitsOperation['key']

export const SKILL_KITS_STATUS_OPERATION = SKILL_KITS_OPERATIONS[0]
export const SKILL_KITS_RECORD_OPERATION = SKILL_KITS_OPERATIONS[1]
export const SKILL_KITS_EXPORT_OPERATION = SKILL_KITS_OPERATIONS[2]
