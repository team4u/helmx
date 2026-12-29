import { useContext } from 'react'
import { ConversationPreviewContext } from '@helmx/plugin-client'
import { useHelmxExternalStore } from '../lib/store-context.js'
import { resolveTargetString } from '../lib/types.js'

/** Resolve profile and tag references against the live directory at click time. */
export function useConversationReference() {
  const store = useHelmxExternalStore()
  const preview = useContext(ConversationPreviewContext)
  return {
    dismiss: preview.dismiss,
    inspect(route: string, origin: HTMLElement) {
      if (!store || !route.startsWith('conversation:')) return false
      const target = resolveTargetString(route, store.getConversationWorkingSet())
      if (target?.kind !== 'conversation') return false
      origin.dispatchEvent(new Event('helmx:hand-off-preview', { bubbles: true }))
      preview.open(target.conversationId, target.entryId, origin)
      return true
    },
  }
}
