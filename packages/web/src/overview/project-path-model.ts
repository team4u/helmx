import type { ConversationSummary } from '@helmx/protocol/browser'

/** Normalize a conversation's cwd into a canonical key while preserving POSIX and drive roots. */
export function overviewProjectKey(conv: Pick<ConversationSummary, 'cwd'> | { cwd?: string }): string {
  const trimmed = (conv.cwd ?? '').trim()
  if (trimmed === '') return ''
  if (/^\/+$/u.test(trimmed)) return '/'
  if (/^\\+$/u.test(trimmed)) return '\\'
  if (/^[A-Za-z]:[/\\]+$/u.test(trimmed)) {
    return `${trimmed[0]!.toUpperCase()}:${trimmed.includes('\\') ? '\\' : '/'}`
  }
  return trimmed.replace(/[/\\]+$/u, '')
}

function splitPathSegments(projectKey: string): string[] {
  return projectKey.split(/[/\\]+/u).filter((segment) => segment !== '')
}

/** Derive a short project label, adding parent segments when leaf names collide. */
export function overviewProjectLabel(projectKey: string, allKeys?: ReadonlyArray<string>): string {
  if (projectKey === '') return ''
  const parts = splitPathSegments(projectKey)
  if (parts.length === 0) return projectKey
  const base = parts[parts.length - 1]!
  if (allKeys === undefined || allKeys.length <= 1) return base
  const hasCollision = allKeys.some((other) => {
    if (other === '' || other === projectKey) return false
    const otherParts = splitPathSegments(other)
    return otherParts.length > 0 && otherParts[otherParts.length - 1] === base
  })
  if (!hasCollision || parts.length < 2) return base
  return `${parts[parts.length - 2]}/${base}`
}
