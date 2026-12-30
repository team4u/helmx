import { createHash } from 'node:crypto'
import { HelmxError } from './error.js'
import type { ActionManifest } from './plugin-contract-types.js'
import type { ActionPin } from './resource-contract.js'
import { assertSchemaCompilable } from './schema.js'

// Copy per occurrence, like a JSON round trip. A schema may also appear as a literal in const or default.
function ordered<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(ordered) as T
  const result: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(value).sort()) result[key] = ordered((value as Record<string, unknown>)[key])
  return result as T
}

/** Called at registration or when validating a persisted contract snapshot, never per catalog query. */
export function pinAction(manifest: ActionManifest, version = manifest.contract?.version ?? 1): ActionPin {
  if (!Number.isSafeInteger(version) || version < 1) throw new HelmxError('invalid_version', 'Invalid action contract version', 400)
  const { pluginId, id: actionId, readOnly = false, idempotent = false, visibility = 'public', acceptsFiles = false, resource, scope } = manifest
  const contract = ordered({
    pluginId, actionId, version, readOnly, idempotent, visibility, acceptsFiles, resource, scope,
    input: manifest.inputSchema, output: manifest.outputSchema,
  })
  for (const schema of [contract.input, contract.output]) {
    assertSchemaCompilable(schema, node => {
      delete node.title
      delete node.description
    })
  }
  const bytes = JSON.stringify(contract)
  return Object.freeze({ pluginId, actionId, version, fingerprint: createHash('sha256').update(bytes).digest('hex') })
}
