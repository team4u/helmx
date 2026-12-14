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
export type TerminalStatusBucket = 'attention' | 'running' | 'unread' | 'idle' | 'exited'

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
  unread: number
  idle: number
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

const STATUS_BUCKET_PRIORITY: Record<TerminalStatusBucket, number> = {
  attention: 0,
  running: 1,
  unread: 2,
  idle: 3,
  exited: 4,
}

/**
 * 1:1 status-bucket predicates aligned with `resolveTerminalStatusPresentation`:
 * - `attention` (red/orange/offline light): `error`, `offline`, running `needs_attention`, or unread non-zero exit;
 * - `running` (blue `working` light): `starting` or running with `agentSignal.kind === 'working'`;
 * - `unread` (green `done` light): `unreadAttention` not already in `attention` or `running`;
 * - `idle` (no light): alive `running` terminals without active working/attention/unread signal;
 * - `exited` (no light): `exited` terminals without unread attention.
 */
export function isTerminalNeedsAttention(item: TerminalListItem): boolean {
  if (item.processState === 'error' || item.processState === 'offline') return true
  if (item.processState === 'exited') {
    return item.unreadAttention && item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0
  }
  return item.processState === 'running' && item.agentSignal.kind === 'needs_attention'
}

export function isTerminalRunning(item: TerminalListItem): boolean {
  return (
    item.processState === 'starting' ||
    (item.processState === 'running' && item.agentSignal.kind === 'working')
  )
}

export function isTerminalUnread(item: TerminalListItem): boolean {
  if (isTerminalNeedsAttention(item) || isTerminalRunning(item)) return false
  return item.unreadAttention
}

/** Mutually exclusive triage bucket aligned 1:1 with `resolveTerminalStatusPresentation`. */
export function resolveTerminalStatusBucket(item: TerminalListItem): TerminalStatusBucket {
  if (isTerminalNeedsAttention(item)) return 'attention'
  if (isTerminalRunning(item)) return 'running'
  if (item.unreadAttention) return 'unread'
  if (item.processState === 'exited') return 'exited'
  return 'idle'
}

/** Whether a terminal row/card should use emphasized title weight (`attention`, `running`, or `unread`). */
export function isTerminalEmphasized(item: TerminalListItem): boolean {
  const bucket = resolveTerminalStatusBucket(item)
  return bucket === 'attention' || bucket === 'running' || bucket === 'unread'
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
  let hasBlocked = false
  let hasUnread = false
  for (const item of groupItems) {
    if (
      item.processState === 'error' ||
      item.processState === 'offline' ||
      (item.processState === 'exited' &&
        item.unreadAttention &&
        item.exitCode !== undefined &&
        item.exitCode !== null &&
        item.exitCode !== 0)
    ) {
      return 'failed'
    }
    if (item.processState === 'running' && item.agentSignal.kind === 'needs_attention') {
      hasBlocked = true
    } else if (item.unreadAttention) {
      hasUnread = true
    }
  }
  if (hasBlocked) return 'blocked'
  return hasUnread ? 'done' : null
}

export function computeTerminalStatusCounts(items: readonly TerminalListItem[]): TerminalStatusCounts {
  let attention = 0
  let running = 0
  let unread = 0
  let idle = 0
  let exited = 0
  for (const item of items) {
    const bucket = resolveTerminalStatusBucket(item)
    if (bucket === 'attention') attention += 1
    else if (bucket === 'running') running += 1
    else if (bucket === 'unread') unread += 1
    else if (bucket === 'idle') idle += 1
    else exited += 1
  }
  return { all: items.length, attention, running, unread, idle, exited }
}

export function matchesTerminalStatusFilter(
  item: TerminalListItem,
  statusFilter: TerminalOverviewStatusFilter,
): boolean {
  if (statusFilter === 'all') return true
  return resolveTerminalStatusBucket(item) === statusFilter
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
  nodeNames: ReadonlyMap<string, string>
  nodeOnlineMap?: ReadonlyMap<string, boolean>
  locale: HelmxLocale
  allProjectKeys?: readonly string[]
}): TerminalGroupSection[] {
  const { items, groupBy, nodeNames, nodeOnlineMap, locale } = opts
  const sorted = sortTerminalsByRecentActivity(items)
  if (sorted.length === 0) return []

  if (groupBy === 'status') {
    const buckets: Record<TerminalStatusBucket, TerminalListItem[]> = {
      attention: [],
      running: [],
      unread: [],
      idle: [],
      exited: [],
    }
    for (const item of sorted) {
      buckets[resolveTerminalStatusBucket(item)].push(item)
    }
    const order: readonly { bucket: TerminalStatusBucket; label: string }[] = [
      { bucket: 'attention', label: resolveLocalizedText(TERMINAL_COPY.sectionAttention, locale) },
      { bucket: 'running', label: resolveLocalizedText(TERMINAL_COPY.sectionRunning, locale) },
      { bucket: 'unread', label: resolveLocalizedText(TERMINAL_COPY.sectionUnread, locale) },
      { bucket: 'idle', label: resolveLocalizedText(TERMINAL_COPY.sectionIdle, locale) },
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
    let best = 4
    for (const item of groupItems) {
      const priority = STATUS_BUCKET_PRIORITY[resolveTerminalStatusBucket(item)]
      if (priority < best) best = priority
      if (best === 0) return 0
    }
    return best
  }

  const groupLatestTs = (groupItems: readonly TerminalListItem[]): number => {
    let maxTs = 0
    for (const item of groupItems) {
      const ts = resolveTerminalRecencyTimestamp(item)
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
