/**
 * Shared test fixtures for `@helmx/platform` (`errnoError`, `isHelmx`, write-guard helpers,
 * `seedSkill`, lock-holding helper, and rename/temp-close spy helpers).
 */
import fsp, { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { vi } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { withFileLock } from '@helmx/env-io'
import { deferred } from '@helmx/test-kit'
import type { PlatformWriteOptions } from '../../src/index.js'

export const errnoError = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`simulated system error (${code})`), { code, errno: -4048, syscall: 'rename' })

export const isHelmx = (code: string, status?: number) => (err: unknown): boolean =>
  err instanceof HelmxError && err.code === code && (status === undefined || err.status === status)

export const isErrno = (code: string) => (err: unknown): boolean =>
  (err as { code?: unknown }).code === code

export const captureError = (p: Promise<unknown>, label = 'write'): Promise<unknown> =>
  p.then(() => new Error(`${label} landed unexpectedly`), (e: unknown) => e)

export function makeRedactionTracker(): { live: Set<string>; addRedaction: (secret: string) => () => void } {
  const live = new Set<string>()
  return {
    live,
    addRedaction: (secret: string) => {
      live.add(secret)
      return () => { live.delete(secret) }
    },
  }
}

export function guardRejectingOnCall(rejectAt: number): { options: PlatformWriteOptions; calls(): number } {
  let calls = 0
  return {
    options: {
      assertWritable: () => {
        if (++calls >= rejectAt) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
      },
    },
    calls: () => calls,
  }
}

export function guardUntilHostCloses(): { options: PlatformWriteOptions; close(): void; closed(): boolean; checks(): number } {
  let closed = false
  let checks = 0
  return {
    options: {
      assertWritable: () => {
        checks += 1
        if (closed) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
      },
    },
    close: () => { closed = true },
    closed: () => closed,
    checks: () => checks,
  }
}

/** Hold one or more file locks until the returned `release()` is called and `done` settles. */
export async function holdFileLocks(...lockPaths: string[]): Promise<{ release(): Promise<void> }> {
  const entered = lockPaths.map(() => deferred<void>())
  const gate = deferred<void>()
  const holders = lockPaths.map((p, i) => withFileLock(p, async () => { entered[i]!.resolve(); await gate.promise }))
  await Promise.all(entered.map((d) => d.promise))
  return {
    release: async () => { gate.resolve(); await Promise.all(holders) },
  }
}

export const isAtomicWriteTemp = (p: string): boolean =>
  /\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(p)

/** Spy `fsp.open` so closing a matching temp file invokes `onClose()`. */
export function spyTempClose(onClose: () => void, filter: (path: string) => boolean = () => true) {
  const realOpen = fsp.open.bind(fsp)
  return vi.spyOn(fsp, 'open').mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
    const handle = await realOpen(...args)
    if (filter(String(args[0]))) {
      const realClose = handle.close.bind(handle)
      handle.close = async () => { await realClose(); onClose() }
    }
    return handle
  })
}

/** Spy `fsp.rename` targeting `targetSuffix`; counts calls and optionally injects an error/hook. */
export function spyConfigRename(targetSuffix: string, onMatch?: (attempt: number) => void) {
  const realRename = fsp.rename.bind(fsp)
  let attempts = 0
  const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
    if (String(args[1]).endsWith(targetSuffix)) {
      attempts += 1
      onMatch?.(attempts)
    }
    return realRename(...args)
  })
  return { spy, attempts: () => attempts, restore: () => spy.mockRestore() }
}

/** Seed a skill directory under `<root>/skills/<id>` (or directly under `<root>/<id>` when `direct: true`). */
export async function seedSkill(
  root: string,
  id: string,
  refs: string[] = [],
  opts: { direct?: boolean; skillMd?: string; name?: string; description?: string; body?: string } = {},
): Promise<string> {
  const dir = opts.direct ? join(root, id) : join(root, 'skills', id)
  await mkdir(join(dir, 'references'), { recursive: true })
  const skillMd = opts.skillMd ?? `---\nname: ${opts.name ?? `${id} skill`}\ndescription: ${opts.description ?? `used to test ${id}`}\n---\n\n${opts.body ?? `body text content ${id}.`}\n`
  await writeFile(join(dir, 'SKILL.md'), skillMd)
  for (const rel of refs) {
    const full = join(dir, rel)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, `# ${rel}\nsee content ${id}.\n`)
  }
  return dir
}
