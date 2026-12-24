import { isAbsoluteTargetPath } from './target-path.js'
import type { RpcFileErrorCode } from './env-rpc.js'

export interface EnvWatchTarget {
  path: string
  recursive?: boolean
  exclude?: { hidden?: boolean; names?: readonly string[] }
}
export interface EnvWatchOpen { watchId: string; cwd: string; targets: readonly EnvWatchTarget[] }
export interface EnvWatchHandle { mode: 'native' | 'polling' }
export interface EnvWatchError { code: RpcFileErrorCode; message: string; path?: string }
export type EnvWatchResult = { ok: true; value: EnvWatchHandle } | { ok: false; error: EnvWatchError }
export type EnvWatchChange = { kind: 'paths'; paths: string[] } | { kind: 'overflow' } | { kind: 'failed'; error: EnvWatchError }
export interface EnvWatchEvent { watchId: string; change: EnvWatchChange }

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const only = (obj: object, ...keys: string[]) => Object.keys(obj).every(key => keys.includes(key))
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 32768 && !value.includes('\0')
const strings = (value: unknown): value is string[] => {
  if (!Array.isArray(value) || value.length > 1024) return false
  let size = 0
  for (const entry of value) {
    if (!text(entry)) return false
    size += entry.length
    if (size > 262144) return false
  }
  return true
}
export const isWatchId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

export function isEnvWatchOpen(input: unknown): input is EnvWatchOpen {
  if (!record(input) || !only(input, 'watchId', 'cwd', 'targets') || !isWatchId(input.watchId) || !text(input.cwd) || !isAbsoluteTargetPath(input.cwd)) return false
  const targets = input.targets
  if (!Array.isArray(targets) || !targets.length || targets.length > 1024) return false
  for (const target of targets) {
    if (!record(target) || !only(target, 'path', 'recursive', 'exclude') || !text(target.path)) return false
    if (target.recursive !== undefined && typeof target.recursive !== 'boolean') return false
    const exclude = target.exclude
    if (exclude === undefined) continue
    if (!record(exclude) || !only(exclude, 'hidden', 'names')) return false
    if (exclude.hidden !== undefined && typeof exclude.hidden !== 'boolean') return false
    if (exclude.names !== undefined && !strings(exclude.names)) return false
  }
  return true
}

const codes: readonly RpcFileErrorCode[] = ['aborted', 'not_found', 'permission_denied', 'not_directory', 'is_directory', 'invalid', 'not_supported', 'unknown']
const watchError = (error: unknown): error is EnvWatchError => record(error) && only(error, 'code', 'message', 'path') &&
  (error.path === undefined || text(error.path)) &&
  codes.some(code => code === error.code) && typeof error.message === 'string' && error.message.length <= 65536

export function isEnvWatchResult(result: unknown): result is EnvWatchResult {
  if (!record(result)) return false
  if (result.ok === false) return only(result, 'ok', 'error') && watchError(result.error)
  return result.ok === true && only(result, 'ok', 'value') && record(result.value) && only(result.value, 'mode') &&
    (result.value.mode === 'native' || result.value.mode === 'polling')
}

export function isEnvWatchEvent(event: unknown): event is EnvWatchEvent {
  if (!record(event) || !only(event, 'watchId', 'change') || !isWatchId(event.watchId)) return false
  const change = event.change
  if (!record(change)) return false
  switch (change.kind) {
    case 'paths': return only(change, 'kind', 'paths') && strings(change.paths) && change.paths.length > 0 && change.paths.every(isAbsoluteTargetPath)
    case 'overflow': return only(change, 'kind')
    case 'failed': return only(change, 'kind', 'error') && watchError(change.error)
    default: return false
  }
}
