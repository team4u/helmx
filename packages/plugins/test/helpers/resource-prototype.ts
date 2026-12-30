import { createHash } from 'node:crypto'
import { assertSchemaCompilable, HelmxError, type ActionManifest, type JsonSchema } from '@helmx/protocol'
import { canonicalJsonStringify } from '../../src/workflow/dsl/boundary.js'

// Phase 2 experiment only. The caller supplies the authenticated subject and the provider resolves ancestry.
export interface ResourceRef { readonly provider: string; readonly kind: string; readonly id: string }
export type Tick = 'read' | 'write' | 'run' | 'send' | 'control'
type Role = 'none' | 'viewer' | 'participant' | 'editor' | 'admin'
const ticks: Record<Role, readonly Tick[]> = {
  none: [], viewer: ['read'], participant: ['read', 'send', 'run'],
  editor: ['read', 'send', 'run', 'write', 'control'], admin: ['read', 'send', 'run', 'write', 'control'],
}

export function resourceKey({ provider, kind, id }: ResourceRef): string {
  if (![provider, kind, id].every(part => typeof part === 'string' && part.trim().length > 0)) {
    throw new HelmxError('invalid_resource', 'Incomplete resource identity', 400)
  }
  return JSON.stringify([provider, kind, id])
}

export class ResourcePolicy {
  private readonly grants = new Map<string, Map<string, Role>>()
  private generation = 0
  get revision() { return this.generation }

  grant(subject: string, scope: ResourceRef, role: Role): void {
    const key = resourceKey(scope)
    const row = this.grants.get(key) ?? new Map<string, Role>()
    if (row.get(subject) === role) return
    row.set(subject, role)
    this.grants.set(key, row)
    this.generation++
  }

  check(subject: string, chain: readonly ResourceRef[], tick: Tick, ceiling?: readonly Tick[], groups: readonly string[] = []): void {
    // A nearer grant replaces inherited grants, but a denial anywhere still wins.
    let allowed: boolean | undefined
    for (const ref of chain) {
      const row = this.grants.get(resourceKey(ref))
      if (!row) continue
      const own = row.get(subject)
      const inherited = groups.map(group => row.get(group)).filter(role => role !== undefined)
      if (own === 'none' || inherited.includes('none')) {
        allowed = false
        break
      }
      const roles = own ? [own] : inherited
      if (roles.length) allowed ??= roles.some(role => ticks[role].includes(tick))
    }
    if (!subject || !allowed || (ceiling && !ceiling.includes(tick))) {
      throw new HelmxError('resource_forbidden', 'Resource operation denied', 403)
    }
  }
}

export interface ActionPin {
  readonly pluginId: string
  readonly actionId: string
  readonly version: number
  readonly fingerprint: string
}

function structuralSchema(schema: JsonSchema) {
  const copy = structuredClone(schema)
  // Strip annotations only on schema nodes. Input properties named 'title' or 'description' must survive.
  assertSchemaCompilable(copy, node => {
    delete node.description
    delete node.title
  })
  return copy
}

export function pinAction(manifest: ActionManifest, version = 1): ActionPin {
  if (!Number.isSafeInteger(version) || version < 1) throw new HelmxError('invalid_version', 'Invalid contract version', 400)
  const { pluginId, id: actionId, inputSchema, outputSchema, readOnly = false, idempotent = false, visibility = 'public', acceptsFiles = false } = manifest
  const contract = canonicalJsonStringify({
    pluginId, actionId, version, readOnly, idempotent, visibility, acceptsFiles,
    input: structuralSchema(inputSchema), output: structuralSchema(outputSchema),
  })
  return { pluginId, actionId, version, fingerprint: createHash('sha256').update(contract).digest('hex') }
}

export function assertPin(expected: ActionPin, current: ActionPin): void {
  if (expected.pluginId !== current.pluginId || expected.actionId !== current.actionId || expected.version !== current.version || expected.fingerprint !== current.fingerprint) {
    throw new HelmxError('contract_mismatch', 'Resource action contract changed', 409)
  }
}
