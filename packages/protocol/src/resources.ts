/** Resource pointers are independent of execution targets and access policy. */
import { NODE_ID_PATTERN } from './agent-exec.js'
import { contextReferenceSchema } from './context-reference.js'
import { HelmxError } from './error.js'
import { validateMiniSchemaNode } from './mini-schema.js'
import { s, type Infer } from './schema-builder.js'
import { isAbsoluteTargetPath } from './target-path.js'

export const RESOURCE_MAX_ITEMS = 64
export const resourceFields = {
  id: s.string({ minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9-]+$' }),
  name: s.string({ minLength: 1, maxLength: 120, pattern: '^[^\\x00-\\x1f\\x7f]+$' }),
}
export const resourceCoordinate = {
  nodeId: s.string({ pattern: NODE_ID_PATTERN }),
  path: s.string({ minLength: 1, maxLength: 2048, pattern: '^[^\\x00-\\x1f\\x7f]+$' }),
}
const profileResourceVariants = [
  s.object({ ...resourceFields, kind: s.literal('file'), ...resourceCoordinate }),
  s.object({ ...resourceFields, kind: s.literal('reference'), reference: contextReferenceSchema }),
] as const
export const resourceVariants = [
  s.object({ ...resourceFields, kind: s.literal('workspace'), nodeId: resourceCoordinate.nodeId, cwd: resourceCoordinate.path }),
  ...profileResourceVariants,
] as const
export type ResourcePointer = Infer<(typeof resourceVariants)[number]>
export type ProfileResource = Infer<(typeof profileResourceVariants)[number]>
export const profileResourcesSchema = s.array(s.union(profileResourceVariants), {
  maxItems: RESOURCE_MAX_ITEMS, description: 'File and reference pointers. Replace the full list or pass [] to clear.',
})
export const resourceReadFields = {
  resourceId: resourceFields.id,
  conversationId: s.optional(s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  offset: s.optional(s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  limit: s.optional(s.integer({ minimum: 1, maximum: 500 })),
}
export const resourcePageSchema = s.object({
  content: s.string(), totalLines: s.integer(), truncated: s.boolean(), nextOffset: s.optional(s.integer()), readMoreHint: s.optional(s.string()),
})
export type ResourcePage = Infer<typeof resourcePageSchema>

function invalid(message: string): never {
  throw new HelmxError('validation_error', message, 400)
}

export const resourceNameKey = (name: string) => name.trim().normalize('NFC').toLowerCase()

/** Run after shape validation. Plugins may add variants with their own location checks. */
export function normalizeResources<T extends { id: string; name: string; kind: string; cwd?: string; path?: string }>(resources: readonly T[]): T[] {
  const ids = new Set<string>()
  const names = new Set<string>()
  return resources.map(resource => {
    const key = resourceNameKey(resource.name)
    if (!key) invalid('Resource name cannot be blank')
    if (ids.has(resource.id)) invalid(`Duplicate resource ID '${resource.id}'`)
    if (names.has(key)) invalid(`Duplicate resource name '${resource.name}'`)
    ids.add(resource.id)
    names.add(key)
    const path = resource.kind === 'workspace' ? resource.cwd : resource.kind === 'file' ? resource.path : undefined
    if (path !== undefined && (!isAbsoluteTargetPath(path) || path.split(/[\\/]/).includes('..'))) {
      invalid(`Resource '${resource.name}' requires an absolute path without '..' segments`)
    }
    return { ...resource, name: resource.name.trim() }
  })
}

export function validateProfileResources(raw: unknown): ProfileResource[] {
  const issue = validateMiniSchemaNode(profileResourcesSchema, raw, 'resources')
  if (issue) invalid(issue)
  return normalizeResources(raw as ProfileResource[])
}

export function suggestResourceNames(existing: readonly string[], labels: readonly string[]): string[] {
  const used = new Set(existing.map(resourceNameKey))
  return labels.map(label => {
    const title = Array.from(label.trim())
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : ` (${n})`
      const name = title.slice(0, 120 - suffix.length).join('').trimEnd() + suffix
      const key = resourceNameKey(name)
      if (!used.has(key)) {
        used.add(key)
        return name
      }
    }
  })
}
