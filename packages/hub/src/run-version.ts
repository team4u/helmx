/**
 * Last-run version tracking (`<dataDir>/hub-version.json`) for the Web "what changed" notice.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { atomicWriteJson } from '@helmx/env-io'

const runVersionPath = (dataDir: string) => path.join(dataDir, 'hub-version.json')

export async function readLastRunVersion(dataDir: string): Promise<string | null> {
  try {
    const raw = JSON.parse(await fsp.readFile(runVersionPath(dataDir), 'utf8')) as unknown
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    const rec = raw as Record<string, unknown>
    return typeof rec.version === 'string' && rec.version !== '' && typeof rec.since === 'string' && rec.since !== ''
      ? rec.version : null
  } catch {
    return null
  }
}

export async function recordRunVersion(dataDir: string, version: string): Promise<{ upgradedFrom: string | null }> {
  const previous = await readLastRunVersion(dataDir)
  const upgradedFrom = previous !== null && previous !== version ? previous : null
  await atomicWriteJson(runVersionPath(dataDir), { version, since: new Date().toISOString() }, { mode: 0o600 })
  return { upgradedFrom }
}
