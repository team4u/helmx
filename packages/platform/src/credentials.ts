/**
 * CredentialService (`@helmx/platform`): manages model API keys and plugin secrets in `credentials.json`
 * (mode 0600, two-layer in-process + cross-process lock, preserves unrecognized top-level keys like `cli`).
 */
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { FileNotFoundError, FileParseError, isPrivateMode } from '@helmx/env-io'
import { isJsonObject, REQUEST_SCHEMA_PATTERNS } from '@helmx/protocol'
import { LockedJsonStore, WriteGuard, type PlatformWriteOptions } from './write-guard.js'

interface StoredCredential { value: string; createdAt: string; updatedAt: string }
interface CredentialStore {
  providers: Record<string, StoredCredential>
  pluginSecrets: Record<string, Record<string, string>>
  [key: string]: unknown
}

function assertId(kind: string, id: string): void {
  if (typeof id !== 'string' || !id) throw new Error(`${kind} cannot be empty`)
  if (!REQUEST_SCHEMA_PATTERNS.id.test(id)) throw new Error(`invalid ${kind}: ${id}`)
}

function assertNonEmpty(label: string, value: string): void {
  if (typeof value !== 'string' || !value) throw new Error(`${label} cannot be empty`)
}

function normalizeStore(raw: unknown, path: string): CredentialStore {
  if (raw === undefined) return { providers: {}, pluginSecrets: {} }
  if (!isJsonObject(raw)) throw new FileParseError(path, 'invalid credentials.json structure (expected object)')
  const providers: Record<string, StoredCredential> = {}
  if (raw['providers'] !== undefined) {
    if (!isJsonObject(raw['providers'])) throw new FileParseError(path, 'invalid credentials.json providers field (expected object)')
    for (const [id, entry] of Object.entries(raw['providers'])) {
      if (!isJsonObject(entry)) throw new FileParseError(path, `invalid credentials.json providers.${id} structure (expected { value, createdAt, updatedAt } object)`)
      if (typeof entry['value'] !== 'string') throw new FileParseError(path, `credentials.json providers.${id}.value is missing or not a string`)
      providers[id] = {
        value: entry['value'],
        createdAt: typeof entry['createdAt'] === 'string' ? entry['createdAt'] : '',
        updatedAt: typeof entry['updatedAt'] === 'string' ? entry['updatedAt'] : '',
      }
    }
  }
  const pluginSecrets: Record<string, Record<string, string>> = {}
  if (raw['pluginSecrets'] !== undefined) {
    if (!isJsonObject(raw['pluginSecrets'])) throw new FileParseError(path, 'invalid credentials.json pluginSecrets field (expected pluginId -> key -> value object)')
    for (const [pluginId, secrets] of Object.entries(raw['pluginSecrets'])) {
      if (!isJsonObject(secrets)) throw new FileParseError(path, `invalid credentials.json pluginSecrets.${pluginId} structure (expected key -> string object)`)
      const map: Record<string, string> = {}
      for (const [k, v] of Object.entries(secrets)) {
        if (typeof v !== 'string') throw new FileParseError(path, `credentials.json pluginSecrets.${pluginId}.${k} must be a string`)
        map[k] = v
      }
      pluginSecrets[pluginId] = map
    }
  }
  const store: CredentialStore = { providers, pluginSecrets }
  for (const [k, v] of Object.entries(raw)) if (k !== 'providers' && k !== 'pluginSecrets') store[k] = v
  return store
}

export class CredentialService {
  private readonly store: LockedJsonStore<CredentialStore>
  private readonly guard: WriteGuard

  constructor(dataDir: string, options: PlatformWriteOptions = {}) {
    this.guard = new WriteGuard(options)
    this.store = new LockedJsonStore({ path: join(dataDir, 'credentials.json'), guard: this.guard, normalize: normalizeStore, crossProcess: true, mode: 0o600 })
  }

  async list(): Promise<string[]> { return Object.keys((await this.readStore()).providers).sort() }

  async listAll(): Promise<Record<string, string>> {
    const store = await this.readStore()
    const out: Record<string, string> = {}
    for (const id of Object.keys(store.providers).sort()) if (store.providers[id]?.value) out[id] = store.providers[id]!.value
    return out
  }

  async get(providerId: string): Promise<string | undefined> {
    assertId('providerId', providerId)
    return (await this.readStore()).providers[providerId]?.value
  }

  async set(providerId: string, value: string): Promise<void> {
    this.guard.check(); assertId('providerId', providerId); assertNonEmpty('credential value', value)
    await this.store.mutate((store) => {
      const now = new Date().toISOString()
      store.providers[providerId] = { value, createdAt: store.providers[providerId]?.createdAt ?? now, updatedAt: now }
      return { next: store, result: undefined }
    })
  }

  async delete(providerId: string): Promise<void> {
    this.guard.check(); assertId('providerId', providerId)
    await this.store.mutate((store) => {
      if (!store.providers[providerId]) throw new FileNotFoundError(providerId)
      delete store.providers[providerId]
      return { next: store, result: undefined }
    })
  }

  async getPluginSecret(pluginId: string, key: string): Promise<string | undefined> {
    assertId('pluginId', pluginId); assertNonEmpty('secret key name', key)
    return (await this.readStore()).pluginSecrets[pluginId]?.[key]
  }

  async setPluginSecret(pluginId: string, key: string, value: string): Promise<void> {
    this.guard.check(); assertId('pluginId', pluginId); assertNonEmpty('secret key name', key); assertNonEmpty('secret value', value)
    await this.store.mutate((store) => {
      store.pluginSecrets[pluginId] = { ...(store.pluginSecrets[pluginId] ?? {}), [key]: value }
      return { next: store, result: undefined }
    })
  }

  async deletePluginSecrets(pluginId: string): Promise<void> {
    this.guard.check(); assertId('pluginId', pluginId)
    await this.store.mutate((store) => { delete store.pluginSecrets[pluginId]; return { next: store, result: undefined } })
  }

  async deletePluginSecret(pluginId: string, key: string): Promise<void> {
    this.guard.check(); assertId('pluginId', pluginId); assertNonEmpty('secret key name', key)
    await this.store.mutate((store) => {
      const bucket = store.pluginSecrets[pluginId]
      if (!bucket || bucket[key] === undefined) return { result: undefined }
      delete bucket[key]
      if (Object.keys(bucket).length === 0) delete store.pluginSecrets[pluginId]
      return { next: store, result: undefined }
    })
  }

  async readStore(): Promise<CredentialStore> {
    const { raw, state } = await this.store.readRaw()
    if (raw !== undefined && !(await isPrivateMode(this.store.path))) {
      await chmod(this.store.path, 0o600)
      if (!(await isPrivateMode(this.store.path))) throw new Error(`failed to repair credentials.json permissions (expected 0600): ${this.store.path}`)
    }
    return state
  }

  async listPluginSecrets(): Promise<Record<string, Record<string, string>>> {
    return Object.fromEntries(Object.entries((await this.readStore()).pluginSecrets).map(([id, map]) => [id, { ...map }]))
  }
}

export const credentialsPath = (dataDir: string): string => join(dataDir, 'credentials.json')
