/** CLI login state: `<dataDir>/cli-token` (0600 JSON `{ hubUrl, token }`) with locked atomic writes. */
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import process from 'node:process'
import { atomicWriteFile, withCrossProcessFileLock } from '@helmx/env-io'
import { CliError } from './errors.js'

export interface CliCredential {
  hubUrl?: string
  token?: string
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export const dataDirFor = (env: NodeJS.ProcessEnv): string => env['HELMX_DATA_DIR']?.trim() || path.join(os.homedir(), '.helmx')
export const credentialsPath = (dataDir: string): string => path.join(dataDir, 'cli-token')

function parseCliTokenFile(text: string, file: string): CliCredential {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    throw new CliError(`CLI credentials file is corrupt (${file}): ${errMsg(err)}`, 'credentials_unreadable')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(`Invalid CLI credentials file format (${file}): top-level value must be an object`, 'credentials_unreadable')
  }
  const rec = parsed as Record<string, unknown>
  for (const field of ['hubUrl', 'token'] as const) {
    if (rec[field] !== undefined && typeof rec[field] !== 'string') {
      throw new CliError(`Invalid CLI credentials ${field}: must be a string`, 'credentials_unreadable')
    }
  }
  return { hubUrl: rec['hubUrl'] as string | undefined, token: rec['token'] as string | undefined }
}

export async function loadCliCredential(dataDir: string): Promise<CliCredential> {
  const file = credentialsPath(dataDir)
  try {
    return parseCliTokenFile(await fsp.readFile(file, 'utf8'), file)
  } catch (err) {
    if (err instanceof CliError) throw err
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new CliError(`failed to read CLI credentials file (${file}): ${errMsg(err)}`, 'credentials_unreadable')
  }
}

export async function updateCliCredentials(dataDir: string, cli: CliCredential): Promise<void> {
  await fsp.mkdir(dataDir, { recursive: true })
  const file = credentialsPath(dataDir)
  await withCrossProcessFileLock(
    `${file}.lock`,
    async () => {
      try {
        await atomicWriteFile(file, `${JSON.stringify(cli, null, 2)}\n`)
      } catch (err) {
        throw new CliError(`failed to write CLI credentials file (${file}): ${errMsg(err)}`, 'credentials_write_failed')
      }
      if (process.platform !== 'win32' && ((await fsp.stat(file)).mode & 0o777) !== 0o600) {
        await fsp.chmod(file, 0o600).catch((err) => {
          throw new CliError(`failed to fix CLI credentials file permissions (expected 0600) on ${file}: ${errMsg(err)}`, 'credentials_write_failed')
        })
      }
    },
    {
      waitMs: 10_000,
      pollMs: 25,
      settleGraceMs: 2_000,
      onBusy: (f) => new CliError(`timed out waiting for CLI credentials lock (${f})`, 'credentials_lock_timeout'),
      onCorrupt: (f) => new CliError(`CLI credentials lock file is corrupt (${f}): cannot determine owner`, 'credentials_lock_broken'),
      onError: (f, err, phase) =>
        new CliError(`cannot ${phase === 'create' ? 'create' : 'read'} CLI credentials lock file (${f}): ${errMsg(err)}`, 'credentials_lock_failed'),
    },
  )
}
