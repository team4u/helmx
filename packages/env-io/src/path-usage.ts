/**
 * Fail-closed Linux `/proc` process-usage scanner for a target path (cwd + open fds, read-only).
 */
import { targetPathShape, type NodePathUsage, type NodePathUsageProcess } from '@helmx/protocol'

export interface PathUsageIo {
  readlink(path: string): Promise<string>
  readdir(path: string): Promise<string[]>
  stat(path: string): Promise<{ uid: number }>
  readFile(path: string): Promise<string>
  realpath(path: string): Promise<string>
}

export type PathUsageFailureCode = 'invalid' | 'not_supported' | 'aborted' | 'permission_denied' | 'unknown'
export type PathUsageScanResult =
  | { ok: true; value: NodePathUsage }
  | { ok: false; error: { code: PathUsageFailureCode; message: string } }

export interface ScanPathUsageOptions {
  io: PathUsageIo
  platform: string
  procRoot?: string
  maxPids?: number
  maxReported?: number
  maxDiagnostics?: number
  signal?: AbortSignal
}

const PID_BATCH_SIZE = 16
const errCode = (e: unknown): string | undefined => (e as { code?: string } | null)?.code
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const isGoneCode = (code: string | undefined): boolean => code === 'ENOENT' || code === 'ESRCH'

/** Validate a POSIX absolute scan path (non-empty, <=4096 chars, no NUL/empty/`.`/`..` segments). */
export function validatePosixScanPath(path: string): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof path !== 'string' || path.length === 0) return { ok: false, message: 'path must be a non-empty string' }
  if (path.includes('\u0000')) return { ok: false, message: 'path contains a NUL byte' }
  if (path.length > 4096) return { ok: false, message: `path exceeds 4096 characters (got ${path.length})` }
  if (!path.startsWith('/')) {
    return { ok: false, message: `path must be an absolute path starting with '/' (got ${JSON.stringify(path.slice(0, 40))})` }
  }
  const normalized = (path.length > 1 && path.endsWith('/') ? path.replace(/\/+$/, '') : path) || '/'
  if (normalized !== '/') {
    for (const seg of normalized.split('/').slice(1)) {
      if (seg === '') return { ok: false, message: `path contains an empty segment (got ${JSON.stringify(path.slice(0, 40))})` }
      if (seg === '.' || seg === '..') {
        return { ok: false, message: `path contains a '.' or '..' segment (got ${JSON.stringify(path.slice(0, 40))})` }
      }
    }
  }
  return { ok: true, value: normalized }
}

function pathContains(base: string, candidate: string): boolean {
  const c = candidate.endsWith(' (deleted)') ? candidate.slice(0, -10) : candidate
  if (c === base) return true
  return c.startsWith(base.endsWith('/') ? base : `${base}/`)
}

/** Scan processes holding `cwd` or open `fd`s at or below `target` (never throws). */
export async function scanPathUsage(target: string, options: ScanPathUsageOptions): Promise<PathUsageScanResult> {
  const { io, platform } = options
  const procRoot = options.procRoot ?? '/proc'
  const maxPids = options.maxPids ?? 262_144
  const maxReported = options.maxReported ?? 256
  const maxDiag = options.maxDiagnostics ?? 32
  const diagEntries: string[] = []
  let diagExtra = 0
  const addDiag = (entry: string) => {
    if (diagEntries.length < maxDiag) diagEntries.push(entry)
    else diagExtra += 1
  }

  const validated = validatePosixScanPath(target)
  const winShaped =
    platform === 'win32' && typeof target === 'string' && !target.includes('\u0000') && targetPathShape(target) === 'win32'
  if (!validated.ok && !winShaped) return { ok: false, error: { code: 'invalid', message: validated.message } }
  if (platform !== 'linux') {
    return {
      ok: false,
      error: { code: 'not_supported', message: `path-usage scanning is only supported on Linux /proc (target platform '${platform}' is unsupported)` },
    }
  }
  const rawPath = validated.ok ? validated.value : target
  const bases = new Set<string>([rawPath])
  try {
    const real = await io.realpath(rawPath)
    if (real) bases.add(real)
  } catch (error) {
    const code = errCode(error)
    if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, error: { code: 'permission_denied', message: `permission denied resolving target realpath (${code}: ${errMsg(error)}); match bases incomplete, scan rejected` } }
    }
    if (code !== 'ENOENT') {
      return { ok: false, error: { code: 'unknown', message: `failed to resolve target realpath (${code ?? 'UNKNOWN'}: ${errMsg(error)}), scan rejected` } }
    }
  }

  let entries: string[]
  try {
    entries = await io.readdir(procRoot)
  } catch (error) {
    const code = errCode(error)
    return {
      ok: false,
      error: {
        code: code === 'EACCES' || code === 'EPERM' ? 'not_supported' : 'unknown',
        message: `failed to list ${procRoot} (${code ?? 'UNKNOWN'}: ${errMsg(error)})`,
      },
    }
  }

  const pids = entries
    .filter((n) => n.length > 0 && n.length <= 10 && /^\d+$/.test(n))
    .map((n) => Number.parseInt(n, 10))
    .sort((a, b) => a - b)

  let complete = true
  if (pids.length > maxPids) {
    complete = false
    addDiag(`PID count ${pids.length} exceeds scan limit ${maxPids}; only the first ${maxPids} PIDs were scanned (scan incomplete)`)
  }

  const processes: NodePathUsageProcess[] = []
  const matchedPids = new Set<number>()
  const pidDenied = new Set<number>()
  let matchedTotal = 0
  let truncated = false
  let unobservable = 0
  const baseList = [...bases]
  const isAborted = (): boolean => options.signal?.aborted === true
  const matchesTarget = (p: string): boolean => p.startsWith('/') && baseList.some((b) => pathContains(b, p))

  const recordDenied = (pid: number, what: string, uid: number | undefined, code: string): void => {
    if (pidDenied.has(pid)) return
    pidDenied.add(pid)
    const owner = uid !== undefined ? ` (uid ${uid})` : ''
    if (code === 'EACCES' || code === 'EPERM') {
      unobservable += 1
      addDiag(`pid ${pid}${owner}: permission denied reading ${what} (${code}); process unobservable (cross-uid or non-dumpable, excluded from completeness check)`)
    } else {
      complete = false
      addDiag(`pid ${pid}${owner}: failed reading ${what} (${code}); process usage unknown`)
    }
  }

  const scanSinglePid = async (pid: number) => {
    if (isAborted()) return { pid, aborted: true }
    let denied: { what: string; uid: number | undefined; code: string } | undefined
    const noteDenied = (what: string, uid: number | undefined, code: string) => {
      denied ??= { what, uid, code }
    }
    const readWithRecheck = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await fn()
      } catch (e) {
        if (isGoneCode(errCode(e))) return undefined
      }
      let uid: number
      try {
        uid = (await io.stat(`${procRoot}/${pid}`)).uid
      } catch (e) {
        const code = errCode(e)
        if (!isGoneCode(code)) noteDenied(what, undefined, code ?? 'UNKNOWN')
        return undefined
      }
      try {
        return await fn()
      } catch (e) {
        const code = errCode(e)
        if (!isGoneCode(code)) noteDenied(what, uid, code ?? 'UNKNOWN')
        return undefined
      }
    }

    const cwd = await readWithRecheck('cwd', () => io.readlink(`${procRoot}/${pid}/cwd`))
    if (cwd !== undefined && matchesTarget(cwd)) {
      return { pid, aborted: false, match: { source: 'cwd' as const, path: cwd }, denied }
    }
    const fdNames = await readWithRecheck('fd', () => io.readdir(`${procRoot}/${pid}/fd`))
    if (fdNames === undefined) return { pid, aborted: false, denied }

    let match: { source: 'cwd' | 'fd'; path: string } | undefined
    for (const fdName of fdNames) {
      if (!/^\d+$/.test(fdName)) continue
      if (isAborted()) return { pid, aborted: true, match, denied }
      const link = await readWithRecheck(`fd/${fdName}`, () => io.readlink(`${procRoot}/${pid}/fd/${fdName}`))
      if (link !== undefined && match === undefined && matchesTarget(link)) {
        match = { source: 'fd', path: link }
      }
    }
    return { pid, aborted: false, match, denied }
  }

  const pidsToScan = pids.slice(0, maxPids)
  for (let offset = 0; offset < pidsToScan.length; offset += PID_BATCH_SIZE) {
    if (isAborted()) return { ok: false, error: { code: 'aborted', message: 'path-usage scan aborted' } }
    const results = await Promise.all(pidsToScan.slice(offset, offset + PID_BATCH_SIZE).map(scanSinglePid))
    if (isAborted() || results.some((r) => r.aborted)) {
      return { ok: false, error: { code: 'aborted', message: 'path-usage scan aborted' } }
    }
    for (const r of results) {
      if (r.denied !== undefined) recordDenied(r.pid, r.denied.what, r.denied.uid, r.denied.code)
      if (r.match !== undefined && !matchedPids.has(r.pid)) {
        matchedPids.add(r.pid)
        matchedTotal += 1
        if (processes.length >= maxReported) {
          truncated = true
        } else {
          let name: string | undefined
          try {
            const comm = (await io.readFile(`${procRoot}/${r.pid}/comm`)).trim().split('\n', 1)[0]
            if (comm) name = comm
          } catch { /* ignore unreadable comm */ }
          processes.push({ pid: r.pid, ...(name !== undefined ? { name } : {}), source: r.match.source, path: r.match.path })
        }
      }
    }
    if (offset + PID_BATCH_SIZE < pidsToScan.length) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  return {
    ok: true,
    value: {
      path: rawPath,
      processes,
      matchedTotal,
      processesTruncated: truncated,
      complete,
      unobservable,
      diagnostics: diagExtra > 0 ? [...diagEntries, `... and ${diagExtra} more omitted diagnostic(s)`] : diagEntries,
    },
  }
}
