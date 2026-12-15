/**
 * Pure presentation, copy, path, and initial-probe helpers for `DirectoryPickerModal` and `DirectoryInput`.
 * Zero React/DOM imports — Fast Refresh safe.
 */
import {
  isAbsoluteTargetPath, pathRulesForShape, targetPathShape,
  type HelmxLocale, type NodeDirectoryEntry, type NodeDirectoryListing, type NodeInfo, type TargetPlatform,
} from '@helmx/protocol/browser'
import { createScopedCopy, formatCopyTemplate, type ScopedCopyStrings } from '../internal/scoped-copy.js'

export interface DirectoryBreadcrumb { label: string; path: string }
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

export interface ResolveBrowseNodeTargetOptions { hasListDirs?: boolean }

const DIRECTORY_PICKER_COPY_ENTRIES = {
  title: ['Select working directory', '选择工作目录'],
  up: ['Parent directory', '上一级目录'],
  home: ['Home directory', '主目录'],
  go: ['Open path', '前往路径'],
  pathInputAria: ['Directory path', '目录路径'],
  pathInputPlaceholder: ['Enter an absolute path or ~', '输入绝对路径或 ~'],
  breadcrumbsAria: ['Directory breadcrumbs', '目录路径导航'],
  filterAria: ['Filter subdirectories', '筛选子目录'],
  filterPlaceholder: ['Filter folders in this directory…', '筛选当前目录中的文件夹…'],
  hiddenToggle: ['Hidden', '隐藏目录'],
  showHidden: ['Show hidden folders', '显示隐藏目录'],
  symlinkBadge: ['Symlink', '软链接'],
  pickRow: ['Use', '选择'],
  confirm: ['Select this directory', '选择此目录'],
  cancel: ['Cancel', '取消'],
  refresh: ['Refresh', '刷新'],
  loading: ['Loading…', '加载中…'],
  retry: ['Retry', '重试'],
  browse: ['Browse', '浏览'],
  browseAria: ['Browse directory', '浏览目录'],
  listAria: ['Subdirectories', '子目录列表'],
  loadFailed: ['Failed to load directory', '加载目录失败'],
  noMatchTitle: ['No matching folders', '没有匹配的文件夹'],
  noMatchDesc: ['Try another filter keyword or clear the filter box.', '尝试更换筛选关键词或清空筛选框。'],
  onlyHiddenTitle: ['Only hidden directories here', '此目录下仅有隐藏目录'],
  onlyHiddenDesc: ['{count} hidden folder(s) are omitted. Toggle Hidden to inspect them.', '已隐藏 {count} 个以点开头的目录，可开启「隐藏目录」查看。'],
  emptyTitle: ['No subdirectories', '暂无子目录'],
  emptyDesc: ['You can still select the current directory below.', '可直接点击下方按钮选择当前目录。'],
  fallbackNotice: ['"{requested}" was not found; showing "{resolved}" instead.', '未找到「{requested}」，已定位到「{resolved}」。'],
  truncatedNotice: ['Directory listing truncated to the first {count} subdirectories; enter a full path above to jump deeper.', '目录条目过多，仅展示前 {count} 个子目录；可在上方直接输入完整路径跳转。'],
  nodeOfflineTooltip: ['Target node {nodeId} is offline; enter the path manually or wait until it reconnects', '目标节点 {nodeId} 当前离线，请直接输入路径或等待节点上线后再浏览'],
  nodeUnknownTooltip: ['Target node {nodeId} is unknown; enter the path manually', '目标节点 {nodeId} 未登记，请直接输入路径'],
  nodeLoadingTooltip: ['Loading target node {nodeId} status…', '正在加载目标节点 {nodeId} 状态…'],
  nodeUnavailableTooltip: ['Directory browsing is unavailable in this host; enter the path manually', '当前环境暂不支持目录浏览，请直接输入路径'],
  titleFile: ['Select file', '选择文件'],
  confirmFile: ['Select this file', '选择此文件'],
  browseFileAria: ['Browse file', '浏览文件'],
  filterPlaceholderFile: ['Filter files and folders…', '筛选当前目录中的文件与文件夹…'],
  hiddenToggleFile: ['Hidden', '隐藏项'],
  showHiddenFile: ['Show hidden items', '显示隐藏项'],
  listAriaFile: ['Folders and files', '目录与文件列表'],
  noMatchFileTitle: ['No matching files or folders', '没有匹配的文件或文件夹'],
  onlyHiddenFileTitle: ['Only hidden items here', '此目录下仅有隐藏项'],
  onlyHiddenFileDesc: ['{count} hidden item(s) are omitted. Toggle Hidden to inspect them.', '已隐藏 {count} 个以点开头的项，可开启「隐藏项」查看。'],
  emptyFileTitle: ['No files or subdirectories', '暂无文件或子目录'],
  emptyFileDesc: ['Navigate to another directory or enter a file path above.', '可切换到其他目录，或直接在上方输入文件路径。'],
  truncatedFileNotice: ['Listing truncated to the first {count} entries; enter a full path above to jump directly.', '目录条目过多，仅展示前 {count} 项；可在上方直接输入完整路径跳转。'],
} as const

export type DirectoryPickerCopy = ScopedCopyStrings<typeof DIRECTORY_PICKER_COPY_ENTRIES>

export const DIRECTORY_PICKER_COPY = createScopedCopy(DIRECTORY_PICKER_COPY_ENTRIES)
export const DEFAULT_DIRECTORY_PICKER_COPY: Readonly<DirectoryPickerCopy> = DIRECTORY_PICKER_COPY.en
export const ZH_CN_DIRECTORY_PICKER_COPY: Readonly<DirectoryPickerCopy> = DIRECTORY_PICKER_COPY.zhCN
export const resolveDirectoryPickerCopy = (locale: HelmxLocale): DirectoryPickerCopy => DIRECTORY_PICKER_COPY.resolve(locale)
export const mergeDirectoryPickerCopy = (base: DirectoryPickerCopy, override?: Partial<DirectoryPickerCopy>): DirectoryPickerCopy =>
  DIRECTORY_PICKER_COPY.merge(base, override)
export const formatDirectoryPickerCopy = formatCopyTemplate

export const isTildeOrAbsolutePath = (path: string): boolean =>
  path === '~' || path.startsWith('~/') || path.startsWith('~\\') || isAbsoluteTargetPath(path)

function stripNonRootTrailingSep(path: string, shape: 'posix' | 'win32'): string {
  if (shape === 'posix') return path === '/' ? '/' : path.replace(/\/+$/, '') || '/'
  if (path === '\\') return '\\'
  if (/^[A-Za-z]:[\\/]?$/.test(path)) return `${path[0]!.toUpperCase()}:\\`
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(path)) return `${path.replace(/[\\/]+$/, '')}\\`
  return path.replace(/[\\/]+$/, '') || '\\'
}

function appendWindowsTail(crumbs: DirectoryBreadcrumb[], prefix: string, tail: string): DirectoryBreadcrumb[] {
  let acc = prefix
  for (const seg of tail.split(/[\\/]+/).filter(Boolean)) crumbs.push({ label: seg, path: (acc = `${acc}\\${seg}`) })
  return crumbs
}

export function splitPathBreadcrumbs(path: string, platform?: TargetPlatform): DirectoryBreadcrumb[] {
  const trimmed = path.trim()
  if (trimmed === '') return []
  const shape = platform ?? targetPathShape(trimmed) ?? 'posix'
  const normalized = stripNonRootTrailingSep(pathRulesForShape(shape).normalize(trimmed), shape)
  if (shape === 'posix') {
    const crumbs: DirectoryBreadcrumb[] = [{ label: '/', path: '/' }]
    if (normalized === '/') return crumbs
    let acc = ''
    for (const seg of normalized.slice(1).split('/').filter(Boolean)) crumbs.push({ label: seg, path: (acc += `/${seg}`) })
    return crumbs
  }
  const uncMatch = /^(\\\\[^\\/]+\\[^\\/]+)(?:\\(.*))?$/.exec(normalized)
  if (uncMatch) return appendWindowsTail([{ label: uncMatch[1]!, path: `${uncMatch[1]!}\\` }], uncMatch[1]!, uncMatch[2] ?? '')
  const driveMatch = /^([A-Za-z]:)[\\/]?(.*)$/.exec(normalized)
  if (driveMatch) {
    const drive = driveMatch[1]!.toUpperCase()
    return appendWindowsTail([{ label: `${drive}\\`, path: `${drive}\\` }], drive, driveMatch[2] ?? '')
  }
  return [{ label: normalized, path: normalized }]
}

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
    ancestors.push((current = next))
  }
  return ancestors
}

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
    if ((!includeHidden && isHidden) || (q !== '' && !entry.name.toLowerCase().includes(q))) continue
    visible.push(entry)
  }
  return { visible, hiddenCount }
}

export const isFileDirectoryEntry = (entry: Pick<NodeDirectoryEntry, 'kind'>): boolean => entry.kind === 'file'
export const isNotDirectoryError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'not_directory'
export const isMissingDirectoryError = (error: unknown): boolean => {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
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

export async function resolveInitialDirectoryProbe(
  initialPath: string | undefined,
  opts: { readonly isFileMode: boolean; readonly list: (path?: string) => Promise<NodeDirectoryListing> },
): Promise<InitialDirectoryProbeResult> {
  const trimmed = initialPath?.trim()
  if (!trimmed || !isTildeOrAbsolutePath(trimmed)) return { listing: await opts.list(undefined) }
  const candidates = [trimmed, ...ancestorPathsOf(trimmed).slice(0, 4)]
  for (let i = 0; i < candidates.length; i += 1) {
    try {
      const listing = await opts.list(candidates[i]!)
      if (i === 0) return { listing }
      const matched = opts.isFileMode ? findMatchingFileEntry(listing.entries, trimmed, listing.platform) : undefined
      return {
        listing,
        ...(matched !== undefined
          ? { matchedFilePath: matched.path, matchedFileHidden: matched.name.startsWith('.') }
          : { fellBackFrom: trimmed }),
      }
    } catch (error) {
      if (!(isMissingDirectoryError(error) || (i === 0 && opts.isFileMode && isNotDirectoryError(error)))) throw error
    }
  }
  return { listing: await opts.list(undefined), fellBackFrom: trimmed }
}

const makeBrowseNodeTarget = (nodeId: string, status: BrowseNodeStatus): BrowseNodeTarget => ({
  nodeId, status, isLocal: nodeId === 'local', isUnavailable: status === 'unavailable',
  isLoading: status === 'loading', isOffline: status === 'offline', isUnknown: status === 'unknown', canBrowse: status === 'ready',
})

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
  return makeBrowseNodeTarget(nodeId, !node ? 'unknown' : node.online ? 'ready' : 'offline')
}

export function resolveBrowseNodeTooltip(
  target: BrowseNodeTarget,
  copy: Pick<DirectoryPickerCopy, 'browseAria' | 'nodeOfflineTooltip' | 'nodeUnknownTooltip' | 'nodeLoadingTooltip' | 'nodeUnavailableTooltip'>,
  readyLabel?: string,
): string {
  if (target.status === 'unavailable') return copy.nodeUnavailableTooltip
  if (target.status === 'ready') return readyLabel ?? copy.browseAria
  const template =
    target.status === 'loading' ? copy.nodeLoadingTooltip
      : target.status === 'offline' ? copy.nodeOfflineTooltip
      : copy.nodeUnknownTooltip
  return formatCopyTemplate(template, { nodeId: target.nodeId })
}
