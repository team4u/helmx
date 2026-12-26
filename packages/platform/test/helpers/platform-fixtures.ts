/**
 * Shared test fixtures for `@helmx/platform` (`errnoError`, `isHelmx`, write-guard helpers,
 * `seedSkill`, lock-holding helper, and rename/temp-close spy helpers).
 */
import assert from 'node:assert/strict'
import fsp, { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { vi } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { snapshotFiles } from '@helmx/test-kit/node'
import { getJsonConfigGeneration, JsonConfigFile, withFileLock } from '@helmx/env-io'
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

export function guardUntilHostCloses(rejectAt = Infinity) {
  let closed = false
  let checks = 0
  const options: PlatformWriteOptions = {
    assertWritable: () => {
      if (++checks >= rejectAt || closed) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
    },
  }
  return {
    options,
    close: () => { closed = true },
    reopen: () => { closed = false },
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

/** Inject shutdown between temp close and rename, or while the first EPERM is retried. */
export async function expectConfigVeto(
  dir: string, window: 'temp close' | 'EPERM backoff' | 'lock wait', guard: ReturnType<typeof guardUntilHostCloses>,
  write: () => Promise<unknown>, root = dir,
) {
  const path = join(dir, 'config.json')
  const before = await snapshotFiles(root)
  const canonical = await new JsonConfigFile(path).getCanonicalPath()
  assert.ok(canonical)
  const generation = getJsonConfigGeneration(canonical)
  const realOpen = fsp.open.bind(fsp)
  const realRename = fsp.rename.bind(fsp)
  let attempts = 0
  const open = vi.spyOn(fsp, 'open').mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
    const handle = await realOpen(...args)
    if (window === 'temp close' && /\.[0-9a-f-]{36}\.tmp$/.test(String(args[0]))) {
      const close = handle.close.bind(handle)
      handle.close = async () => { await close(); guard.close() }
    }
    return handle
  })
  const rename = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
    if (String(args[1]).endsWith(path)) {
      attempts++
      if (window === 'EPERM backoff') { guard.close(); throw errnoError('EPERM') }
    }
    return realRename(...args)
  })
  try {
    const lock = window === 'lock wait' ? await holdFileLocks(path) : undefined
    const rejected = assert.rejects(write, isHelmx('runtime_closed', 503))
    if (lock) {
      guard.close()
      try { assert.equal(guard.checks(), 1) } finally { await lock.release() }
    }
    await rejected
    if (lock) assert.equal(guard.checks(), 2)
    assert.equal(guard.closed(), true)
    assert.equal(attempts, window === 'EPERM backoff' ? 1 : 0)
    assert.equal(getJsonConfigGeneration(canonical), generation)
    assert.deepEqual(await snapshotFiles(root), before)
  } finally { rename.mockRestore(); open.mockRestore() }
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
