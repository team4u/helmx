const WINDOWS_DRIVE_ONLY_RE = /^[a-zA-Z]:$/
const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:\\$/
export const WINDOWS_UNC_ABSOLUTE_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+(?:\\|$)/
export const WINDOWS_UNC_SHARE_ROOT_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+\\$/

const isPathSeparator = (ch: string): boolean => ch === '/' || ch === '\\'
const hasWindowsPathShape = (p: string): boolean => p.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(p)

export function isWindowsRootPath(p: string): boolean {
  return p === '\\' || p === '\\\\' || WINDOWS_DRIVE_ROOT_RE.test(p) || WINDOWS_UNC_SHARE_ROOT_RE.test(p)
}

export function normalizeWorkspaceCwd(rawCwd: string): string {
  const trimmed = rawCwd.trim()
  const isWin = hasWindowsPathShape(trimmed)
  const stripped = stripNonRootTrailingSep(trimmed, isWin)
  if (stripped === trimmed) return trimmed
  if (WINDOWS_DRIVE_ONLY_RE.test(stripped)) return `${stripped}\\`
  if (WINDOWS_UNC_ABSOLUTE_RE.test(stripped) && stripped.slice(2).split('\\').length === 2) return `${stripped}\\`
  return stripped
}

export function terminalPathBasename(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

export function terminalFolderName(cwd: string): string {
  const normalized = normalizeWorkspaceCwd(cwd)
  const leaf = normalized.split(hasWindowsPathShape(normalized) ? /[\\/]/ : '/').filter(Boolean).at(-1) ?? normalized
  return WINDOWS_DRIVE_ONLY_RE.test(leaf) && normalized.endsWith('\\') ? `${leaf}\\` : leaf || '/'
}

export function terminalParentAndFolder(cwd: string): string {
  const normalized = normalizeWorkspaceCwd(cwd)
  const isWindows = hasWindowsPathShape(normalized)
  const parts = normalized.split(isWindows ? /[\\/]/ : '/').filter(Boolean)
  return parts.slice(-2).join(isWindows ? '\\' : '/') || normalized || '/'
}

export function stripNonRootTrailingSep(p: string, isWin: boolean): string {
  if (p.length <= 1 || (isWin ? isWindowsRootPath(p) : p === '/')) return p
  const isSep = isWin ? isPathSeparator : (ch: string): boolean => ch === '/'
  let end = p.length
  while (end > 1 && isSep(p[end - 1]!)) end -= 1
  return p.slice(0, end)
}
