import { HelmxError } from './error.js'

/** Opaque within a kind. Ranges, content revisions and display snapshots are not identity. */
export interface ResourceRef {
  readonly provider: string
  readonly kind: string
  readonly id: string
}

export const RESOURCE_TICKS = ['read', 'write', 'run', 'send', 'control', 'manage'] as const
export type ResourceTick = typeof RESOURCE_TICKS[number]
export interface ResourceAccessPort {
  readonly revision: number
  /** Reuse one policy only for synchronous reads. Reject delivery if the policy changed. */
  withReadSnapshot<T>(read: () => T): T
  assertAccess(subject: string, chain: readonly ResourceRef[], tick: ResourceTick): void
}

export function resourceKey(ref: ResourceRef): string {
  if (!ref || ![ref.provider, ref.kind, ref.id].every(part => typeof part === 'string' && part.length > 0 && part.trim() === part && !/[\x00-\x1f\x7f]/.test(part))) {
    throw new HelmxError('invalid_resource', 'Invalid resource identity', 400)
  }
  return JSON.stringify([ref.provider, ref.kind, ref.id])
}

/** Durable ceiling for trusted scheduled work. No credential or previously computed allow decision. */
export interface ResourceDelegation {
  readonly subjects: readonly string[]
  readonly allowActions?: readonly string[]
  readonly conversationId?: number
  /** Every other origin whose conversation guards must still apply after a relay. */
  readonly additionalOrigins?: readonly number[]
  readonly principal?: string
  readonly query: boolean
}

type Origins = Pick<ResourceDelegation, 'conversationId' | 'additionalOrigins'>

/** A delegation can narrow another one, but it cannot replace its originating conversations. */
export function delegationOrigins(...limits: (Origins | undefined)[]): Origins {
  const ids = new Set<number>()
  for (const limit of limits) {
    if (limit?.conversationId !== undefined) ids.add(limit.conversationId)
    for (const id of limit?.additionalOrigins ?? []) ids.add(id)
  }
  const [conversationId, ...additionalOrigins] = ids
  if (conversationId === undefined) return {}
  return additionalOrigins.length ? { conversationId, additionalOrigins } : { conversationId }
}

/** A successful resource check made while producing a result, never a cached authorization. */
export interface ReceiptRead {
  readonly chain: readonly ResourceRef[]
  readonly subjects: readonly string[]
  readonly membership?: { readonly root: number; readonly generation: number }
  readonly guarded?: true
}

/** Providers with remountable identities verify them again before historical disclosure. */
export const RECEIPT_GUARD_CAPABILITY_ID = 'helmx.receipt-guard'
export interface ReceiptGuard {
  /** The set is local to one provider, subject list and synchronous receipt check. */
  assertCurrent(chain: readonly ResourceRef[], verified: Set<string>): void
}

export interface ActionPin {
  readonly pluginId: string
  readonly actionId: string
  readonly version: number
  readonly fingerprint: string
}

export function assertPin(expected: ActionPin, current: ActionPin): void {
  if (!expected || !current || expected.pluginId !== current.pluginId || expected.actionId !== current.actionId ||
      expected.version !== current.version || expected.fingerprint !== current.fingerprint || !Number.isSafeInteger(current.version) ||
      current.version < 1 || typeof current.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(current.fingerprint)) {
    throw new HelmxError('contract_mismatch', 'Action contract does not match the requested version and fingerprint', 409)
  }
}

export interface ResourceMethod {
  readonly id: string
  readonly version: number
  readonly method: string
}

export interface ResourceOperation {
  readonly kind: string
  readonly tick: ResourceTick
  readonly interface?: ResourceMethod
}
