import type { ActionManifest } from '@helmx/protocol/browser'
import type { ActionStep } from '@openuidev/lang-core'
import { EVENT } from './data-contract.js'

type SecretCatalog = { secretFields?: ReadonlyMap<string, ReadonlySet<string>> }

/** Only the receiving action's schema can authorize a secret, never a card declaration. */
export function secretFields(manifest?: ActionManifest): Set<string> {
  const fields = new Set<string>()
  if (!manifest || manifest.visibility === 'internal') return fields
  const properties = manifest.inputSchema['properties']
  if (!properties || typeof properties !== 'object') return fields
  for (const [key, field] of Object.entries(properties)) {
    if (field?.type === 'string' && field['x-helmx']?.secret === true) fields.add(key)
  }
  return fields
}

/** A secret can only replace a single, top-level input field. No nested forwarding or event interpolation. */
export function checkSecretAction(step: ActionStep, catalog?: SecretCatalog): void {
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
    if (!hasEvent(value)) continue
    if (value?.[EVENT] !== 'value' || (catalog && !catalog.secretFields?.get(actionId)?.has(field))) {
      throw new Error(`Expected an x-helmx.secret string field on ${actionId}`)
    }
    count++
  }
  if (count !== 1) throw new Error('Use @Event("value") exactly once as a secret field')
}

export function checkSecretDestination(step: ActionStep, manifest: ActionManifest | undefined) {
  const secretFieldsById = new Map<string, ReadonlySet<string>>()
  if (manifest) secretFieldsById.set(`${manifest.pluginId}:${manifest.id}`, secretFields(manifest))
  checkSecretAction(step, { secretFields: secretFieldsById })
}
