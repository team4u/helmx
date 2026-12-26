import {
  HelmxError, computeCrossOsPosixRelative, normalizeTargetPath, pathRulesForShape,
  stripNonRootTrailingSep, targetPathShape, targetPlatformOf,
} from '@helmx/protocol'

const MAX_REL_PATH_LENGTH = 1024

export const resolveTargetShape = (nodePlatform: string | undefined, pathHint: string): 'posix' | 'win32' =>
  nodePlatform ? targetPlatformOf(nodePlatform) : (targetPathShape(pathHint) ?? 'posix')

export function normalizeAbsoluteForShape(rawPath: string, shape: 'posix' | 'win32', nodeId: string): string {
  const res = normalizeTargetPath(rawPath, shape)
  if (!res.ok) throw new HelmxError('validation_error', res.reason, 400, { nodeId, path: rawPath })
  return stripNonRootTrailingSep(res.path, shape)
}

export function normalizeScopedRelPath(rawRelPath: string, opts: { allowEmpty?: boolean } = {}): string {
  if (typeof rawRelPath !== 'string') throw new HelmxError('validation_error', 'relative path must be a string', 400)
  if (rawRelPath.length > MAX_REL_PATH_LENGTH) {
    throw new HelmxError('validation_error', `relative path exceeds maximum length of ${MAX_REL_PATH_LENGTH} characters`, 400)
  }
  if (/[\x00-\x1f\x7f]/.test(rawRelPath)) throw new HelmxError('validation_error', 'relative path must not contain NUL or control characters', 400)
  if (rawRelPath.includes('\\')) throw new HelmxError('validation_error', `relative path must use POSIX '/' separators (got '${rawRelPath}')`, 400, { path: rawRelPath })
  if (/^[A-Za-z]:/.test(rawRelPath)) throw new HelmxError('validation_error', `relative path must not contain a Windows drive prefix (got '${rawRelPath}')`, 400, { path: rawRelPath })
  if (rawRelPath.startsWith('/')) throw new HelmxError('validation_error', `relative path must not be absolute (got '${rawRelPath}')`, 400, { path: rawRelPath })
  const trimmed = opts.allowEmpty && rawRelPath.endsWith('/') ? rawRelPath.replace(/\/+$/, '') : rawRelPath
  if (trimmed === '') {
    if (opts.allowEmpty) return ''
    throw new HelmxError('validation_error', 'relative path must not be empty', 400)
  }
  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new HelmxError('validation_error', `relative path contains invalid segment '${seg}' (got '${rawRelPath}')`, 400, { path: rawRelPath })
    }
  }
  return segments.join('/')
}

export function joinCanonicalRootAndRel(canonRoot: string, relPath: string, shape: 'posix' | 'win32'): string {
  return relPath === '' ? canonRoot : stripNonRootTrailingSep(pathRulesForShape(shape).join(canonRoot, ...relPath.split('/')), shape)
}

export function isCanonicalInsideRoot(canonRoot: string, candidate: string, shape: 'posix' | 'win32', allowEqual = false): boolean {
  const relative = computeCrossOsPosixRelative(canonRoot, candidate, shape)
  return relative !== undefined && (allowEqual || relative !== '')
}
