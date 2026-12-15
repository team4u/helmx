/** Auxiliary Hub health probing via `GET /api/auth/status`. */
import { DEFAULTS } from './layout.js'

export interface HubHealthStatus {
  configured: boolean
  authenticated: boolean
}

function connectHost(host: string | undefined): string {
  if (!host || host === '0.0.0.0' || host === '::' || host === '[::]') return '127.0.0.1'
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

export const hubHealthUrl = (port: number, host?: string): string => `http://${connectHost(host)}:${port}/api/auth/status`

export async function probeHubHealth(
  port: number,
  host: string | undefined,
  options?: { fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<HubHealthStatus | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? DEFAULTS.healthRequestTimeoutMs)
  try {
    const res = await (options?.fetchFn ?? fetch)(hubHealthUrl(port, host), { signal: controller.signal })
    if (!res.ok) return null
    const body = (await res.json()) as { configured?: unknown; authenticated?: unknown }
    return typeof body.configured === 'boolean' && typeof body.authenticated === 'boolean'
      ? { configured: body.configured, authenticated: body.authenticated }
      : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
