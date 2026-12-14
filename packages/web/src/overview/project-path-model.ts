import type { ConversationSummary } from '@helmx/protocol/browser'
import { formatProjectPathLabel, normalizeProjectPathKey } from '@helmx/ui'

/** Normalize a conversation's cwd into a canonical key while preserving POSIX and drive roots. */
export function overviewProjectKey(conv: Pick<ConversationSummary, 'cwd'> | { cwd?: string }): string {
  return normalizeProjectPathKey(conv.cwd)
}

/** Derive a short project label, adding parent segments when leaf names collide. */
export function overviewProjectLabel(projectKey: string, allKeys?: ReadonlyArray<string>): string {
  return formatProjectPathLabel(projectKey, allKeys)
}
