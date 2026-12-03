/**
 * `builtin:skill-kits` public contracts: action IDs, CLI command metadata, and the JSON Schemas that back the
 * HTTP / CLI / `run_action` surfaces (single source: the server action `inputSchema`).
 */
import type { JsonSchema } from '@helmx/protocol'
import {
  CORE_SKILL_ID_SCHEMA,
  REQUEST_SCHEMAS,
  SKILL_KITS_ACTION_EXPORT,
  SKILL_KITS_ACTION_RECORD,
  SKILL_KITS_ACTION_STATUS,
  SKILL_KITS_CLI_COMMANDS,
  SKILL_KITS_PLUGIN_ID,
  SKILL_KITS_SKILL_ID,
  cloneProtocolJsonSchema,
  extendCoreObjectSchema,
} from '@helmx/protocol'
import type {
  KitSyncScope,
  SkillKitExportInput,
  SkillKitExportResult,
  SkillKitRecordInput,
  SkillKitRecordResult,
  SkillKitsStatusResponse,
} from '@helmx/protocol'

export {
  SKILL_KITS_ACTION_EXPORT,
  SKILL_KITS_ACTION_RECORD,
  SKILL_KITS_ACTION_STATUS,
  SKILL_KITS_CLI_COMMANDS,
  SKILL_KITS_PLUGIN_ID,
  SKILL_KITS_SKILL_ID,
}

/** `status` input: optional node scope (`cwd` requires `nodeId`; validated by the engine). */
export const SKILL_KITS_STATUS_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    nodeId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' },
    cwd: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
}

/** `status` output: one reconciliation summary per discovered kit (three-way diff payloads stay opaque here). */
export const SKILL_KITS_STATUS_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    kits: { type: 'array', items: { type: 'object' } },
  },
  required: ['kits'],
  additionalProperties: false,
}

/** `record` input: the protocol `skillKitRecord` body plus the skill `id` (consumed as the CLI positional `<id>`). */
export const SKILL_KITS_RECORD_INPUT_SCHEMA: JsonSchema = extendCoreObjectSchema(
  REQUEST_SCHEMAS.skillKitRecord,
  { id: CORE_SKILL_ID_SCHEMA },
  ['id'],
)

/** `export` input: the protocol `skillKitExport` body verbatim (the local out-dir never reaches the Hub). */
export const SKILL_KITS_EXPORT_INPUT_SCHEMA: JsonSchema = cloneProtocolJsonSchema(REQUEST_SCHEMAS.skillKitExport)

export const SKILL_KITS_RECORD_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    skillId: { type: 'string' },
    removed: { type: 'boolean' },
    state: { type: 'object' },
  },
  required: ['ok', 'skillId'],
  additionalProperties: false,
}

export const SKILL_KITS_EXPORT_OUTPUT_SCHEMA: JsonSchema = {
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
}

export interface SkillKitsStatusInput extends KitSyncScope {}

export type {
  KitSyncScope,
  SkillKitExportInput,
  SkillKitExportResult,
  SkillKitRecordInput,
  SkillKitRecordResult,
  SkillKitsStatusResponse,
}
