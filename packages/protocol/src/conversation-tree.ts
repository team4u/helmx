import type { ConversationSummary } from './conversation.js'

export const CONVERSATION_TREE_BUCKETS = ['needs_attention', 'unread_done', 'running', 'quiet', 'archived'] as const
export const CONVERSATION_TREE_DEFAULT_LIMIT = 50
export const CONVERSATION_TREE_MAX_LIMIT = 100
export const CONVERSATION_TREE_MAX_ANCESTORS = 32

/** The host stamp excludes internal runs from the overview's foreground activity. */
export function isVisibleConversationRun(conversation: Pick<ConversationSummary, 'status' | 'quiet'>): boolean {
  return conversation.status === 'working' && conversation.quiet !== true
}

/** Match the overview's workspace filter across POSIX and Windows paths. */
export function conversationTreeProjectKey(cwd: string): string {
  const path = cwd.trim()
  if (/^\/+$/u.test(path)) return '/'
  if (/^\\+$/u.test(path)) return '\\'
  if (/^[A-Za-z]:[/\\]+$/u.test(path)) return `${path[0]!.toUpperCase()}:${path.includes('\\') ? '\\' : '/'}`
  return path.replace(/[/\\]+$/u, '')
}

export function conversationTreeProjectLabels(keys: Iterable<string>): Map<string, string> {
  const labels = new Map<string, string>()
  const segments = new Map<string, string[]>()
  const occurrences = new Map<string, number>()
  for (const key of new Set(keys)) {
    if (!key) continue
    const parts = key.split(/[/\\]+/u).filter(Boolean)
    segments.set(key, parts)
    const leaf = parts.at(-1) ?? key
    occurrences.set(leaf, (occurrences.get(leaf) ?? 0) + 1)
  }
  for (const [key, parts] of segments) {
    const leaf = parts.at(-1) ?? key
    labels.set(key, parts.length > 1 && occurrences.get(leaf)! > 1 ? parts.slice(-2).join('/') : leaf)
  }
  return labels
}
