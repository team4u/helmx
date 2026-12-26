/** Cross-platform target-path shape detection, lexical rules, and target-platform normalization (browser-safe). */
export function targetPathShape(p: string): 'posix' | 'win32' | undefined {
  if (p.startsWith('/')) return 'posix'
  if (p.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(p)) return 'win32'
  return undefined
}

export const isAbsoluteTargetPath = (p: string): boolean =>
  targetPathShape(p) !== undefined

const SLASH = 47
const BSLASH = 92
const COLON = 58
const isWinSep = (code: number): boolean => code === SLASH || code === BSLASH
const isDriveLetter = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122)

export interface TargetPathRules {
  normalize(p: string): string
  join(...parts: string[]): string
  dirname(p: string): string
  basename(p: string): string
}

export const pathRulesForShape = (shape: 'posix' | 'win32' | undefined): TargetPathRules =>
  shape === 'win32' ? win32Rules : posixRules

/** Trim normalized target paths without turning a drive or UNC root into a relative path. */
export function stripNonRootTrailingSep(path: string, shape: TargetPlatform): string {
  if (shape === 'posix') return path.replace(/\/+$/, '') || '/'
  if (/^[A-Za-z]:[\\/]?$/.test(path)) return `${path[0]!.toUpperCase()}:\\`
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(path)) return `${path.replace(/[\\/]+$/, '')}\\`
  return path.replace(/[\\/]+$/, '') || '\\'
}

/** Lexical path under an absolute root, using '/' for the result. Equal paths yield '', outside paths yield undefined. */
export function computeCrossOsPosixRelative(baseAbs: string, targetAbs: string, shape: TargetPlatform): string | undefined {
  const rules = pathRulesForShape(shape)
  const base = stripNonRootTrailingSep(rules.normalize(baseAbs), shape)
  const target = stripNonRootTrailingSep(rules.normalize(targetAbs), shape)
  const fold = (p: string) => shape === 'win32' ? p.toLowerCase() : p
  if (fold(base) === fold(target)) return ''
  const sep = shape === 'win32' ? '\\' : '/'
  const prefix = base.endsWith(sep) ? base : base + sep
  if (!fold(target).startsWith(fold(prefix))) return undefined
  const tail = target.slice(prefix.length)
  return shape === 'win32' ? tail.replace(/\\/g, '/') : tail
}

function collapseSegments(rawSegments: readonly string[], isAbsolute: boolean): string[] {
  const out: string[] = []
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else if (!isAbsolute) out.push('..')
      continue
    }
    out.push(seg)
  }
  return out
}

function joinWith(sep: string, normalize: (p: string) => string, parts: readonly string[]): string {
  const nonEmpty = parts.filter((p) => p.length > 0)
  return nonEmpty.length === 0 ? '.' : normalize(nonEmpty.join(sep))
}

const posixRules: TargetPathRules = {
  normalize(p: string): string {
    if (p.length === 0) return '.'
    const isAbs = p.charCodeAt(0) === SLASH
    const trailing = p.charCodeAt(p.length - 1) === SLASH
    const joined = collapseSegments(p.split('/'), isAbs).join('/')
    if (joined.length === 0) return isAbs ? '/' : trailing ? './' : '.'
    return (isAbs ? '/' : '') + joined + (trailing ? '/' : '')
  },
  join: (...parts) => joinWith('/', posixRules.normalize, parts),
  dirname(p: string): string {
    if (p.length === 0) return '.'
    let end = p.length
    while (end > 1 && p.charCodeAt(end - 1) === SLASH) end -= 1
    const q = p.slice(0, end)
    const i = q.lastIndexOf('/')
    if (i < 0) return '.'
    if (i === 1 && q.charCodeAt(0) === SLASH && q.charCodeAt(1) === SLASH && q.charCodeAt(2) !== SLASH) return '//'
    return i === 0 ? '/' : q.slice(0, i)
  },
  basename(p: string): string {
    let end = p.length
    while (end > 0 && p.charCodeAt(end - 1) === SLASH) end -= 1
    if (end === 0) return ''
    let start = end
    while (start > 0 && p.charCodeAt(start - 1) !== SLASH) start -= 1
    return p.slice(start, end)
  },
}

interface Win32Root { device: string; rootLen: number; isAbsolute: boolean }

function win32ParseRoot(p: string): Win32Root {
  const len = p.length
  if (len === 0) return { device: '', rootLen: 0, isAbsolute: false }
  const first = p.charCodeAt(0)
  if (isWinSep(first)) {
    if (isWinSep(p.charCodeAt(1))) {
      let j = 2
      while (j < len && !isWinSep(p.charCodeAt(j))) j += 1
      if (j > 2 && j < len) {
        let k = j + 1
        while (k < len && !isWinSep(p.charCodeAt(k))) k += 1
        if (k > j + 1) return { device: `\\\\${p.slice(2, j)}\\${p.slice(j + 1, k)}`, rootLen: k + (k < len ? 1 : 0), isAbsolute: true }
      }
    }
    return { device: '', rootLen: 1, isAbsolute: true }
  }
  if (len >= 2 && isDriveLetter(first) && p.charCodeAt(1) === COLON) {
    const rootLen = len > 2 && isWinSep(p.charCodeAt(2)) ? 3 : 2
    return { device: p.slice(0, 2), rootLen, isAbsolute: rootLen === 3 }
  }
  return { device: '', rootLen: 0, isAbsolute: false }
}

const win32Rules: TargetPathRules = {
  normalize(p: string): string {
    if (p.length === 0) return '.'
    const { device, rootLen, isAbsolute } = win32ParseRoot(p)
    const trailing = isWinSep(p.charCodeAt(p.length - 1))
    const rawSegments = p.slice(rootLen).split(/[\\/]/)
    const joined = collapseSegments(rawSegments, isAbsolute).join('\\')
    if (isAbsolute) {
      const base = device.length > 0 ? `${device}\\` : '\\'
      return joined.length === 0 ? base : `${base}${joined}${trailing ? '\\' : ''}`
    }
    if (device.length > 0) return joined.length === 0 ? `${device}.` : `${device}${joined}${trailing ? '\\' : ''}`
    const body = joined.length === 0 ? (trailing ? '.\\' : '.') : `${joined}${trailing ? '\\' : ''}`
    return joined.charCodeAt(1) === COLON || rawSegments.some((s) => s.endsWith(':')) ? `.\\${body}` : body
  },
  join: (...parts) => joinWith('\\', win32Rules.normalize, parts),
  dirname(p: string): string {
    if (p.length === 0) return '.'
    const { device, rootLen } = win32ParseRoot(p)
    let end = p.length
    while (end > Math.max(rootLen, 1) && isWinSep(p.charCodeAt(end - 1))) end -= 1
    const q = p.slice(0, end)
    let i = -1
    for (let k = q.length - 1; k >= 0; k -= 1) {
      if (isWinSep(q.charCodeAt(k))) { i = k; break }
    }
    if (i < 0) return device.length > 0 ? device : '.'
    return i < rootLen ? p.slice(0, rootLen) : q.slice(0, i)
  },
  basename(p: string): string {
    let end = p.length
    while (end > 0 && isWinSep(p.charCodeAt(end - 1))) end -= 1
    const q = p.slice(0, end)
    const floor = q.length >= 2 && isDriveLetter(q.charCodeAt(0)) && q.charCodeAt(1) === COLON ? 2 : 0
    let start = q.length
    while (start > floor && !isWinSep(q.charCodeAt(start - 1))) start -= 1
    return q.slice(start)
  },
}

export type TargetPlatform = 'win32' | 'posix'
export const targetPlatformOf = (platform: string): TargetPlatform => (platform === 'win32' ? 'win32' : 'posix')
export type TargetPathView = 'win32' | 'posix' | 'unc' | 'wsl-mount' | 'drive'
export type NormalizeTargetPathResult =
  | { ok: true; path: string; view: TargetPathView }
  | { ok: false; code: 'unmappable_posix_root'; reason: string }

const isSingleDrive = (s: string): boolean => s.length === 1 && isDriveLetter(s.charCodeAt(0))
const canonicalWin32Drive = (p: string): string =>
  p.length >= 2 && isDriveLetter(p.charCodeAt(0)) && p.charCodeAt(1) === COLON ? p.charAt(0).toUpperCase() + p.slice(1) : p

function unmappablePosixRoot(input: string, normalized: string): NormalizeTargetPathResult {
  return {
    ok: false,
    code: 'unmappable_posix_root',
    reason:
      `cannot determine a Windows drive correspondence for the POSIX absolute path ${input} ` +
      `(lexically normalized to ${normalized}) on a win32 target: only three deterministic mappings are ` +
      `supported — /mnt/<drive>/… (WSL mount view), /<drive>/… (Git Bash / MSYS drive-root view) and ` +
      `//server/share/… (UNC view); every other POSIX root belongs to a WSL distro filesystem ` +
      `(its real location lives under \\\\wsl$\\… and is unknowable without probing); silent guessing is refused`,
  }
}

/** Deterministic target-platform path normalization (maps `/mnt/<d>`, `/<d>`, `//server/share` on `win32`; refuses guessing). */
export function normalizeTargetPath(p: string, platform: TargetPlatform): NormalizeTargetPathResult {
  if (platform !== 'win32') return { ok: true, path: posixRules.normalize(p), view: 'posix' }
  if (targetPathShape(p) !== 'posix') return { ok: true, path: canonicalWin32Drive(win32Rules.normalize(p)), view: 'win32' }
  if (p.charCodeAt(0) === SLASH && p.charCodeAt(1) === SLASH && p.charCodeAt(2) !== SLASH) {
    return { ok: true, path: canonicalWin32Drive(win32Rules.normalize(p)), view: 'unc' }
  }
  const normalized = posixRules.normalize(p)
  const trailing = normalized.length > 1 && normalized.charCodeAt(normalized.length - 1) === SLASH
  const segments = (trailing ? normalized.slice(0, -1) : normalized).slice(1).split('/')
  const first = segments[0] ?? ''
  let drive: string
  let view: TargetPathView
  if (first === 'mnt') {
    const second = segments[1] ?? ''
    if (!isSingleDrive(second)) return unmappablePosixRoot(p, normalized)
    drive = second; view = 'wsl-mount'; segments.splice(0, 2)
  } else if (isSingleDrive(first)) {
    drive = first; view = 'drive'; segments.splice(0, 1)
  } else {
    return unmappablePosixRoot(p, normalized)
  }
  const tail = segments.join('\\')
  return { ok: true, path: `${drive.toUpperCase()}:\\${tail}${trailing && tail.length > 0 ? '\\' : ''}`, view }
}
