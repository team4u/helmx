/**
 * Safe file reads with contextual errors, private copies, and permission probes.
 */
import fsp from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { renameAtomically, type AtomicWriteOptions } from './atomic-write.js'

export class FileNotFoundError extends Error {
  constructor(path: string) {
    super(`file not found: ${path}`)
    this.name = 'FileNotFoundError'
  }
}

export class FileParseError extends Error {
  constructor(path: string, public readonly cause: unknown) {
    super(`failed to parse JSON in ${path}: ${String(cause)}`)
    this.name = 'FileParseError'
  }
}

export async function readTextFile(path: string): Promise<string> {
  try {
    return await fsp.readFile(path, 'utf8')
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT') {
      throw new FileNotFoundError(path)
    }
    throw err
  }
}

export async function readJsonFile(path: string): Promise<unknown> {
  const text = await readTextFile(path)
  try {
    return JSON.parse(text)
  } catch (err) {
    throw new FileParseError(path, err)
  }
}

export async function readJsonFileOptional(path: string): Promise<unknown> {
  try {
    return await readJsonFile(path)
  } catch (err) {
    if (err instanceof FileNotFoundError) return undefined
    throw err
  }
}

export async function copyFilePrivate(src: string, dest: string, opts?: AtomicWriteOptions): Promise<void> {
  await fsp.mkdir(dirname(dest), { recursive: true })
  const tmp = join(dirname(dest), `.${randomUUID()}.tmp`)
  try {
    await fsp.copyFile(src, tmp)
    if (process.platform !== 'win32') {
      const handle = await fsp.open(tmp, 'r')
      try { await handle.chmod(0o600) } finally { await handle.close() }
    }
    await renameAtomically(tmp, dest, opts?.retry)
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

export async function isPrivateMode(path: string): Promise<boolean> {
  const s = await fsp.stat(path)
  return process.platform === 'win32' || (s.mode & 0o077) === 0
}
