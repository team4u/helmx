/**
 * File-backed dynamic model catalog cache (`models-store.json`): durable `ModelsStore` implementation.
 */
import type { Models, ModelsStore, ModelsStoreEntry } from '@earendil-works/pi-ai'
import { atomicWriteJson, withFileLock } from '@helmx/env-io'
import { HelmxError } from '@helmx/protocol'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

type StoreShape = Record<string, ModelsStoreEntry>
type Mutation = (current: ModelsStoreEntry | undefined) => Promise<ModelsStoreEntry | null | undefined> | ModelsStoreEntry | null | undefined

async function loadRaw(path: string): Promise<StoreShape> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT') return {}
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    throw new HelmxError('models_store_corrupted', `models-store.json is not valid JSON (${path}): ${err instanceof Error ? err.message : String(err)}`, 500)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HelmxError('models_store_corrupted', `models-store.json top-level value must be an object (providerId -> catalog entry): ${path}`, 500)
  }
  return parsed as StoreShape
}

class FileModelsStore implements ModelsStore {
  private readonly path: string
  constructor(dataDir: string) {
    this.path = join(dataDir, 'models-store.json')
  }

  async read(providerId: string): Promise<ModelsStoreEntry | undefined> {
    return withFileLock(this.path, async () => {
      const entry = (await loadRaw(this.path))[providerId]
      return entry !== undefined ? structuredClone(entry) : undefined
    })
  }

  async write(providerId: string, entry: ModelsStoreEntry): Promise<void> {
    await this.update(providerId, () => entry)
  }

  async delete(providerId: string): Promise<void> {
    await this.update(providerId, () => null)
  }

  async update(providerId: string, fn: Mutation): Promise<void> {
    await withFileLock(this.path, async () => {
      const current = await loadRaw(this.path)
      const next = await fn(current[providerId])
      if (next === undefined) return
      if (next === null) delete current[providerId]
      else current[providerId] = next
      await atomicWriteJson(this.path, current, { mode: 0o600 })
    })
  }
}

export function createFileModelsStore(dataDir: string): FileModelsStore {
  return new FileModelsStore(dataDir)
}

export async function assertModelsStoreHealthyAtBoot(models: Models): Promise<void> {
  const result = await models.refresh({ allowNetwork: false })
  for (const [, err] of result.errors) {
    if (err instanceof HelmxError && err.code === 'models_store_corrupted') {
      throw new HelmxError('models_store_corrupted', `models-store.json is corrupted (discovered while reading): ${err.message}`, 500)
    }
  }
}
