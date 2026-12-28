/**
 * CredentialService (`@helmx/platform`): manages model API keys and plugin secrets in `credentials.json`
 * (individually encrypted, mode 0600, two-layer lock, preserves unrecognized top-level keys like `cli`).
 */
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { FileNotFoundError, FileParseError, isPrivateMode, readJsonFileOptional } from '@helmx/env-io'
import { isJsonObject, REQUEST_SCHEMA_PATTERNS } from '@helmx/protocol'
import { createEncryption, type PlatformEncryption } from './encryption.js'
import { LockedJsonStore, type PlatformWriteOptions } from './write-guard.js'

interface StoredCredential { value: string; createdAt: string; updatedAt: string }
interface CredentialStore {
  providers: Record<string, StoredCredential>
  pluginSecrets: Record<string, Record<string, string>>
  [key: string]: unknown
}

function assertId(kind: string, id: string): void {
  assertNonEmpty(kind, id)
  if (!REQUEST_SCHEMA_PATTERNS.id.test(id)) throw new Error(`invalid ${kind}: ${id}`)
}

function assertNonEmpty(label: string, value: string): void {
  if (typeof value !== 'string' || !value) throw new Error(`${label} cannot be empty`)
}

function normalizeStore(raw: unknown, path: string): CredentialStore {
  const providers: Record<string, StoredCredential> = Object.create(null)
  const pluginSecrets: Record<string, Record<string, string>> = Object.create(null)
  if (raw === undefined) return { providers, pluginSecrets }
  if (!isJsonObject(raw)) throw new FileParseError(path, 'invalid credentials.json structure (expected object)')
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
  if (raw['pluginSecrets'] !== undefined) {
    if (!isJsonObject(raw['pluginSecrets'])) throw new FileParseError(path, 'invalid credentials.json pluginSecrets field (expected pluginId -> key -> value object)')
    for (const [pluginId, secrets] of Object.entries(raw['pluginSecrets'])) {
      if (!isJsonObject(secrets)) throw new FileParseError(path, `invalid credentials.json pluginSecrets.${pluginId} structure (expected key -> string object)`)
      const map: Record<string, string> = Object.create(null)
      for (const [k, v] of Object.entries(secrets)) {
        if (typeof v !== 'string') throw new FileParseError(path, `credentials.json pluginSecrets.${pluginId}.${k} must be a string`)
        map[k] = v
      }
      pluginSecrets[pluginId] = map
    }
  }
  return { ...raw, providers, pluginSecrets }
}

async function readCredentialsJson(path: string): Promise<unknown> {
  try { return await readJsonFileOptional(path) } catch (error) {
    if (error instanceof FileParseError) throw new FileParseError(path, 'invalid credentials.json syntax')
    throw error
  }
}

const providerBinding = (id: string) => ['credentials.json', 'providers', id, 'value']
const pluginBinding = (id: string, key: string) => ['credentials.json', 'pluginSecrets', id, key]

export class CredentialService {
  private readonly store: LockedJsonStore<CredentialStore>

  constructor(
    dataDir: string,
    options: PlatformWriteOptions = {},
    private readonly encryption: PlatformEncryption = createEncryption(dataDir, options.assertWritable),
  ) {
    this.store = new LockedJsonStore(credentialsPath(dataDir), options, normalizeStore, {
      crossProcess: true, mode: 0o600, read: readCredentialsJson,
    })
  }

  private openEntries(store: CredentialStore): CredentialStore {
    const providers = Object.fromEntries(Object.entries(store.providers).map(([id, entry]) => [id, {
      ...entry, value: this.encryption.open(entry.value, providerBinding(id)),
    }]))
    const pluginSecrets = Object.fromEntries(Object.entries(store.pluginSecrets).map(([id, bucket]) => [id,
      Object.fromEntries(Object.entries(bucket).map(([key, value]) => [key, this.encryption.open(value, pluginBinding(id, key))])),
    ]))
    return { ...store, providers, pluginSecrets }
  }

  private mutate(edit: (store: CredentialStore) => void | false): Promise<void> {
    return this.store.mutate(store => {
      // Validate every persisted entry before a mutation can overwrite or remove it.
      this.openEntries(store)
      return edit(store)
    })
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
    this.store.check(); assertId('providerId', providerId); assertNonEmpty('credential value', value)
    await this.mutate((store) => {
      const now = new Date().toISOString()
      store.providers[providerId] = {
        value: this.encryption.seal(value, providerBinding(providerId)),
        createdAt: store.providers[providerId]?.createdAt ?? now,
        updatedAt: now,
      }
    })
  }

  async delete(providerId: string): Promise<void> {
    this.store.check(); assertId('providerId', providerId)
    await this.mutate((store) => {
      if (!store.providers[providerId]) throw new FileNotFoundError(providerId)
      delete store.providers[providerId]
    })
  }

  async getPluginSecret(pluginId: string, key: string): Promise<string | undefined> {
    assertId('pluginId', pluginId); assertNonEmpty('secret key name', key)
    const { pluginSecrets } = await this.readStore()
    const bucket = Object.hasOwn(pluginSecrets, pluginId) ? pluginSecrets[pluginId] : undefined
    return bucket && Object.hasOwn(bucket, key) ? bucket[key] : undefined
  }

  async setPluginSecret(pluginId: string, key: string, value: string): Promise<void> {
    this.store.check(); assertId('pluginId', pluginId); assertNonEmpty('secret key name', key); assertNonEmpty('secret value', value)
    await this.mutate((store) => {
      const bucket = store.pluginSecrets[pluginId] ??= Object.create(null)
      bucket[key] = this.encryption.seal(value, pluginBinding(pluginId, key))
    })
  }

  async deletePluginSecrets(pluginId: string): Promise<void> {
    this.store.check(); assertId('pluginId', pluginId)
    await this.mutate((store) => { delete store.pluginSecrets[pluginId] })
  }

  async deletePluginSecret(pluginId: string, key: string): Promise<void> {
    this.store.check(); assertId('pluginId', pluginId); assertNonEmpty('secret key name', key)
    await this.mutate((store) => {
      const bucket = store.pluginSecrets[pluginId]
      if (!bucket || bucket[key] === undefined) return false
      delete bucket[key]
      if (Object.keys(bucket).length === 0) delete store.pluginSecrets[pluginId]
    })
  }

  async readStore(): Promise<CredentialStore> {
    const { raw, state } = await this.store.readRaw()
    if (raw !== undefined && !(await isPrivateMode(this.store.path))) {
      await chmod(this.store.path, 0o600)
      if (!(await isPrivateMode(this.store.path))) throw new Error(`failed to repair credentials.json permissions (expected 0600): ${this.store.path}`)
    }
    return this.openEntries(state)
  }

  async listPluginSecrets(): Promise<Record<string, Record<string, string>>> {
    return Object.fromEntries(Object.entries((await this.readStore()).pluginSecrets).map(([id, map]) => [id, { ...map }]))
  }
}

export const credentialsPath = (dataDir: string): string => join(dataDir, 'credentials.json')
