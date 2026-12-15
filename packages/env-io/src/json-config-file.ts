/**
 * Locked JSON config file mechanism: in-process + cross-process locked RMW over `atomicWriteJson`
 * with process-wide canonical-path write generations for zero-syscall derived cache validation.
 */
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { atomicWriteJson } from './atomic-write.js'
import { FileParseError, readJsonFileOptional } from './file-io.js'
import { withFileLock, withProcessFileLock } from './file-lock.js'

export type JsonConfigData = Record<string, unknown>

export interface JsonConfigSnapshot {
  config: JsonConfigData
  generation: number
  canonicalPath: string | undefined
}

const generations = new Map<string, number>()
const canonicalPaths = new Map<string, string>()

export const getJsonConfigGeneration = (canonicalPath: string): number => generations.get(canonicalPath) ?? 0

const isConfigRoot = (value: unknown): value is JsonConfigData =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const describeRoot = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value

function bumpGeneration(canonicalPath: string): number {
  const next = (generations.get(canonicalPath) ?? 0) + 1
  generations.set(canonicalPath, next)
  return next
}

export class JsonConfigFile {
  constructor(readonly path: string) {}

  async getCanonicalPath(): Promise<string | undefined> {
    const key = resolve(this.path)
    const cached = canonicalPaths.get(key)
    if (cached !== undefined) return cached
    const realFile = await realpath(this.path).catch(() => undefined)
    if (realFile !== undefined) {
      canonicalPaths.set(key, realFile)
      return realFile
    }
    const realDir = await realpath(dirname(this.path)).catch(() => undefined)
    if (realDir === undefined) return undefined
    const canonical = join(realDir, basename(this.path))
    canonicalPaths.set(key, canonical)
    return canonical
  }

  private async readUnlocked(): Promise<JsonConfigData> {
    const value = await readJsonFileOptional(this.path)
    if (value === undefined) return {}
    if (!isConfigRoot(value)) {
      throw new FileParseError(this.path, `invalid config file structure (expected object, got ${describeRoot(value)})`)
    }
    return value
  }

  get(): Promise<JsonConfigData> {
    return withFileLock(this.path, () => this.readUnlocked())
  }

  getWithGeneration(): Promise<JsonConfigSnapshot> {
    return withFileLock(this.path, async () => {
      const config = await this.readUnlocked()
      const canonicalPath = await this.getCanonicalPath()
      return { config, generation: canonicalPath !== undefined ? getJsonConfigGeneration(canonicalPath) : 0, canonicalPath }
    })
  }

  invalidateCache(): Promise<void> {
    return withFileLock(this.path, async () => {
      const key = resolve(this.path)
      const prev = canonicalPaths.get(key)
      canonicalPaths.delete(key)
      const current = await this.getCanonicalPath()
      if (prev !== undefined && prev !== current) bumpGeneration(prev)
      if (current !== undefined) bumpGeneration(current)
    })
  }

  update(patch: JsonConfigData | ((current: JsonConfigData) => JsonConfigData)): Promise<JsonConfigData> {
    return typeof patch === 'function' ? this.updateBy(patch) : this.updateBy((c) => ({ ...c, ...patch }))
  }

  updateBy(mutate: (current: JsonConfigData) => JsonConfigData, options?: { beforeRename?: () => void }): Promise<JsonConfigData> {
    return withFileLock(this.path, () =>
      withProcessFileLock(this.path, async () => {
        const next = mutate(await this.readUnlocked())
        if (!isConfigRoot(next)) {
          throw new Error(
            `mutate callback returned an invalid config file root (expected a non-null, non-array object, got ${describeRoot(next)}): ${this.path}`,
          )
        }
        await atomicWriteJson(this.path, next, { beforeRename: options?.beforeRename })
        const key = await this.getCanonicalPath()
        if (key !== undefined) bumpGeneration(key)
        return next
      }),
    )
  }
}
