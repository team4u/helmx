/**
 * Pure grouping, filtering, and presentation helpers shared by the terminal sidebar
 * and `TerminalOverviewStage` (Fast Refresh safe — pure TS, no JSX).
 */
import { formatProjectPathLabel, normalizeProjectPathKey, resolveLocalizedText, type HelmxLocale, type StatusLightTone } from '@helmx/ui'
import {
  TERMINAL_COPY, formatRelativeActivityTime, resolveTerminalRecencyTimestamp, resolveTerminalStatusPresentation,
  sortTerminalsByCreatedAt, type TerminalListItem, type TerminalOverviewStatusFilter, type TerminalStatusPresentation,
} from './types.ts'

export type TerminalGroupBy = 'status' | 'project' | 'node'
export type TerminalStatusBucket = 'attention' | 'running' | 'unread' | 'idle' | 'exited'
export interface TerminalCreateSeed { nodeId?: string; cwd?: string }
export interface TerminalGroupSection {
  key: string; kind: TerminalGroupBy; label: string; title?: string; bucket?: TerminalStatusBucket
  nodeId?: string; nodeOnline?: boolean; projectKey?: string; monoTitle?: boolean; items: TerminalListItem[]; createSeed?: TerminalCreateSeed
}
export interface TerminalStatusCounts { all: number; attention: number; running: number; unread: number; idle: number; exited: number }
export interface TerminalProjectOption { key: string; label: string; count: number }
export interface TerminalNodeOption { nodeId: string; label: string; count: number }

const VALID_GROUP_BY: ReadonlySet<string> = new Set<TerminalGroupBy>(['status', 'project', 'node'])
const NO_PROJECT_KEY = '__none__'
const STATUS_BUCKET_PRIORITY: Record<TerminalStatusBucket, number> = { attention: 0, running: 1, unread: 2, idle: 3, exited: 4 }
const STATUS_SECTION_ORDER: ReadonlyArray<readonly [TerminalStatusBucket, keyof typeof TERMINAL_COPY]> = [
  ['attention', 'sectionAttention'], ['running', 'sectionRunning'], ['unread', 'sectionUnread'], ['idle', 'sectionIdle'], ['exited', 'sectionExited'],
]

export const parsePersistedTerminalGroupBy = (raw: unknown): TerminalGroupBy | undefined =>
  typeof raw === 'string' && VALID_GROUP_BY.has(raw) ? (raw as TerminalGroupBy) : undefined

export const isTerminalErrorTone = (item: TerminalListItem): boolean =>
  item.processState === 'error' ||
  item.processState === 'offline' ||
  (item.processState === 'exited' && item.unreadAttention && item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0)

export const isTerminalNeedsAttention = (item: TerminalListItem): boolean =>
  isTerminalErrorTone(item) || (item.processState === 'running' && item.agentSignal.kind === 'needs_attention')

export const isTerminalRunning = (item: TerminalListItem): boolean =>
  item.processState === 'starting' || (item.processState === 'running' && item.agentSignal.kind === 'working')

export const isTerminalUnread = (item: TerminalListItem): boolean =>
  !isTerminalNeedsAttention(item) && !isTerminalRunning(item) && item.unreadAttention

export function resolveTerminalStatusBucket(item: TerminalListItem): TerminalStatusBucket {
  if (isTerminalNeedsAttention(item)) return 'attention'
  if (isTerminalRunning(item)) return 'running'
  if (item.unreadAttention) return 'unread'
  return item.processState === 'exited' ? 'exited' : 'idle'
}

export function isTerminalEmphasized(item: TerminalListItem): boolean {
  const b = resolveTerminalStatusBucket(item)
  return b === 'attention' || b === 'running' || b === 'unread'
}

export const resolveTerminalProjectKey = (item: Pick<TerminalListItem, 'cwd'>): string => normalizeProjectPathKey(item.cwd)

export function collectTerminalProjectKeys(items: readonly TerminalListItem[]): string[] {
  const keys = new Set<string>()
  for (const item of items) { const k = resolveTerminalProjectKey(item); if (k !== '') keys.add(k) }
  return Array.from(keys)
}

export const resolveTerminalProjectLabel = (projectKey: string, allProjectKeys: readonly string[], locale: HelmxLocale): string =>
  projectKey === '' ? resolveLocalizedText(TERMINAL_COPY.noProject, locale) : formatProjectPathLabel(projectKey, allProjectKeys)

export function resolveCollapsedTerminalGroupTone(groupItems: readonly TerminalListItem[]): StatusLightTone | null {
  let hasBlocked = false
  let hasUnread = false
  for (const item of groupItems) {
    if (isTerminalErrorTone(item)) return 'failed'
    if (item.processState === 'running' && item.agentSignal.kind === 'needs_attention') hasBlocked = true
    else if (item.unreadAttention) hasUnread = true
  }
  return hasBlocked ? 'blocked' : hasUnread ? 'done' : null
}

export function computeTerminalStatusCounts(items: readonly TerminalListItem[]): TerminalStatusCounts {
  const counts: TerminalStatusCounts = { all: items.length, attention: 0, running: 0, unread: 0, idle: 0, exited: 0 }
  for (const item of items) counts[resolveTerminalStatusBucket(item)] += 1
  return counts
}

export const matchesTerminalStatusFilter = (item: TerminalListItem, statusFilter: TerminalOverviewStatusFilter): boolean =>
  statusFilter === 'all' || resolveTerminalStatusBucket(item) === statusFilter

export function matchesTerminalSearch(
  item: TerminalListItem,
  query: string,
  nodeNames: ReadonlyMap<string, string>,
  presetNameById: ReadonlyMap<string, string>,
): boolean {
  const q = query.trim().toLowerCase()
  if (q === '') return true
  return [
    item.title, item.cwd, item.nodeId, nodeNames.get(item.nodeId) ?? item.nodeId,
    item.presetId, presetNameById.get(item.presetId) ?? item.presetId,
    item.model, item.foregroundCommand, item.agentSignal.summary,
  ].some((f) => f !== undefined && f.toLowerCase().includes(q))
}

export const shouldShowTerminalOverviewSectionHeaders = (filter: {
  groupBy: TerminalGroupBy; statusFilter: TerminalOverviewStatusFilter; nodeFilter: string; projectFilter: string
}): boolean =>
  !(
    (filter.groupBy === 'status' && filter.statusFilter !== 'all') ||
    (filter.groupBy === 'node' && filter.nodeFilter !== 'all') ||
    (filter.groupBy === 'project' && filter.projectFilter !== 'all')
  )

const compareNodeIds = (a: string, b: string): number => (a === 'local' ? -1 : b === 'local' ? 1 : a.localeCompare(b))

export function buildTerminalProjectOptions(items: readonly TerminalListItem[], locale: HelmxLocale): TerminalProjectOption[] {
  const counts = new Map<string, number>()
  for (const item of items) { const k = resolveTerminalProjectKey(item); if (k !== '') counts.set(k, (counts.get(k) ?? 0) + 1) }
  const allKeys = Array.from(counts.keys())
  return allKeys
    .map((key) => ({ key, label: resolveTerminalProjectLabel(key, allKeys, locale), count: counts.get(key) ?? 0 }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key))
}

export function buildTerminalNodeOptions(items: readonly TerminalListItem[], nodeNames: ReadonlyMap<string, string>, locale: HelmxLocale): TerminalNodeOption[] {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.nodeId, (counts.get(item.nodeId) ?? 0) + 1)
  const localFallback = resolveLocalizedText(TERMINAL_COPY.localNode, locale)
  return Array.from(counts.entries())
    .sort(([a], [b]) => compareNodeIds(a, b))
    .map(([nodeId, count]) => ({ nodeId, label: nodeNames.get(nodeId) ?? (nodeId === 'local' ? localFallback : nodeId), count }))
}

function groupIntoMap<K>(items: readonly TerminalListItem[], keyOf: (item: TerminalListItem) => K): Map<K, TerminalListItem[]> {
  const map = new Map<K, TerminalListItem[]>()
  for (const item of items) {
    const k = keyOf(item)
    const list = map.get(k)
    if (list) list.push(item)
    else map.set(k, [item])
  }
  return map
}

export function groupTerminalItems(opts: {
  items: readonly TerminalListItem[]; groupBy: TerminalGroupBy; nodeNames: ReadonlyMap<string, string>
  nodeOnlineMap?: ReadonlyMap<string, boolean>; locale: HelmxLocale; allProjectKeys?: readonly string[]
}): TerminalGroupSection[] {
  const { items, groupBy, nodeNames, nodeOnlineMap, locale } = opts
  const sorted = sortTerminalsByCreatedAt(items)
  if (sorted.length === 0) return []
  if (groupBy === 'status') {
    const buckets = groupIntoMap(sorted, resolveTerminalStatusBucket)
    return STATUS_SECTION_ORDER.flatMap(([bucket, copyKey]) => {
      const groupItems = buckets.get(bucket)
      return groupItems?.length
        ? [{ key: `status:${bucket}`, kind: 'status' as const, bucket, label: resolveLocalizedText(TERMINAL_COPY[copyKey], locale), items: groupItems }]
        : []
    })
  }
  if (groupBy === 'node') {
    const localFallback = resolveLocalizedText(TERMINAL_COPY.localNode, locale)
    return Array.from(groupIntoMap(sorted, (i) => i.nodeId).entries())
      .sort(([a], [b]) => compareNodeIds(a, b))
      .map(([nodeId, groupItems]) => {
        const label = nodeNames.get(nodeId) ?? (nodeId === 'local' ? localFallback : nodeId)
        return {
          key: `node:${nodeId}`, kind: 'node', nodeId, nodeOnline: nodeOnlineMap ? nodeOnlineMap.get(nodeId) !== false : true,
          label, monoTitle: nodeId !== 'local' && label === nodeId, items: groupItems, createSeed: { nodeId },
        }
      })
  }
  const allProjectKeys = opts.allProjectKeys ?? collectTerminalProjectKeys(sorted)
  const prio = (list: readonly TerminalListItem[]): number => Math.min(...list.map((i) => STATUS_BUCKET_PRIORITY[resolveTerminalStatusBucket(i)]))
  const latest = (list: readonly TerminalListItem[]): number => Math.max(0, ...list.map((i) => i.createdAt))
  return Array.from(groupIntoMap(sorted, resolveTerminalProjectKey).entries())
    .sort(([a, itemsA], [b, itemsB]) => (a === '' && b !== '' ? 1 : b === '' && a !== '' ? -1 : prio(itemsA) - prio(itemsB) || latest(itemsB) - latest(itemsA) || a.localeCompare(b)))
    .map(([projectKey, groupItems]) => {
      const distinctNodes = new Set(groupItems.map((i) => i.nodeId))
      const soleNodeId = distinctNodes.size === 1 ? Array.from(distinctNodes)[0] : undefined
      return {
        key: `project:${projectKey === '' ? NO_PROJECT_KEY : projectKey}`, kind: 'project', projectKey,
        label: resolveTerminalProjectLabel(projectKey, allProjectKeys, locale),
        ...(projectKey !== '' ? { title: projectKey, createSeed: { cwd: projectKey, ...(soleNodeId !== undefined ? { nodeId: soleNodeId } : {}) } } : {}),
        items: groupItems,
      }
    })
}

export function resolveTerminalContextSummary(item: TerminalListItem): string | undefined {
  const s = item.agentSignal.summary?.trim() || item.foregroundCommand?.trim()
  if (s) return s
  if (item.processState === 'exited' && item.exitCode !== undefined && item.exitCode !== null) return `exit ${item.exitCode}`
  const err = item.errorMessage?.trim()
  return item.processState === 'error' && err ? err : undefined
}

export interface TerminalItemDisplay {
  status: TerminalStatusPresentation; bucket: TerminalStatusBucket; isAttention: boolean; isErrorTone: boolean
  presetName: string; nodeLabel: string; projectKey: string; projectLabel: string
  summaryText: string | undefined; recencyTs: number; relativeTime: string
}

/** Shared display derivation for both `TerminalSidebar` rows and `TerminalOverviewStage` cards. */
export function resolveTerminalItemDisplay(
  item: TerminalListItem,
  opts: { locale: HelmxLocale; now: number; localNodeLabel: string; nodeNames: ReadonlyMap<string, string>; presetNameById: ReadonlyMap<string, string>; allProjectKeys: readonly string[] },
): TerminalItemDisplay {
  const bucket = resolveTerminalStatusBucket(item)
  const projectKey = resolveTerminalProjectKey(item)
  const recencyTs = resolveTerminalRecencyTimestamp(item)
  return {
    status: resolveTerminalStatusPresentation(item, opts.locale),
    bucket, isAttention: bucket === 'attention', isErrorTone: isTerminalErrorTone(item),
    presetName: opts.presetNameById.get(item.presetId) ?? item.presetId,
    nodeLabel: opts.nodeNames.get(item.nodeId) ?? (item.nodeId === 'local' ? opts.localNodeLabel : item.nodeId),
    projectKey, projectLabel: projectKey !== '' ? resolveTerminalProjectLabel(projectKey, opts.allProjectKeys, opts.locale) : '',
    summaryText: resolveTerminalContextSummary(item), recencyTs, relativeTime: formatRelativeActivityTime(recencyTs, opts.locale, opts.now),
  }
}
