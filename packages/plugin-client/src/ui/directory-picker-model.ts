/**
 * Pure presentation, copy, path, and initial-probe helpers for
 * `DirectoryPickerModal` and `DirectoryInput` (zero React/DOM imports — Fast Refresh safe).
 */
import {
  isAbsoluteTargetPath,
  pathRulesForShape,
  targetPathShape,
  type HelmxLocale,
  type NodeDirectoryEntry,
  type NodeDirectoryListing,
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

export function resolveDirectoryPickerCopy(locale: HelmxLocale): DirectoryPickerCopy {
  return locale === 'zh-CN' ? ZH_CN_DIRECTORY_PICKER_COPY : DEFAULT_DIRECTORY_PICKER_COPY
}

export function mergeDirectoryPickerCopy(
  base: DirectoryPickerCopy,
  override?: Partial<DirectoryPickerCopy>,
): DirectoryPickerCopy {
  return override === undefined ? base : { ...base, ...override }
}

export function formatDirectoryPickerCopy(text: string, params: Record<string, string | number>): string {
  let out = text
  for (const [key, value] of Object.entries(params)) {
    out = out.replaceAll(`{${key}}`, String(value))
  }
  return out
}

export function isTildeOrAbsolutePath(path: string): boolean {
  return path === '~' || path.startsWith('~/') || path.startsWith('~\\') || isAbsoluteTargetPath(path)
}

function stripNonRootTrailingSep(path: string, shape: 'posix' | 'win32'): string {
  if (shape === 'posix') {
    if (path === '/') return '/'
    return path.replace(/\/+$/, '') || '/'
  }
  if (path === '\\') return '\\'
  if (/^[A-Za-z]:[\\/]?$/.test(path)) return `${path[0]!.toUpperCase()}:\\`
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(path)) return `${path.replace(/[\\/]+$/, '')}\\`
  return path.replace(/[\\/]+$/, '') || '\\'
}

function appendWindowsTail(crumbs: DirectoryBreadcrumb[], prefix: string, tail: string): DirectoryBreadcrumb[] {
  if (tail === '') return crumbs
  let acc = prefix
  for (const seg of tail.split(/[\\/]+/).filter(Boolean)) {
    acc = `${acc}\\${seg}`
    crumbs.push({ label: seg, path: acc })
  }
  return crumbs
}

/** Split an absolute POSIX, Windows drive, or UNC directory path into clickable breadcrumbs. */
export function splitPathBreadcrumbs(path: string, platform?: TargetPlatform): DirectoryBreadcrumb[] {
  const trimmed = path.trim()
  if (trimmed === '') return []
  const shape = platform ?? targetPathShape(trimmed) ?? 'posix'
  const normalized = stripNonRootTrailingSep(pathRulesForShape(shape).normalize(trimmed), shape)

  if (shape === 'posix') {
    const crumbs: DirectoryBreadcrumb[] = [{ label: '/', path: '/' }]
    if (normalized === '/') return crumbs
    let acc = ''
    for (const seg of normalized.slice(1).split('/').filter(Boolean)) {
      acc += `/${seg}`
      crumbs.push({ label: seg, path: acc })
    }
    return crumbs
  }

  const uncMatch = /^(\\\\[^\\/]+\\[^\\/]+)(?:\\(.*))?$/.exec(normalized)
  if (uncMatch) {
    const device = uncMatch[1]!
    return appendWindowsTail([{ label: device, path: `${device}\\` }], device, uncMatch[2] ?? '')
  }

  const driveMatch = /^([A-Za-z]:)[\\/]?(.*)$/.exec(normalized)
  if (driveMatch) {
    const drive = driveMatch[1]!.toUpperCase()
    return appendWindowsTail([{ label: `${drive}\\`, path: `${drive}\\` }], drive, driveMatch[2] ?? '')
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

export function isFileDirectoryEntry(entry: Pick<NodeDirectoryEntry, 'kind'>): boolean {
  return entry.kind === 'file'
}

export function isNotDirectoryError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'not_directory'
}

export function isMissingDirectoryError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === 'not_found' || code === 'not_directory'
}

export function findMatchingFileEntry(
  entries: readonly NodeDirectoryEntry[],
  targetPath: string,
  platform?: TargetPlatform,
): NodeDirectoryEntry | undefined {
  const trimmed = targetPath.trim()
  if (trimmed === '') return undefined
  const shape = platform ?? targetPathShape(trimmed) ?? 'posix'
  const rules = pathRulesForShape(shape)
  const normalizeCmp = (raw: string): string => {
    const norm = stripNonRootTrailingSep(rules.normalize(raw), shape)
    return shape === 'win32' ? norm.toLowerCase() : norm
  }
  const targetCmp = normalizeCmp(trimmed)
  return entries.find((entry) => isFileDirectoryEntry(entry) && normalizeCmp(entry.path) === targetCmp)
}

export interface InitialDirectoryProbeResult {
  readonly listing: NodeDirectoryListing
  readonly fellBackFrom?: string
  readonly matchedFilePath?: string
  readonly matchedFileHidden?: boolean
}

/**
 * Probe an initial directory/file path on modal open: tries `initialPath` first,
 * walks up at most 4 missing ancestors (silently matching a regular file in
 * `isFileMode`), and falls back honestly to node home (`list(undefined)`).
 */
export async function resolveInitialDirectoryProbe(
  initialPath: string | undefined,
  opts: {
    readonly isFileMode: boolean
    readonly list: (path?: string) => Promise<NodeDirectoryListing>
  },
): Promise<InitialDirectoryProbeResult> {
  const trimmed = initialPath?.trim()
  if (!trimmed || !isTildeOrAbsolutePath(trimmed)) {
    return { listing: await opts.list(undefined) }
  }
  const candidates = [trimmed, ...ancestorPathsOf(trimmed).slice(0, 4)]
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!
    try {
      const listing = await opts.list(candidate)
      if (i === 0) return { listing }
      const matched = opts.isFileMode ? findMatchingFileEntry(listing.entries, trimmed, listing.platform) : undefined
      return {
        listing,
        ...(matched !== undefined
          ? { matchedFilePath: matched.path, matchedFileHidden: matched.name.startsWith('.') }
          : { fellBackFrom: trimmed }),
      }
    } catch (error) {
      const isSoftMiss = isMissingDirectoryError(error) || (i === 0 && opts.isFileMode && isNotDirectoryError(error))
      if (!isSoftMiss) throw error
    }
  }
  return { listing: await opts.list(undefined), fellBackFrom: trimmed }
}

function makeBrowseNodeTarget(nodeId: string, status: BrowseNodeStatus): BrowseNodeTarget {
  return {
    nodeId,
    status,
    isLocal: nodeId === 'local',
    isUnavailable: status === 'unavailable',
    isLoading: status === 'loading',
    isOffline: status === 'offline',
    isUnknown: status === 'unknown',
    canBrowse: status === 'ready',
  }
}

export function resolveBrowseNodeTarget(
  rawNodeId: string,
  nodes: readonly NodeInfo[] | undefined,
  opts?: ResolveBrowseNodeTargetOptions,
): BrowseNodeTarget {
  const nodeId = rawNodeId.trim() || 'local'
  if (opts?.hasListDirs === false) return makeBrowseNodeTarget(nodeId, 'unavailable')
  if (nodeId === 'local') return makeBrowseNodeTarget('local', 'ready')
  if (nodes === undefined) return makeBrowseNodeTarget(nodeId, 'loading')
  const node = nodes.find((n) => n.id === nodeId)
  if (!node) return makeBrowseNodeTarget(nodeId, 'unknown')
  return makeBrowseNodeTarget(nodeId, node.online ? 'ready' : 'offline')
}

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
