/**
 * Pure grouping, filtering, and presentation helpers shared by the terminal sidebar
 * and `TerminalOverviewStage` (Fast Refresh safe — pure TS, no JSX).
 */
import {
  formatProjectPathLabel,
  normalizeProjectPathKey,
  resolveLocalizedText,
  type HelmxLocale,
  type StatusLightTone,
} from '@helmx/ui'
import {
  TERMINAL_COPY,
  resolveTerminalRecencyTimestamp,
  sortTerminalsByRecentActivity,
  type TerminalListItem,
  type TerminalOverviewStatusFilter,
} from './types.ts'

export type TerminalGroupBy = 'status' | 'project' | 'node'
export type TerminalStatusBucket = 'attention' | 'running' | 'exited'

export interface TerminalCreateSeed {
  nodeId?: string
  cwd?: string
}

export interface TerminalGroupSection {
  key: string
  kind: TerminalGroupBy
  label: string
  title?: string
  bucket?: TerminalStatusBucket
  nodeId?: string
  nodeOnline?: boolean
  projectKey?: string
  monoTitle?: boolean
  items: TerminalListItem[]
  createSeed?: TerminalCreateSeed
}

export interface TerminalStatusCounts {
  all: number
  attention: number
  running: number
  exited: number
}

export interface TerminalProjectOption {
  key: string
  label: string
  count: number
}

export interface TerminalNodeOption {
  nodeId: string
  label: string
  count: number
}

const VALID_GROUP_BY: ReadonlySet<string> = new Set<TerminalGroupBy>(['status', 'project', 'node'])
const NO_PROJECT_KEY = '__none__'

export function parsePersistedTerminalGroupBy(raw: unknown): TerminalGroupBy | undefined {
  return typeof raw === 'string' && VALID_GROUP_BY.has(raw) ? (raw as TerminalGroupBy) : undefined
}

export function isTerminalNeedsAttention(item: TerminalListItem): boolean {
  return (
    item.processState === 'error' ||
    item.processState === 'offline' ||
    item.agentSignal.kind === 'needs_attention' ||
    item.unreadAttention
  )
}

export function isTerminalRunning(item: TerminalListItem): boolean {
  return item.processState === 'running' || item.processState === 'starting'
}

/** Mutually exclusive triage bucket for grouping & card visual hierarchy (`attention > running > exited`). */
export function resolveTerminalStatusBucket(item: TerminalListItem): TerminalStatusBucket {
  if (isTerminalNeedsAttention(item)) return 'attention'
  if (isTerminalRunning(item)) return 'running'
  return 'exited'
}

/** Whether a terminal row/card should use emphasized title weight (`attention` or active agent `working`). */
export function isTerminalEmphasized(item: TerminalListItem): boolean {
  return isTerminalNeedsAttention(item) || (isTerminalRunning(item) && item.agentSignal.kind === 'working')
}

export function resolveTerminalProjectKey(item: Pick<TerminalListItem, 'cwd'>): string {
  return normalizeProjectPathKey(item.cwd)
}

export function collectTerminalProjectKeys(items: readonly TerminalListItem[]): string[] {
  const keys = new Set<string>()
  for (const item of items) {
    const key = resolveTerminalProjectKey(item)
    if (key !== '') keys.add(key)
  }
  return Array.from(keys)
}

export function resolveTerminalProjectLabel(
  projectKey: string,
  allProjectKeys: readonly string[],
  locale: HelmxLocale,
): string {
  if (projectKey === '') return resolveLocalizedText(TERMINAL_COPY.noProject, locale)
  return formatProjectPathLabel(projectKey, allProjectKeys)
}

export function resolveCollapsedTerminalGroupTone(
  groupItems: readonly TerminalListItem[],
): StatusLightTone | null {
  let hasUnread = false
  for (const item of groupItems) {
    if (item.processState === 'error' || item.processState === 'offline') return 'failed'
    if (item.agentSignal.kind === 'needs_attention') return 'blocked'
    if (item.unreadAttention) hasUnread = true
  }
  return hasUnread ? 'done' : null
}

export function computeTerminalStatusCounts(items: readonly TerminalListItem[]): TerminalStatusCounts {
  let attention = 0
  let running = 0
  let exited = 0
  for (const item of items) {
    if (isTerminalNeedsAttention(item)) attention += 1
    if (isTerminalRunning(item)) running += 1
    if (item.processState === 'exited') exited += 1
  }
  return { all: items.length, attention, running, exited }
}

export function matchesTerminalStatusFilter(
  item: TerminalListItem,
  statusFilter: TerminalOverviewStatusFilter,
): boolean {
  if (statusFilter === 'all') return true
  if (statusFilter === 'attention') return isTerminalNeedsAttention(item)
  if (statusFilter === 'running') return isTerminalRunning(item)
  return item.processState === 'exited'
}

export function matchesTerminalSearch(
  item: TerminalListItem,
  query: string,
  nodeNames: ReadonlyMap<string, string>,
  presetNameById: ReadonlyMap<string, string>,
): boolean {
  const q = query.trim().toLowerCase()
  if (q === '') return true
  const nodeLabel = (nodeNames.get(item.nodeId) ?? item.nodeId).toLowerCase()
  const presetLabel = (presetNameById.get(item.presetId) ?? item.presetId).toLowerCase()
  return (
    item.title.toLowerCase().includes(q) ||
    item.cwd.toLowerCase().includes(q) ||
    item.nodeId.toLowerCase().includes(q) ||
    nodeLabel.includes(q) ||
    item.presetId.toLowerCase().includes(q) ||
    presetLabel.includes(q) ||
    (item.model?.toLowerCase().includes(q) ?? false) ||
    (item.foregroundCommand?.toLowerCase().includes(q) ?? false) ||
    (item.agentSignal.summary?.toLowerCase().includes(q) ?? false)
  )
}

export function shouldShowTerminalOverviewSectionHeaders(filter: {
  groupBy: TerminalGroupBy
  statusFilter: TerminalOverviewStatusFilter
  nodeFilter: string
  projectFilter: string
}): boolean {
  return !(
    (filter.groupBy === 'status' && filter.statusFilter !== 'all') ||
    (filter.groupBy === 'node' && filter.nodeFilter !== 'all') ||
    (filter.groupBy === 'project' && filter.projectFilter !== 'all')
  )
}

export function buildTerminalProjectOptions(
  items: readonly TerminalListItem[],
  locale: HelmxLocale,
): TerminalProjectOption[] {
  const counts = new Map<string, number>()
  for (const item of items) {
    const key = resolveTerminalProjectKey(item)
    if (key === '') continue
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const allKeys = Array.from(counts.keys())
  return allKeys
    .map((key) => ({
      key,
      label: resolveTerminalProjectLabel(key, allKeys, locale),
      count: counts.get(key) ?? 0,
    }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key))
}

export function buildTerminalNodeOptions(
  items: readonly TerminalListItem[],
  nodeNames: ReadonlyMap<string, string>,
  locale: HelmxLocale,
): TerminalNodeOption[] {
  const counts = new Map<string, number>()
  for (const item of items) {
    counts.set(item.nodeId, (counts.get(item.nodeId) ?? 0) + 1)
  }
  const localFallback = resolveLocalizedText(TERMINAL_COPY.localNode, locale)
  return Array.from(counts.entries())
    .sort(([a], [b]) => (a === 'local' ? -1 : b === 'local' ? 1 : a.localeCompare(b)))
    .map(([nodeId, count]) => ({
      nodeId,
      label: nodeNames.get(nodeId) ?? (nodeId === 'local' ? localFallback : nodeId),
      count,
    }))
}

export function groupTerminalItems(opts: {
  items: readonly TerminalListItem[]
  groupBy: TerminalGroupBy
  recentOpenedAt: Readonly<Record<string, number>>
  nodeNames: ReadonlyMap<string, string>
  nodeOnlineMap?: ReadonlyMap<string, boolean>
  locale: HelmxLocale
  allProjectKeys?: readonly string[]
}): TerminalGroupSection[] {
  const { items, groupBy, recentOpenedAt, nodeNames, nodeOnlineMap, locale } = opts
  const sorted = sortTerminalsByRecentActivity(items, recentOpenedAt)
  if (sorted.length === 0) return []

  if (groupBy === 'status') {
    const buckets: Record<TerminalStatusBucket, TerminalListItem[]> = {
      attention: [],
      running: [],
      exited: [],
    }
    for (const item of sorted) {
      buckets[resolveTerminalStatusBucket(item)].push(item)
    }
    const order: readonly { bucket: TerminalStatusBucket; label: string }[] = [
      { bucket: 'attention', label: resolveLocalizedText(TERMINAL_COPY.sectionAttention, locale) },
      { bucket: 'running', label: resolveLocalizedText(TERMINAL_COPY.sectionRunning, locale) },
      { bucket: 'exited', label: resolveLocalizedText(TERMINAL_COPY.sectionExited, locale) },
    ]
    const sections: TerminalGroupSection[] = []
    for (const entry of order) {
      const bucketItems = buckets[entry.bucket]
      if (bucketItems.length === 0) continue
      sections.push({
        key: `status:${entry.bucket}`,
        kind: 'status',
        bucket: entry.bucket,
        label: entry.label,
        items: bucketItems,
      })
    }
    return sections
  }

  if (groupBy === 'node') {
    const localFallback = resolveLocalizedText(TERMINAL_COPY.localNode, locale)
    const buckets = new Map<string, TerminalListItem[]>()
    for (const item of sorted) {
      const existing = buckets.get(item.nodeId)
      if (existing) existing.push(item)
      else buckets.set(item.nodeId, [item])
    }
    return Array.from(buckets.entries())
      .sort(([a], [b]) => (a === 'local' ? -1 : b === 'local' ? 1 : a.localeCompare(b)))
      .map(([nodeId, groupItems]) => {
        const label = nodeNames.get(nodeId) ?? (nodeId === 'local' ? localFallback : nodeId)
        return {
          key: `node:${nodeId}`,
          kind: 'node',
          nodeId,
          nodeOnline: nodeOnlineMap ? nodeOnlineMap.get(nodeId) !== false : true,
          label,
          monoTitle: nodeId !== 'local' && label === nodeId,
          items: groupItems,
          createSeed: { nodeId },
        }
      })
  }

  // groupBy === 'project'
  const allProjectKeys = opts.allProjectKeys ?? collectTerminalProjectKeys(sorted)
  const buckets = new Map<string, TerminalListItem[]>()
  for (const item of sorted) {
    const projectKey = resolveTerminalProjectKey(item)
    const existing = buckets.get(projectKey)
    if (existing) existing.push(item)
    else buckets.set(projectKey, [item])
  }

  const groupPriority = (groupItems: readonly TerminalListItem[]): number => {
    let best = 2
    for (const item of groupItems) {
      const b = resolveTerminalStatusBucket(item)
      if (b === 'attention') return 0
      if (b === 'running') best = 1
    }
    return best
  }

  const groupLatestTs = (groupItems: readonly TerminalListItem[]): number => {
    let maxTs = 0
    for (const item of groupItems) {
      const ts = resolveTerminalRecencyTimestamp(item, recentOpenedAt)
      if (ts > maxTs) maxTs = ts
    }
    return maxTs
  }

  return Array.from(buckets.entries())
    .sort(([keyA, itemsA], [keyB, itemsB]) => {
      if (keyA === '' && keyB !== '') return 1
      if (keyB === '' && keyA !== '') return -1
      return (
        groupPriority(itemsA) - groupPriority(itemsB) ||
        groupLatestTs(itemsB) - groupLatestTs(itemsA) ||
        keyA.localeCompare(keyB)
      )
    })
    .map(([projectKey, groupItems]) => {
      const distinctNodes = new Set(groupItems.map((item) => item.nodeId))
      const soleNodeId = distinctNodes.size === 1 ? Array.from(distinctNodes)[0] : undefined
      const label = resolveTerminalProjectLabel(projectKey, allProjectKeys, locale)
      return {
        key: `project:${projectKey === '' ? NO_PROJECT_KEY : projectKey}`,
        kind: 'project',
        projectKey,
        label,
        ...(projectKey !== '' ? { title: projectKey } : {}),
        items: groupItems,
        ...(projectKey !== ''
          ? {
              createSeed: {
                cwd: projectKey,
                ...(soleNodeId !== undefined ? { nodeId: soleNodeId } : {}),
              },
            }
          : {}),
      }
    })
}

export function resolveTerminalContextSummary(item: TerminalListItem): string | undefined {
  const signalSummary = item.agentSignal.summary?.trim()
  if (signalSummary) return signalSummary
  const fgCmd = item.foregroundCommand?.trim()
  if (fgCmd) return fgCmd
  if (item.processState === 'exited' && item.exitCode !== undefined && item.exitCode !== null) {
    return `exit ${item.exitCode}`
  }
  const errText = item.errorMessage?.trim()
  if (item.processState === 'error' && errText) return errText
  return undefined
}
