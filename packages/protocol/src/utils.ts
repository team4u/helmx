/**
 * Cross-package dependency-free micro utilities (single source of truth).
 *
 * Why here: these predicates/escapers were previously duplicated (with drift) across
 * `@helmx/kernel` and `@helmx/plugins`; protocol is the only common upstream of both,
 * and every helper here is a pure function with zero runtime dependencies, which keeps
 * the protocol package's "zero heavy runtime dependencies" rule intact.
 *
 * Drift adjudication (strict version wins at every historical divergence):
 * - `escapeXml` keeps the 4-entity form (`& < > "`): the minimal set that makes text safe
 *   in both XML text and double-quoted attribute positions.
 * - `isValidEnvName` keeps the kernel's 128-char cap; the unbounded herdr copy is tightened.
 * - `assertProfileId` keeps the kernel's strict `[a-z0-9][a-z0-9-]` pattern (1..64, no trim,
 *   rejects whitespace/uppercase/path separators).
 */

import { MODEL_TIER_PREFIX, TEMPLATE_ID_PATTERN, isValidTemplateId, parseModelTierRef } from './assets.js'
import { HelmxError } from './error.js'

/** Minimal XML escaping for text and double-quoted attribute positions (`& < > "`; `'` needs no escape inside double quotes). */
export function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * Loose JSON-object guard: any non-null, non-array `typeof object`.
 * Intended for values that already passed `JSON.parse` (which can only produce plain
 * objects/arrays), where a prototype check would add cost without adding meaning.
 */
export function isJsonObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Loose object-record guard: any non-null, non-array `typeof object` (canonical alias of {@link isJsonObject}).
 * Use {@link isPlainObject} when `Map`, `Date`, or class instances must fail at a strict validation boundary.
 */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return isJsonObject(v)
}

/**
 * Strictly plain-object check: `Object.prototype` or `null` prototype only;
 * rejects `Map`, `Date`, and class instances. For live in-memory objects crossing a
 * validation boundary (e.g. plugin-authored specs) where non-plain objects must fail.
 */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!isJsonObject(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** Extract a human-readable string message from an unknown thrown value without throwing on exotic objects. */
export function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message
  try {
    return String(err)
  } catch {
    return Object.prototype.toString.call(err)
  }
}

/**
 * Canonical short display name for a model or tier reference:
 * - `undefined` or blank -> `''`
 * - `tier/<id>` (non-empty tier suffix) -> preserved verbatim (`'tier/<id>'`)
 * - `.../<prev>/default` (case-insensitive last segment `'default'` with non-empty preceding segment) -> `'<prev>/<lastSegment>'`
 * - `provider/.../model` -> last non-empty path segment after `/`
 * - bare name or trailing-slash value (`'provider/'`) -> trimmed string verbatim
 */
export function formatModelShortName(modelRef: string | undefined): string {
  if (modelRef === undefined) return ''
  const trimmed = modelRef.trim()
  if (trimmed === '') return ''
  if (trimmed.startsWith(`${MODEL_TIER_PREFIX}/`) && trimmed.length > MODEL_TIER_PREFIX.length + 1) {
    return trimmed
  }
  const slashIdx = trimmed.lastIndexOf('/')
  if (slashIdx >= 0 && slashIdx < trimmed.length - 1) {
    const lastSegment = trimmed.slice(slashIdx + 1)
    if (lastSegment.toLowerCase() === 'default' && slashIdx > 0) {
      const prevSlashIdx = trimmed.lastIndexOf('/', slashIdx - 1)
      const prevSegment = trimmed.slice(prevSlashIdx + 1, slashIdx)
      if (prevSegment !== '') {
        return `${prevSegment}/${lastSegment}`
      }
    }
    return lastSegment
  }
  return trimmed
}

/** Authoritative RegExp matching valid environment variable names (length 1..128, ASCII letter or underscore first). */
export const ENV_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

/** Valid environment variable name: ASCII letter or underscore first, then alphanumerics/underscores; length 1..128 (cap from the kernel SecretStash boundary). */
export function isValidEnvName(name: string): boolean {
  return ENV_NAME_REGEX.test(name)
}

/** Deterministic UTF-16 code-unit string comparator (locale-independent). */
export function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Unicode code-point length (surrogate pairs count as 1, matching visual display width; canonical across contract). */
export function codePointLength(text: string): number {
  let count = 0
  for (const _ of text) count += 1
  return count
}

/** Valid Profile ID predicate: lowercase alphanumeric + hyphen, must start alphanumeric, length 1..64 (prevents directory injection and path traversal). */
export function isValidProfileId(id: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(id)
}

/** Assert a Profile ID per {@link isValidProfileId}; throws `400 validation_error`. Existence is the caller's concern. */
export function assertProfileId(id: string): void {
  if (!isValidProfileId(id)) {
    if (parseModelTierRef(id) !== undefined) {
      throw new HelmxError(
        'validation_error',
        `invalid profile id '${id}': 'tier/<id>' is a model tier, not a Profile ID; pass '${id}' via the 'model' parameter instead`,
        400,
        { profileId: id },
      )
    }
    throw new HelmxError('validation_error', `illegal profile id: ${id} (only allows a-z 0-9 and hyphen)`, 400, {
      profileId: id,
    })
  }
}

/** Canonical diagnostic for a template id rejected by {@link isValidTemplateId} (built from `TEMPLATE_ID_PATTERN`, never a hand-copied regex). */
export function illegalTemplateIdMessage(id: unknown): string {
  return `illegal template id: ${String(id)} (must match /${TEMPLATE_ID_PATTERN.source}/)`
}

/** Assert a template id per {@link isValidTemplateId}; throws `400 validation_error`. Existence is the caller's concern. */
export function assertTemplateId(id: string): void {
  if (!isValidTemplateId(id)) {
    throw new HelmxError('validation_error', illegalTemplateIdMessage(id), 400, { templateId: id })
  }
}

/**
 * Pure syntax validator for `AgentSpawnRequest.agentType` (and DSL/tool `agentType` options).
 *
 * Accepts the union domain:
 * - empty string `''` (omitted semantics),
 * - native Profile ID (`^[a-z0-9][a-z0-9-]{0,63}$`), or
 * - namespaced external runtime `<namespace>:<kind>` (non-empty on both sides of `:`, no whitespace).
 *
 * Returns a corrective diagnostic message for invalid values (explicitly diagnosing `'tier/<id>'`
 * model tier references and `'@<profileId>'` mention prefixes), or `undefined` when syntactically valid.
 */
export function agentTypeSyntaxError(agentType: string): string | undefined {
  if (agentType === '') return undefined
  if (isValidProfileId(agentType)) return undefined
  const colon = agentType.indexOf(':')
  if (colon > 0 && colon < agentType.length - 1 && !/\s/.test(agentType)) {
    return undefined
  }
  if (parseModelTierRef(agentType) !== undefined) {
    return (
      `invalid agentType '${agentType}': 'tier/<id>' is a model tier, not a Profile ID or external runtime; ` +
      `pass '${agentType}' via the 'model' parameter instead, and omit 'agentType' or pass a Profile ID from <available_profiles>`
    )
  }
  if (agentType.startsWith('@') && isValidProfileId(agentType.slice(1))) {
    const bareId = agentType.slice(1)
    return (
      `invalid agentType '${agentType}': do not include the '@' mention prefix; ` +
      `pass the bare Profile ID '${bareId}' directly`
    )
  }
  return (
    `invalid agentType '${agentType}': expected a lowercase Profile ID (a-z, 0-9, hyphen; e.g. 'assistant') ` +
    `or an external runtime '<namespace>:<kind>' (e.g. 'herdr:agy'); ` +
    `to select a model or model tier, use the 'model' parameter instead`
  )
}

/** Assert `agentType` syntax per {@link agentTypeSyntaxError}; allows `undefined` and `''`, throws `400 validation_error`. */
export function assertAgentTypeSyntax(agentType: unknown): void {
  if (agentType === undefined) return
  if (typeof agentType !== 'string') {
    throw new HelmxError(
      'validation_error',
      `agentType must be a string (received ${agentType === null ? 'null' : typeof agentType})`,
      400,
      { agentType },
    )
  }
  const error = agentTypeSyntaxError(agentType)
  if (error !== undefined) {
    throw new HelmxError('validation_error', error, 400, { agentType })
  }
}

/** Canonical diagnostic suffix explaining `'local'` node resolution in container deployments. */
export const LOCAL_NODE_HOST_HINT = '"local" refers to the Hub process host (not the Docker host if Hub runs in a container)'

/** Build a `400 cwd_not_found` error with honest node/host diagnostics (zero silent fallback). */
export function cwdNotFoundError(
  nodeId: string,
  cwd: string,
  options?: { readonly reason?: string; readonly detailField?: 'cwd' | 'sourceCwd'; readonly redact?: (text: string) => string },
): HelmxError {
  const safeCwd = options?.redact ? options.redact(cwd) : cwd
  const detailField = options?.detailField ?? 'cwd'
  const reasonSuffix = options?.reason ? ` (${options.reason})` : ''
  const hostHint = nodeId === 'local' ? ` — ${LOCAL_NODE_HOST_HINT}` : ''
  return new HelmxError(
    'cwd_not_found',
    `Working directory '${safeCwd}' does not exist or is not a directory on node '${nodeId}'${reasonSuffix}${hostHint}`,
    400,
    { nodeId, [detailField]: safeCwd },
  )
}

/** Structural subset of pi-durable's `ExecutionEnv` needed to verify target working directories cleanly without heavy deps. */
export interface DirectoryProbeEnv<TContext> {
  fileInfo(
    path: string,
    context: TContext,
  ): Promise<
    | { readonly ok: true; readonly value: { readonly kind: string } }
    | { readonly ok: false; readonly error: { readonly code?: string; readonly message?: string } }
  >
  canonicalPath?(
    path: string,
    context: TContext,
  ): Promise<
    | { readonly ok: true; readonly value: string }
    | { readonly ok: false; readonly error: { readonly code?: string; readonly message?: string } }
  >
}

function throwMappedProbeFailure(
  nodeId: string,
  rawCwd: string,
  error: { readonly code?: string; readonly message?: string },
  options?: { readonly detailField?: 'cwd' | 'sourceCwd'; readonly redact?: (text: string) => string },
): never {
  const redact = options?.redact ?? ((text: string) => text)
  const safeCwd = redact(rawCwd)
  const safeMsg = redact(error.message ?? '')
  const detailField = options?.detailField ?? 'cwd'
  if (error.code === 'not_found' || error.code === 'not_directory') {
    throw cwdNotFoundError(nodeId, safeCwd, {
      ...(safeMsg ? { reason: safeMsg } : {}),
      detailField,
    })
  }
  if (error.code === 'permission_denied') {
    throw new HelmxError(
      'permission_denied',
      `Permission denied checking working directory '${safeCwd}' on node '${nodeId}'${safeMsg ? `: ${safeMsg}` : ''}`,
      403,
      { nodeId, [detailField]: safeCwd },
    )
  }
  if (error.code === 'aborted') {
    throw new HelmxError('aborted', safeMsg || 'Working directory check aborted', 499, { nodeId })
  }
  throw new HelmxError(
    'cwd_check_failed',
    `Failed to verify working directory '${safeCwd}' on node '${nodeId}'${safeMsg ? `: ${safeMsg}` : ''}`,
    502,
    { nodeId, [detailField]: safeCwd, ...(error.code ? { code: error.code } : {}) },
  )
}

/**
 * Verify that `cwd` exists and resolves to a directory on `env` (`ExecutionEnv` compatible).
 * Resolves leaf symlinks via `canonicalPath` + `fileInfo` (at zero extra cost for normal directories),
 * maps missing/non-directory results to `400 cwd_not_found`, and propagates permission/offline/transport
 * failures explicitly without falling back.
 */
export async function assertDirectoryOnEnv<TContext>(
  env: DirectoryProbeEnv<TContext>,
  nodeId: string,
  cwd: string,
  context: TContext,
  options?: { readonly detailField?: 'cwd' | 'sourceCwd'; readonly redact?: (text: string) => string },
): Promise<void> {
  const redact = options?.redact ?? ((text: string) => text)
  const detailField = options?.detailField ?? 'cwd'
  const info = await env.fileInfo(cwd, context)
  if (!info.ok) {
    throwMappedProbeFailure(nodeId, cwd, info.error, options)
  }
  if (info.value.kind === 'directory') return
  if (info.value.kind === 'symlink' && typeof env.canonicalPath === 'function') {
    const canon = await env.canonicalPath(cwd, context)
    if (!canon.ok) {
      throwMappedProbeFailure(nodeId, cwd, canon.error, options)
    }
    const targetInfo = await env.fileInfo(canon.value, context)
    if (!targetInfo.ok) {
      throwMappedProbeFailure(nodeId, cwd, targetInfo.error, options)
    }
    if (targetInfo.value.kind === 'directory') return
    throw cwdNotFoundError(nodeId, redact(cwd), {
      reason: `symlink target is ${targetInfo.value.kind}, not a directory`,
      detailField,
    })
  }
  throw cwdNotFoundError(nodeId, redact(cwd), {
    reason: `path is ${info.value.kind}, not a directory`,
    detailField,
  })
}
