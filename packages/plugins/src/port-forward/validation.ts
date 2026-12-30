/**
 * Pure input normalization, security boundary checks, and address-conflict
 * detection for `builtin:port-forward`.
 */
import { DEFAULT_NODE_ID, HelmxError, isJsonObject, type HelmxHostApi } from '@helmx/protocol'
import { isLoopbackHost, isPortNum, parseHost, RESERVED_HUB_PORTS } from './endpoints.js'
import type { PortForwardRule, StoredRule } from './contracts.js'

const RULE_NAME_MAX_LENGTH = 120
const NODE_ID_MAX_LENGTH = 128
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const WHITESPACE_RE = /\s/

const trimmedStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
function badInput(message: string, details: Record<string, unknown>): never {
  throw new HelmxError('validation_error', message, 400, details)
}

export { formatEndpoint, isLoopbackHost } from './endpoints.js'

const canonicalHostKey = (host: string): string => {
  const lower = host.trim().toLowerCase()
  return lower === 'localhost' ? '127.0.0.1' : lower
}

export const isWildcardHost = (host: string): boolean => ['0.0.0.0', '::', '0:0:0:0:0:0:0:0'].includes(host.trim().toLowerCase())

export function normalizeHost(raw: unknown, field: 'listenHost' | 'targetHost', defaultHost = '127.0.0.1'): string {
  if (raw === undefined) return defaultHost
  if (typeof raw !== 'string') badInput(`${field} must be a string`, { field })
  const result = parseHost(raw, defaultHost)
  return 'host' in result ? result.host : badInput(`${field} ${result.error}`, { field })
}

export function hubListenPort(host: HelmxHostApi): number | undefined {
  return host.nodeIpc.listNodes?.().find(node => node.id === DEFAULT_NODE_ID)?.hubAccess?.listenPort
}

export function normalizePort(raw: unknown, field: 'listenPort' | 'targetPort', hubPort?: number): number {
  if (!isPortNum(raw)) badInput(`${field} must be an integer between 1 and 65535 (port 0 is disallowed)`, { field, value: raw })
  const port = raw
  if (field === 'listenPort' && (RESERVED_HUB_PORTS.has(port) || port === hubPort)) {
    badInput(`listenPort ${port} is reserved by Helmx Hub/Web and cannot be bound by port-forward`, { field, port, reason: 'reserved_port' })
  }
  return port
}

export function normalizeRuleName(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback
  if (typeof raw !== 'string') badInput('name must be a string', { field: 'name' })
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  if (CONTROL_CHAR_RE.test(trimmed)) badInput('name must not contain control characters', { field: 'name' })
  if (trimmed.length > RULE_NAME_MAX_LENGTH) badInput(`name must be at most ${RULE_NAME_MAX_LENGTH} characters`, { field: 'name', maxLength: RULE_NAME_MAX_LENGTH })
  return trimmed
}

export function normalizeNodeId(raw: unknown): string {
  if (typeof raw !== 'string') badInput('nodeId must be a non-empty string', { field: 'nodeId' })
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > NODE_ID_MAX_LENGTH || WHITESPACE_RE.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) {
    badInput(`nodeId must be a valid identifier (1-${NODE_ID_MAX_LENGTH} non-whitespace characters)`, { field: 'nodeId' })
  }
  return trimmed
}

export const defaultRuleName = (nodeId: string, listenPort: number, targetHost: string, targetPort: number): string =>
  `${nodeId} :${listenPort} -> ${targetHost}:${targetPort}`

export function assertListenHostAllowed(listenHost: string, allowPublicBind: boolean): void {
  if (!allowPublicBind && !isLoopbackHost(listenHost)) {
    throw new HelmxError(
      'public_bind_disabled',
      `Listening on non-loopback address '${listenHost}' is disabled by security policy; enable allowPublicBind in plugin settings first`,
      403, { listenHost },
    )
  }
}

export const sameForwardingEndpoints = (a: PortForwardRule, b: PortForwardRule): boolean =>
  a.nodeId === b.nodeId && a.listenHost === b.listenHost && a.listenPort === b.listenPort &&
  a.targetHost === b.targetHost && a.targetPort === b.targetPort

export const listenEndpointsConflict = (a: { listenHost: string; listenPort: number }, b: { listenHost: string; listenPort: number }): boolean =>
  a.listenPort === b.listenPort && (isWildcardHost(a.listenHost) || isWildcardHost(b.listenHost) || canonicalHostKey(a.listenHost) === canonicalHostKey(b.listenHost))

export function assertNoListenConflict(
  candidate: { listenHost: string; listenPort: number },
  existingRules: ReadonlyArray<PortForwardRule>,
  ignoreRuleId?: string,
  visible?: (rule: PortForwardRule) => boolean,
): void {
  for (const rule of existingRules) {
    if (ignoreRuleId !== undefined && rule.id === ignoreRuleId) continue
    if (listenEndpointsConflict(candidate, rule)) {
      if (visible && !visible(rule)) throw new HelmxError('port_forward_conflict', 'Listen endpoint is unavailable', 409)
      throw new HelmxError(
        'port_forward_conflict',
        `Listen endpoint ${candidate.listenHost}:${candidate.listenPort} conflicts with existing rule '${rule.name}' (${rule.listenHost}:${rule.listenPort})`,
        409,
        { listenHost: candidate.listenHost, listenPort: candidate.listenPort, conflictRuleId: rule.id, conflictRuleName: rule.name },
      )
    }
  }
}

export function sanitizeRulesDoc(raw: unknown): { items: StoredRule[] } {
  if (!isJsonObject(raw) || !Array.isArray(raw['items'])) return { items: [] }
  const items: StoredRule[] = []
  const seen = new Set<string>()
  for (const e of raw['items']) {
    if (!isJsonObject(e)) continue
    const id = trimmedStr(e['id']), nodeId = trimmedStr(e['nodeId']), listenHost = trimmedStr(e['listenHost']), targetHost = trimmedStr(e['targetHost'])
    const listenPort = e['listenPort'], targetPort = e['targetPort']
    if (!id || seen.has(id) || !nodeId || !listenHost || !targetHost || !isPortNum(listenPort) || !isPortNum(targetPort)) continue
    seen.add(id)
    const createdAt = typeof e['createdAt'] === 'number' && Number.isFinite(e['createdAt']) ? e['createdAt'] : 0
    const updatedAt = typeof e['updatedAt'] === 'number' && Number.isFinite(e['updatedAt']) ? e['updatedAt'] : createdAt
    items.push({
      // The host validates the opaque ceiling before use, including absent or malformed values.
      delegation: e['delegation'] as StoredRule['delegation'],
      id, name: trimmedStr(e['name']) ?? defaultRuleName(nodeId, listenPort, targetHost, targetPort),
      nodeId, listenHost, listenPort, targetHost, targetPort, enabled: e['enabled'] === true, createdAt, updatedAt,
    })
  }
  return { items }
}
