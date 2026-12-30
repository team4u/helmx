/**
 * CredentialService (`@helmx/platform`): manages model API keys and plugin secrets in `credentials.json`
 * (individually encrypted, mode 0600, two-layer lock, preserves unrecognized top-level keys like `cli`).
 */
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { FileNotFoundError, FileParseError, withFileLock } from '@helmx/env-io'
import { HelmxError, isJsonObject, REQUEST_SCHEMA_PATTERNS } from '@helmx/protocol'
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

const invalidFile = (message: string) => new HelmxError('credentials_invalid_file', message, 500)

async function credentialsFileEntry(path: string) {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (entry?.isSymbolicLink()) throw invalidFile('credentials.json must not be a symbolic link.')
  if (entry && !entry.isFile()) throw invalidFile('credentials.json must be a regular file.')
  return entry
}

async function readCredentialsJson(path: string, repairMode = false): Promise<CredentialStore> {
  const entry = await credentialsFileEntry(path)
  if (!entry) return normalizeStore(undefined, path)
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || (!constants.O_NOFOLLOW && (stat.dev !== entry.dev || stat.ino !== entry.ino))) {
      throw invalidFile('credentials.json changed while it was being opened.')
    }
    const text = await handle.readFile('utf8')
    let raw: unknown
    try { raw = JSON.parse(text) } catch { throw new FileParseError(path, 'invalid credentials.json syntax') }
    const store = normalizeStore(raw, path)
    if (repairMode && process.platform !== 'win32' && (stat.mode & 0o077) !== 0) await handle.chmod(0o600)
    return store
  } finally { await handle.close() }
}

const providerBinding = (id: string) => ['credentials.json', 'providers', id, 'value']
const pluginBinding = (id: string, key: string) => ['credentials.json', 'pluginSecrets', id, key]

export class CredentialService {
  private readonly store: LockedJsonStore<CredentialStore>
  private readonly providerRedactions = new Map<string, () => void>()

  constructor(
    dataDir: string,
    options: PlatformWriteOptions = {},
    private readonly encryption: PlatformEncryption = createEncryption(dataDir, options.assertWritable),
    private readonly addRedaction?: (secret: string) => () => void,
  ) {
    this.store = new LockedJsonStore(credentialsPath(dataDir), options, readCredentialsJson, {
      crossProcess: true, mode: 0o600, checkPath: credentialsFileEntry,
    })
  }

  private openEntries(store: CredentialStore): CredentialStore {
    const providers: CredentialStore['providers'] = Object.create(null)
    for (const [id, entry] of Object.entries(store.providers)) {
      providers[id] = { ...entry, value: this.encryption.open(entry.value, providerBinding(id)) }
    }
    const pluginSecrets = Object.fromEntries(Object.entries(store.pluginSecrets).map(([id, bucket]) => [id,
      Object.fromEntries(Object.entries(bucket).map(([key, value]) => [key, this.encryption.open(value, pluginBinding(id, key))])),
    ]))
    return { ...store, providers, pluginSecrets }
  }

  private syncProviderRedactions(providers: CredentialStore['providers']): void {
    if (!this.addRedaction) return
    const active = new Set(Object.values(providers).map(({ value }) => value).filter(Boolean))
    for (const key of active) {
      if (!this.providerRedactions.has(key)) this.providerRedactions.set(key, this.addRedaction(key))
    }
    for (const [key, release] of this.providerRedactions) {
      if (active.has(key)) continue
      release()
      this.providerRedactions.delete(key)
    }
  }

  private mutate(edit: (store: CredentialStore, providers: CredentialStore['providers']) => void | false): Promise<void> {
    let providers: CredentialStore['providers']
    return this.store.mutate(store => {
      // Validate every persisted entry before a mutation can overwrite or remove it.
      providers = this.openEntries(store).providers
      return edit(store, providers)
    }, () => this.syncProviderRedactions(providers))
  }

  async list(): Promise<string[]> { return Object.keys((await this.readStore()).providers).sort() }

  async listAll(): Promise<Record<string, string>> {
    const store = await this.readStore()
    return Object.fromEntries(Object.keys(store.providers).sort()
      .map((id) => [id, store.providers[id]!.value] as const).filter(([, value]) => value))
  }

  async get(providerId: string): Promise<string | undefined> {
    assertId('providerId', providerId)
    return (await this.readStore()).providers[providerId]?.value
  }

  async set(providerId: string, value: string): Promise<void> {
    this.store.check(); assertId('providerId', providerId); assertNonEmpty('credential value', value)
    await this.mutate((store, providers) => {
      const now = new Date().toISOString()
      store.providers[providerId] = {
        value: this.encryption.seal(value, providerBinding(providerId)),
        createdAt: store.providers[providerId]?.createdAt ?? now,
        updatedAt: now,
      }
      providers[providerId] = { ...store.providers[providerId], value }
    })
  }

  async delete(providerId: string): Promise<void> {
    this.store.check(); assertId('providerId', providerId)
    await this.mutate((store, providers) => {
      if (!store.providers[providerId]) throw new FileNotFoundError(providerId)
      delete store.providers[providerId]
      delete providers[providerId]
    })
  }

  async getPluginSecret(pluginId: string, key: string): Promise<string | undefined> {
    assertId('pluginId', pluginId); assertNonEmpty('secret key name', key)
    const { pluginSecrets } = await this.readStore()
    const bucket = Object.hasOwn(pluginSecrets, pluginId) ? pluginSecrets[pluginId] : undefined
    return bucket && Object.hasOwn(bucket, key) ? bucket[key] : undefined
  }

  async setPluginSecret(pluginId: string, key: string, value: string, assertBeforeCommit?: () => void): Promise<void> {
    this.store.check(); assertId('pluginId', pluginId); assertNonEmpty('secret key name', key); assertNonEmpty('secret value', value)
    await this.mutate((store) => {
      assertBeforeCommit?.()
      const bucket = store.pluginSecrets[pluginId] ??= Object.create(null)
      bucket[key] = this.encryption.seal(value, pluginBinding(pluginId, key))
    })
  }

  async deletePluginSecrets(pluginId: string): Promise<void> {
    this.store.check(); assertId('pluginId', pluginId)
    await this.mutate((store) => { delete store.pluginSecrets[pluginId] })
  }

  async deletePluginSecret(pluginId: string, key: string, assertBeforeCommit?: () => void): Promise<void> {
    this.store.check(); assertId('pluginId', pluginId); assertNonEmpty('secret key name', key)
    await this.mutate((store) => {
      assertBeforeCommit?.()
      const bucket = store.pluginSecrets[pluginId]
      if (!bucket || bucket[key] === undefined) return false
      delete bucket[key]
      if (Object.keys(bucket).length === 0) delete store.pluginSecrets[pluginId]
    })
  }

  async readStore(): Promise<CredentialStore> {
    return withFileLock(this.store.path, async () => {
      const opened = this.openEntries(await readCredentialsJson(this.store.path, true))
      this.syncProviderRedactions(opened.providers)
      return opened
    })
  }

  async listPluginSecrets(): Promise<Record<string, Record<string, string>>> {
    return Object.fromEntries(Object.entries((await this.readStore()).pluginSecrets).map(([id, map]) => [id, { ...map }]))
  }
}

export const credentialsPath = (dataDir: string): string => join(dataDir, 'credentials.json')
