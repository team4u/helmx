import { createHash } from 'node:crypto'
import { HelmxError } from './error.js'
import type { ActionManifest, JsonSchema } from './plugin-contract-types.js'
import type { ActionPin } from './resource-contract.js'
import { assertSchemaCompilable } from './schema.js'

function structure(schema: JsonSchema) {
  const copy = structuredClone(schema)
  // Only schema annotations are presentation. A property called "title" is part of the contract.
  assertSchemaCompilable(copy, node => {
    delete node.description
    delete node.title
  })
  return copy
}

function sortedKeys(_key: string, value: unknown) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
}

/** Called at registration or when validating a persisted contract snapshot, never per catalog query. */
export function pinAction(manifest: ActionManifest, version = manifest.contract?.version ?? 1): ActionPin {
  if (!Number.isSafeInteger(version) || version < 1) throw new HelmxError('invalid_version', 'Invalid action contract version', 400)
  const { pluginId, id: actionId, readOnly = false, idempotent = false, visibility = 'public', acceptsFiles = false, resource, scope } = manifest
  const bytes = JSON.stringify({
    pluginId, actionId, version, readOnly, idempotent, visibility, acceptsFiles, resource, scope,
    input: structure(manifest.inputSchema), output: structure(manifest.outputSchema),
  }, sortedKeys)
  return Object.freeze({ pluginId, actionId, version, fingerprint: createHash('sha256').update(bytes).digest('hex') })
}
