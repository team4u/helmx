/**
 * ProviderService (`@helmx/platform`): manages `providers.json` (custom model gateway manifest).
 * Rejects secret fields at the boundary (API keys belong exclusively in `credentials.json`).
 */
import {
  isJsonObject,
  MODEL_TIER_PREFIX,
  REQUEST_SCHEMA_PATTERNS,
  type ProviderConfig,
} from '@helmx/protocol'
import { CatalogStore, type PlatformWriteOptions } from './write-guard.js'

export type { PlatformWriteOptions, ProviderConfig }

const BANNED_SECRET_FIELDS = ['apiKey', 'api_key', 'secret', 'token', 'password', 'credential'] as const

function assertProviderId(id: string): void {
  if (typeof id !== 'string' || !REQUEST_SCHEMA_PATTERNS.id.test(id)) throw new Error(`illegal provider id: ${id}`)
  if (id === MODEL_TIER_PREFIX) throw new Error(`provider id '${MODEL_TIER_PREFIX}' is reserved for model tiers`)
}

function validateProviderConfig(input: unknown): ProviderConfig {
  if (!isJsonObject(input)) throw new Error('provider config must be an object')
  for (const banned of BANNED_SECRET_FIELDS) {
    if (input[banned] !== undefined) {
      throw new Error(`provider config must not contain secret field '${banned}' (store secrets in credentials.json)`)
    }
  }
  const { id, protocol, baseUrl, enabled, label } = input
  if (typeof id !== 'string') throw new Error(`provider id must be a string: ${String(id)}`)
  assertProviderId(id)
  if (protocol !== 'openai' && protocol !== 'anthropic') throw new Error(`provider '${id}' protocol must be 'openai' | 'anthropic'`)
  if (typeof baseUrl !== 'string' || !/^https?:\/\/.+/.test(baseUrl)) throw new Error(`provider '${id}' baseUrl must be an http(s) URL`)
  const models: unknown[] = Array.isArray(input.models) ? [...input.models] : []
  if (!models.length || !models.every((model): model is string => typeof model === 'string' && model.length > 0)) {
    throw new Error(`provider '${id}' models must be a non-empty string array`)
  }
  if (typeof enabled !== 'boolean') throw new Error(`provider '${id}' enabled must be a boolean`)
  if (label !== undefined && (typeof label !== 'string' || !label)) throw new Error(`provider '${id}' label must be a non-empty string`)
  return { id, protocol, baseUrl, models, enabled, ...(label !== undefined ? { label } : {}) }
}

export class ProviderService {
  private readonly store: CatalogStore<ProviderConfig>

  constructor(dataDir: string, options: PlatformWriteOptions = {}) {
    this.store = new CatalogStore(dataDir, 'providers', options, items => items.map(validateProviderConfig))
  }

  list(): Promise<ProviderConfig[]> {
    return this.store.read()
  }

  async get(id: string): Promise<ProviderConfig | undefined> {
    assertProviderId(id)
    return (await this.list()).find((p) => p.id === id)
  }

  async save(providers: ProviderConfig[]): Promise<ProviderConfig[]> {
    this.store.check()
    if (!Array.isArray(providers)) throw new Error('providers must be an array')
    const validated = providers.map(validateProviderConfig)
    const ids = new Set<string>()
    for (const p of validated) {
      if (ids.has(p.id)) throw new Error(`duplicate provider id: ${p.id}`)
      ids.add(p.id)
    }
    return this.store.replace(validated)
  }

  async delete(id: string): Promise<void> {
    this.store.check()
    assertProviderId(id)
    await this.store.remove(id, () => new Error(`provider not found: ${id}`))
  }
}
