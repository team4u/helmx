import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import type { TestContext } from 'vitest'

export const isPosix = process.platform !== 'win32'

export function errnoError(code: string | null, message?: string, extra?: Record<string, unknown>): NodeJS.ErrnoException {
  const msg = message ?? (code === null ? 'simulated error without errno' : `${code}: simulated error`)
  return Object.assign(new Error(msg), code === null ? {} : { code }, extra)
}

export const pathExists = (p: string): Promise<boolean> => fsp.stat(p).then(() => true, () => false)

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export async function assertNoTmpLeftovers(dir: string): Promise<void> {
  const tmps = (await fsp.readdir(dir)).filter((name) => name.includes('.tmp'))
  assert.deepEqual(tmps, [], `must not leave temporary files behind: ${tmps.join(', ')}`)
}

export async function assertPosixMode(filePath: string, expected: number, label?: string): Promise<void> {
  if (!isPosix) return
  const mode = (await fsp.stat(filePath)).mode & 0o777
  assert.equal(mode, expected, label ?? `expected mode ${expected.toString(8)}, got ${mode.toString(8)}`)
}

export function killPidBestEffort(pid: number | undefined): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return
  try { process.kill(pid, 'SIGKILL') } catch {}
}

export function stubFspMethod<K extends 'rm' | 'writeFile' | 'readFile' | 'link'>(
  t: TestContext,
  method: K,
  build: (real: (typeof fsp)[K]) => (typeof fsp)[K],
): () => void {
  const real = fsp[method]
  ;(fsp as Record<string, unknown>)[method] = build(real)
  const restore = (): void => { ;(fsp as Record<string, unknown>)[method] = real }
  t.onTestFinished(restore)
  return restore
}

export function assertErrorCode(err: unknown, code: string): boolean {
  return err instanceof Error && (err as { code?: string }).code === code
}
