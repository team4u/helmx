/**
 * Workspace & node file link / image URL parser (pure functions, zero React/DOM deps).
 *
 * Supports two explicit scopes:
 * - `'workspace'` (default): strictly within `conversationCwd` (safe for auto-loaded inline
 *   media `<img>` and workspace-only references).
 * - `'node'`: allows explicit click-to-preview links to resolve absolute paths, `~/` paths,
 *   and `file://` URLs anywhere on the conversation's bound node (still normalizing paths
 *   inside `conversationCwd` to clean workspace-relative POSIX paths and never allowing bare
 *   `../` relative paths in chat prose to escape `conversationCwd`).
 *
 * Also provides high-confidence extractors for inline Markdown `<code>` spans and `bash`
 * command strings so all chat file-preview entry points share one single source of truth.
 */
import { normalizeTargetPath, pathRulesForShape, targetPathShape } from '@helmx/protocol/browser'

export type WorkspaceFileResolveScope = 'workspace' | 'node'

export interface WorkspaceFileRef {
  path: string
  startLine?: number
  endLine?: number
}

export interface WorkspaceConversationNode {
  readonly id: number
  readonly nodeId: string
  readonly cwd: string
  readonly parentConversationId?: number
}

export interface ResolvedWorkspaceFileTarget extends WorkspaceFileRef {
  conversationId: number
}

const EMPTY_WORKSPACE_NODES: ReadonlyArray<WorkspaceConversationNode> = Object.freeze([])

const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/
const WINDOWS_DRIVE_OR_UNC_RAW_RE = /^(?:[A-Za-z]:(?:[\\/]|%5[Cc])|\\\\|%5[Cc]%5[Cc])/
const BARE_LOCALHOST_RE = /^localhost(?::\d+)?$/i
const BARE_IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/
const BARE_WEB_TLD_RE = /\.(?:com|org|net|io|dev|app|ai|cn|edu|gov|co|me|xyz|info|biz)(?::\d+)?$/i
const LINE_FRAGMENT_RE = /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i
// Compiler-style trailing line suffix: file.ts:420, file.ts:420:10, file.ts:420-430, file.ts:420:10-430:5
const TRAILING_COLON_LINE_RE = /:(\d{1,7})(?::\d{1,5})?(?:-(\d{1,7})(?::\d{1,5})?)?$/

// Inline-code heuristics: disallow whitespace, shell control operators, quotes, wildcards, and npm @scopes.
const INLINE_CODE_FORBIDDEN_RE = /[\s'"`|&;$<>*?{}()[\]\0]/
const FILE_EXTENSION_RE = /\.([a-zA-Z][a-zA-Z0-9]{0,11})$/
const DOTFILE_NAME_RE = /^\.[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

const KNOWN_EXTENSIONLESS_FILENAMES: ReadonlySet<string> = new Set([
  'Dockerfile',
  'Makefile',
  'GNUmakefile',
  'Procfile',
  'Justfile',
  'Vagrantfile',
  'Gemfile',
  'Rakefile',
  'Brewfile',
  'Caddyfile',
  'Jenkinsfile',
  'Containerfile',
  'LICENSE',
  'README',
  'CHANGELOG',
  'hosts',
  'fstab',
  'crontab',
  'config',
  'credentials',
  'known_hosts',
  'authorized_keys',
])

const KNOWN_BARE_ROOT_FILENAMES: ReadonlySet<string> = new Set([
  'README.md',
  'AGENTS.md',
  'CLAUDE.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'LICENSE.md',
  'Dockerfile',
  'Makefile',
  'package.json',
  'tsconfig.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'Cargo.toml',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'requirements.txt',
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
  '.env',
  '.env.local',
  '.gitignore',
  '.npmrc',
])

function isWindowsDriveOrUnc(raw: string): boolean {
  return WINDOWS_DRIVE_OR_UNC_RAW_RE.test(raw)
}

function isTildePath(raw: string): boolean {
  return raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
}

export function isOutsideCwdPath(path: string): boolean {
  const trimmed = path.trim()
  return isTildePath(trimmed) || trimmed.startsWith('/') || isWindowsDriveOrUnc(trimmed)
}

/**
 * Unwrap a single outer CommonMark angle-bracket pair (`<...>` or percent-encoded `%3C...%3E`)
 * when a link destination arrived wrapped literally.
 */
function unwrapAngleBracketDestination(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('<') && trimmed.endsWith('>')) {
    return trimmed.slice(1, -1).trim()
  }
  if (
    trimmed.length >= 6 &&
    trimmed.slice(0, 3).toLowerCase() === '%3c' &&
    trimmed.slice(-3).toLowerCase() === '%3e'
  ) {
    return trimmed.slice(3, -3).trim()
  }
  return trimmed
}

/**
 * Returns true when a raw link/image URL uses a local filesystem reference
 * (`file:` scheme or bare Windows drive/UNC path) that browsers must not follow
 * as a hyperlink or `<img src>` when outside `conversationCwd`.
 */
export function isDisallowedFileUrl(raw: string | undefined): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = unwrapAngleBracketDestination(raw)
  return trimmed.toLowerCase().startsWith('file:') || isWindowsDriveOrUnc(trimmed)
}

function parseLineRange(fragment: string): { startLine?: number; endLine?: number } {
  if (fragment === '') return {}
  const match = LINE_FRAGMENT_RE.exec(fragment)
  if (match === null) return {}
  const startLine = Number(match[1])
  if (!Number.isSafeInteger(startLine) || startLine <= 0) return {}
  if (match[2] === undefined) return { startLine }
  const endLine = Number(match[2])
  if (!Number.isSafeInteger(endLine) || endLine < startLine) {
    return { startLine }
  }
  return { startLine, endLine }
}

function withLineRange(
  path: string,
  suffix: { startLine?: number; endLine?: number } | null,
  fragment: string,
): WorkspaceFileRef {
  const frag = parseLineRange(fragment)
  const range = frag.startLine !== undefined ? frag : suffix
  if (range?.startLine === undefined) return { path }
  return {
    path,
    startLine: range.startLine,
    ...(range.endLine !== undefined ? { endLine: range.endLine } : {}),
  }
}

/**
 * Strip a compiler-style trailing `:line(:col)?(-line(:col)?)?` suffix (e.g.
 * `src/app.ts:420`, `src/app.ts:420:10`, `src/app.ts:420-430`) into the bare
 * path plus a line range, mirroring `parseLineRange` semantics. Only applies
 * when the remainder still looks like a path (contains `/`, `\`, or `.`), so
 * scheme-ish tokens such as `telnet:23` or hosts like `localhost:3000` keep
 * their original classification. Returns null when no valid suffix is present.
 */
function splitTrailingLineSuffix(
  raw: string,
): { path: string; startLine?: number; endLine?: number } | null {
  const match = TRAILING_COLON_LINE_RE.exec(raw)
  if (match === null || match.index === 0) return null
  const path = raw.slice(0, match.index)
  if (path === '' || !/[./\\]/.test(path)) return null
  const startLine = Number(match[1])
  if (!Number.isSafeInteger(startLine) || startLine <= 0) return null
  if (match[2] === undefined) return { path, startLine }
  const endLine = Number(match[2])
  if (!Number.isSafeInteger(endLine) || endLine < startLine) {
    return { path, startLine }
  }
  return { path, startLine, endLine }
}

/**
 * Resolve a decoded absolute path strictly inside `conversationCwd`, returning
 * a normalized workspace-relative POSIX path or `null` on mismatch/escape.
 */
function relativizeInsideCwd(
  candidatePath: string,
  conversationCwd: string | undefined,
  opts: { allowRootCwd: boolean },
): string | null {
  if (conversationCwd === undefined) return null
  const trimmedCwd = conversationCwd.trim()
  if (trimmedCwd === '') return null
  if (candidatePath === '' || candidatePath.includes('\0')) return null

  const cwdShape = targetPathShape(trimmedCwd)
  if (cwdShape === undefined) return null

  if (cwdShape === 'win32') {
    const normCwdR = normalizeTargetPath(trimmedCwd, 'win32')
    const normFileR = normalizeTargetPath(candidatePath, 'win32')
    if (!normCwdR.ok || !normFileR.ok) return null
    const normCwd = normCwdR.path
    const normFile = normFileR.path
    const base =
      /^[A-Za-z]:\\$/.test(normCwd) ||
      normCwd === '\\' ||
      (normCwd.endsWith('\\') && pathRulesForShape('win32').dirname(normCwd) === normCwd)
        ? normCwd
        : normCwd.replace(/\\+$/, '')
    if (!opts.allowRootCwd && base.endsWith('\\')) return null
    const prefix = base.endsWith('\\') ? base : `${base}\\`
    if (!normFile.toLowerCase().startsWith(prefix.toLowerCase())) return null
    const relWin = normFile.slice(prefix.length)
    if (relWin === '' || relWin.endsWith('\\')) return null
    return relWin.replace(/\\/g, '/')
  }

  if (targetPathShape(candidatePath) !== 'posix') return null
  const posix = pathRulesForShape('posix')
  const normCwd = posix.normalize(trimmedCwd)
  const normFile = posix.normalize(candidatePath)
  const base = normCwd === '/' ? '/' : normCwd.replace(/\/+$/, '')
  if (!opts.allowRootCwd && base === '/') return null
  const prefix = base === '/' ? '/' : `${base}/`
  if (!normFile.startsWith(prefix)) return null
  const relPosix = normFile.slice(prefix.length)
  if (relPosix === '' || relPosix === '.' || relPosix.endsWith('/')) return null
  return relPosix
}

/** Normalize an arbitrary absolute path on the target node (rejects filesystem roots and trailing separators). */
function normalizeAbsoluteNodePath(candidatePath: string): string | null {
  if (candidatePath === '' || candidatePath.includes('\0') || candidatePath.includes('?')) return null
  const shape = targetPathShape(candidatePath)
  if (shape === 'win32') {
    const normR = normalizeTargetPath(candidatePath, 'win32')
    if (!normR.ok) return null
    const norm = normR.path
    if (/^[A-Za-z]:\\$/.test(norm) || norm === '\\' || norm.endsWith('\\')) return null
    return norm
  }
  if (shape === 'posix') {
    const norm = pathRulesForShape('posix').normalize(candidatePath)
    if (norm === '' || norm === '/' || norm.endsWith('/')) return null
    return norm
  }
  return null
}

/** Normalize a node-home tilde path (`~/...` or `~\...`), decoding URI escapes cleanly. */
function normalizeTildeNodePath(rawBeforeHash: string): { path: string; startLine?: number; endLine?: number } | null {
  if (!isTildePath(rawBeforeHash) || rawBeforeHash === '~') return null
  if (rawBeforeHash.includes('?')) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(rawBeforeHash)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('?')) return null
  const suffix = splitTrailingLineSuffix(decoded)
  const pathOnly = suffix !== null ? suffix.path : decoded
  if (pathOnly === '~' || (!pathOnly.startsWith('~/') && !pathOnly.startsWith('~\\'))) return null
  const rest = pathOnly.slice(2).replace(/\\/g, '/')
  if (rest === '' || rest.endsWith('/')) return null
  const normRest = pathRulesForShape('posix').normalize(rest)
  if (
    normRest === '' ||
    normRest === '.' ||
    normRest === '..' ||
    normRest.startsWith('../') ||
    normRest.startsWith('/') ||
    normRest.endsWith('/')
  ) {
    return null
  }
  return {
    path: `~/${normRest}`,
    ...(suffix !== null
      ? { startLine: suffix.startLine, ...(suffix.endLine !== undefined ? { endLine: suffix.endLine } : {}) }
      : {}),
  }
}

function parseFileSchemeRef(
  beforeHash: string,
  conversationCwd: string | undefined,
  scope: WorkspaceFileResolveScope,
): { path: string; startLine?: number; endLine?: number } | null {
  if (!beforeHash.toLowerCase().startsWith('file://')) return null
  if (beforeHash.includes('?')) return null

  let url: URL
  try {
    url = new URL(beforeHash)
  } catch {
    return null
  }
  if (url.protocol !== 'file:' || url.search !== '') return null
  if (url.hostname !== '' && url.hostname.toLowerCase() !== 'localhost') {
    return null
  }

  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(url.pathname)
  } catch {
    return null
  }
  if (decodedPath === '' || decodedPath.includes('\0')) return null

  // Windows drive URL: file:///C:/a/b -> pathname '/C:/a/b' -> 'C:/a/b'
  const candidatePath = /^\/[A-Za-z]:(?:[\\/]|$)/.test(decodedPath)
    ? decodedPath.slice(1)
    : decodedPath

  const suffix = splitTrailingLineSuffix(candidatePath)
  const rawAbs = suffix !== null ? suffix.path : candidatePath
  const relPath = relativizeInsideCwd(rawAbs, conversationCwd, { allowRootCwd: true })
  const resolved = relPath ?? (scope === 'node' ? normalizeAbsoluteNodePath(rawAbs) : null)
  if (resolved === null) return null
  return {
    path: resolved,
    ...(suffix !== null
      ? { startLine: suffix.startLine, ...(suffix.endLine !== undefined ? { endLine: suffix.endLine } : {}) }
      : {}),
  }
}

/**
 * Resolve a relative path against an absolute or `~/` `workspaceBaseDir` (used only for
 * explicit click links inside a previewed outside-`cwd` Markdown document).
 */
function resolveRelativeAgainstNodeBaseDir(
  decodedRel: string,
  baseDir: string,
  conversationCwd: string | undefined,
): string | null {
  const trimmedBase = baseDir.trim()
  if (isTildePath(trimmedBase)) {
    const restBase = trimmedBase === '~' ? '' : trimmedBase.slice(2).replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
    const combined = restBase === '' ? decodedRel : `${restBase}/${decodedRel}`
    const normRest = pathRulesForShape('posix').normalize(combined)
    if (
      normRest === '' ||
      normRest === '.' ||
      normRest === '..' ||
      normRest.startsWith('../') ||
      normRest.startsWith('/') ||
      normRest.endsWith('/')
    ) {
      return null
    }
    return `~/${normRest}`
  }
  const shape = targetPathShape(trimmedBase)
  if (shape === 'win32') {
    const normBaseR = normalizeTargetPath(trimmedBase, 'win32')
    if (!normBaseR.ok) return null
    const base = normBaseR.path.replace(/\\+$/, '')
    const joined = pathRulesForShape('win32').normalize(`${base}\\${decodedRel.replace(/\//g, '\\')}`)
    if (/^[A-Za-z]:\\$/.test(joined) || joined === '\\' || joined.endsWith('\\')) return null
    return relativizeInsideCwd(joined, conversationCwd, { allowRootCwd: false }) ?? joined
  }
  if (shape === 'posix') {
    const posix = pathRulesForShape('posix')
    const base = trimmedBase === '/' ? '' : trimmedBase.replace(/\/+$/, '')
    const joined = posix.normalize(`${base}/${decodedRel}`)
    if (joined === '' || joined === '/' || joined.endsWith('/')) return null
    return relativizeInsideCwd(joined, conversationCwd, { allowRootCwd: false }) ?? joined
  }
  return null
}

/**
 * Parse a Markdown link/image href/src into a workspace-relative (or node-scoped) file reference.
 * Returns null for anchors, external URLs, bare host/domain links, query strings,
 * paths escaping `conversationCwd` in workspace scope, or invalid paths.
 */
export function parseWorkspaceFileRef(
  raw: string | undefined,
  opts?: { conversationCwd?: string; workspaceBaseDir?: string; scope?: WorkspaceFileResolveScope },
): WorkspaceFileRef | null {
  if (typeof raw !== 'string') return null
  const scope: WorkspaceFileResolveScope = opts?.scope ?? 'workspace'
  const trimmed = unwrapAngleBracketDestination(raw)
  if (trimmed === '') return null
  if (trimmed.startsWith('#') || trimmed.startsWith('//')) return null

  const hashIdx = trimmed.indexOf('#')
  const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx)
  const fragment = hashIdx === -1 ? '' : trimmed.slice(hashIdx + 1)
  if (beforeHash === '') return null

  if (/^file:/i.test(beforeHash)) {
    const fileRef = parseFileSchemeRef(beforeHash, opts?.conversationCwd, scope)
    if (fileRef === null) return null
    return withLineRange(fileRef.path, fileRef, fragment)
  }

  if (beforeHash.includes('?')) return null

  // Tilde node-home paths (`~/...`, `~\...`): supported in node scope only.
  if (isTildePath(beforeHash)) {
    if (scope !== 'node') return null
    const tildeRef = normalizeTildeNodePath(beforeHash)
    if (tildeRef === null) return null
    return withLineRange(tildeRef.path, tildeRef, fragment)
  }

  // Bare absolute paths (/repo/a.ts, C:/repo/a.ts, \\server\share\repo\a.ts):
  // prefer relativizing against conversationCwd; fall back to normalized absolute path in node scope.
  if (beforeHash.startsWith('/') || isWindowsDriveOrUnc(beforeHash)) {
    let decodedAbs: string
    try {
      decodedAbs = decodeURIComponent(beforeHash)
    } catch {
      return null
    }
    if (decodedAbs.includes('?')) return null
    const suffix = splitTrailingLineSuffix(decodedAbs)
    const rawAbs = suffix !== null ? suffix.path : decodedAbs
    const relPath = relativizeInsideCwd(rawAbs, opts?.conversationCwd, { allowRootCwd: false })
    const resolved = relPath ?? (scope === 'node' ? normalizeAbsoluteNodePath(rawAbs) : null)
    if (resolved === null) return null
    return withLineRange(resolved, suffix, fragment)
  }

  // Strip a trailing compiler-style `:line` suffix before scheme/host
  // classification so `src/app.ts:420` resolves as a workspace file with a
  // line range instead of a scheme-ish URL or a path with the suffix baked in.
  const suffix = splitTrailingLineSuffix(beforeHash)
  const candidate = suffix !== null ? suffix.path : beforeHash

  if (EXPLICIT_SCHEME_RE.test(candidate)) return null
  if (candidate.includes('\\')) return null

  // Reject bare domain/host links that do not explicitly start with ./ or ../
  if (!candidate.startsWith('./') && !candidate.startsWith('../')) {
    const firstSeg = candidate.split('/')[0] ?? ''
    if (
      BARE_LOCALHOST_RE.test(firstSeg) ||
      BARE_IPV4_RE.test(firstSeg) ||
      BARE_WEB_TLD_RE.test(firstSeg)
    ) {
      return null
    }
  }

  let decodedRel: string
  try {
    decodedRel = decodeURIComponent(candidate)
  } catch {
    return null
  }
  if (
    decodedRel === '' ||
    decodedRel.includes('\0') ||
    decodedRel.includes('\\') ||
    decodedRel.includes('?') ||
    decodedRel.startsWith('/')
  ) {
    return null
  }

  // If previewing an outside-cwd Markdown file, `workspaceBaseDir` is an absolute or `~/` directory.
  // Workspace scope (auto-loaded `<img>`) refuses outside-cwd base dirs cleanly; node scope resolves against it.
  if (opts?.workspaceBaseDir !== undefined && isOutsideCwdPath(opts.workspaceBaseDir)) {
    if (scope !== 'node') return null
    const resolved = resolveRelativeAgainstNodeBaseDir(decodedRel, opts.workspaceBaseDir, opts.conversationCwd)
    if (resolved === null) return null
    return withLineRange(resolved, suffix, fragment)
  }

  const posix = pathRulesForShape('posix')
  let combined = decodedRel
  if (opts?.workspaceBaseDir !== undefined) {
    const rawBase = opts.workspaceBaseDir.trim().replace(/^\/+/, '').replace(/\/+$/, '')
    if (rawBase !== '' && rawBase !== '.') {
      const baseNorm = posix.normalize(rawBase)
      if (baseNorm === '..' || baseNorm.startsWith('../')) return null
      if (baseNorm !== '.') {
        combined = `${baseNorm}/${decodedRel}`
      }
    }
  }

  const normalized = posix.normalize(combined)
  if (
    normalized === '' ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    normalized.endsWith('/')
  ) {
    return null
  }

  return withLineRange(normalized, suffix, fragment)
}

/**
 * Group conversation workspace nodes by `(rootConversationId, nodeId)` so every
 * conversation in a task tree can resolve absolute / `file://` file links
 * belonging to siblings or descendants on the same compute node.
 */
export function buildSameTreeWorkspacesMap(
  nodes: ReadonlyArray<WorkspaceConversationNode>,
): Map<number, ReadonlyArray<WorkspaceConversationNode>> {
  const byId = new Map<number, WorkspaceConversationNode>()
  for (const node of nodes) {
    byId.set(node.id, node)
  }

  const rootCache = new Map<number, number>()
  const rootOf = (startId: number): number => {
    const cached = rootCache.get(startId)
    if (cached !== undefined) return cached
    const visited = new Set<number>()
    const path: number[] = []
    let curId: number | undefined = startId
    let rootId = startId
    while (curId !== undefined) {
      const existingRoot = rootCache.get(curId)
      if (existingRoot !== undefined) {
        rootId = existingRoot
        break
      }
      if (visited.has(curId)) {
        const cycleStart = path.indexOf(curId)
        rootId = Math.min(...path.slice(cycleStart))
        break
      }
      visited.add(curId)
      path.push(curId)
      rootId = curId
      const parentId: number | undefined = byId.get(curId)?.parentConversationId
      if (parentId === undefined || !byId.has(parentId)) break
      curId = parentId
    }
    for (const id of path) {
      rootCache.set(id, rootId)
    }
    return rootId
  }

  const groups = new Map<string, WorkspaceConversationNode[]>()
  const nodeGroupKey = new Map<number, string>()
  for (const node of byId.values()) {
    const rootId = rootOf(node.id)
    const key = `${rootId}\0${node.nodeId || 'local'}`
    nodeGroupKey.set(node.id, key)
    if (typeof node.cwd === 'string' && node.cwd.trim() !== '') {
      let list = groups.get(key)
      if (list === undefined) {
        list = []
        groups.set(key, list)
      }
      list.push(node)
    }
  }

  const frozenGroups = new Map<string, ReadonlyArray<WorkspaceConversationNode>>()
  for (const [key, list] of groups) {
    list.sort((a, b) => a.id - b.id)
    frozenGroups.set(key, Object.freeze(list))
  }

  const result = new Map<number, ReadonlyArray<WorkspaceConversationNode>>()
  for (const node of byId.values()) {
    const key = nodeGroupKey.get(node.id)!
    result.set(node.id, frozenGroups.get(key) ?? EMPTY_WORKSPACE_NODES)
  }
  return result
}

/**
 * Resolve a Markdown file link/image against the viewer conversation workspace first,
 * then for absolute / `file:` URLs check sibling/descendant workspaces in the same
 * conversation tree on the same compute node (picking the most specific `cwd` match,
 * breaking ties by highest conversation ID), and finally (only when `scope === 'node'`)
 * fall back to an outside-`cwd` node path on the viewer conversation.
 */
export function resolveWorkspaceFileRef(
  raw: string | undefined,
  opts: {
    conversationId: number
    conversationCwd?: string
    workspaceBaseDir?: string
    treeWorkspaces?: ReadonlyArray<Pick<WorkspaceConversationNode, 'id' | 'cwd'>>
    scope?: WorkspaceFileResolveScope
  },
): ResolvedWorkspaceFileTarget | null {
  const scope: WorkspaceFileResolveScope = opts.scope ?? 'workspace'
  // 1. Strict workspace containment on the viewer conversation first.
  const primaryWorkspace = parseWorkspaceFileRef(raw, {
    conversationCwd: opts.conversationCwd,
    workspaceBaseDir: opts.workspaceBaseDir,
    scope: 'workspace',
  })
  if (primaryWorkspace !== null) {
    return { ...primaryWorkspace, conversationId: opts.conversationId }
  }

  if (typeof raw !== 'string') return null
  const unwrapped = unwrapAngleBracketDestination(raw)
  if (unwrapped === '' || unwrapped.startsWith('#') || unwrapped.startsWith('//')) {
    return null
  }
  const hashIdx = unwrapped.indexOf('#')
  const beforeHash = hashIdx === -1 ? unwrapped : unwrapped.slice(0, hashIdx)

  // 2. For absolute / `file:` paths, prefer attributing to a matching sibling/descendant workspace in the same tree.
  const isAbsOrFileScheme =
    beforeHash !== '' &&
    (/^file:/i.test(beforeHash) || beforeHash.startsWith('/') || isWindowsDriveOrUnc(beforeHash))
  if (isAbsOrFileScheme && opts.treeWorkspaces !== undefined && opts.treeWorkspaces.length > 0) {
    let best: { id: number; ref: WorkspaceFileRef } | null = null
    for (const ws of opts.treeWorkspaces) {
      if (ws.id === opts.conversationId) continue
      const candidate = parseWorkspaceFileRef(unwrapped, { conversationCwd: ws.cwd, scope: 'workspace' })
      if (candidate === null) continue
      if (
        best === null ||
        candidate.path.length < best.ref.path.length ||
        (candidate.path.length === best.ref.path.length && ws.id > best.id)
      ) {
        best = { id: ws.id, ref: candidate }
      }
    }
    if (best !== null) return { ...best.ref, conversationId: best.id }
  }

  // 3. Node-scoped fallback (absolute paths outside cwd, `~/...`, or links inside outside-cwd Markdown).
  if (scope === 'node') {
    const nodeRef = parseWorkspaceFileRef(unwrapped, {
      conversationCwd: opts.conversationCwd,
      workspaceBaseDir: opts.workspaceBaseDir,
      scope: 'node',
    })
    if (nodeRef !== null) {
      return { ...nodeRef, conversationId: opts.conversationId }
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// High-confidence inline-code & bash-command file path extractors
// ---------------------------------------------------------------------------

function looksLikeFilenameSegment(segment: string): boolean {
  if (segment === '' || segment === '.' || segment === '..') return false
  if (KNOWN_EXTENSIONLESS_FILENAMES.has(segment)) return true
  if (DOTFILE_NAME_RE.test(segment)) return true
  return FILE_EXTENSION_RE.test(segment)
}

function splitPathSegments(path: string): string[] {
  return path.split(/[\\/]/).filter((seg) => seg !== '')
}

/**
 * High-confidence file-path recognizer for inline Markdown `<code>` text.
 * Rejects commands, URLs, npm `@scope/pkg` identifiers, bare dotted symbols (`console.log`,
 * `res.json`, `process.env`), extensionless API routes (`/api/v1/users`), and `../` escapes
 * in chat prose, while recognizing real workspace & node file paths (with optional `:line` / `#L`).
 */
export function parseInlineCodeFileRef(
  raw: string | undefined,
  opts: {
    conversationId: number
    conversationCwd?: string
    workspaceBaseDir?: string
    treeWorkspaces?: ReadonlyArray<Pick<WorkspaceConversationNode, 'id' | 'cwd'>>
  },
): ResolvedWorkspaceFileTarget | null {
  if (typeof raw !== 'string') return null
  const trimmed = unwrapAngleBracketDestination(raw)
  if (trimmed === '' || trimmed.length > 512) return null
  if (INLINE_CODE_FORBIDDEN_RE.test(trimmed)) return null
  if (trimmed.startsWith('@')) return null

  const hashIdx = trimmed.indexOf('#')
  const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx)
  const fragment = hashIdx === -1 ? '' : trimmed.slice(hashIdx + 1)
  if (beforeHash === '' || beforeHash.includes('?')) return null

  const isFileScheme = /^file:\/\//i.test(beforeHash)
  if (!isFileScheme && !isWindowsDriveOrUnc(beforeHash)) {
    const maybeSuffix = splitTrailingLineSuffix(beforeHash)
    const schemeCheck = maybeSuffix !== null ? maybeSuffix.path : beforeHash
    if (EXPLICIT_SCHEME_RE.test(schemeCheck)) return null
  }

  // Resolve via the single source of truth first; reject relative `../` escapes in chat prose.
  if (!isFileScheme && (beforeHash.startsWith('../') || beforeHash === '..')) return null
  const resolved = resolveWorkspaceFileRef(trimmed, { ...opts, scope: 'node' })
  if (resolved === null) return null

  const hasLineRef = resolved.startLine !== undefined || parseLineRange(fragment).startLine !== undefined
  const pathWithoutSuffix = resolved.path
  const isAnchoredNodePath = isFileScheme || isTildePath(beforeHash) || beforeHash.startsWith('/') || isWindowsDriveOrUnc(beforeHash)
  const segments = splitPathSegments(pathWithoutSuffix)
  if (segments.length === 0) return null
  const lastSeg = segments[segments.length - 1]!

  if (isAnchoredNodePath) {
    // Reject single-segment POSIX roots like `/api`, `/etc`, `/users` unless carrying a file extension or line ref.
    if (beforeHash.startsWith('/') && segments.length === 1 && !FILE_EXTENSION_RE.test(lastSeg) && !hasLineRef) {
      return null
    }
    if (!looksLikeFilenameSegment(lastSeg) && !hasLineRef) return null
    return resolved
  }

  // Relative path in chat prose:
  if (segments.length === 1) {
    // Single-segment bare token: only allow curated root filenames or explicit `:line`/`#L` on an extensioned filename
    // (prevents false positives on `console.log`, `res.json`, `process.env`, `v1.2`, etc.).
    if (KNOWN_BARE_ROOT_FILENAMES.has(lastSeg)) return resolved
    if (hasLineRef && FILE_EXTENSION_RE.test(lastSeg) && !/^(?:console|process|window|document|res|req|err|error|object|array|math|json|number|string)\./i.test(lastSeg)) {
      return resolved
    }
    return null
  }

  // Multi-segment relative path (e.g. `packages/web/src/App.tsx`, `./scripts/run.sh`):
  if (!looksLikeFilenameSegment(lastSeg) && !hasLineRef) return null
  return resolved
}

const REDIRECTION_PREFIX_RE = /^(?:\d*(?:>>?|<<?|<>)|&>>?)/

/** Tokenize a bash command into shell-ish arguments (preserving quoted paths, stripping redirections & `--flag=path`). */
function tokenizeBashCommand(command: string): string[] {
  const tokens: string[] = []
  let i = 0
  const len = command.length
  while (i < len) {
    while (i < len && /[\s;|&()]/.test(command[i]!)) i++
    if (i >= len) break
    let current = ''
    let quote: '"' | "'" | null = null
    while (i < len) {
      const ch = command[i]!
      if (quote !== null) {
        if (ch === quote) {
          quote = null
          i++
          continue
        }
        if (quote === '"' && ch === '\\' && i + 1 < len) {
          current += command[i + 1]!
          i += 2
          continue
        }
        current += ch
        i++
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        i++
        continue
      }
      if (/[\s;|&()]/.test(ch)) break
      current += ch
      i++
    }
    if (current === '') continue
    const strippedRedir = current.replace(REDIRECTION_PREFIX_RE, '')
    if (strippedRedir === '') continue
    // Handle `--config=/etc/nginx/nginx.conf` or `-o=out.json`
    const eqIdx = strippedRedir.indexOf('=')
    if (eqIdx > 0 && strippedRedir.startsWith('-')) {
      const val = strippedRedir.slice(eqIdx + 1)
      if (val !== '') tokens.push(val)
      continue
    }
    if (strippedRedir.startsWith('-')) continue
    tokens.push(strippedRedir)
  }
  return tokens
}

/**
 * Extract up to `maxCount` unique high-confidence file paths referenced directly in a
 * `bash` command string (never scans noisy stdout/stderr).
 */
export function extractBashCommandFileRefs(
  command: string | undefined,
  opts: {
    conversationId: number
    conversationCwd?: string
    treeWorkspaces?: ReadonlyArray<Pick<WorkspaceConversationNode, 'id' | 'cwd'>>
  },
  maxCount = 5,
): ResolvedWorkspaceFileTarget[] {
  if (typeof command !== 'string' || command.trim() === '' || maxCount <= 0) return []
  const tokens = tokenizeBashCommand(command)
  const seen = new Set<string>()
  const result: ResolvedWorkspaceFileTarget[] = []
  for (const token of tokens) {
    const clean = token.replace(/[,;:]+$/, '')
    if (clean === '') continue
    const ref = parseInlineCodeFileRef(clean, opts)
    if (ref === null) continue
    const key = `${ref.conversationId}:${ref.path}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(ref)
    if (result.length >= maxCount) break
  }
  return result
}
