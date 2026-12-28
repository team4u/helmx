import { useEffect, useReducer, useState } from 'react'
import { isConversationArchived, type ConversationModelOverrideCounts, type ConversationSummary } from '@helmx/protocol/browser'
import { coreRpc } from '../lib/api.js'
import { summaryChange } from '../lib/conversation-index.js'
import { errorText } from '../lib/error-text.js'
import { useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'

function overrideFlags(conversation: ConversationSummary | undefined, profileId?: string): number {
  if (!conversation || isConversationArchived(conversation) || profileId !== undefined && profileId !== conversation.profileId) return 0
  return Number(!!conversation.modelOverride?.trim()) + 2 * Number(conversation.runtimeModelOverride === true)
}

export function useModelOverrideCounts(enabled: boolean, profileId?: string) {
  const store = useHelmxExternalStore()
  const authenticated = useHelmxSelector(state => state.auth.authenticated, () => false)
  const [attempt, retry] = useReducer(n => n + 1, 0)
  const [state, setState] = useState<{ store: typeof store; profileId?: string; counts?: ConversationModelOverrideCounts; error?: string }>()

  useEffect(() => {
    if (!enabled || !authenticated || !store) {
      setState(undefined)
      return
    }
    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = () => {
      timer = undefined
      controller?.abort()
      const { signal } = controller = new AbortController()
      void coreRpc.call('models.override_counts', { profileId }, { signal }).then(counts => {
        if (!signal.aborted) setState({ store, profileId, counts })
      }, error => {
        if (!signal.aborted) setState({ store, profileId, error: errorText(error) })
      })
    }
    const schedule = () => { timer ??= setTimeout(load, 100) }
    const stop = store.zustand.subscribe((current, previous) => {
      const conversations = current.live.conversations
      if (current.auth.sseConnected && !previous.auth.sseConnected) { schedule(); return }
      if (conversations === previous.live.conversations) return
      const change = summaryChange(conversations)
      if (change?.from.deref() === previous.live.conversations &&
          overrideFlags(change.before, profileId) === overrideFlags(change.after, profileId)) return
      schedule()
    })
    load()
    return () => { stop(); clearTimeout(timer); controller?.abort() }
  }, [attempt, authenticated, enabled, profileId, store])

  const current = enabled && authenticated && state?.store === store && state?.profileId === profileId ? state : undefined
  return { counts: current?.counts, error: current?.error, retry }
}
