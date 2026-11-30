/**
 * Pure presentation & path helpers for DirectoryPickerModal (zero React imports — Fast Refresh safe).
 */
import {
  isAbsoluteTargetPath,
  pathRulesForShape,
  targetPathShape,
  type NodeDirectoryEntry,
  type NodeInfo,
  type TargetPlatform,
} from '@helmx/protocol/browser'
import { ApiClientError } from '../lib/api.js'

export interface DirectoryBreadcrumb {
  label: string
  path: string
}

export interface BrowseNodeTarget {
  nodeId: string
  isLocal: boolean
  isOffline: boolean
  isUnknown: boolean
  canBrowse: boolean
}

function stripNonRootTrailingSep(path: string, shape: 'posix' | 'win32'): string {
  if (shape === 'posix') {
    if (path === '/') return '/'
    const trimmed = path.replace(/\/+$/, '')
    return trimmed === '' ? '/' : trimmed
  }
  if (path === '\\') return '\\'
  if (/^[A-Za-z]:[\\/]?$/.test(path)) {
    return `${path[0]!.toUpperCase()}:\\`
  }
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(path)) {
    const clean = path.replace(/[\\/]+$/, '')
    return `${clean}\\`
  }
  const trimmed = path.replace(/[\\/]+$/, '')
  return trimmed === '' ? '\\' : trimmed
}

/** Split an absolute POSIX, Windows drive, or UNC directory path into clickable breadcrumbs. */
export function splitPathBreadcrumbs(path: string, platform?: TargetPlatform): DirectoryBreadcrumb[] {
  const trimmed = path.trim()
  if (trimmed === '') return []
  const shape = platform ?? targetPathShape(trimmed) ?? 'posix'
  const rules = pathRulesForShape(shape)
  const normalized = stripNonRootTrailingSep(rules.normalize(trimmed), shape)

  if (shape === 'posix') {
    const crumbs: DirectoryBreadcrumb[] = [{ label: '/', path: '/' }]
    if (normalized === '/') return crumbs
    const segments = normalized.slice(1).split('/').filter(Boolean)
    let acc = ''
    for (const seg of segments) {
      acc += `/${seg}`
      crumbs.push({ label: seg, path: acc })
    }
    return crumbs
  }

  const uncMatch = /^(\\\\[^\\/]+\\[^\\/]+)(?:\\(.*))?$/.exec(normalized)
  if (uncMatch) {
    const device = uncMatch[1]!
    const rootPath = `${device}\\`
    const crumbs: DirectoryBreadcrumb[] = [{ label: device, path: rootPath }]
    const tail = uncMatch[2] ?? ''
    if (tail === '') return crumbs
    const segments = tail.split(/[\\/]+/).filter(Boolean)
    let acc = device
    for (const seg of segments) {
      acc = `${acc}\\${seg}`
      crumbs.push({ label: seg, path: acc })
    }
    return crumbs
  }

  const driveMatch = /^([A-Za-z]:)[\\/]?(.*)$/.exec(normalized)
  if (driveMatch) {
    const driveRoot = `${driveMatch[1]!.toUpperCase()}\\`
    const crumbs: DirectoryBreadcrumb[] = [{ label: driveRoot, path: driveRoot }]
    const tail = driveMatch[2] ?? ''
    if (tail === '') return crumbs
    const segments = tail.split(/[\\/]+/).filter(Boolean)
    let acc = driveMatch[1]!.toUpperCase()
    for (const seg of segments) {
      acc = `${acc}\\${seg}`
      crumbs.push({ label: seg, path: acc })
    }
    return crumbs
  }

  return [{ label: normalized, path: normalized }]
}

/** Return up to `maxDepth` ancestor directory paths for missing-path initial fallback probing. */
export function ancestorPathsOf(path: string, platform?: TargetPlatform, maxDepth = 4): string[] {
  const trimmed = path.trim()
  if (trimmed === '' || !isAbsoluteTargetPath(trimmed)) return []
  const shape = platform ?? targetPathShape(trimmed) ?? 'posix'
  const rules = pathRulesForShape(shape)
  let current = stripNonRootTrailingSep(rules.normalize(trimmed), shape)
  const ancestors: string[] = []
  for (let i = 0; i < maxDepth; i += 1) {
    const next = stripNonRootTrailingSep(rules.dirname(current), shape)
    if (next === current) break
    ancestors.push(next)
    current = next
  }
  return ancestors
}

/** Filter directory entries by keyword and hidden-dot visibility (dot queries reveal hidden matches automatically). */
export function filterDirectoryEntries(
  entries: readonly NodeDirectoryEntry[],
  opts: { query: string; showHidden: boolean },
): { visible: NodeDirectoryEntry[]; hiddenCount: number } {
  const q = opts.query.trim().toLowerCase()
  const includeHidden = opts.showHidden || q.startsWith('.')
  let hiddenCount = 0
  const visible: NodeDirectoryEntry[] = []
  for (const entry of entries) {
    const isHidden = entry.name.startsWith('.')
    if (isHidden) hiddenCount += 1
    if (!includeHidden && isHidden) continue
    if (q !== '' && !entry.name.toLowerCase().includes(q)) continue
    visible.push(entry)
  }
  return { visible, hiddenCount }
}

/** True when a failed directory listing rejected because the path does not exist or is not a directory. */
export function isMissingDirectoryError(error: unknown): boolean {
  return error instanceof ApiClientError && (error.code === 'not_found' || error.code === 'not_directory')
}

/** Check whether the target compute node can currently be browsed in DirectoryPickerModal. */
export function resolveBrowseNodeTarget(rawNodeId: string, nodes: readonly NodeInfo[]): BrowseNodeTarget {
  const nodeId = rawNodeId.trim() || 'local'
  if (nodeId === 'local') {
    return { nodeId: 'local', isLocal: true, isOffline: false, isUnknown: false, canBrowse: true }
  }
  const node = nodes.find((n) => n.id === nodeId)
  if (!node) {
    return { nodeId, isLocal: false, isOffline: false, isUnknown: true, canBrowse: false }
  }
  if (!node.online) {
    return { nodeId, isLocal: false, isOffline: true, isUnknown: false, canBrowse: false }
  }
  return { nodeId, isLocal: false, isOffline: false, isUnknown: false, canBrowse: true }
}
