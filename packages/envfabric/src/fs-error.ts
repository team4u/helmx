import { HelmxError } from '@helmx/protocol'

/** Keep SDK and node errno mappings identical while preserving scan-specific diagnostics. */
export function mapFsError(error: { code: string; message: string }, nodeId: string, path: string, scan = false): HelmxError {
  const { code, message } = error
  const failure = (name: string, status: number, detail: string) => new HelmxError(name, detail, status, { nodeId, path })
  const location = `on node ${nodeId}: ${path}`
  switch (code) {
    case 'not_found': return failure(code, 404, `${scan ? 'directory' : 'path'} not found ${location}`)
    case 'not_directory': return failure('not_a_directory', 400, `path is not a directory ${location}`)
    case 'permission_denied': return failure(code, 403, `permission denied${scan ? ' scanning directory' : ''} ${location}`)
    case 'invalid': return failure('validation_error', 400, message)
    case 'aborted': return failure(code, 499, scan ? 'directory tree scan cancelled' : 'filesystem operation cancelled')
  }
  if (!scan && code === 'is_directory') return failure(code, 400, `path is a directory ${location}`)
  if (!scan && code === 'not_supported') return failure(code, 501, message)
  return new HelmxError(scan ? 'node_scan_tree_failed' : 'fs_error', message, 502, { nodeId, path, code })
}
