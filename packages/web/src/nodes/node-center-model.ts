import type {
  NodeAutoUpgradeStatus,
  NodeHealthSnapshot as ProtocolNodeHealthSnapshot,
  NodeInfo as ProtocolNodeInfo,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'

export type NodeCategoryTab = 'all' | 'local' | 'remote' | 'online' | 'offline'

export interface NodeHealthSnapshot extends Partial<ProtocolNodeHealthSnapshot> {
  cpuUsagePercent?: number
  load1?: number
  load5?: number
  load15?: number
  loadAvg?: [number, number, number]
  uptimeSec?: number
  memFreeBytes?: number
  memTotalBytes?: number
  diskFreeBytes?: number
  diskTotalBytes?: number
  collectedAt?: number
}

export interface NodeInfo extends Omit<Partial<ProtocolNodeInfo>, 'health'> {
  id: string
  kind?: 'local' | 'byom'
  online?: boolean
  label?: string
  platform?: string
  arch?: string
  version?: string
  os?: string
  status?: string
  connected?: boolean
  hostname?: string
  cwd?: string
  tools?: string[]
  health?: NodeHealthSnapshot
  hubUrl?: string
  uptimeSec?: number
}

export function isNodeOnline(node: NodeInfo): boolean {
  return Boolean(node.online === true || node.status === 'online' || node.connected === true)
}

export function isNodeLocal(node: NodeInfo): boolean {
  return node.id === 'local' || node.kind === 'local'
}

export function getNodeDisplayName(node: NodeInfo, t: WebMessageTranslator): string {
  const label = node.label?.trim()
  if (label) return label
  if (node.id === 'local') return t('nodes.displayName.localKernel')
  return node.id || t('nodes.displayName.unknown')
}

export function formatNodePlatformArch(node: NodeInfo): string {
  const parts = [(node.platform || node.os || '').trim(), (node.arch || '').trim()].filter(Boolean)
  return parts.length > 0 ? parts.join(' / ') : '--'
}

export function buildNodeCategoryCounts(nodes: NodeInfo[]): Record<NodeCategoryTab, number> {
  const list = Array.isArray(nodes) ? nodes : []
  let local = 0
  let online = 0
  for (const node of list) {
    if (node.id === 'local') local++
    if (isNodeOnline(node)) online++
  }
  return { all: list.length, local, remote: list.length - local, online, offline: list.length - online }
}

export function filterNodes(
  nodes: NodeInfo[],
  options: { query: string; categoryTab: NodeCategoryTab },
): NodeInfo[] {
  if (!Array.isArray(nodes)) return []
  const tab = options.categoryTab ?? 'all'
  return nodes.filter((node) => {
    if (tab === 'local' && node.id !== 'local') return false
    if (tab === 'remote' && node.id === 'local') return false
    if (tab === 'online' && !isNodeOnline(node)) return false
    if (tab === 'offline' && isNodeOnline(node)) return false
    return matchesNormalizedQuery(options.query ?? '', [
      node.id, node.label, node.platform, node.arch, node.version, node.os, node.hostname,
    ])
  })
}

export interface NodeAutoUpgradePresentation {
  tone: 'info' | 'warn' | 'err'
  role: 'status' | 'alert'
  title: string
  detail?: string
}

export function describeNodeAutoUpgrade(
  autoUpgrade: NodeAutoUpgradeStatus,
  t: WebMessageTranslator,
): NodeAutoUpgradePresentation {
  const version = autoUpgrade.targetVersion.replace(/^v/i, '')
  const rawDetail = typeof autoUpgrade.reason === 'string' ? autoUpgrade.reason.trim() : ''
  const detail = rawDetail !== '' ? { detail: rawDetail } : {}

  switch (autoUpgrade.status) {
    case 'upgrading':
      return {
        tone: 'info',
        role: 'status',
        title: t('nodes.drawer.autoUpgrade.upgradingTitle', { version }),
        ...detail,
      }
    case 'pending':
      return { tone: 'info', role: 'status', title: t('nodes.drawer.autoUpgrade.pendingTitle', { version }), ...detail }
    case 'failed':
      if (autoUpgrade.exhausted === true) {
        return {
          tone: 'err',
          role: 'alert',
          title: t('nodes.drawer.autoUpgrade.exhaustedTitle', { version, attempts: autoUpgrade.attempts }),
          ...detail,
        }
      }
      return {
        tone: 'warn',
        role: 'status',
        title:
          autoUpgrade.attempts > 0
            ? t('nodes.drawer.autoUpgrade.retryingTitle', { version, attempts: autoUpgrade.attempts })
            : t('nodes.drawer.autoUpgrade.retryingDeferredTitle', { version }),
        ...detail,
      }
    case 'not_supported':
      return {
        tone: 'warn',
        role: 'status',
        title: t('nodes.drawer.autoUpgrade.notSupportedTitle', { version }),
        ...detail,
      }
    case 'source_skipped':
      return { tone: 'info', role: 'status', title: t('nodes.drawer.autoUpgrade.sourceSkippedTitle'), ...detail }
    case 'unknown_mode':
      return { tone: 'info', role: 'status', title: t('nodes.drawer.autoUpgrade.unknownModeTitle'), ...detail }
  }
}

export interface NodeAutoUpgradeBadge {
  tone: 'neutral' | 'accent' | 'warn' | 'err'
  label: string
  title: string
}

export function describeNodeAutoUpgradeBadge(
  node: NodeInfo,
  t: WebMessageTranslator,
): NodeAutoUpgradeBadge | null {
  if (isNodeLocal(node) || node.autoUpgrade === undefined) return null
  const { autoUpgrade } = node
  const title = describeNodeAutoUpgrade(autoUpgrade, t).title
  if (autoUpgrade.status === 'upgrading' && isNodeOnline(node)) {
    return { tone: 'accent', label: t('nodes.card.autoUpgrade.upgrading'), title }
  }
  if (autoUpgrade.status === 'failed' && autoUpgrade.exhausted === true) {
    return { tone: 'err', label: t('nodes.card.autoUpgrade.failed'), title }
  }
  if (autoUpgrade.status === 'not_supported') {
    return { tone: 'warn', label: t('nodes.card.autoUpgrade.manualRequired'), title }
  }
  if (autoUpgrade.status === 'unknown_mode') {
    return { tone: 'neutral', label: t('nodes.card.autoUpgrade.manualRequired'), title }
  }
  return null
}

export function canRetryNodeAutoUpgrade(node: NodeInfo | null): boolean {
  return node !== null && !isNodeLocal(node) && isNodeOnline(node) && node.autoUpgrade?.status === 'failed'
}
