import {
  HelmxError,
  compareStrictSemver as compareStrictSemverShared,
  isStrictSemver as isStrictSemverShared,
  stripSemverVPrefix,
  type NodeUpgradeCheckResult,
  type NodeUpgradeResult,
} from '@helmx/protocol'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const isStrictSemVer = (text: string): boolean => isStrictSemverShared(text)

export function normalizeExplicitVersion(raw: string): string {
  const bare = stripSemverVPrefix(raw)
  if (!isStrictSemverShared(bare)) {
    throw new HelmxError('validation_error', `targetVersion must be strict SemVer (optional single 'v' prefix allowed, e.g. 1.2.3 or v1.2.3), got "${raw}"`, 400, { targetVersion: raw })
  }
  return bare
}

export function compareStrictSemVer(a: string, b: string): number {
  for (const v of [a, b]) {
    if (!isStrictSemverShared(v)) throw new HelmxError('validation_error', `Internal error: non-strict SemVer passed to compare: ${v}`, 500)
  }
  return compareStrictSemverShared(a, b)
}

let cachedHubVersion: string | undefined
export function hubVersion(): string {
  if (cachedHubVersion !== undefined) return cachedHubVersion
  const override = process.env['HELMX_VERSION_OVERRIDE']
  if (override?.trim()) {
    const trimmed = override.trim()
    if (isStrictSemVer(trimmed)) return (cachedHubVersion = trimmed)
    throw new HelmxError('version_unavailable', `HELMX_VERSION_OVERRIDE is set but invalid (must be strict SemVer, got "${override}")`, 500, { override })
  }
  const pkgPath = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'package.json')
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
    if (typeof pkg.version !== 'string' || !isStrictSemVer(pkg.version)) {
      throw new HelmxError('version_unavailable', `Kernel package.json version is invalid (must be strict SemVer, got ${JSON.stringify(pkg.version)}): ${pkgPath}`, 500, { pkgPath, version: pkg.version })
    }
    return (cachedHubVersion = pkg.version)
  } catch (error) {
    if (error instanceof HelmxError) throw error
    const cause = error instanceof Error ? error.message : String(error)
    throw new HelmxError('version_unavailable', `Failed to read kernel package.json: ${cause} (${pkgPath})`, 500, { pkgPath, cause })
  }
}

export function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value) } catch { return String(value) }
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

export function rpcFailureToHelmxError(nodeId: string, action: string, error: { code: string; message: string; retryAfterMs?: unknown }): HelmxError {
  if (!isObj(error) || typeof error.code !== 'string' || !error.code || typeof error.message !== 'string') {
    return new HelmxError('node_upgrade_invalid_result', `Node ${nodeId} ${action} returned an invalid error envelope: ${safeJson(error)}`, 502, { nodeId, nodeError: error })
  }
  if (error.code === 'invalid') return new HelmxError('validation_error', `Node ${nodeId} ${action} failed: ${error.message}`, 400, { nodeId, nodeError: error })
  if (error.code === 'cooldown') {
    const r = error.retryAfterMs
    const retryAfterMs = typeof r === 'number' && Number.isFinite(r) && r > 0 ? Math.ceil(r) : undefined
    return new HelmxError('node_upgrade_cooldown', `Node ${nodeId} ${action} is in failure cooldown (${error.message})`, 409, { nodeId, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}), nodeError: error })
  }
  if (error.code === 'source_mode') {
    return new HelmxError('node_upgrade_source_mode', `Node ${nodeId} runs in source/link mode (source_mode) and cannot self-upgrade from npm (${error.message})`, 501, { nodeId, installMode: 'source', reason: 'source_mode', nodeError: error })
  }
  if (error.code === 'not_supported') return new HelmxError('node_upgrade_not_supported', `Node ${nodeId} does not support ${action} (${error.message})`, 501, { nodeId, nodeError: error })
  return new HelmxError('node_upgrade_failed', `Node ${nodeId} ${action} failed (${error.code}): ${error.message}`, 502, { nodeId, nodeError: error })
}

export function unwrapUpgradeCheckRpc(nodeId: string, result: unknown): NodeUpgradeCheckResult {
  if (!isObj(result) || typeof result['ok'] !== 'boolean' || (result['ok'] === false && !isObj(result['error']))) {
    throw new HelmxError('node_upgrade_invalid_result', `Node ${nodeId} upgrade check returned invalid RpcResult (non-object or malformed ok/error): ${safeJson(result)}`, 502, { nodeId })
  }
  if (!result['ok']) throw rpcFailureToHelmxError(nodeId, 'check', result['error'] as { code: string; message: string })
  const v = result['value']
  if (!isObj(v)) throw new HelmxError('node_upgrade_invalid_result', `Node ${nodeId} upgrade check result is invalid (non-object)`, 502, { nodeId })
  if (typeof v['currentVersion'] !== 'string' || typeof v['latestVersion'] !== 'string' || typeof v['updateAvailable'] !== 'boolean') {
    throw new HelmxError('node_upgrade_invalid_result', `Node ${nodeId} upgrade check result fields are invalid`, 502, { nodeId })
  }
  if (!isStrictSemVer(v['currentVersion']) || !isStrictSemVer(v['latestVersion'])) {
    throw new HelmxError('node_upgrade_invalid_result', `Node ${nodeId} upgrade check result versions are not strict SemVer (currentVersion=${JSON.stringify(v['currentVersion'])}, latestVersion=${JSON.stringify(v['latestVersion'])})`, 502, { nodeId })
  }
  const b = v['blocked']
  if (b !== undefined && (!isObj(b) || typeof b['version'] !== 'string' || typeof b['reason'] !== 'string' || typeof b['at'] !== 'string')) {
    throw new HelmxError('node_upgrade_invalid_result', `Node ${nodeId} upgrade check 'blocked' field is invalid`, 502, { nodeId })
  }
  return v as unknown as NodeUpgradeCheckResult
}

export function validateUpgradeResult(nodeId: string, value: NodeUpgradeResult): NodeUpgradeResult {
  if (!isObj(value)) throw new HelmxError('node_upgrade_invalid_result', `Node ${nodeId} upgrade result is invalid (non-object)`, 502, { nodeId })
  const v = value as unknown as Record<string, unknown>
  if (typeof v['ok'] !== 'boolean' || typeof v['previousVersion'] !== 'string' || typeof v['targetVersion'] !== 'string' || typeof v['upgraded'] !== 'boolean') {
    throw new HelmxError('node_upgrade_invalid_result', `Node ${nodeId} upgrade result fields are invalid`, 502, { nodeId })
  }
  if (v['pid'] !== undefined && (typeof v['pid'] !== 'number' || !Number.isInteger(v['pid']) || v['pid'] <= 0)) {
    throw new HelmxError('node_upgrade_invalid_result', `Node ${nodeId} upgrade result pid is invalid`, 502, { nodeId })
  }
  if (!isStrictSemVer(v['previousVersion']) || !isStrictSemVer(v['targetVersion'])) {
    throw new HelmxError('node_upgrade_invalid_result', `Node ${nodeId} upgrade result versions are not strict SemVer (previousVersion=${JSON.stringify(v['previousVersion'])}, targetVersion=${JSON.stringify(v['targetVersion'])})`, 502, { nodeId })
  }
  return value
}
