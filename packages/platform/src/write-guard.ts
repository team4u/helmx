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
import type { ProfileStarterPrompt } from '@helmx/protocol'

export interface PlatformWriteOptions {
  assertWritable?: () => void
}

export class WriteGuard {
  constructor(private readonly options: PlatformWriteOptions) {}

  check(): void {
    this.options.assertWritable?.()
  }

  async run<T>(write: () => Promise<T>): Promise<T> {
    this.options.assertWritable?.()
    return write()
  }

  runSync<T>(write: () => T): T {
    this.options.assertWritable?.()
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
 * Serialized JSON file store enforcing `WriteGuard` at entry, inside the lock, and directly around
 * the final `atomicWriteJson` call. Supports in-process promise queuing or two-layer cross-process locks.
 */
export class LockedJsonStore<TState> {
  private queue: Promise<unknown> = Promise.resolve()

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

  private lock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.opts.crossProcess) {
      return withFileLock(this.opts.path, () => withProcessFileLock(this.opts.path, fn))
    }
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  /** Serialized read-modify-write; omit `next` from the callback result to skip writing. */
  async mutate<TResult>(
    fn: (current: TState) => Promise<{ next?: unknown; result: TResult }> | { next?: unknown; result: TResult },
  ): Promise<TResult> {
    this.opts.guard.check()
    return this.lock(async () => {
      this.opts.guard.check()
      const current = await this.read()
      const outcome = await fn(current)
      if (outcome.next !== undefined) {
        const writeOpts = this.opts.mode !== undefined ? { mode: this.opts.mode } : undefined
        await this.opts.guard.run(() => atomicWriteJson(this.opts.path, outcome.next, writeOpts))
      }
      return outcome.result
    })
  }

  /** Serialized overwrite without reading existing file content. */
  async write<TResult>(payload: unknown, result: TResult): Promise<TResult> {
    this.opts.guard.check()
    return this.lock(async () => {
      this.opts.guard.check()
      const writeOpts = this.opts.mode !== undefined ? { mode: this.opts.mode } : undefined
      await this.opts.guard.run(() => atomicWriteJson(this.opts.path, payload, writeOpts))
      return result
    })
  }
}
