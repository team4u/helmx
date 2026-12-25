/**
 * Unified platform write-guard, locked JSON persistence helper, hashing, and model-preset preflight.
 */
import { createHash } from 'node:crypto'
import {
  atomicWriteJson,
  readJsonFileOptional,
  withFileLock,
  withProcessFileLock,
} from '@helmx/env-io'
import { isJsonObject, type ProfileStarterPrompt } from '@helmx/protocol'

export interface PlatformWriteOptions {
  assertWritable?: () => void
}

export class WriteGuard {
  constructor(private readonly options: PlatformWriteOptions) {}

  check(): void {
    this.options.assertWritable?.()
  }

  async run<T>(write: () => Promise<T>): Promise<T> {
    this.check()
    return write()
  }

  runSync<T>(write: () => T): T {
    this.check()
    return write()
  }
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

export type AssertModelEnabled = (providerId: string, modelId: string) => void

export function assertModelPresetEnabled(
  model: string | undefined,
  assertModelEnabled: AssertModelEnabled | undefined,
): void {
  if (!model || assertModelEnabled === undefined) return
  const slash = model.indexOf('/')
  if (slash <= 0 || slash === model.length - 1) return
  assertModelEnabled(model.slice(0, slash), model.slice(slash + 1))
}

export function assertStarterModelsEnabled(
  starters: ReadonlyArray<ProfileStarterPrompt> | undefined,
  assertModelEnabled: AssertModelEnabled | undefined,
): void {
  if (starters === undefined || assertModelEnabled === undefined) return
  for (const starter of starters) assertModelPresetEnabled(starter.model, assertModelEnabled)
}

export interface LockedJsonStoreOptions<TState> {
  readonly path: string
  readonly guard: WriteGuard
  readonly normalize: (raw: unknown, path: string) => TState
  readonly crossProcess?: boolean
  readonly mode?: number
}

/**
 * Serialized JSON file store enforcing `WriteGuard` at entry, inside the lock, and before the write.
 * The in-process lock serializes all store instances targeting the same file.
 */
export class LockedJsonStore<TState> {
  constructor(private readonly opts: LockedJsonStoreOptions<TState>) {}

  get path(): string {
    return this.opts.path
  }

  async readRaw(): Promise<{ raw: unknown; state: TState }> {
    const raw = await readJsonFileOptional(this.opts.path)
    return { raw, state: this.opts.normalize(raw, this.opts.path) }
  }

  async read(): Promise<TState> {
    return (await this.readRaw()).state
  }

  private commit<TResult>(prepare: () => Promise<{ next?: unknown; result: TResult }>): Promise<TResult> {
    return withFileLock(this.opts.path, () => {
      const commit = async () => {
        this.opts.guard.check()
        const { next, result } = await prepare()
        if (next !== undefined) {
          await this.opts.guard.run(() => atomicWriteJson(this.opts.path, next, { mode: this.opts.mode }))
        }
        return result
      }
      return this.opts.crossProcess ? withProcessFileLock(this.opts.path, commit) : commit()
    })
  }

  /** Serialized read-modify-write; omit `next` from the callback result to skip writing. */
  async mutate<TResult>(
    fn: (current: TState) => Promise<{ next?: unknown; result: TResult }> | { next?: unknown; result: TResult },
  ): Promise<TResult> {
    this.opts.guard.check()
    return this.commit(async () => fn(await this.read()))
  }

  /** Serialized overwrite without reading existing file content. */
  async write<TResult>(next: unknown, result: TResult): Promise<TResult> {
    this.opts.guard.check()
    return this.commit(async () => ({ next, result }))
  }
}

/** A missing catalog or missing collection is empty. Malformed persisted data must fail the read. */
export function catalogEntries(raw: unknown, key: 'providers' | 'templates'): unknown[] {
  if (raw === undefined) return []
  if (!isJsonObject(raw)) throw new Error(`${key}.json structure is invalid (expected an object)`)
  const list = raw[key]
  if (list === undefined) return []
  if (!Array.isArray(list)) throw new Error(`${key}.json ${key} field must be an array`)
  return list
}
