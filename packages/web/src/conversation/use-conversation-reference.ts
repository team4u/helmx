import { useContext } from 'react'
import { ConversationPreviewContext } from '@helmx/plugin-client'
import { useHelmxExternalStore, useStoreActions } from '../lib/store-context.js'
import { resolveTargetString } from '../lib/types.js'

/** Resolve profile and tag references against the live directory at click time. */
export function useConversationReference() {
  const store = useHelmxExternalStore()
  const { openTarget, setActiveModal } = useStoreActions()
  const preview = useContext(ConversationPreviewContext)
  return {
    open(route: string, origin: HTMLElement, direct: boolean, surface?: 'composer' | 'message') {
      const target = !direct && store && route.startsWith('conversation:')
        ? resolveTargetString(route, store.getConversationWorkingSet()) : null
      if (target?.kind === 'conversation') {
        origin.dispatchEvent(new Event('helmx:hand-off-preview', { bubbles: true }))
        preview.open(target.conversationId, target.entryId, origin)
        return
      }
      if (origin.closest('.preview-modal')) setActiveModal(null)
      if (!direct) openTarget(route, { split: true })
      else openTarget(route, surface === 'composer' ? { split: true, tabMode: 'pinned' } : { tabMode: 'pinned', history: 'push' })
    },
  }
}
