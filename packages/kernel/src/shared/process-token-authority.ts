/**
 * ProcessTokenAuthority: the kernel's in-memory authority for managed process tokens (issued for its own
 * child processes / CLI shims). Tokens live only as an in-memory digest + HMAC signing key and are
 * invalidated immediately on `dispose`; nothing is ever persisted and no prior account setup is required.
 *
 * Registry scope is process-wide per `dataDir` (not per instance): tokens issued by any instance for the
 * same data directory are recognized by every verifier in the process (HTTP auth gate, Hub-shared account
 * service), matching the cross-instance semantics of persisted tokens. Scoped tokens
 * (`hxp~<nodeId>~<convId>~<tokenId>~<mac>`) bind a token to a node and optional conversation; the HMAC key
 * never leaves this process.
 */
import { randomBytes } from 'node:crypto'
import {
  HelmxError,
  isValidNodeId,
  type ProcessTokenScope,
  type ScopedProcessTokenHandle,
} from '@helmx/protocol'
import type { ProcessTokenHandle, ProcessTokenIssuer } from '../platform-ports.js'
import { hmacSha256Hex, safeEqualHex, sha256Hex } from './hex-crypto.js'

const TOKEN_BYTES = 32
const SIGNING_KEY_BYTES = 32
const SCOPED_PROCESS_TOKEN_PREFIX = 'hxp'
const RESTRICTED_PROCESS_TOKEN_PREFIX = 'hxr'
const TOKEN_HEX_RE = /^[0-9a-f]{64}$/
const NON_NEGATIVE_INT_RE = /^(?:0|[1-9]\d*)$/
export const SCOPED_PRINCIPAL_RE = /^[A-Za-z0-9@._:/-]{1,128}$/
export const MAX_SCOPED_ALLOW_ACTIONS = 128

/**
 * Actions permanently excluded from scoped (`hxr~`) process tokens and MCP tool exposure
 * (credentials, auth, and AskDoc decision actions that must never be self-approved by external agents).
 */
export function isPermanentlyForbiddenScopedAction(pluginId: string, actionId: string): boolean {
  if (
    pluginId === 'core:credentials' ||
    pluginId === 'credentials' ||
    pluginId === 'builtin:credentials' ||
    pluginId === 'core:auth'
  ) {
    return true
  }
  if (pluginId === 'core:asks' && (actionId === 'answer' || actionId === 'cancel')) {
    return true
  }
  return false
}

function parseExactQualifiedActionId(raw: unknown): { pluginId: string; actionId: string } {
  if (typeof raw !== 'string' || raw.length === 0 || /\s/.test(raw) || raw.includes('*') || raw.includes('~')) {
    throw new HelmxError(
      'validation_error',
      `allowActions entry must be an exact <pluginId>.<actionId> without wildcards, got ${String(raw)}`,
      400,
    )
  }
  const dot = raw.indexOf('.')
  if (dot <= 0 || dot >= raw.length - 1) {
    throw new HelmxError(
      'validation_error',
      `allowActions entry must be an exact <pluginId>.<actionId>, got ${raw}`,
      400,
    )
  }
  return { pluginId: raw.slice(0, dot), actionId: raw.slice(dot + 1) }
}

interface ProcessTokenRegistryEntry {
  readonly tokenIdDigest: string
  readonly signingKey: Buffer
}

interface RestrictedTokenRegistryEntry {
  readonly tokenIdDigest: string
  readonly signingKey: Buffer
  readonly scope: ProcessTokenScope & {
    readonly principal: string
    readonly allowActions: readonly string[]
  }
}

const processTokenRegistry = new Map<string, Set<ProcessTokenRegistryEntry>>()
const restrictedTokenRegistry = new Map<string, Map<string, RestrictedTokenRegistryEntry>>()

function processTokenEntries(dataDir: string): Set<ProcessTokenRegistryEntry> {
  let entries = processTokenRegistry.get(dataDir)
  if (entries === undefined) {
    entries = new Set()
    processTokenRegistry.set(dataDir, entries)
  }
  return entries
}

function restrictedTokenEntries(dataDir: string): Map<string, RestrictedTokenRegistryEntry> {
  let entries = restrictedTokenRegistry.get(dataDir)
  if (entries === undefined) {
    entries = new Map()
    restrictedTokenRegistry.set(dataDir, entries)
  }
  return entries
}

export type ProcessTokenVerification =
  | { readonly kind: 'process'; readonly scope?: ProcessTokenScope }
  /** Not a managed token format; the caller continues with its own token classes. */
  | { readonly kind: 'not_process' }
  /** Managed token format but unknown, disposed, or tampered; the caller must reject without fallback. */
  | { readonly kind: 'invalid' }

export class ProcessTokenAuthority implements ProcessTokenIssuer {
  constructor(private readonly dataDir: string) {}

  /**
   * Issue an in-process managed token; `tokenForScope` derives a scoped token bound to a node and optional
   * conversation. Empty or anonymous tokens are never accepted by `verify`.
   */
  createProcessToken(): ProcessTokenHandle {
    const token = randomBytes(TOKEN_BYTES).toString('hex')
    const signingKey = randomBytes(SIGNING_KEY_BYTES)
    const entry: ProcessTokenRegistryEntry = {
      tokenIdDigest: sha256Hex(token),
      signingKey,
    }
    processTokenEntries(this.dataDir).add(entry)
    let disposed = false
    return {
      token,
      tokenForScope: (scope: ProcessTokenScope): string => {
        if (disposed) {
          throw new HelmxError('unauthorized', 'process token has been disposed', 401)
        }
        if (typeof scope?.nodeId !== 'string' || !isValidNodeId(scope.nodeId)) {
          throw new HelmxError(
            'validation_error',
            `process token scope nodeId must be a valid node ID, got ${String(scope?.nodeId)}`,
            400,
          )
        }
        if (
          scope.conversationId !== undefined &&
          (typeof scope.conversationId !== 'number' ||
            !Number.isSafeInteger(scope.conversationId) ||
            scope.conversationId <= 0)
        ) {
          throw new HelmxError(
            'validation_error',
            `process token scope conversationId must be a positive safe integer, got ${String(scope.conversationId)}`,
            400,
          )
        }
        const convId = scope.conversationId ?? 0
        const mac = hmacSha256Hex(signingKey, `${scope.nodeId}~${convId}~${token}`)
        return `${SCOPED_PROCESS_TOKEN_PREFIX}~${scope.nodeId}~${convId}~${token}~${mac}`
      },
      dispose: () => {
        if (disposed) return
        disposed = true
        const entries = processTokenRegistry.get(this.dataDir)
        entries?.delete(entry)
        if (entries?.size === 0) processTokenRegistry.delete(this.dataDir)
      },
    }
  }

  /**
   * Issue an in-memory scoped/restricted (`hxr~<tokenId>~<mac>`) process token bound to `nodeId`,
   * an unforgeable `principal`, and an exact `allowActions` whitelist. Revoked immediately on `dispose()`.
   */
  createScopedProcessToken(scope: ProcessTokenScope): ScopedProcessTokenHandle {
    if (typeof scope?.nodeId !== 'string' || !isValidNodeId(scope.nodeId)) {
      throw new HelmxError(
        'validation_error',
        `scoped process token nodeId must be a valid node ID, got ${String(scope?.nodeId)}`,
        400,
      )
    }
    if (
      scope.conversationId !== undefined &&
      (typeof scope.conversationId !== 'number' ||
        !Number.isSafeInteger(scope.conversationId) ||
        scope.conversationId <= 0)
    ) {
      throw new HelmxError(
        'validation_error',
        `scoped process token conversationId must be a positive safe integer, got ${String(scope.conversationId)}`,
        400,
      )
    }
    if (typeof scope.principal !== 'string' || !SCOPED_PRINCIPAL_RE.test(scope.principal)) {
      throw new HelmxError(
        'validation_error',
        `scoped process token principal must match ${SCOPED_PRINCIPAL_RE.source} (no '~' or whitespace)`,
        400,
      )
    }
    if (!Array.isArray(scope.allowActions) || scope.allowActions.length === 0) {
      throw new HelmxError(
        'validation_error',
        'scoped process token allowActions must be a non-empty array of <pluginId>.<actionId>',
        400,
      )
    }
    if (scope.allowActions.length > MAX_SCOPED_ALLOW_ACTIONS) {
      throw new HelmxError(
        'validation_error',
        `scoped process token allowActions exceeds maximum of ${MAX_SCOPED_ALLOW_ACTIONS} entries`,
        400,
      )
    }
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const raw of scope.allowActions) {
      const { pluginId, actionId } = parseExactQualifiedActionId(raw)
      if (isPermanentlyForbiddenScopedAction(pluginId, actionId)) {
        throw new HelmxError(
          'forbidden',
          `Action ${pluginId}.${actionId} is permanently forbidden in scoped process tokens`,
          403,
          { pluginId, actionId },
        )
      }
      const qualified = `${pluginId}.${actionId}`
      if (!seen.has(qualified)) {
        seen.add(qualified)
        deduped.push(qualified)
      }
    }

    const tokenId = randomBytes(TOKEN_BYTES).toString('hex')
    const signingKey = randomBytes(SIGNING_KEY_BYTES)
    const tokenIdDigest = sha256Hex(tokenId)
    const mac = hmacSha256Hex(signingKey, `${RESTRICTED_PROCESS_TOKEN_PREFIX}~${tokenId}`)
    const token = `${RESTRICTED_PROCESS_TOKEN_PREFIX}~${tokenId}~${mac}`
    const frozenAllowActions = Object.freeze(deduped)
    const entry: RestrictedTokenRegistryEntry = {
      tokenIdDigest,
      signingKey,
      scope: Object.freeze({
        nodeId: scope.nodeId,
        ...(scope.conversationId !== undefined ? { conversationId: scope.conversationId } : {}),
        principal: scope.principal,
        allowActions: frozenAllowActions,
      }),
    }
    restrictedTokenEntries(this.dataDir).set(tokenIdDigest, entry)
    let disposed = false
    return {
      token,
      principal: scope.principal,
      dispose: () => {
        if (disposed) return
        disposed = true
        const entries = restrictedTokenRegistry.get(this.dataDir)
        entries?.delete(tokenIdDigest)
        if (entries?.size === 0) restrictedTokenRegistry.delete(this.dataDir)
      },
    }
  }

  /** Classify a bearer token against the managed registry using constant-time digest and MAC comparisons. */
  verify(token: string): ProcessTokenVerification {
    if (typeof token !== 'string' || token === '') return { kind: 'not_process' }
    if (token.startsWith(`${RESTRICTED_PROCESS_TOKEN_PREFIX}~`)) {
      const parts = token.split('~')
      if (parts.length !== 3) return { kind: 'invalid' }
      const [, tokenId, mac] = parts
      if (
        tokenId === undefined ||
        !TOKEN_HEX_RE.test(tokenId) ||
        mac === undefined ||
        !TOKEN_HEX_RE.test(mac)
      ) {
        return { kind: 'invalid' }
      }
      const tokenIdDigest = sha256Hex(tokenId)
      const entry = restrictedTokenRegistry.get(this.dataDir)?.get(tokenIdDigest)
      if (entry === undefined) return { kind: 'invalid' }
      const expectedMac = hmacSha256Hex(entry.signingKey, `${RESTRICTED_PROCESS_TOKEN_PREFIX}~${tokenId}`)
      if (!safeEqualHex(mac, expectedMac)) return { kind: 'invalid' }
      return {
        kind: 'process',
        scope: {
          nodeId: entry.scope.nodeId,
          ...(entry.scope.conversationId !== undefined
            ? { conversationId: entry.scope.conversationId }
            : {}),
          principal: entry.scope.principal,
          allowActions: [...entry.scope.allowActions],
        },
      }
    }
    if (token.startsWith(`${SCOPED_PROCESS_TOKEN_PREFIX}~`)) {
      const parts = token.split('~')
      if (parts.length !== 5) return { kind: 'invalid' }
      const [, nodeId, rawConvId, tokenId, mac] = parts
      if (
        nodeId === undefined ||
        !isValidNodeId(nodeId) ||
        rawConvId === undefined ||
        !NON_NEGATIVE_INT_RE.test(rawConvId) ||
        tokenId === undefined ||
        !TOKEN_HEX_RE.test(tokenId) ||
        mac === undefined ||
        !TOKEN_HEX_RE.test(mac)
      ) {
        return { kind: 'invalid' }
      }
      const convId = Number(rawConvId)
      if (!Number.isSafeInteger(convId)) return { kind: 'invalid' }
      const tokenIdDigest = sha256Hex(tokenId)
      const payload = `${nodeId}~${convId}~${tokenId}`
      for (const entry of processTokenRegistry.get(this.dataDir) ?? []) {
        if (!safeEqualHex(tokenIdDigest, entry.tokenIdDigest)) continue
        const expectedMac = hmacSha256Hex(entry.signingKey, payload)
        if (safeEqualHex(mac, expectedMac)) {
          return {
            kind: 'process',
            scope: {
              nodeId,
              ...(convId > 0 ? { conversationId: convId } : {}),
            },
          }
        }
        return { kind: 'invalid' }
      }
      return { kind: 'invalid' }
    }
    const digest = sha256Hex(token)
    for (const entry of processTokenRegistry.get(this.dataDir) ?? []) {
      if (safeEqualHex(digest, entry.tokenIdDigest)) return { kind: 'process' }
    }
    return { kind: 'not_process' }
  }
}
