/**
 * Compute Node Center (NodeCenter) pure-function model and category filtering.
 *
 * Provides multi-dimensional node search (ID / label / platform / arch /
 * version / OS / hostname), status predicates (online / offline / local /
 * remote), category-pill counting and summary metrics. All side-effect free
 * and purely functional to keep Fast Refresh and unit tests deadlock-safe.
 *
 * i18n: display-copy-producing helpers take an optional trailing `t`
 * Node-center pure-function model helpers.
 */

import type {
  NodeAutoUpgradeStatus,
  NodeHealthSnapshot as ProtocolNodeHealthSnapshot,
  NodeInfo as ProtocolNodeInfo,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'

/** Node category pill tab type. */
export type NodeCategoryTab = 'all' | 'local' | 'remote' | 'online' | 'offline'

/** Node health snapshot: ProtocolNodeHealthSnapshot-compatible plus optional CPU and per-load fields. */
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

/**
 * Unified node model for the node center: standard ProtocolNodeInfo plus
 * optional display fields (label, arch, os, status, connected, tools, cwd, health).
 */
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

/**
 * Whether the node is online and reachable: accepts node.online,
 * node.status === 'online' or node.connected === true.
 */
export function isNodeOnline(node: NodeInfo): boolean {
  return Boolean(
    node.online === true ||
    node.status === 'online' ||
    node.connected === true,
  )
}

/** Whether the node is the built-in local kernel node (id 'local' or kind 'local'). */
export function isNodeLocal(node: NodeInfo): boolean {
  return node.id === 'local' || node.kind === 'local'
}

/**
 * Friendly display name for a node: prefer the label; fall back to the
 * localized local-kernel name for the built-in node, then to the node ID.
 */
export function getNodeDisplayName(
  node: NodeInfo,
  t: WebMessageTranslator,
): string {
  if (node.label && node.label.trim() !== '') {
    return node.label.trim()
  }
  if (node.id === 'local') {
    return t('nodes.displayName.localKernel')
  }
  return node.id || t('nodes.displayName.unknown')
}

/**
 * Format the node platform and architecture for display (e.g.
 * "linux / x64", "darwin / arm64").
 */
export function formatNodePlatformArch(node: NodeInfo): string {
  const os = (node.platform || node.os || '').trim()
  const arch = (node.arch || '').trim()

  if (os && arch) {
    return `${os} / ${arch}`
  }
  if (os) {
    return os
  }
  if (arch) {
    return arch
  }
  return '--'
}

/** Count nodes per category-pill key. */
export function buildNodeCategoryCounts(nodes: NodeInfo[]): Record<NodeCategoryTab, number> {
  const list = Array.isArray(nodes) ? nodes : []
  let local = 0
  let remote = 0
  let online = 0
  let offline = 0

  for (const node of list) {
    if (node.id === 'local') {
      local++
    } else {
      remote++
    }

    if (isNodeOnline(node)) {
      online++
    } else {
      offline++
    }
  }

  return {
    all: list.length,
    local,
    remote,
    online,
    offline,
  }
}

/**
 * Filter the node list by multi-dimensional conditions (pure function:
 * returns a new array, never mutates the input).
 *
 * Search: case-insensitive match against node.id, node.label, node.platform,
 * node.arch, node.version, node.os, node.hostname.
 * Categories:
 * - all: every node
 * - local: node.id === 'local'
 * - remote: node.id !== 'local'
 * - online: node.status === 'online' || node.connected === true || node.online === true
 * - offline: not online
 */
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
      node.id,
      node.label,
      node.platform,
      node.arch,
      node.version,
      node.os,
      node.hostname,
    ])
  })
}

export interface NodeAutoUpgradePresentation {
  tone: 'info' | 'warn' | 'err'
  role: 'status' | 'alert'
  title: string
  detail?: string
}

/**
 * Project Hub-side `NodeAutoUpgradeStatus` into localized Callout tone, ARIA role, title, and optional diagnostic detail.
 */
export function describeNodeAutoUpgrade(
  autoUpgrade: NodeAutoUpgradeStatus,
  t: WebMessageTranslator,
): NodeAutoUpgradePresentation {
  const version = autoUpgrade.targetVersion.replace(/^v/i, '')
  const rawDetail = typeof autoUpgrade.reason === 'string' ? autoUpgrade.reason.trim() : ''
  const detail = rawDetail !== '' ? rawDetail : undefined

  let tone: NodeAutoUpgradePresentation['tone']
  let role: NodeAutoUpgradePresentation['role']
  let title: string

  switch (autoUpgrade.status) {
    case 'upgrading':
      tone = 'info'
      role = 'status'
      title = t('nodes.drawer.autoUpgrade.upgradingTitle', { version })
      break
    case 'pending':
      tone = 'info'
      role = 'status'
      title = t('nodes.drawer.autoUpgrade.pendingTitle', { version })
      break
    case 'failed':
      if (autoUpgrade.exhausted === true) {
        tone = 'err'
        role = 'alert'
        title = t('nodes.drawer.autoUpgrade.exhaustedTitle', {
          version,
          attempts: autoUpgrade.attempts,
        })
      } else {
        tone = 'warn'
        role = 'status'
        title =
          autoUpgrade.attempts > 0
            ? t('nodes.drawer.autoUpgrade.retryingTitle', {
                version,
                attempts: autoUpgrade.attempts,
              })
            : t('nodes.drawer.autoUpgrade.retryingDeferredTitle', { version })
      }
      break
    case 'not_supported':
      tone = 'warn'
      role = 'status'
      title = t('nodes.drawer.autoUpgrade.notSupportedTitle', { version })
      break
    case 'source_skipped':
      tone = 'info'
      role = 'status'
      title = t('nodes.drawer.autoUpgrade.sourceSkippedTitle')
      break
    case 'unknown_mode':
      tone = 'info'
      role = 'status'
      title = t('nodes.drawer.autoUpgrade.unknownModeTitle')
      break
  }

  return {
    tone,
    role,
    title,
    ...(detail !== undefined ? { detail } : {}),
  }
}

export interface NodeAutoUpgradeBadge {
  tone: 'neutral' | 'accent' | 'warn' | 'err'
  label: string
  title: string
}

/**
 * Project a node's auto-upgrade status into a restrained card-level badge when operator visibility matters
 * (active upgrade while online, exhausted failure, or manual-upgrade-required passive skips).
 */
export function describeNodeAutoUpgradeBadge(
  node: NodeInfo,
  t: WebMessageTranslator,
): NodeAutoUpgradeBadge | null {
  if (isNodeLocal(node) || node.autoUpgrade === undefined) return null
  const { autoUpgrade } = node
  const detail = describeNodeAutoUpgrade(autoUpgrade, t)
  if (autoUpgrade.status === 'upgrading' && isNodeOnline(node)) {
    return { tone: 'accent', label: t('nodes.card.autoUpgrade.upgrading'), title: detail.title }
  }
  if (autoUpgrade.status === 'failed' && autoUpgrade.exhausted === true) {
    return { tone: 'err', label: t('nodes.card.autoUpgrade.failed'), title: detail.title }
  }
  if (autoUpgrade.status === 'not_supported') {
    return { tone: 'warn', label: t('nodes.card.autoUpgrade.manualRequired'), title: detail.title }
  }
  if (autoUpgrade.status === 'unknown_mode') {
    return { tone: 'neutral', label: t('nodes.card.autoUpgrade.manualRequired'), title: detail.title }
  }
  return null
}

/** Whether the drawer should offer a manual retry button for Hub-managed auto-upgrade. */
export function canRetryNodeAutoUpgrade(node: NodeInfo | null): boolean {
  return (
    node !== null &&
    !isNodeLocal(node) &&
    isNodeOnline(node) &&
    node.autoUpgrade?.status === 'failed'
  )
}
