/** `read editable` and `edit` share exact snapshots, including BOM and line endings. */
import type { Context } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { targetPathShape } from '@helmx/protocol'
import { nodePathForShape } from './target-path.js'

export function fileValue<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

/** Strict decoding refused the file's bytes (binary or non-UTF-8); `path` is the file that was read. */
export class InvalidUtf8FileError extends Error {
  constructor(readonly path: string) {
    super(`invalid UTF-8 bytes in ${path}; binary or non-UTF-8 files are not supported`)
  }
}

/** Strict UTF-8 decoder: rejects invalid byte sequences instead of producing U+FFFD, while preserving leading BOM. */
export function decodeStrictUtf8(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new InvalidUtf8FileError(path)
  }
}

interface FileSnapshot {
  text: string
  bytes?: Uint8Array
}

/** Prefer bytes for pre-write verification. A text-only environment compares its original text. */
export async function readStrictFileSnapshot(env: ExecutionEnv, path: string, context: Context): Promise<FileSnapshot> {
  if (typeof env.readBinaryFile !== 'function') return { text: fileValue(await env.readTextFile(path, context)) }
  const bytes = fileValue(await env.readBinaryFile(path, context))
  return { text: decodeStrictUtf8(bytes, path), bytes }
}

/** Decode a changed snapshot for conflict feedback without a third read. */
export async function changedSinceSnapshot(env: ExecutionEnv, path: string, snapshot: FileSnapshot, context: Context) {
  if (snapshot.bytes !== undefined && typeof env.readBinaryFile === 'function') {
    const current = fileValue(await env.readBinaryFile(path, context))
    return Buffer.compare(snapshot.bytes, current) === 0 ? undefined : decodeStrictUtf8(current, path)
  }
  const text = fileValue(await env.readTextFile(path, context))
  return text === snapshot.text ? undefined : text
}

/** `dirname` using the path shape's rules (`win32` backslash separators). */
export function dirnameForShape(abs: string): string {
  return nodePathForShape(targetPathShape(abs)).dirname(abs)
}

/** `basename` using the path shape's rules. */
export function basenameForShape(abs: string): string {
  return nodePathForShape(targetPathShape(abs)).basename(abs)
}
