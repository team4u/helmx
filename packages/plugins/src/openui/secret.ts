import type { ActionManifest } from '@helmx/protocol/browser'
import type { ActionStep, ASTNode } from '@openuidev/lang-core'
import { Rejection } from './diagnostics.js'
import { EVENT } from './data-contract.js'

/** Only the receiving action's schema can authorize a secret, never a card declaration. */
export function secretFields(manifest?: ActionManifest, path = '/', source?: ASTNode): ReadonlySet<string> {
  const fields = new Set<string>()
  if (!manifest || manifest.visibility === 'internal') return fields
  const schema = manifest.inputSchema
  // A secret in a union, nested object or referenced definition has no unambiguous
  // top-level destination. Reject the action even when the payload comes from a form.
  function visit(value: unknown, field?: string) {
    if (!value || typeof value !== 'object') return
    const node = value as Record<string, unknown>
    const meta = node['x-helmx'] as { secret?: unknown } | undefined
    if (meta?.secret === true || node.writeOnly === true || node.format === 'password') {
      if (field === undefined || node.type !== 'string' || meta?.secret !== true)
        throw new Rejection(path, 'invalid_secret', 'Only top-level x-helmx.secret string fields can receive secrets', source)
      fields.add(field)
    }
    for (const [key, child] of Object.entries(node)) {
      if (value === schema && key === 'properties' && child && typeof child === 'object') {
        for (const [name, property] of Object.entries(child)) visit(property, name)
      } else visit(child)
    }
  }
  visit(schema)
  return fields
}

export function checkPublicInput(input: unknown, manifest?: ActionManifest) {
  for (const name of secretFields(manifest)) {
    if (input && typeof input === 'object' && Object.hasOwn(input, name)) throw new Error('Secret fields require a secret TextInput')
  }
}

/** A secret can only replace a single, top-level input field. No nested forwarding or event interpolation. */
export function checkSecretAction(step: ActionStep, fields?: ReadonlySet<string>): void {
  if (step.type !== 'custom_action' || step.name !== 'Call' || step.params['resultKey'] !== undefined) {
    throw new Error('Secret input requires @Call without a result binding')
  }
  const { actionId, input } = step.params
  if (typeof actionId !== 'string' || !input || typeof input !== 'object' || Array.isArray(input) || EVENT in input) {
    throw new Error('Secret input requires an explicit object field')
  }
  const hasEvent = (v: unknown): boolean => !!v && typeof v === 'object' && (EVENT in v || Object.values(v).some(hasEvent))
  let count = 0
  for (const [field, value] of Object.entries(input)) {
    if (!hasEvent(value) && !fields?.has(field)) continue
    if (value?.[EVENT] !== 'value' || (fields && !fields.has(field))) {
      throw new Error(`Expected an x-helmx.secret string field on ${actionId}`)
    }
    count++
  }
  if (count !== 1) throw new Error('Use @Event("value") exactly once as a secret field')
}
