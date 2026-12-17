import {
  formatHubListenSummary, isLoopbackHubUrl,
  type HubAccessInfo, type HubEndpointKind, type NodeInfo,
} from '@helmx/protocol/browser'
import type { SelectOption } from '@helmx/ui'
import { formatBytes } from '../lib/format.js'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'

export const NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export type NodeIdValidation = { ok: true; nodeId: string } | { ok: false; error: string }

export function validateNodeIdInput(raw: string, t: WebMessageTranslator): NodeIdValidation {
  const nodeId = raw.trim()
  if (nodeId === '') return { ok: false, error: t('modals.nodeId.empty') }
  if (nodeId === 'local') return { ok: false, error: t('modals.nodeId.localReserved') }
  if (nodeId === 'new' || !NODE_ID_PATTERN.test(nodeId)) return { ok: false, error: t('modals.nodeId.invalidChars') }
  return { ok: true, nodeId }
}

export type HubEndpointOptionKind = HubEndpointKind | 'current'

export interface HubEndpointOption {
  url: string
  displayLabel: string
  kind: HubEndpointOptionKind
  interface?: string
  secondary: boolean
}

export interface ResolvedHubEndpoints {
  primary: HubEndpointOption[]
  more: HubEndpointOption[]
  all: HubEndpointOption[]
  defaultUrl: string
  loopbackWarning: boolean
  listenSummary?: string
}

const ENDPOINT_KIND_KEYS: Readonly<Record<HubEndpointOptionKind, WebMessageKey>> = {
  current: 'nodes.drawer.endpointKind.current', lan: 'nodes.drawer.endpointKind.lan',
  vpn: 'nodes.drawer.endpointKind.vpn', public: 'nodes.drawer.endpointKind.public',
  hostname: 'nodes.drawer.endpointKind.hostname', ipv6: 'nodes.drawer.endpointKind.ipv6',
  virtual: 'nodes.drawer.endpointKind.virtual', loopback: 'nodes.drawer.endpointKind.loopback',
}

const cleanUrl = (raw?: string): string | undefined => {
  const s = raw?.trim()
  return s && s !== 'null' ? s.replace(/\/+$/, '') : undefined
}
const urlKey = (raw: string): string => raw.replace(/\/+$/, '').toLowerCase()

export function formatHubEndpointDisplayLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:' ? `https://${parsed.host}` : parsed.host
  } catch {
    return rawUrl
  }
}

export function formatHubEndpointTag(option: HubEndpointOption, t: WebMessageTranslator): string {
  const label = t(ENDPOINT_KIND_KEYS[option.kind])
  return option.interface ? `${label} · ${option.interface}` : label
}

export function resolveHubEndpointOptions(input: {
  hubAccess?: HubAccessInfo
  browserOrigin?: string
  preferredUrl?: string
  primaryCap?: number
}): ResolvedHubEndpoints {
  const primaryCap = input.primaryCap ?? 4
  const browserUrl = cleanUrl(input.browserOrigin)
  const byKey = new Map<string, HubEndpointOption>()
  const push = (url: string, kind: HubEndpointOptionKind, iface: string | undefined, secondary: boolean): void => {
    const key = urlKey(url)
    const prev = byKey.get(key)
    if (prev !== undefined) {
      if (prev.interface === undefined && iface !== undefined) prev.interface = iface
      return
    }
    byKey.set(key, { url, displayLabel: formatHubEndpointDisplayLabel(url), kind, ...(iface !== undefined ? { interface: iface } : {}), secondary })
  }

  if (browserUrl && !isLoopbackHubUrl(browserUrl)) push(browserUrl, 'current', undefined, false)
  for (const ep of input.hubAccess?.endpoints ?? []) {
    const clean = cleanUrl(ep.url)
    if (clean) push(clean, ep.kind, ep.interface, ep.kind === 'virtual' || ep.kind === 'loopback')
  }
  if (browserUrl && isLoopbackHubUrl(browserUrl)) push(browserUrl, 'loopback', undefined, true)
  if (byKey.size === 0) push('<HUB_URL>', 'current', undefined, false)

  const primary: HubEndpointOption[] = []
  const more: HubEndpointOption[] = []
  for (const opt of byKey.values()) {
    if (!opt.secondary && primary.length < primaryCap) primary.push(opt)
    else more.push(opt)
  }
  if (primary.length === 0 && more.length > 0) primary.push({ ...more.shift()!, secondary: false })

  let defaultUrl = primary[0]!.url
  const pref = cleanUrl(input.preferredUrl)
  if (pref && !isLoopbackHubUrl(pref)) {
    const prefKey = urlKey(pref)
    const inPrimary = primary.find((opt) => urlKey(opt.url) === prefKey)
    if (inPrimary) {
      defaultUrl = inPrimary.url
    } else {
      const idx = more.findIndex((opt) => urlKey(opt.url) === prefKey)
      if (idx !== -1) {
        const promoted = more.splice(idx, 1)[0]!
        primary.push({ ...promoted, secondary: false })
        defaultUrl = promoted.url
      }
    }
  }

  return {
    primary, more, all: [...primary, ...more], defaultUrl,
    loopbackWarning: defaultUrl !== '<HUB_URL>' && isLoopbackHubUrl(defaultUrl),
    ...(input.hubAccess ? { listenSummary: formatHubListenSummary(input.hubAccess) } : {}),
  }
}

export function formatUptime(uptimeSec: number | undefined): string {
  if (uptimeSec === undefined || !Number.isFinite(uptimeSec) || uptimeSec < 0) return '--'
  const totalMin = Math.floor(uptimeSec / 60)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const parts: string[] = []
  if (days > 0) parts.push(`${days}d`)
  if (hours > 0) parts.push(`${hours}h`)
  if (parts.length < 2) parts.push(`${totalMin % 60}m`)
  return parts.join(' ')
}

export interface NodeUsageInfo {
  usedBytes: number
  totalBytes: number
  percent: number
  label: string
}

export function nodeOptionLabel(node: NodeInfo, t: WebMessageTranslator): string {
  if (node.kind === 'local') return t('modals.nodeOption.local', { id: node.id })
  return node.online ? node.id : t('modals.nodeOption.offline', { id: node.id })
}

export interface BuildNodeSelectOptionsInput {
  nodes: ReadonlyArray<NodeInfo>
  selectedNodeId?: string
  t: WebMessageTranslator
  unboundLabel?: string
  ensureLocal?: boolean
  unknownNodeLabel?: (nodeId: string) => string
}

export function buildNodeSelectOptions({
  nodes, selectedNodeId, t, unboundLabel, ensureLocal = false, unknownNodeLabel,
}: BuildNodeSelectOptionsInput): SelectOption<string>[] {
  const seen = new Set<string>()
  const list: SelectOption<string>[] = []
  if (unboundLabel !== undefined) {
    seen.add('')
    list.push({ value: '', label: unboundLabel, icon: 'monitor' })
  }
  for (const node of nodes) {
    if (seen.has(node.id)) continue
    seen.add(node.id)
    const isLocal = node.id === 'local' || node.kind === 'local'
    list.push({
      value: node.id,
      label: nodeOptionLabel(node, t),
      icon: isLocal ? 'monitor' : 'network',
      meta: isLocal ? undefined : node.online ? t('status.online') : t('status.offline'),
    })
  }
  if (ensureLocal && !seen.has('local')) {
    seen.add('local')
    list.unshift({ value: 'local', label: t('modals.nodeOption.local', { id: 'local' }), icon: 'monitor' })
  }
  const current = selectedNodeId?.trim() ?? ''
  if (current !== '' && !seen.has(current)) {
    list.push({ value: current, label: unknownNodeLabel ? unknownNodeLabel(current) : current, icon: 'alert-circle' })
  }
  return list
}

export function formatUsage(
  freeBytes: number | undefined,
  totalBytes: number | undefined,
  t: WebMessageTranslator,
): NodeUsageInfo | null {
  if (
    freeBytes === undefined || totalBytes === undefined ||
    !Number.isFinite(freeBytes) || !Number.isFinite(totalBytes) ||
    totalBytes <= 0 || freeBytes < 0 || freeBytes > totalBytes
  ) return null
  const usedBytes = totalBytes - freeBytes
  const percent = Math.round((usedBytes / totalBytes) * 100)
  return {
    usedBytes, totalBytes, percent,
    label: t('modals.nodeUsage.label', { used: formatBytes(usedBytes), total: formatBytes(totalBytes), percent }),
  }
}
