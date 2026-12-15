/**
 * ProviderService (`@helmx/platform`): manages `providers.json` (custom model gateway manifest).
 * Rejects secret fields at the boundary (API keys belong exclusively in `credentials.json`).
 */
import { join } from 'node:path'
import {
  compileValidator,
  isJsonObject,
  MODEL_TIER_PREFIX,
  REQUEST_SCHEMA_PATTERNS,
  s,
  type ProviderConfig,
} from '@helmx/protocol'
import { LockedJsonStore, WriteGuard, type PlatformWriteOptions } from './write-guard.js'

export type { PlatformWriteOptions, ProviderConfig }

const BANNED_SECRET_FIELDS = ['apiKey', 'api_key', 'secret', 'token', 'password', 'credential'] as const

const PROVIDER_CONFIG_VALIDATOR = compileValidator(
  s.object({
    id: s.string({ pattern: REQUEST_SCHEMA_PATTERNS.id.source }),
    protocol: s.enum(['openai', 'anthropic'] as const),
    baseUrl: s.string({ pattern: '^https?://.+' }),
    models: s.array(s.string({ minLength: 1 }), { minItems: 1 }),
    enabled: s.boolean(),
    label: s.optional(s.string({ minLength: 1 })),
  }, { additionalProperties: true }),
)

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
  const rawId = input['id']
  if (typeof rawId !== 'string') throw new Error(`provider id must be a string: ${String(rawId)}`)
  assertProviderId(rawId)
  if (!PROVIDER_CONFIG_VALIDATOR.check(input)) {
    if (input['protocol'] !== 'openai' && input['protocol'] !== 'anthropic') {
      throw new Error(`provider '${rawId}' protocol must be 'openai' | 'anthropic'`)
    }
    if (typeof input['baseUrl'] !== 'string' || !/^https?:\/\/.+/.test(input['baseUrl'])) {
      throw new Error(`provider '${rawId}' baseUrl must be an http(s) URL`)
    }
    const models = input['models']
    if (!Array.isArray(models) || models.length === 0 || models.some((m) => typeof m !== 'string' || m === '')) {
      throw new Error(`provider '${rawId}' models must be a non-empty string array`)
    }
    if (typeof input['enabled'] !== 'boolean') throw new Error(`provider '${rawId}' enabled must be a boolean`)
    throw new Error(`provider '${rawId}' label must be a non-empty string`)
  }
  return {
    id: input.id,
    protocol: input.protocol,
    baseUrl: input.baseUrl,
    models: [...input.models],
    enabled: input.enabled,
    ...(typeof input.label === 'string' ? { label: input.label } : {}),
  }
}

function normalizeProviders(raw: unknown): ProviderConfig[] {
  if (raw === undefined) return []
  if (!isJsonObject(raw)) throw new Error('providers.json structure is invalid (expected an object)')
  const list = raw['providers']
  if (list === undefined) return []
  if (!Array.isArray(list)) throw new Error('providers.json providers field must be an array')
  return list.map(validateProviderConfig)
}

export class ProviderService {
  private readonly store: LockedJsonStore<ProviderConfig[]>
  private readonly guard: WriteGuard

  constructor(dataDir: string, options: PlatformWriteOptions = {}) {
    this.guard = new WriteGuard(options)
    this.store = new LockedJsonStore({
      path: join(dataDir, 'providers.json'),
      guard: this.guard,
      normalize: normalizeProviders,
    })
  }

  list(): Promise<ProviderConfig[]> {
    return this.store.read()
  }

  async get(id: string): Promise<ProviderConfig | undefined> {
    assertProviderId(id)
    return (await this.list()).find((p) => p.id === id)
  }

  async save(providers: ProviderConfig[]): Promise<ProviderConfig[]> {
    this.guard.check()
    if (!Array.isArray(providers)) throw new Error('providers must be an array')
    const validated = providers.map(validateProviderConfig)
    const ids = new Set<string>()
    for (const p of validated) {
      if (ids.has(p.id)) throw new Error(`duplicate provider id: ${p.id}`)
      ids.add(p.id)
    }
    return this.store.write({ providers: validated }, validated)
  }

  async delete(id: string): Promise<void> {
    this.guard.check()
    assertProviderId(id)
    await this.store.mutate((current) => {
      const next = current.filter((p) => p.id !== id)
      if (next.length === current.length) throw new Error(`provider not found: ${id}`)
      return { next: { providers: next }, result: undefined }
    })
  }
}
