export const PORT_FORWARD_PLUGIN_ID = 'builtin:port-forward' as const
export const PORT_FORWARD_SKILL_ID = 'port-forward' as const
export const PORT_FORWARD_SCREEN_ID = 'main' as const
export const PORT_FORWARD_RULES_DOC = 'rules' as const
export const PORT_FORWARD_RUNTIME_DOC = 'runtime' as const
export const PORT_FORWARD_ACTIVITY_DOC = 'activity' as const
export const MAX_PORT_FORWARD_RULES = 200

/** Hub/dev ports reserved by Helmx conventions (`AGENTS.md` §1) that must never be bound as `listenPort`. */
export const RESERVED_HUB_PORTS: ReadonlySet<number> = new Set([3000, 3001, 3002, 3101, 3102, 3201, 3202])

export const formatEndpoint = (host: string, port: number): string =>
  host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`

export const isLoopbackHost = (host: string): boolean => ['127.0.0.1', '::1', 'localhost'].includes(host.trim().toLowerCase())
export const isPortNum = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= 65535

/** Keep draft acceptance identical to the action, which adds the field name and structured error details. */
export function parseHost(raw: string, defaultHost: string): { host: string } | { error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { host: defaultHost }
  if (trimmed.length > 255 || /\s|[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { error: 'must be a valid non-empty hostname or IP address without whitespace' }
  }
  if (trimmed === '*' || /[/?#@]/.test(trimmed)) {
    return { error: 'must be an IP address or hostname (use 0.0.0.0 or :: instead of * or URL syntax)' }
  }
  const host = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  if (!host || host.includes('[') || host.includes(']')) return { error: 'has invalid IPv6 bracket syntax' }
  const colons = (host.match(/:/g) ?? []).length
  if (colons === 1) return { error: 'must contain only host/IP without a :port suffix' }
  if (colons >= 2 && !/^[0-9a-fA-F:.%_-]+$/.test(host)) return { error: 'contains invalid IPv6 characters' }
  if (colons === 0 && !/^[A-Za-z0-9._-]+$/.test(host)) return { error: 'contains invalid hostname characters' }
  return { host }
}
