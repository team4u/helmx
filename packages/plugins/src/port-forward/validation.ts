/**
 * Pure input normalization, security boundary checks, and address-conflict
 * detection for `builtin:port-forward`.
 */
import { HelmxError, isJsonObject } from '@helmx/protocol'
import { RESERVED_HUB_PORTS, type PortForwardRule, type PortForwardRulesDoc } from './contracts.js'

const RULE_NAME_MAX_LENGTH = 120
const NODE_ID_MAX_LENGTH = 128
const HOST_MAX_LENGTH = 255
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const WHITESPACE_RE = /\s/

const isPortNum = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= 65535
const trimmedStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
const badInput = (message: string, details: Record<string, unknown>): never => {
  throw new HelmxError('validation_error', message, 400, details)
}

export const formatEndpoint = (host: string, port: number): string =>
  host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`

function unwrapBrackets(host: string): string | null {
  if (!host.startsWith('[')) return host.includes('[') || host.includes(']') ? null : host
  if (!host.endsWith(']') || host.length <= 2) return null
  const inner = host.slice(1, -1)
  return inner.includes('[') || inner.includes(']') ? null : inner
}

const canonicalHostKey = (host: string): string => {
  const lower = host.trim().toLowerCase()
  return lower === 'localhost' ? '127.0.0.1' : lower
}

export const isLoopbackHost = (host: string): boolean => ['127.0.0.1', '::1', 'localhost'].includes(host.trim().toLowerCase())
export const isWildcardHost = (host: string): boolean => ['0.0.0.0', '::', '0:0:0:0:0:0:0:0'].includes(host.trim().toLowerCase())

export function normalizeHost(raw: unknown, field: 'listenHost' | 'targetHost', defaultHost = '127.0.0.1'): string {
  if (raw === undefined) return defaultHost
  if (typeof raw !== 'string') badInput(`${field} must be a string`, { field })
  const trimmed = (raw as string).trim()
  if (!trimmed) return defaultHost
  if (trimmed.length > HOST_MAX_LENGTH || WHITESPACE_RE.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) {
    badInput(`${field} must be a valid non-empty hostname or IP address without whitespace`, { field })
  }
  if (trimmed === '*' || /[/?#@]/.test(trimmed)) {
    badInput(`${field} must be an IP address or hostname (use 0.0.0.0 or :: instead of * or URL syntax)`, { field })
  }
  const unwrapped = unwrapBrackets(trimmed)
  if (!unwrapped) badInput(`${field} has invalid IPv6 bracket syntax`, { field })
  const colons = (unwrapped!.match(/:/g) ?? []).length
  if (colons === 1) badInput(`${field} must contain only host/IP without a :port suffix`, { field })
  if (colons >= 2 && !/^[0-9a-fA-F:.%_-]+$/.test(unwrapped!)) badInput(`${field} contains invalid IPv6 characters`, { field })
  if (colons === 0 && !/^[A-Za-z0-9._-]+$/.test(unwrapped!)) badInput(`${field} contains invalid hostname characters`, { field })
  return unwrapped!
}

export function normalizePort(raw: unknown, field: 'listenPort' | 'targetPort', env: NodeJS.ProcessEnv = process.env): number {
  if (!isPortNum(raw)) badInput(`${field} must be an integer between 1 and 65535 (port 0 is disallowed)`, { field, value: raw })
  const port = raw as number
  if (field === 'listenPort') {
    const hubPort = Number(env['HELMX_PORT'])
    if (RESERVED_HUB_PORTS.has(port) || (Number.isSafeInteger(hubPort) && hubPort > 0 && port === hubPort)) {
      badInput(`listenPort ${port} is reserved by Helmx Hub/Web and cannot be bound by port-forward`, { field, port, reason: 'reserved_port' })
    }
  }
  return port
}

export function normalizeRuleName(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback
  if (typeof raw !== 'string') badInput('name must be a string', { field: 'name' })
  const trimmed = (raw as string).trim()
  if (!trimmed) return fallback
  if (CONTROL_CHAR_RE.test(trimmed)) badInput('name must not contain control characters', { field: 'name' })
  if (trimmed.length > RULE_NAME_MAX_LENGTH) badInput(`name must be at most ${RULE_NAME_MAX_LENGTH} characters`, { field: 'name', maxLength: RULE_NAME_MAX_LENGTH })
  return trimmed
}

export function normalizeNodeId(raw: unknown): string {
  if (typeof raw !== 'string') badInput('nodeId must be a non-empty string', { field: 'nodeId' })
  const trimmed = (raw as string).trim()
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
): void {
  for (const rule of existingRules) {
    if (ignoreRuleId !== undefined && rule.id === ignoreRuleId) continue
    if (listenEndpointsConflict(candidate, rule)) {
      throw new HelmxError(
        'port_forward_conflict',
        `Listen endpoint ${candidate.listenHost}:${candidate.listenPort} conflicts with existing rule '${rule.name}' (${rule.listenHost}:${rule.listenPort})`,
        409,
        { listenHost: candidate.listenHost, listenPort: candidate.listenPort, conflictRuleId: rule.id, conflictRuleName: rule.name },
      )
    }
  }
}

export function sanitizeRulesDoc(raw: unknown): PortForwardRulesDoc {
  if (!isJsonObject(raw) || !Array.isArray(raw['items'])) return { items: [] }
  const items: PortForwardRule[] = []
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
      id, name: trimmedStr(e['name']) ?? defaultRuleName(nodeId, listenPort, targetHost, targetPort),
      nodeId, listenHost, listenPort, targetHost, targetPort, enabled: e['enabled'] === true, createdAt, updatedAt,
    })
  }
  return { items }
}
