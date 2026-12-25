/**
 * Plugin domain guards and target resolvers:
 *
 * Single source of truth shared by HTTP routes (`@helmx/hub-http` `plugin-routes.ts`) and `core:plugins.*`
 * actions (`runtime/core-actions/`):
 * - Plugin config value redaction (`secret: true` fields masked to `'******'` / `''`, non-secret
 *   fields passed through `SecretStash` redaction when supplied);
 * - Sanitized config snapshot assembly (`{ values, schema, sources? }`);
 * - Doctor target resolution (`target` / `path` / `id` mutual exclusion + the protocol
 *   `assertDoctorTargetDir` path rule) before the management port (`PluginManagementPort.doctor`) runs.
 */
import {
  assertDoctorTargetDir,
  HelmxError,
  redactJsonValue,
  pluginConfigMetadata,
  pluginConfigProperties,
  type JsonSchema,
  type PluginConfigResponse,
  type PluginConfigSources,
} from '@helmx/protocol'

export interface PluginConfigReadHost {
  getConfig(pluginId: string): Record<string, unknown> | Promise<Record<string, unknown>>
  getConfigSchema(
    pluginId: string,
  ): JsonSchema | Promise<JsonSchema>
  getConfigSources?: (
    pluginId: string,
  ) => PluginConfigSources | Promise<PluginConfigSources>
}

export type SanitizedPluginConfigSnapshot = PluginConfigResponse

export interface PluginDoctorTargetInput {
  readonly target?: string
  readonly path?: string
  readonly id?: string
}

/**
 * Redacts plugin config values before leaving the server:
 * - Drops keys not declared in `schema`;
 * - Masks `secret: true` fields (`'******'` when non-empty string, `''` otherwise);
 * - Redacts non-secret values via `redactText` when provided (defense-in-depth with SecretStash).
 */
function redactPluginConfigValues(
  raw: Record<string, unknown>,
  schema: JsonSchema,
  redactText?: (text: string) => string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(pluginConfigProperties(schema) ?? {})) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    if (pluginConfigMetadata(field)?.secret === true) {
      out[key] = typeof value === 'string' && value.length > 0 ? '******' : ''
    } else {
      out[key] = redactText !== undefined ? redactJsonValue(value, redactText) : value
    }
  }
  return out
}

/** Read and sanitize a plugin's config snapshot (`values`, `schema`, optional `sources`). */
export async function readSanitizedPluginConfig(
  host: PluginConfigReadHost,
  pluginId: string,
  redactText?: (text: string) => string,
): Promise<SanitizedPluginConfigSnapshot> {
  const [raw, schema, sources] = await Promise.all([
    Promise.resolve(host.getConfig(pluginId)),
    Promise.resolve(host.getConfigSchema(pluginId)),
    Promise.resolve(host.getConfigSources !== undefined ? host.getConfigSources(pluginId) : undefined),
  ])
  const values = redactPluginConfigValues(raw, schema, redactText)
  return {
    values,
    schema: redactText ? redactJsonValue(schema, redactText) as JsonSchema : schema,
    ...(sources !== undefined ? { sources } : {}),
  }
}

/** Heuristic classifier distinguishing a filesystem path target from a registered plugin ID. */
function looksLikePluginPathTarget(value: string): boolean {
  return value.startsWith('.') || value.startsWith('~') || /^[A-Za-z]:/.test(value) || value.includes('/') || value.includes('\\')
}

/**
 * Single-source doctor target resolver shared by `POST /api/plugins/doctor` (`allowTarget: false`)
 * and `core:plugins.doctor` (`allowTarget: true`). Enforces mutual exclusion and validates path
 * targets with `assertDoctorTargetDir` before invoking the management port (`PluginManagementPort.doctor`).
 */
export function resolvePluginDoctorTarget(
  input: PluginDoctorTargetInput,
  options?: { allowTarget?: boolean },
): { dir: string } | { id: string } {
  const allowTarget = options?.allowTarget !== false
  function invalid(message: string): never {
    throw new HelmxError('validation_error', message, 400)
  }
  if (!allowTarget && input.target !== undefined) {
    invalid('target is not supported here; provide either path (absolute directory path) or id (registered plugin)')
  }
  const fields = (['target', 'path', 'id'] as const).filter((key) => input[key] !== undefined)
  const field = fields[0]
  if (field === undefined) {
    invalid(allowTarget
      ? 'must provide one of target, path (absolute directory), or id (registered plugin)'
      : 'must provide either path (absolute directory path) or id (registered plugin)')
  }
  if (fields.length > 1) {
    invalid(allowTarget
      ? 'target, path, and id are mutually exclusive; provide only one'
      : 'id and path are mutually exclusive; provide only one')
  }
  const value = input[field]
  if (typeof value !== 'string' || value.trim() === '') {
    const labels = { id: 'registered plugin ID', path: 'directory path', target: 'directory path or plugin ID' }
    invalid(`${field} must be a non-empty ${labels[field]}`)
  }
  if (field === 'id' || (field === 'target' && !looksLikePluginPathTarget(value))) return { id: value }
  assertDoctorTargetDir(value, field)
  return { dir: value }
}
