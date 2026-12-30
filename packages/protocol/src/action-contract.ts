import { createHash } from 'node:crypto'
import { HelmxError } from './error.js'
import type { ActionManifest } from './plugin-contract-types.js'
import type { ActionPin } from './resource-contract.js'
import { assertSchemaCompilable } from './schema.js'

function ordered(value: unknown, schemas: Set<object>): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => ordered(item, schemas))
  const result: Record<string, unknown> = Object.create(null)
  const schema = schemas.has(value)
  for (const key of Object.keys(value).sort()) {
    // Schema annotations are presentation. A field or default named "title" is contractual.
    if (schema && (key === 'title' || key === 'description')) continue
    result[key] = ordered((value as Record<string, unknown>)[key], schemas)
  }
  return result
}

/** Called at registration or when validating a persisted contract snapshot, never per catalog query. */
export function pinAction(manifest: ActionManifest, version = manifest.contract?.version ?? 1): ActionPin {
  if (!Number.isSafeInteger(version) || version < 1) throw new HelmxError('invalid_version', 'Invalid action contract version', 400)
  const { pluginId, id: actionId, readOnly = false, idempotent = false, visibility = 'public', acceptsFiles = false, resource, scope } = manifest
  const schemas = new Set<object>()
  const { inputSchema: input, outputSchema: output } = manifest
  assertSchemaCompilable(input, node => schemas.add(node))
  assertSchemaCompilable(output, node => schemas.add(node))
  const bytes = JSON.stringify(ordered({
    pluginId, actionId, version, readOnly, idempotent, visibility, acceptsFiles, resource, scope, input, output,
  }, schemas))
  return Object.freeze({ pluginId, actionId, version, fingerprint: createHash('sha256').update(bytes).digest('hex') })
}
