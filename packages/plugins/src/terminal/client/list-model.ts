/**
 * Pure grouping, filtering, and presentation helpers shared by the terminal sidebar
 * and `TerminalOverviewStage` (Fast Refresh safe — pure TS, no JSX).
 */
import { formatProjectPathLabel, normalizeProjectPathKey, resolveLocalizedText, type HelmxLocale, type StatusLightTone } from '@helmx/ui'
import {
  TERMINAL_COPY, TERMINAL_STATUS_FILTERS, statusForItem, formatRelativeActivityTime, resolveTerminalRecencyTimestamp, resolveTerminalStatusPresentation,
  type TerminalListItem, type TerminalOverviewStatusFilter, type TerminalPreset, sortTerminalsByCreatedAt,
} from './types.ts'

export type TerminalGroupBy = 'status' | 'project' | 'node'
export type TerminalStatusBucket = Exclude<TerminalOverviewStatusFilter, 'all'>
export interface TerminalCreateSeed { nodeId?: string; cwd?: string }
export interface TerminalGroupSection {
  key: string; kind: TerminalGroupBy; label: string; title?: string; bucket?: TerminalStatusBucket
  nodeId?: string; nodeOnline?: boolean; projectKey?: string; monoTitle?: boolean; items: TerminalListItem[]; createSeed?: TerminalCreateSeed
}
type TerminalStatusCounts = Record<TerminalOverviewStatusFilter, number>
export const statusFilters = Object.keys(TERMINAL_STATUS_FILTERS) as TerminalOverviewStatusFilter[]
const buckets = statusFilters.filter((value) => value !== 'all')

const VALID_GROUP_BY: ReadonlySet<string> = new Set<TerminalGroupBy>(['status', 'project', 'node'])
const NO_PROJECT_KEY = '__none__'
export const parsePersistedTerminalGroupBy = (raw: unknown): TerminalGroupBy | undefined =>
  typeof raw === 'string' && VALID_GROUP_BY.has(raw) ? (raw as TerminalGroupBy) : undefined

const isErrorStatus = (status: ReturnType<typeof statusForItem>): boolean =>
  status === 'offline' || status === 'error' || status === 'exit-failed'

export const resolveTerminalStatusBucket = (item: TerminalListItem) => statusBucket(statusForItem(item))

function statusBucket(status: ReturnType<typeof statusForItem>): TerminalStatusBucket {
  if (isErrorStatus(status) || status === 'blocked') return 'attention'
  if (status === 'starting' || status === 'working') return 'running'
  if (status === 'done' || status === 'exit-ok') return 'unread'
  return status === 'exited' ? 'exited' : 'idle'
}

export const resolveTerminalProjectKey = (item: Pick<TerminalListItem, 'cwd'>): string => normalizeProjectPathKey(item.cwd)

export const resolveTerminalProjectLabel = (projectKey: string, allProjectKeys: readonly string[], locale: HelmxLocale): string =>
  projectKey === '' ? resolveLocalizedText(TERMINAL_COPY.noProject, locale) : formatProjectPathLabel(projectKey, allProjectKeys)

export function resolveCollapsedTerminalGroupTone(groupItems: readonly TerminalListItem[]): StatusLightTone | null {
  let hasBlocked = false
  let hasUnread = false
  for (const item of groupItems) {
    const status = statusForItem(item)
    if (isErrorStatus(status)) return 'failed'
    if (status === 'blocked') hasBlocked = true
    else if (item.unreadAttention) hasUnread = true
  }
  return hasBlocked ? 'blocked' : hasUnread ? 'done' : null
}

export function computeTerminalStatusCounts(items: readonly TerminalListItem[]): TerminalStatusCounts {
  const counts: TerminalStatusCounts = { all: items.length, attention: 0, running: 0, unread: 0, idle: 0, exited: 0 }
  for (const item of items) counts[resolveTerminalStatusBucket(item)] += 1
  return counts
}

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

export const matchesScope = (item: TerminalListItem, node: string, project: string): boolean =>
  (node === 'all' || node === item.nodeId) && (project === 'all' || project === resolveTerminalProjectKey(item))

const compareNodeIds = (a: string, b: string): number => (a === 'local' ? -1 : b === 'local' ? 1 : a.localeCompare(b))

export interface TerminalCollection {
  items: readonly TerminalListItem[]
  presets: readonly TerminalPreset[]
  nodeNames: ReadonlyMap<string, string>
  nodeOnlineMap?: ReadonlyMap<string, boolean>
  groupBy: TerminalGroupBy
  searchQuery: string
  collapsedGroups: Readonly<Record<string, boolean>>
  onToggleGroup: (groupKey: string) => void
}

const projectKeys = (items: readonly TerminalListItem[]) => [...new Set(items.map(resolveTerminalProjectKey).filter(Boolean))]
const nodeLabel = (names: ReadonlyMap<string, string>, id: string, locale: HelmxLocale) =>
  names.get(id) ?? (id === 'local' ? resolveLocalizedText(TERMINAL_COPY.localNode, locale) : id)

export function terminalFilterOptions(items: readonly TerminalListItem[], names: ReadonlyMap<string, string>, locale: HelmxLocale) {
  const keys = projectKeys(items)
  const projectOptions = keys.map((value) => ({ value, label: resolveTerminalProjectLabel(value, keys, locale) }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value))
  const nodeOptions = [...new Set(items.map((i) => i.nodeId))].sort(compareNodeIds).map((value) => ({ value, label: nodeLabel(names, value, locale) }))
  return { nodeOptions, projectOptions }
}

export function buildTerminalCollection(
  { items, presets, nodeNames, nodeOnlineMap, groupBy, searchQuery }: TerminalCollection,
  locale: HelmxLocale, node = 'all', project = 'all', status: TerminalOverviewStatusFilter = 'all',
) {
  const presetNameById = new Map(presets.map((p) => [p.id, p.name]))
  const allProjectKeys = projectKeys(items)
  const filtered = sortTerminalsByCreatedAt(items.filter((item) => matchesScope(item, node, project) &&
    (status === 'all' || resolveTerminalStatusBucket(item) === status) && matchesTerminalSearch(item, searchQuery, nodeNames, presetNameById)))
  const showSectionHeaders = { status, node, project }[groupBy] === 'all'
  const labels = { locale, nodeNames, allProjectKeys, presetNameById }
  return {
    filtered, showSectionHeaders, searchActive: searchQuery.trim() !== '',
    groups: showSectionHeaders ? groupTerminalItems(labels, filtered, groupBy, nodeOnlineMap) : [],
    display: (item: TerminalListItem, now: number) => resolveTerminalItemDisplay(item, labels, now),
  }
}

interface TerminalLabels {
  locale: HelmxLocale
  nodeNames: ReadonlyMap<string, string>
  allProjectKeys: readonly string[]
  presetNameById: ReadonlyMap<string, string>
}

function groupTerminalItems(
  { locale, nodeNames, allProjectKeys }: TerminalLabels, sorted: readonly TerminalListItem[], groupBy: TerminalGroupBy, nodeOnlineMap?: ReadonlyMap<string, boolean>,
): TerminalGroupSection[] {
  if (sorted.length === 0) return []
  const grouped = new Map<string, TerminalListItem[]>()
  for (const item of sorted) {
    const key = groupBy === 'status' ? resolveTerminalStatusBucket(item) : groupBy === 'node' ? item.nodeId : resolveTerminalProjectKey(item)
    const rows = grouped.get(key)
    if (rows) rows.push(item)
    else grouped.set(key, [item])
  }
  if (groupBy === 'status') {
    return buckets.flatMap((bucket) => {
      const groupItems = grouped.get(bucket)
      return groupItems?.length
        ? [{ key: `status:${bucket}`, kind: 'status' as const, bucket, label: resolveLocalizedText(TERMINAL_STATUS_FILTERS[bucket], locale), items: groupItems }]
        : []
    })
  }
  if (groupBy === 'node') {
    return [...grouped]
      .sort(([a], [b]) => compareNodeIds(a, b))
      .map(([nodeId, groupItems]) => {
        const label = nodeLabel(nodeNames, nodeId, locale)
        return {
          key: `node:${nodeId}`, kind: 'node', nodeId, nodeOnline: nodeOnlineMap?.get(nodeId) !== false,
          label, monoTitle: nodeId !== 'local' && label === nodeId, items: groupItems, createSeed: { nodeId },
        }
      })
  }
  const prio = (list: readonly TerminalListItem[]): number => Math.min(...list.map((i) => buckets.indexOf(resolveTerminalStatusBucket(i))))
  const latest = (list: readonly TerminalListItem[]): number => Math.max(0, ...list.map((i) => i.createdAt))
  return [...grouped]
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

function resolveTerminalItemDisplay(item: TerminalListItem, labels: TerminalLabels, now: number) {
  const { locale, nodeNames, presetNameById, allProjectKeys } = labels
  const status = statusForItem(item)
  const bucket = statusBucket(status)
  const projectKey = resolveTerminalProjectKey(item)
  const recencyTs = resolveTerminalRecencyTimestamp(item)
  return {
    status: resolveTerminalStatusPresentation(item, locale, status),
    bucket, isAttention: bucket === 'attention', isErrorTone: isErrorStatus(status), quiet: bucket === 'idle' || bucket === 'exited',
    presetName: presetNameById.get(item.presetId) ?? item.presetId,
    nodeLabel: nodeLabel(nodeNames, item.nodeId, locale),
    projectKey, projectLabel: projectKey !== '' ? resolveTerminalProjectLabel(projectKey, allProjectKeys, locale) : '',
    summaryText: resolveTerminalContextSummary(item), recencyTs, relativeTime: formatRelativeActivityTime(recencyTs, locale, now),
  }
}
