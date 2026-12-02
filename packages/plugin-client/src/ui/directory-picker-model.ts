/**
 * Pure presentation, copy, and path helpers for `DirectoryPickerModal` and
 * `DirectoryInput` (zero React/DOM imports — Fast Refresh safe).
 */
import {
  isAbsoluteTargetPath,
  pathRulesForShape,
  targetPathShape,
  type HelmxLocale,
  type NodeDirectoryEntry,
  type NodeInfo,
  type TargetPlatform,
} from '@helmx/protocol/browser'

export interface DirectoryBreadcrumb {
  label: string
  path: string
}

export type DirectoryPickerMode = 'directory' | 'file'

export type BrowseNodeStatus = 'ready' | 'unavailable' | 'loading' | 'offline' | 'unknown'

export interface BrowseNodeTarget {
  nodeId: string
  status: BrowseNodeStatus
  isLocal: boolean
  isUnavailable: boolean
  isLoading: boolean
  isOffline: boolean
  isUnknown: boolean
  canBrowse: boolean
}

export interface ResolveBrowseNodeTargetOptions {
  /** Whether directory listing capability (`listNodeDirs`) is available (default: true). */
  hasListDirs?: boolean
}

export interface DirectoryPickerCopy {
  title: string
  up: string
  home: string
  go: string
  pathInputAria: string
  pathInputPlaceholder: string
  breadcrumbsAria: string
  filterAria: string
  filterPlaceholder: string
  hiddenToggle: string
  showHidden: string
  symlinkBadge: string
  pickRow: string
  confirm: string
  cancel: string
  refresh: string
  loading: string
  retry: string
  browse: string
  browseAria: string
  listAria: string
  loadFailed: string
  noMatchTitle: string
  noMatchDesc: string
  onlyHiddenTitle: string
  onlyHiddenDesc: string
  emptyTitle: string
  emptyDesc: string
  fallbackNotice: string
  truncatedNotice: string
  nodeOfflineTooltip: string
  nodeUnknownTooltip: string
  nodeLoadingTooltip: string
  nodeUnavailableTooltip: string
  titleFile: string
  confirmFile: string
  browseFileAria: string
  filterPlaceholderFile: string
  hiddenToggleFile: string
  showHiddenFile: string
  listAriaFile: string
  noMatchFileTitle: string
  onlyHiddenFileTitle: string
  onlyHiddenFileDesc: string
  emptyFileTitle: string
  emptyFileDesc: string
  truncatedFileNotice: string
}

export const DEFAULT_DIRECTORY_PICKER_COPY: Readonly<DirectoryPickerCopy> = Object.freeze({
  title: 'Select working directory',
  up: 'Parent directory',
  home: 'Home directory',
  go: 'Open path',
  pathInputAria: 'Directory path',
  pathInputPlaceholder: 'Enter an absolute path or ~',
  breadcrumbsAria: 'Directory breadcrumbs',
  filterAria: 'Filter subdirectories',
  filterPlaceholder: 'Filter folders in this directory…',
  hiddenToggle: 'Hidden',
  showHidden: 'Show hidden folders',
  symlinkBadge: 'Symlink',
  pickRow: 'Use',
  confirm: 'Select this directory',
  cancel: 'Cancel',
  refresh: 'Refresh',
  loading: 'Loading…',
  retry: 'Retry',
  browse: 'Browse',
  browseAria: 'Browse directory',
  listAria: 'Subdirectories',
  loadFailed: 'Failed to load directory',
  noMatchTitle: 'No matching folders',
  noMatchDesc: 'Try another filter keyword or clear the filter box.',
  onlyHiddenTitle: 'Only hidden directories here',
  onlyHiddenDesc: '{count} hidden folder(s) are omitted. Toggle Hidden to inspect them.',
  emptyTitle: 'No subdirectories',
  emptyDesc: 'You can still select the current directory below.',
  fallbackNotice: '"{requested}" was not found; showing "{resolved}" instead.',
  truncatedNotice: 'Directory listing truncated to the first {count} subdirectories; enter a full path above to jump deeper.',
  nodeOfflineTooltip: 'Target node {nodeId} is offline; enter the path manually or wait until it reconnects',
  nodeUnknownTooltip: 'Target node {nodeId} is unknown; enter the path manually',
  nodeLoadingTooltip: 'Loading target node {nodeId} status…',
  nodeUnavailableTooltip: 'Directory browsing is unavailable in this host; enter the path manually',
  titleFile: 'Select file',
  confirmFile: 'Select this file',
  browseFileAria: 'Browse file',
  filterPlaceholderFile: 'Filter files and folders…',
  hiddenToggleFile: 'Hidden',
  showHiddenFile: 'Show hidden items',
  listAriaFile: 'Folders and files',
  noMatchFileTitle: 'No matching files or folders',
  onlyHiddenFileTitle: 'Only hidden items here',
  onlyHiddenFileDesc: '{count} hidden item(s) are omitted. Toggle Hidden to inspect them.',
  emptyFileTitle: 'No files or subdirectories',
  emptyFileDesc: 'Navigate to another directory or enter a file path above.',
  truncatedFileNotice: 'Listing truncated to the first {count} entries; enter a full path above to jump directly.',
})

export const ZH_CN_DIRECTORY_PICKER_COPY: Readonly<DirectoryPickerCopy> = Object.freeze({
  title: '选择工作目录',
  up: '上一级目录',
  home: '主目录',
  go: '前往路径',
  pathInputAria: '目录路径',
  pathInputPlaceholder: '输入绝对路径或 ~',
  breadcrumbsAria: '目录路径导航',
  filterAria: '筛选子目录',
  filterPlaceholder: '筛选当前目录中的文件夹…',
  hiddenToggle: '隐藏目录',
  showHidden: '显示隐藏目录',
  symlinkBadge: '软链接',
  pickRow: '选择',
  confirm: '选择此目录',
  cancel: '取消',
  refresh: '刷新',
  loading: '加载中…',
  retry: '重试',
  browse: '浏览',
  browseAria: '浏览目录',
  listAria: '子目录列表',
  loadFailed: '加载目录失败',
  noMatchTitle: '没有匹配的文件夹',
  noMatchDesc: '尝试更换筛选关键词或清空筛选框。',
  onlyHiddenTitle: '此目录下仅有隐藏目录',
  onlyHiddenDesc: '已隐藏 {count} 个以点开头的目录，可开启「隐藏目录」查看。',
  emptyTitle: '暂无子目录',
  emptyDesc: '可直接点击下方按钮选择当前目录。',
  fallbackNotice: '未找到「{requested}」，已定位到「{resolved}」。',
  truncatedNotice: '目录条目过多，仅展示前 {count} 个子目录；可在上方直接输入完整路径跳转。',
  nodeOfflineTooltip: '目标节点 {nodeId} 当前离线，请直接输入路径或等待节点上线后再浏览',
  nodeUnknownTooltip: '目标节点 {nodeId} 未登记，请直接输入路径',
  nodeLoadingTooltip: '正在加载目标节点 {nodeId} 状态…',
  nodeUnavailableTooltip: '当前环境暂不支持目录浏览，请直接输入路径',
  titleFile: '选择文件',
  confirmFile: '选择此文件',
  browseFileAria: '浏览文件',
  filterPlaceholderFile: '筛选当前目录中的文件与文件夹…',
  hiddenToggleFile: '隐藏项',
  showHiddenFile: '显示隐藏项',
  listAriaFile: '目录与文件列表',
  noMatchFileTitle: '没有匹配的文件或文件夹',
  onlyHiddenFileTitle: '此目录下仅有隐藏项',
  onlyHiddenFileDesc: '已隐藏 {count} 个以点开头的项，可开启「隐藏项」查看。',
  emptyFileTitle: '暂无文件或子目录',
  emptyFileDesc: '可切换到其他目录，或直接在上方输入文件路径。',
  truncatedFileNotice: '目录条目过多，仅展示前 {count} 项；可在上方直接输入完整路径跳转。',
})

/** Resolve built-in SDK copy for directory picker controls by locale (reads no React context). */
export function resolveDirectoryPickerCopy(locale: HelmxLocale): DirectoryPickerCopy {
  return locale === 'zh-CN' ? ZH_CN_DIRECTORY_PICKER_COPY : DEFAULT_DIRECTORY_PICKER_COPY
}

/** Merge base directory-picker copy with partial caller overrides cleanly. */
export function mergeDirectoryPickerCopy(
  base: DirectoryPickerCopy,
  override?: Partial<DirectoryPickerCopy>,
): DirectoryPickerCopy {
  if (override === undefined) return base
  return { ...base, ...override }
}

/** Interpolate `{key}` placeholders in a directory-picker copy string. */
export function formatDirectoryPickerCopy(text: string, params: Record<string, string | number>): string {
  let out = text
  for (const [key, value] of Object.entries(params)) {
    out = out.replaceAll(`{${key}}`, String(value))
  }
  return out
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

/** True when a directory listing entry represents a regular file (or symlink to a file). */
export function isFileDirectoryEntry(entry: Pick<NodeDirectoryEntry, 'kind'>): boolean {
  return entry.kind === 'file'
}

/** True when a failed directory listing rejected specifically because the target path is not a directory. */
export function isNotDirectoryError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  return (error as { code?: unknown }).code === 'not_directory'
}

/** True when a failed directory listing rejected because the path does not exist or is not a directory. */
export function isMissingDirectoryError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === 'not_found' || code === 'not_directory'
}

/** Find an existing file entry inside `entries` matching `targetPath` after platform normalization. */
export function findMatchingFileEntry(
  entries: readonly NodeDirectoryEntry[],
  targetPath: string,
  platform?: TargetPlatform,
): NodeDirectoryEntry | undefined {
  const trimmed = targetPath.trim()
  if (trimmed === '') return undefined
  const shape = platform ?? targetPathShape(trimmed) ?? 'posix'
  const rules = pathRulesForShape(shape)
  const normalizedTarget = stripNonRootTrailingSep(rules.normalize(trimmed), shape)
  const targetCmp = shape === 'win32' ? normalizedTarget.toLowerCase() : normalizedTarget
  for (const entry of entries) {
    if (!isFileDirectoryEntry(entry)) continue
    const normalizedEntry = stripNonRootTrailingSep(rules.normalize(entry.path), shape)
    const entryCmp = shape === 'win32' ? normalizedEntry.toLowerCase() : normalizedEntry
    if (entryCmp === targetCmp) return entry
  }
  return undefined
}

/**
 * Evaluate whether the target compute node can currently be browsed, honestly
 * distinguishing host capability absence (`unavailable`) and initial node-list
 * loading (`loading`) from `offline` and `unknown`.
 */
export function resolveBrowseNodeTarget(
  rawNodeId: string,
  nodes: readonly NodeInfo[] | undefined,
  opts?: ResolveBrowseNodeTargetOptions,
): BrowseNodeTarget {
  const nodeId = rawNodeId.trim() || 'local'
  const isLocal = nodeId === 'local'
  if (opts?.hasListDirs === false) {
    return {
      nodeId,
      status: 'unavailable',
      isLocal,
      isUnavailable: true,
      isLoading: false,
      isOffline: false,
      isUnknown: false,
      canBrowse: false,
    }
  }
  if (isLocal) {
    return {
      nodeId: 'local',
      status: 'ready',
      isLocal: true,
      isUnavailable: false,
      isLoading: false,
      isOffline: false,
      isUnknown: false,
      canBrowse: true,
    }
  }
  if (nodes === undefined) {
    return {
      nodeId,
      status: 'loading',
      isLocal: false,
      isUnavailable: false,
      isLoading: true,
      isOffline: false,
      isUnknown: false,
      canBrowse: false,
    }
  }
  const node = nodes.find((n) => n.id === nodeId)
  if (!node) {
    return {
      nodeId,
      status: 'unknown',
      isLocal: false,
      isUnavailable: false,
      isLoading: false,
      isOffline: false,
      isUnknown: true,
      canBrowse: false,
    }
  }
  if (!node.online) {
    return {
      nodeId,
      status: 'offline',
      isLocal: false,
      isUnavailable: false,
      isLoading: false,
      isOffline: true,
      isUnknown: false,
      canBrowse: false,
    }
  }
  return {
    nodeId,
    status: 'ready',
    isLocal: false,
    isUnavailable: false,
    isLoading: false,
    isOffline: false,
    isUnknown: false,
    canBrowse: true,
  }
}

/** Resolve the tooltip text for a directory browse trigger from its resolved node target state. */
export function resolveBrowseNodeTooltip(
  target: BrowseNodeTarget,
  copy: Pick<
    DirectoryPickerCopy,
    'browseAria' | 'nodeOfflineTooltip' | 'nodeUnknownTooltip' | 'nodeLoadingTooltip' | 'nodeUnavailableTooltip'
  >,
  readyLabel?: string,
): string {
  switch (target.status) {
    case 'unavailable':
      return copy.nodeUnavailableTooltip
    case 'loading':
      return formatDirectoryPickerCopy(copy.nodeLoadingTooltip, { nodeId: target.nodeId })
    case 'offline':
      return formatDirectoryPickerCopy(copy.nodeOfflineTooltip, { nodeId: target.nodeId })
    case 'unknown':
      return formatDirectoryPickerCopy(copy.nodeUnknownTooltip, { nodeId: target.nodeId })
    case 'ready':
      return readyLabel ?? copy.browseAria
  }
}
