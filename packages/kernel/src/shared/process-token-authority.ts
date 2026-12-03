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
import { HelmxError, isValidNodeId, type ProcessTokenScope } from '@helmx/protocol'
import type { ProcessTokenHandle, ProcessTokenIssuer } from '../platform-ports.js'
import { hmacSha256Hex, safeEqualHex, sha256Hex } from './hex-crypto.js'

const TOKEN_BYTES = 32
const SIGNING_KEY_BYTES = 32
const SCOPED_PROCESS_TOKEN_PREFIX = 'hxp'
const TOKEN_HEX_RE = /^[0-9a-f]{64}$/
const NON_NEGATIVE_INT_RE = /^(?:0|[1-9]\d*)$/

interface ProcessTokenRegistryEntry {
  readonly tokenIdDigest: string
  readonly signingKey: Buffer
}

const processTokenRegistry = new Map<string, Set<ProcessTokenRegistryEntry>>()

function processTokenEntries(dataDir: string): Set<ProcessTokenRegistryEntry> {
  let entries = processTokenRegistry.get(dataDir)
  if (entries === undefined) {
    entries = new Set()
    processTokenRegistry.set(dataDir, entries)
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

  /** Classify a bearer token against the managed registry using constant-time digest and MAC comparisons. */
  verify(token: string): ProcessTokenVerification {
    if (typeof token !== 'string' || token === '') return { kind: 'not_process' }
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
