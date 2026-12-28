/** Normalize a working directory path while preserving POSIX and drive roots. */
export function normalizeProjectPathKey(cwd?: string | null): string {
  const path = (cwd ?? '').trim()
  if (/^\/+$/u.test(path)) return '/'
  if (/^\\+$/u.test(path)) return '\\'
  if (/^[A-Za-z]:[/\\]+$/u.test(path)) return `${path[0]!.toUpperCase()}:${path.includes('\\') ? '\\' : '/'}`
  return path.replace(/[/\\]+$/u, '')
}

function splitPathSegments(key: string): string[] {
  return key.split(/[/\\]+/u).filter(Boolean)
}

/** Format workspace keys in one pass so groups with colliding names stay distinguishable. */
export function projectPathLabels(keys: Iterable<string>): Map<string, string> {
  const labels = new Map<string, string>()
  const firstByLeaf = new Map<string, { key: string; qualified: string }>()
  for (const key of keys) {
    if (!key || labels.has(key)) continue
    const parts = splitPathSegments(key)
    const leaf = parts.at(-1) ?? key
    const qualified = parts.length > 1 ? parts.slice(-2).join('/') : leaf
    const first = firstByLeaf.get(leaf)
    if (first) {
      labels.set(first.key, first.qualified)
      labels.set(key, qualified)
    } else {
      firstByLeaf.set(leaf, { key, qualified })
      labels.set(key, leaf)
    }
  }
  return labels
}

export function formatProjectPathLabel(projectKey: string, allKeys?: readonly string[]): string {
  if (!projectKey) return ''
  const parts = splitPathSegments(projectKey)
  const leaf = parts.at(-1) ?? projectKey
  const collides = parts.length > 1 && allKeys?.some(other => other !== projectKey && splitPathSegments(other).at(-1) === leaf)
  return collides ? parts.slice(-2).join('/') : leaf
}
