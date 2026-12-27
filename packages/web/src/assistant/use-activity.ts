import { useCallback, useEffect, useMemo, useState } from 'react'
import { usePersistedState } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isPageActive } from '../lib/browser-notification.js'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { conversationScopeKey } from '../overview/conversation-groups.js'
import { markConversationsRead } from '../overview/overview-actions-model.js'
import { useConversationScopeCheck } from '../overview/use-conversation-grouping.js'
import { collectChanges, type ActivityItem } from './activity-model.js'

const MAX_SEEN_RUNS = 512
const parseSeen = (value: unknown): string[] => Array.isArray(value) ? value.filter((key): key is string =>
  typeof key === 'string' && /^(?:\d+:\d+|work:\["[a-zA-Z0-9._:-]+\/[a-zA-Z0-9._-]+","[a-zA-Z0-9._-]+"\]:[a-z]+):\d+$/.test(key)).slice(-MAX_SEEN_RUNS) : []

function rememberRuns(previous: string[], keys: string[]) {
  const latest = new Set(keys)
  return [...previous.filter(key => !latest.has(key)), ...latest].slice(-MAX_SEEN_RUNS)
}

export function useActivity(activity: ConversationActivity, related?: ReadonlySet<number>, completed?: ReadonlyMap<number, number>) {
  const { global, directoryIssue, trees, directories, pending, background, tracking, work, unavailable, viewed } = activity
  // Keep the actual reading target for receipts. Only the changes list spans all trees.
  const conversationId = activity.scope?.id
  const scope = useMemo(() => related && activity.scope ? { ...activity.scope, project: undefined } : global ? undefined : activity.scope,
    [related, global, activity.scope])
  const direct = useCallback((row: { ownerConversationId?: number; targetConversationId: number; sourceConversationId: number }) =>
    conversationId === row.ownerConversationId || conversationId === row.targetConversationId || conversationId === row.sourceConversationId, [conversationId])
  const [keys, setKeys] = usePersistedState<string[]>('assistant-seen-runs', [], { tier: 'local', parse: parseSeen })
  const seen = useMemo(() => new Set(keys), [keys])
  const items = useMemo(() => scope && directoryIssue ? [] : collectChanges({ trees, directories, scope, pending, background, tracking, related, completed, viewed, seen,
    work: related ? work.filter(row => direct({ ...row, targetConversationId: row.target.id })) : work }),
    [scope, directoryIssue, trees, directories, pending, background, tracking, work, viewed, seen, related, completed, direct])
  // Only reading the actual conversation or explicitly marking it read acknowledges a run.
  useEffect(() => {
    if (conversationId === undefined || !viewed.has(conversationId) || !isPageActive()) return
    const active = items.flatMap(item => item.source.id === conversationId && item.progressKey ? [item.progressKey] : []).slice(0, MAX_SEEN_RUNS)
    if (active.some(key => !seen.has(key))) setKeys(prev => rememberRuns(prev, active))
  }, [items, conversationId, viewed, seen, setKeys])
  const missing = related ? unavailable.filter(direct) : unavailable
  const count = items.reduce((n, item) => item.seen ? n : n + 1, missing.length)
  return { items, unavailable: missing, count, scope, directoryIssue, setKeys }
}

export type Activity = ReturnType<typeof useActivity>

export function useMarkRead({ scope, setKeys }: Activity) {
  const { t } = useWebLocale()
  const [pending, setPending] = useState<string | number>()
  const [error, setError] = useState('')
  const project = scope?.project
  const check = useConversationScopeCheck(project && conversationScopeKey(project.directory, project.group?.id))
  async function mark(id: string | number, items: readonly ActivityItem[]) {
    if (pending !== undefined) return
    setPending(id)
    setError('')
    try {
      const done = items.filter(item => item.kind === 'done').map(item => item.source)
      const outcome = await markConversationsRead(done, check)
      const failed = new Set(outcome.failedIds)
      const keys = items.flatMap(item => item.progressKey && (item.kind !== 'done' || !failed.has(item.source.id)) ? [item.progressKey] : [])
      if (keys.length) setKeys(prev => rememberRuns(prev, keys))
      if (outcome.rejected) setError(outcome.firstError || t('shell.overview.markReadFailedTitle'))
    } finally { setPending(undefined) }
  }
  return { pending, error, mark }
}
