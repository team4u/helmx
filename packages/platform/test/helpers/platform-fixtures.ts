/**
 * Shared test fixtures for `@helmx/platform` (`errnoError`, `isHelmx`, write-guard helpers, `seedSkill`).
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { HelmxError } from '@helmx/protocol'
import type { PlatformWriteOptions } from '../../src/index.js'

export function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`simulated system error (${code})`), { code, errno: -4048, syscall: 'rename' })
}

export const isHelmx = (code: string, status?: number) => (err: unknown): boolean =>
  err instanceof HelmxError && err.code === code && (status === undefined || err.status === status)

export function makeRedactionTracker(): { live: Set<string>; addRedaction: (secret: string) => () => void } {
  const live = new Set<string>()
  return {
    live,
    addRedaction: (secret: string) => {
      live.add(secret)
      return () => {
        live.delete(secret)
      }
    },
  }
}

/** Guard that rejects on its `rejectAt`-th consultation; permissive before. */
export function guardRejectingOnCall(rejectAt: number): { options: PlatformWriteOptions; calls(): number } {
  let calls = 0
  return {
    options: {
      assertWritable: () => {
        calls += 1
        if (calls >= rejectAt) {
          throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
        }
      },
    },
    calls: () => calls,
  }
}

/** Guard that stays permissive until `close()` is called; every consultation after that rejects with 503. */
export function guardUntilHostCloses(): {
  options: PlatformWriteOptions
  close(): void
  closed(): boolean
  checks(): number
} {
  let closed = false
  let checks = 0
  return {
    options: {
      assertWritable: () => {
        checks += 1
        if (closed) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
      },
    },
    close: () => {
      closed = true
    },
    closed: () => closed,
    checks: () => checks,
  }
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
  const skillMd =
    opts.skillMd ??
    [
      '---',
      `name: ${opts.name ?? `${id} skill`}`,
      `description: ${opts.description ?? `used to test ${id}`}`,
      '---',
      '',
      opts.body ?? `body text content ${id}.`,
      '',
    ].join('\n')
  await writeFile(join(dir, 'SKILL.md'), skillMd)
  for (const rel of refs) {
    const full = join(dir, rel)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, `# ${rel}\nsee content ${id}.\n`)
  }
  return dir
}
