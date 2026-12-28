import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readSync, renameSync, rmSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { atomicWriteFileSync } from '@helmx/env-io'
import { HelmxError } from '@helmx/protocol'

const KEY_BYTES = 32
const FINGERPRINT_BYTES = 64
const KEY_NAME = 'master.key'
const ID_NAME = 'master.key.id'
const POSIX = process.platform !== 'win32'

function keyError(code: string, message: string): never {
  throw new HelmxError(`encryption_key_${code}`, message, 500)
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function keyIO<T>(operation: () => T): T {
  try { return operation() } catch (error) {
    if (error instanceof HelmxError) throw error
    keyError('storage_failed', `Could not access the encryption key storage (${errno(error) ?? 'I/O error'}).`)
  }
}

function statIfPresent(path: string) {
  try { return lstatSync(path) } catch (error) {
    if (errno(error) !== 'ENOENT') throw error
    return undefined
  }
}

function keyDirectoryExists(path: string): boolean {
  const stat = statIfPresent(path)
  if (!stat) return false
  if (!stat.isDirectory() || (POSIX && (stat.mode & 0o7777) !== 0o700)) {
    keyError('invalid', 'Encryption keys directory must be a real directory with POSIX mode 0700.')
  }
  return true
}

function readPrivateFile(path: string, bytes: number, label: string, allowReadOnly = false): Buffer | undefined {
  const before = statIfPresent(path)
  if (!before) return undefined
  if (!before.isFile()) keyError('invalid', `${label} must be a regular file.`)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) {
      keyError('invalid', `${label} changed while it was being opened.`)
    }
    const mode = stat.mode & 0o7777
    if (POSIX && mode !== 0o600 && !(allowReadOnly && mode === 0o400)) {
      keyError('invalid', `${label} must have POSIX mode ${allowReadOnly ? '0600 or 0400' : '0600'}.`)
    }
    const buffer = Buffer.alloc(bytes + 1)
    let length = 0
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (count === 0) break
      length += count
    }
    if (length !== bytes) keyError('invalid', `${label} must contain exactly ${bytes} bytes.`)
    return buffer.subarray(0, bytes)
  } finally { closeSync(fd) }
}

function readFingerprint(path: string): string | undefined {
  const fingerprint = readPrivateFile(path, FINGERPRINT_BYTES, 'Master key identity')?.toString('latin1')
  if (fingerprint !== undefined && !/^[a-f0-9]{64}$/.test(fingerprint)) {
    keyError('invalid', 'Master key identity must contain a lowercase SHA-256 fingerprint.')
  }
  return fingerprint
}

const fingerprintOf = (key: Buffer): string => createHash('sha256').update(key).digest('hex')

function syncDirectory(path: string): void {
  if (!POSIX) return
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'].includes(errno(error) ?? '')) throw error
  } finally { closeSync(fd) }
}

function initialize(dataDir: string, keysDir: string, external: Buffer | undefined): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const stage = mkdtempSync(join(dataDir, '.keys-'))
  try {
    if (POSIX) chmodSync(stage, 0o700)
    const key = external ?? randomBytes(KEY_BYTES)
    if (external === undefined) atomicWriteFileSync(join(stage, KEY_NAME), key, { mode: 0o600 })
    atomicWriteFileSync(join(stage, ID_NAME), fingerprintOf(key), { mode: 0o600 })
    syncDirectory(stage)
    try {
      // A published directory is nonempty, so concurrent initializers cannot replace it.
      renameSync(stage, keysDir)
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EACCES', 'EPERM'].includes(errno(error) ?? '') || !keyDirectoryExists(keysDir)) {
        throw error
      }
    }
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

export function createMasterKeyStore(dataDir: string, assertWritable?: () => void) {
  const keysDir = join(dataDir, 'keys')
  const keyIdentity = join(keysDir, ID_NAME)
  const domainIdentity = join(dataDir, ID_NAME)
  const configuredPath = process.env['HELMX_ENCRYPTION_KEY_FILE']
  const externalPath = configuredPath?.trim() ? resolve(configuredPath) : configuredPath
  let syncedFingerprint: string | undefined

  return (create: boolean): { key: Buffer; fingerprint: string } => {
    let external: Buffer | undefined
    if (externalPath !== undefined) {
      if (!externalPath.trim()) keyError('invalid', 'HELMX_ENCRYPTION_KEY_FILE must specify a file path.')
      external = keyIO(() => readPrivateFile(externalPath, KEY_BYTES, 'HELMX_ENCRYPTION_KEY_FILE', true))
      if (!external) keyError('missing', 'The file configured by HELMX_ENCRYPTION_KEY_FILE is missing.')
    }

    let pinned = keyIO(() => readFingerprint(domainIdentity))
    if (!keyIO(() => keyDirectoryExists(keysDir))) {
      if (pinned !== undefined || !create) keyError('missing', 'Encryption keys directory is missing.')
      assertWritable?.()
      keyIO(() => initialize(dataDir, keysDir, external))
    }

    const material = keyIO(() => {
      if (!keyDirectoryExists(keysDir)) keyError('missing', 'Encryption keys directory is missing.')
      const fingerprint = readFingerprint(keyIdentity)
      if (fingerprint === undefined) keyError('missing', 'Encryption keys directory is missing its master key identity.')
      const local = readPrivateFile(join(keysDir, KEY_NAME), KEY_BYTES, 'Local master key')
      const key = external ?? local
      if (!key) keyError('missing', 'Local master key is missing. Restore the original key or configure its external file.')
      if (fingerprintOf(key) !== fingerprint || (external && local && fingerprintOf(local) !== fingerprint)) {
        keyError('conflict', 'Master key does not match the storage domain identity.')
      }

      return { key, fingerprint }
    })
    if (pinned === undefined && create) {
      // Keep an anchor outside keys/ so losing the entire directory cannot trigger regeneration.
      assertWritable?.()
      pinned = keyIO(() => {
        try { linkSync(keyIdentity, domainIdentity) } catch (error) {
          if (errno(error) !== 'EEXIST') throw error
        }
        return readFingerprint(domainIdentity)
      })
      syncedFingerprint = undefined
    }
    if (pinned === undefined) keyError('missing', 'Storage domain master key identity is missing.')
    if (pinned !== material.fingerprint) keyError('conflict', 'Master key identity conflicts with the storage domain identity.')
    if (create && syncedFingerprint !== material.fingerprint) {
      keyIO(() => syncDirectory(dataDir))
      syncedFingerprint = material.fingerprint
    }
    return material
  }
}
