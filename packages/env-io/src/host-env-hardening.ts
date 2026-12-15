/**
 * Shared SDK-free host `NodeExecutionEnv` hardening primitives consumed by both
 * `@helmx/envfabric` (`LocalHostExecutionEnv`) and `@helmx/node` (`LocalExecutionEnv`).
 *
 * Keeps `@helmx/env-io` free of `@earendil-works/pi-durable` / `@earendil-works/chord` deps
 * while centralizing managed env stripping, `PATH` node-dir injection, Windows/custom shell
 * probing, `noFollow` post-open symlink TOCTOU verification, and active-runner cleanup.
 */
import { lstat, realpath } from 'node:fs/promises'
import { classifyFileIoError, type DirScanFailure, type DirScanPage, type DirScanner } from './dir-scan.js'
import { resolveHostShellConfig } from './node-shell-config-io.js'
import { applyUnsetEnv, findEnvKey, getEnvEntry, setEnvEntry } from './process-env.js'
import type { ShellProbeIo } from './shell-config.js'
import { ensureNodeExecDirInPath } from './update/process-runner.js'

const MANAGED_INHERIT_STRIP_UPPER = new Set(['HELMX_TOKEN', 'HELMX_EXECUTION_SCOPE'])

/** Returns true for managed identity/scope env keys stripped from inherited host env (case-insensitive). */
export function isManagedHelmxEnvKey(key: string): boolean {
  return MANAGED_INHERIT_STRIP_UPPER.has(key.toUpperCase())
}

/**
 * Build child process env: inherited `process.env` (minus managed keys and `unsetEnv`),
 * overlaid with daemon/host `baseEnv` and caller `extraEnv` with case-safe Windows deduplication.
 */
export function buildChildShellEnv(
  baseEnv: NodeJS.ProcessEnv | undefined,
  extraEnv: Record<string, string> | undefined,
  inheritEnv = true,
  platform: NodeJS.Platform = process.platform,
  options: { unsetEnv?: readonly string[] } = {},
): Record<string, string> {
  const merged: Record<string, string> = {}
  if (inheritEnv) {
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !isManagedHelmxEnvKey(k)) setEnvEntry(merged, k, v, platform)
    }
  }
  applyUnsetEnv(merged, options.unsetEnv, platform)
  for (const source of [baseEnv, extraEnv]) {
    for (const [k, v] of Object.entries(source ?? {})) {
      if (v !== undefined) setEnvEntry(merged, k, v, platform)
    }
  }
  return merged
}

/** Append `dirname(process.execPath)` to exec options `PATH` only when missing and inheritance is enabled. */
export function ensureExecOptionsNodePath<TOpts extends { inheritEnv?: boolean; env?: Record<string, string> }>(
  baseEnv: NodeJS.ProcessEnv | undefined,
  options: TOpts | undefined,
): TOpts | undefined {
  if (options?.inheritEnv === false) return options
  const platform = process.platform
  const existingPath =
    (options?.env !== undefined ? getEnvEntry(options.env, 'PATH', platform) : undefined) ??
    (baseEnv !== undefined ? getEnvEntry(baseEnv, 'PATH', platform) : undefined) ??
    getEnvEntry(process.env, 'PATH', platform) ??
    ''
  const nextPath = ensureNodeExecDirInPath({ PATH: existingPath }, { platform })['PATH'] ?? ''
  if (nextPath === existingPath) return options
  const pathKey =
    platform === 'win32'
      ? ((options?.env !== undefined ? findEnvKey(options.env, 'PATH', 'win32') : undefined) ??
          (baseEnv !== undefined ? findEnvKey(baseEnv, 'PATH', 'win32') : undefined) ??
          findEnvKey(process.env, 'PATH', 'win32') ??
          'PATH')
      : 'PATH'
  return { ...(options ?? ({} as TOpts)), env: { ...(options?.env ?? {}), [pathKey]: nextPath } }
}

export type HardenedShellResolution =
  | { ok: true; useDefault: true; shellPath?: string }
  | { ok: true; useDefault: false; shellPath: string }
  | { ok: false; code: 'aborted' | 'shell_unavailable'; message: string }

/** Resolve host shell for string commands when on Windows, custom `shellPath`, or injected `shellProbeIo`. */
export async function resolveHardenedShell(
  command: string | readonly string[],
  explicitShellPath: string | undefined,
  shellProbeIo: ShellProbeIo | undefined,
  signal?: AbortSignal,
): Promise<HardenedShellResolution> {
  if (typeof command !== 'string') return { ok: true, useDefault: true, shellPath: explicitShellPath }
  const platform = shellProbeIo?.platform ?? process.platform
  if (platform !== 'win32' && explicitShellPath === undefined && shellProbeIo === undefined) {
    return { ok: true, useDefault: true, shellPath: explicitShellPath }
  }
  if (signal?.aborted) return { ok: false, code: 'aborted', message: 'aborted' }
  const resolved = await resolveHostShellConfig(explicitShellPath, shellProbeIo)
  if (!resolved.ok) return { ok: false, code: 'shell_unavailable', message: resolved.message }
  if (signal?.aborted) return { ok: false, code: 'aborted', message: 'aborted' }
  return { ok: true, useDefault: false, shellPath: resolved.value.shell }
}

/** Adapt a `DirScanner` to any SDK `DirReader`-shaped handle with caller-supplied error mapping. */
export function adaptDirScanner<TCtx extends { abortSignal?: AbortSignal }, TErr>(
  scanner: DirScanner,
  toError: (failure: DirScanFailure) => TErr,
): {
  next: (maxEntries: number, context: TCtx) => Promise<{ ok: true; value: DirScanPage } | { ok: false; error: TErr }>
  close: () => Promise<void>
} {
  return {
    next: async (maxEntries, context) => {
      const page = await scanner.next(maxEntries, context.abortSignal)
      return page.ok ? { ok: true, value: page.value } : { ok: false, error: toError(page.error) }
    },
    close: () => scanner.close(),
  }
}

/**
 * TOCTOU-hardened `noFollow` verification around opening a binary reader:
 * rejects symlinks pre-open and confirms `(dev, ino, realpath, kind, size, mtimeMs)` post-open.
 */
export async function openNoFollowVerified<TReader, TErr>(
  resolved: string,
  hooks: {
    open: () => Promise<{ ok: true; value: TReader } | { ok: false; error: TErr }>
    info: (reader: TReader) => Promise<{ ok: true; value: { kind: string; size: number; mtimeMs: number } } | { ok: false; error: TErr }>
    close: (reader: TReader) => Promise<void>
    makeError: (code: DirScanFailure['code'], message: string, path: string, cause?: Error) => TErr
    isFileError: (error: unknown) => error is TErr
  },
): Promise<{ ok: true; value: TReader } | { ok: false; error: TErr }> {
  let preLst: Awaited<ReturnType<typeof lstat>> | undefined
  let preReal: string | undefined
  try {
    preLst = await lstat(resolved)
    if (preLst.isSymbolicLink()) {
      return { ok: false, error: hooks.makeError('invalid', `Refusing symbolic link under noFollow: ${resolved}`, resolved) }
    }
    preReal = await realpath(resolved)
  } catch {
    // Missing/inaccessible paths surface through `open()` with canonical error codes.
  }
  const opened = await hooks.open()
  if (!opened.ok) return opened
  try {
    const postLst = await lstat(resolved)
    const postReal = await realpath(resolved)
    const infoR = await hooks.info(opened.value)
    if (
      postLst.isSymbolicLink() ||
      (preLst !== undefined && (postLst.dev !== preLst.dev || postLst.ino !== preLst.ino)) ||
      (preReal !== undefined && postReal !== preReal) ||
      !infoR.ok ||
      infoR.value.kind !== 'file' ||
      postLst.size !== infoR.value.size ||
      postLst.mtimeMs !== infoR.value.mtimeMs
    ) {
      await hooks.close(opened.value).catch(() => undefined)
      return {
        ok: false,
        error: hooks.makeError('invalid', `Target changed or became symbolic link during noFollow open: ${resolved}`, resolved),
      }
    }
    return opened
  } catch (verifyError) {
    await hooks.close(opened.value).catch(() => undefined)
    if (hooks.isFileError(verifyError)) return { ok: false, error: verifyError }
    const f = classifyFileIoError(verifyError, resolved, { includeEloop: true })
    return { ok: false, error: hooks.makeError(f.code, f.message, f.path, f.cause) }
  }
}
