import { useCallback, useMemo, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { conversationScopeKey } from '../overview/conversation-groups.js'
import { markConversationsRead } from '../overview/overview-actions-model.js'
import { useConversationScopeCheck } from '../overview/use-conversation-grouping.js'
import { collectChanges } from './activity-model.js'

export function useActivity(activity: ConversationActivity, related?: ReadonlySet<number>, completed?: ReadonlyMap<number, number>) {
  const { global, directoryIssue, trees, directories, pending, background, tracking, work, unavailable, viewed, asks } = activity
  // Keep the actual reading target for receipts. Only the changes list spans all trees.
  const conversationId = activity.scope?.id
  const scope = useMemo(() => related && activity.scope ? { ...activity.scope, project: undefined } : global ? undefined : activity.scope,
    [related, global, activity.scope])
  const direct = useCallback((row: { ownerConversationId?: number; targetConversationId: number; sourceConversationId: number }) =>
    conversationId === row.ownerConversationId || conversationId === row.targetConversationId || conversationId === row.sourceConversationId, [conversationId])
  const items = useMemo(() => scope && directoryIssue ? [] : collectChanges({ trees, directories, scope, pending, background, tracking, related, completed, viewed, asks,
    work: related ? work.filter(row => direct({ ...row, targetConversationId: row.target.id })) : work }),
    [scope, directoryIssue, trees, directories, pending, background, tracking, work, viewed, asks, related, completed, direct])
  const missing = related ? unavailable.filter(direct) : unavailable
  const count = items.reduce((n, item) => item.kind === 'running' || item.kind === 'following' ? n : n + 1, missing.length)
  return { items, unavailable: missing, count, scope, directoryIssue }
}

export type Activity = ReturnType<typeof useActivity>

export function useMarkRead({ scope }: Activity) {
  const { t } = useWebLocale()
  const project = scope?.project
  const scopeKey = project && conversationScopeKey(project.directory, project.group?.id)
  const check = useConversationScopeCheck(scopeKey)
  const range = scopeKey ?? scope?.id
  const [state, setState] = useState<{ range: typeof range; pending?: string | number; error: string }>({ range, error: '' })
  if (state.range !== range) setState({ range, error: '' })
  async function mark(id: string | number, targets: readonly ConversationSummary[]) {
    if (state.pending !== undefined) return
    const request = { range, pending: id, error: '' }
    setState(request)
    const outcome = await markConversationsRead(targets, check)
    const error = outcome.rejected ? outcome.firstError || t('shell.overview.markReadFailedTitle') : ''
    // A late response belongs only to the request that is still displayed.
    setState(current => current === request ? { range, error } : current)
  }
  return { pending: state.pending, error: state.error, mark }
}
