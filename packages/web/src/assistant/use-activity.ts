import { useEffect, useMemo, useState } from 'react'
import { usePersistedState } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isPageActive } from '../lib/browser-notification.js'
import { useConversationSummary, useHelmxSelector } from '../lib/store-context.js'
import { conversationScopeKey } from '../overview/conversation-groups.js'
import { markConversationsRead } from '../overview/overview-actions-model.js'
import { useConversationGrouping, useConversationScopeCheck } from '../overview/use-conversation-grouping.js'
import { useConversationTracking } from '../overview/use-conversation-tracking.js'
import { useActivityBackground, useAttentionTrees, useReadingTargets, useViewedConversations } from '../shell/use-attention-indicator.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import { projectOf, collectChanges } from './activity-model.js'

const MAX_SEEN_RUNS = 512
const parseSeen = (value: unknown): string[] => Array.isArray(value) ? value.filter((key): key is string =>
  typeof key === 'string' && /^\d+:\d+:\d+$/.test(key)).slice(-MAX_SEEN_RUNS) : []

function rememberRuns(previous: string[], keys: string[]) {
  const unique = new Set(previous)
  for (const key of keys) unique.add(key)
  return unique.size === previous.length ? previous : [...unique].slice(-MAX_SEEN_RUNS)
}

export function useActivity(conversationId?: number) {
  const { all, directoryIssue } = useConversationGrouping('status')
  const trees = useAttentionTrees()
  const conversation = useConversationSummary(conversationId)
  const rootId = useHelmxSelector(s => conversationId === undefined ? undefined : resolveNotificationRootId(s.summaryById, conversationId))
  const asks = useHelmxSelector(s => s.pendingAsksByConv)
  const { background } = useActivityBackground()
  const viewed = useViewedConversations(useReadingTargets())
  const project = useMemo(() => rootId === undefined ? undefined : projectOf(all, rootId), [all, rootId])
  const scope = useMemo(() => conversationId === undefined || rootId === undefined ? undefined : { id: conversationId, rootId, project, conversation },
    [conversationId, rootId, project, conversation])
  const { tracking, attention } = useConversationTracking(all, project)
  const [keys, setKeys] = usePersistedState<string[]>('assistant-seen-runs', [], { tier: 'local', parse: parseSeen })
  const seen = useMemo(() => new Set(keys), [keys])
  const items = useMemo(() => scope && directoryIssue ? [] : collectChanges({ trees, directories: all, scope, asks, background, tracking, attention, viewed, seen }),
    [scope, directoryIssue, trees, all, asks, background, tracking, attention, viewed, seen])
  // Only reading the actual conversation or explicitly marking it read acknowledges a run.
  const activeRun = conversationId !== undefined && viewed.has(conversationId)
    ? items.find(item => item.source.id === conversationId)?.progressKey : undefined
  useEffect(() => {
    if (activeRun && !seen.has(activeRun) && isPageActive()) setKeys(prev => rememberRuns(prev, [activeRun]))
  }, [activeRun, seen, setKeys])
  const count = items.reduce((n, item) => item.seen ? n : n + 1, 0)
  return { items, count, scope, directories: all, directoryIssue, setKeys }
}

export type Activity = ReturnType<typeof useActivity>

export function useMarkRead({ items, scope, setKeys }: Activity) {
  const { t } = useWebLocale()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const project = scope?.project
  const check = useConversationScopeCheck(project && conversationScopeKey(project.directory, project.group?.id))
  const done = items.filter(item => item.kind === 'done').map(item => item.source)
  const runs = items.flatMap(item => !item.seen && item.progressKey ? [item.progressKey] : [])
  async function mark() {
    if (pending) return
    setPending(true)
    setError('')
    try {
      if (runs.length) setKeys(prev => rememberRuns(prev, runs))
      const outcome = await markConversationsRead(done, check)
      if (outcome.rejected) setError(outcome.firstError || t('shell.overview.markReadFailedTitle'))
    } finally { setPending(false) }
  }
  return { pending, error, mark, available: !!(done.length || runs.length) }
}
