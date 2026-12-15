/** Browser-safe Hub endpoint and managed-node enrollment command builders. */
import type { HubAccessInfo } from './env-rpc.js'

export interface NodeConnectGuide {
  hubUrl: string
  loopbackWarning: boolean
  installCommand: string
  oneLineCommand: string
  connectCommand: string
  startDaemonCommand: string
  serviceInstallCommand: string
  doctorCommand: string
}

const PLACEHOLDER_ARG_RE = /^<[A-Z0-9_]+>$/
const UNQUOTED_SHELL_ARG_RE = /^[A-Za-z0-9._:/@-]+$/

const stripTrailingSlashes = (raw: string): string => raw.trim().replace(/\/+$/, '')
const formatShellArg = (raw: string): string =>
  PLACEHOLDER_ARG_RE.test(raw) || UNQUOTED_SHELL_ARG_RE.test(raw) ? raw : `'${raw.replace(/'/g, "'\\''")}'`

export function isLoopbackHubUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return host === 'localhost' || host === '::1' || host.startsWith('127.') || host.startsWith('::ffff:127.')
  } catch {
    return false
  }
}

export function formatHubListenSummary(hubAccess: HubAccessInfo): string {
  const host = hubAccess.listenHost.includes(':') && !hubAccess.listenHost.startsWith('[') ? `[${hubAccess.listenHost}]` : hubAccess.listenHost
  return `${host}:${hubAccess.listenPort}`
}

export function resolveDefaultHubUrl(hubAccess: HubAccessInfo | undefined, fallbackUrl?: string): string {
  const endpoints = (hubAccess?.endpoints ?? []).map((ep) => stripTrailingSlashes(ep.url)).filter(Boolean)
  const nonLoopback = endpoints.find((url) => !isLoopbackHubUrl(url))
  if (nonLoopback !== undefined) return nonLoopback
  if (endpoints.length > 0) return endpoints[0]!
  const cleanFallback = fallbackUrl !== undefined ? stripTrailingSlashes(fallbackUrl) : ''
  return cleanFallback || '<HUB_URL>'
}

export function buildNodeConnectGuide(hubUrl: string, issued: { nodeId?: string; token: string }): NodeConnectGuide {
  const normalizedHub = stripTrailingSlashes(hubUrl) || '<HUB_URL>'
  const hubArg = formatShellArg(normalizedHub)
  const tokenArg = formatShellArg(issued.token)
  return {
    hubUrl: normalizedHub,
    loopbackWarning: normalizedHub !== '<HUB_URL>' && isLoopbackHubUrl(normalizedHub),
    installCommand: 'npm install -g @helmx/node',
    oneLineCommand: `helmx-node start -d --hub ${hubArg} --token ${tokenArg}`,
    connectCommand: `helmx-node connect ${hubArg} --token ${tokenArg}`,
    startDaemonCommand: 'helmx-node start -d',
    serviceInstallCommand: `helmx-node service install --hub ${hubArg} --token ${tokenArg}`,
    doctorCommand: 'helmx-node doctor',
  }
}
