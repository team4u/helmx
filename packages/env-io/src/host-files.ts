/** Host paths belong to the execution environment. Once resolved, file semantics are shared. */
import { writeHostFileAtomically, writeHostFileCas, type WriteHostFileOptions } from './atomic-write.js'
import { openDirScanner, scanDirectory, type DirScanFailure, type DirScanIo, type DirScanResult } from './dir-scan.js'
import { adaptDirScanner } from './host-env-hardening.js'

type Result<T, E> = { ok: true; value: T } | { ok: false; error: E }

export function hostFiles<C extends { abortSignal?: AbortSignal }, E>(
  resolve: (path: string, context: C) => Promise<Result<string, E>>,
  FileError: new (code: DirScanFailure['code'], message: string, path: string, cause?: Error) => E,
  io?: DirScanIo,
  writes?: Omit<WriteHostFileOptions, 'signal'>,
) {
  const error = (f: DirScanFailure) => new FileError(f.code, f.message, f.path, f.cause)
  async function run<T>(path: string, context: C, operation: (absolute: string) => Promise<DirScanResult<T>>): Promise<Result<T, E>> {
    const resolved = await resolve(path, context)
    if (!resolved.ok) return resolved
    const result = await operation(resolved.value)
    return result.ok ? result : { ok: false, error: error(result.error) }
  }
  return {
    listDir: (path: string, ctx: C) => run(path, ctx, p => scanDirectory(p, ctx.abortSignal, io)),
    async openDirReader(path: string, ctx: C) {
      const opened = await run(path, ctx, p => openDirScanner(p, ctx.abortSignal, io))
      return opened.ok ? { ok: true as const, value: adaptDirScanner<C, E>(opened.value, error) } : opened
    },
    writeFile: (path: string, content: string | Uint8Array, ctx: C) =>
      run(path, ctx, p => writeHostFileAtomically(p, content, { ...writes, signal: ctx.abortSignal })),
    writeFileCas: (path: string, content: string | Uint8Array, expected: string, ctx: C) =>
      run(path, ctx, p => writeHostFileCas(p, content, expected, { ...writes, signal: ctx.abortSignal })),
  }
}
