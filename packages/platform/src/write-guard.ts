/**
 * Unified platform write-guard, locked JSON persistence helper, hashing, and model-preset preflight.
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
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

/** Every mutation edits a freshly decoded file under its lock. Returning false
 * skips persistence. The host may close while waiting for either lock or disk. */
export class LockedJsonStore<State> extends WriteGuard {
  constructor(
    readonly path: string,
    options: PlatformWriteOptions,
    private readonly readState: (path: string) => Promise<State>,
    private readonly file: {
      crossProcess?: boolean
      mode?: number
      encode?: (state: State) => unknown
      checkPath?: (path: string) => Promise<unknown>
    } = {},
  ) { super(options) }

  read(): Promise<State> { return this.readState(this.path) }

  protected async commit(prepare: () => Promise<State | undefined>, onCommitted?: () => void): Promise<void> {
    this.check()
    const commit = async () => {
      this.check()
      const state = await prepare()
      if (state === undefined) return
      const next = this.file.encode ? this.file.encode(state) : state
      await this.run(() => atomicWriteJson(this.path, next, { mode: this.file.mode }))
      onCommitted?.()
    }
    return withFileLock(this.path, async () => {
      // Cross-process lock naming resolves links. Validate before it can touch the target's lock file.
      if (this.file.checkPath) {
        this.check()
        await this.file.checkPath(this.path)
      }
      return this.file.crossProcess ? withProcessFileLock(this.path, commit) : commit()
    })
  }

  mutate(edit: (current: State) => void | false, onCommitted?: () => void) {
    return this.commit(async () => {
      const current = await this.read()
      return edit(current) === false ? undefined : current
    }, onCommitted)
  }

  /** A full replacement can repair an unreadable catalog without decoding it. */
  async replace(next: State): Promise<State> {
    await this.commit(async () => next)
    return next
  }
}

type Catalog = 'providers' | 'templates'
export class CatalogStore<T extends { id: string }> extends LockedJsonStore<T[]> {
  constructor(dir: string, key: Catalog, options: PlatformWriteOptions, parse: (items: unknown[]) => T[]) {
    super(join(dir, `${key}.json`), options, async path => parse(catalogEntries(await readJsonFileOptional(path), key)), {
      encode: items => ({ [key]: items }),
    })
  }

  async remove(id: string, missing: () => Error): Promise<T> {
    let removed: T | undefined
    await this.commit(async () => {
      const items = await this.read()
      removed = items.find(item => item.id === id)
      if (!removed) throw missing()
      return items.filter(item => item.id !== id)
    })
    return removed!
  }
}

/** A missing catalog or missing collection is empty. Malformed persisted data must fail the read. */
function catalogEntries(raw: unknown, key: Catalog): unknown[] {
  if (raw === undefined) return []
  if (!isJsonObject(raw)) throw new Error(`${key}.json structure is invalid (expected an object)`)
  const list = raw[key]
  if (list === undefined) return []
  if (!Array.isArray(list)) throw new Error(`${key}.json ${key} field must be an array`)
  return list
}
