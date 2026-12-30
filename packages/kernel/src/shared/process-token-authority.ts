import { randomBytes } from 'node:crypto'
import { HelmxError, isValidNodeId, type ProcessTokenScope, type ScopedProcessTokenHandle } from '@helmx/protocol'
import type { ProcessTokenHandle, ProcessTokenIssuer } from '../platform-ports.js'
import { hmacSha256Hex, safeEqualHex, sha256Hex } from './hex-crypto.js'

const TOKEN_BYTES = 32
const SIGNING_KEY_BYTES = 32
const SCOPED_PREFIX = 'hxp'
const RESTRICTED_PREFIX = 'hxr'
const TOKEN_HEX_RE = /^[0-9a-f]{64}$/
const NON_NEGATIVE_INT_RE = /^(?:0|[1-9]\d*)$/
export const SCOPED_PRINCIPAL_RE = /^[A-Za-z0-9@._:/-]{1,128}$/
export const MAX_SCOPED_ALLOW_ACTIONS = 512

const FORBIDDEN_SCOPED_PLUGINS: ReadonlySet<string> = new Set(['core:credentials', 'credentials', 'builtin:credentials'])

export function isPermanentlyForbiddenScopedAction(pluginId: string, actionId: string): boolean {
  return FORBIDDEN_SCOPED_PLUGINS.has(pluginId) || (pluginId === 'core:auth' && actionId !== 'status') || (pluginId === 'core:asks' && (actionId === 'answer' || actionId === 'cancel'))
}

function assertBaseScope(scope: ProcessTokenScope, prefix: string): void {
  if (typeof scope?.nodeId !== 'string' || !isValidNodeId(scope.nodeId)) {
    throw new HelmxError('validation_error', `${prefix} nodeId must be a valid node ID, got ${String(scope?.nodeId)}`, 400)
  }
  if (scope.conversationId !== undefined && (typeof scope.conversationId !== 'number' || !Number.isSafeInteger(scope.conversationId) || scope.conversationId <= 0)) {
    throw new HelmxError('validation_error', `${prefix} conversationId must be a positive safe integer, got ${String(scope.conversationId)}`, 400)
  }
}

interface ProcessTokenEntry { readonly tokenIdDigest: string; readonly signingKey: Buffer }
interface RestrictedTokenEntry extends ProcessTokenEntry {
  readonly scope: ProcessTokenScope & { readonly principal: string; readonly allowActions: readonly string[] }
}

const processTokenRegistry = new Map<string, Set<ProcessTokenEntry>>()
const restrictedTokenRegistry = new Map<string, Map<string, RestrictedTokenEntry>>()

export type ProcessTokenVerification =
  | { readonly kind: 'process'; readonly scope?: ProcessTokenScope }
  | { readonly kind: 'not_process' }
  | { readonly kind: 'invalid' }

export class ProcessTokenAuthority implements ProcessTokenIssuer {
  // Verification is shared by directory, but each issuer owns its registrations.
  private readonly revocations = new Set<() => void>()
  private disposed = false

  constructor(private readonly dataDir: string) {}

  private assertOpen(): void {
    if (this.disposed) throw new HelmxError('runtime_closed', 'process token authority has been disposed', 503)
  }

  private track(revoke: () => void): () => void {
    const dispose = () => { if (this.revocations.delete(dispose)) revoke() }
    this.revocations.add(dispose)
    return dispose
  }

  dispose(): void {
    this.disposed = true
    for (const revoke of this.revocations) revoke()
  }

  createProcessToken(): ProcessTokenHandle {
    this.assertOpen()
    const token = randomBytes(TOKEN_BYTES).toString('hex')
    const signingKey = randomBytes(SIGNING_KEY_BYTES)
    const entry: ProcessTokenEntry = { tokenIdDigest: sha256Hex(token), signingKey }
    let entries = processTokenRegistry.get(this.dataDir)
    if (!entries) { entries = new Set(); processTokenRegistry.set(this.dataDir, entries) }
    entries.add(entry)
    const dispose = this.track(() => {
      entries.delete(entry)
      if (!entries.size) processTokenRegistry.delete(this.dataDir)
    })
    return {
      token, dispose,
      tokenForScope: (scope: ProcessTokenScope): string => {
        if (!this.revocations.has(dispose)) throw new HelmxError('unauthorized', 'process token has been disposed', 401)
        assertBaseScope(scope, 'process token scope')
        const convId = scope.conversationId ?? 0
        return `${SCOPED_PREFIX}~${scope.nodeId}~${convId}~${token}~${hmacSha256Hex(signingKey, `${scope.nodeId}~${convId}~${token}`)}`
      },
    }
  }

  createScopedProcessToken(scope: ProcessTokenScope): ScopedProcessTokenHandle {
    this.assertOpen()
    assertBaseScope(scope, 'scoped process token')
    if (typeof scope.principal !== 'string' || !SCOPED_PRINCIPAL_RE.test(scope.principal)) {
      throw new HelmxError('validation_error', `scoped process token principal must match ${SCOPED_PRINCIPAL_RE.source} (no '~' or whitespace)`, 400)
    }
    if (!Array.isArray(scope.allowActions) || scope.allowActions.length === 0) {
      throw new HelmxError('validation_error', 'scoped process token allowActions must be a non-empty array of <pluginId>.<actionId>', 400)
    }
    if (scope.allowActions.length > MAX_SCOPED_ALLOW_ACTIONS) {
      throw new HelmxError('validation_error', `scoped process token allowActions exceeds maximum of ${MAX_SCOPED_ALLOW_ACTIONS} entries`, 400)
    }
    const deduped: string[] = [], seen = new Set<string>()
    for (const raw of scope.allowActions) {
      if (typeof raw !== 'string' || !raw || /\s/.test(raw) || raw.includes('*') || raw.includes('~')) {
        throw new HelmxError('validation_error', `allowActions entry must be an exact <pluginId>.<actionId> without wildcards, got ${String(raw)}`, 400)
      }
      const dot = raw.indexOf('.')
      if (dot <= 0 || dot >= raw.length - 1) throw new HelmxError('validation_error', `allowActions entry must be an exact <pluginId>.<actionId>, got ${raw}`, 400)
      const pluginId = raw.slice(0, dot), actionId = raw.slice(dot + 1)
      if (isPermanentlyForbiddenScopedAction(pluginId, actionId)) {
        throw new HelmxError('forbidden', `Action ${pluginId}.${actionId} is permanently forbidden in scoped process tokens`, 403, { pluginId, actionId })
      }
      if (!seen.has(raw)) { seen.add(raw); deduped.push(raw) }
    }

    const tokenId = randomBytes(TOKEN_BYTES).toString('hex')
    const signingKey = randomBytes(SIGNING_KEY_BYTES)
    const tokenIdDigest = sha256Hex(tokenId)
    const token = `${RESTRICTED_PREFIX}~${tokenId}~${hmacSha256Hex(signingKey, `${RESTRICTED_PREFIX}~${tokenId}`)}`
    const entry: RestrictedTokenEntry = {
      tokenIdDigest, signingKey,
      scope: Object.freeze({
        nodeId: scope.nodeId,
        ...(scope.conversationId !== undefined ? { conversationId: scope.conversationId } : {}),
        principal: scope.principal,
        allowActions: Object.freeze(deduped),
      }),
    }
    let map = restrictedTokenRegistry.get(this.dataDir)
    if (!map) { map = new Map(); restrictedTokenRegistry.set(this.dataDir, map) }
    map.set(tokenIdDigest, entry)
    return {
      token, principal: scope.principal,
      dispose: this.track(() => {
        map.delete(tokenIdDigest)
        if (!map.size) restrictedTokenRegistry.delete(this.dataDir)
      }),
    }
  }

  verify(token: string): ProcessTokenVerification {
    if (typeof token !== 'string' || !token) return { kind: 'not_process' }
    const restricted = token.startsWith(`${RESTRICTED_PREFIX}~`)
    const scoped = token.startsWith(`${SCOPED_PREFIX}~`)
    if (this.disposed) return { kind: restricted || scoped ? 'invalid' : 'not_process' }
    if (restricted) {
      const parts = token.split('~')
      if (parts.length !== 3 || !TOKEN_HEX_RE.test(parts[1]!) || !TOKEN_HEX_RE.test(parts[2]!)) return { kind: 'invalid' }
      const [, tokenId, mac] = parts
      const entry = restrictedTokenRegistry.get(this.dataDir)?.get(sha256Hex(tokenId!))
      if (!entry || !safeEqualHex(mac!, hmacSha256Hex(entry.signingKey, `${RESTRICTED_PREFIX}~${tokenId}`))) return { kind: 'invalid' }
      return {
        kind: 'process',
        scope: {
          nodeId: entry.scope.nodeId,
          ...(entry.scope.conversationId !== undefined ? { conversationId: entry.scope.conversationId } : {}),
          principal: entry.scope.principal,
          allowActions: [...entry.scope.allowActions],
        },
      }
    }
    if (scoped) {
      const parts = token.split('~')
      if (parts.length !== 5) return { kind: 'invalid' }
      const [, nodeId, rawConvId, tokenId, mac] = parts
      if (!isValidNodeId(nodeId!) || !NON_NEGATIVE_INT_RE.test(rawConvId!) || !TOKEN_HEX_RE.test(tokenId!) || !TOKEN_HEX_RE.test(mac!)) return { kind: 'invalid' }
      const convId = Number(rawConvId)
      if (!Number.isSafeInteger(convId)) return { kind: 'invalid' }
      const digest = sha256Hex(tokenId!), payload = `${nodeId}~${convId}~${tokenId}`
      for (const entry of processTokenRegistry.get(this.dataDir) ?? []) {
        if (!safeEqualHex(digest, entry.tokenIdDigest)) continue
        return safeEqualHex(mac!, hmacSha256Hex(entry.signingKey, payload))
          ? { kind: 'process', scope: { nodeId: nodeId!, ...(convId > 0 ? { conversationId: convId } : {}) } }
          : { kind: 'invalid' }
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
