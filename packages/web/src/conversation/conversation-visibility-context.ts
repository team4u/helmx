import { createContext, useCallback, useContext, useRef } from 'react'
import { parseNavigationTarget } from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { useHelmxExternalStore } from '../lib/store-context.js'
import { canRevealInEmptyWorkbench } from '../lib/workbench-navigation.js'
import { entryEnd } from './entry-window-model.js'

export interface ConversationVisibility {
  readonly conversationId: number
  readonly staged: boolean
  readonly revealScreen?: (entryId: number, pluginId: string, target: string) => void
}

/** A result can request display once while its source is in front. Never replay on remount or history paging. */
export function useToolScreenReveal(conversationId: number, enabled: boolean) {
  const store = useHelmxExternalStore()
  const through = useRef(Infinity)
  useIsomorphicLayoutEffect(() => {
    if (!enabled || !store) return
    const detail = store.getConversationDetail(conversationId)
    const last = detail?.entries.at(-1)
    through.current = Math.max(store.getConversationSummary(conversationId)?.lastEntryId ?? 0, detail?.lastEntryId ?? 0, last ? entryEnd(last) : 0)
    return () => { through.current = Infinity }
  }, [store, conversationId, enabled])
  return useCallback((entryId: number, pluginId: string, target: string) => {
    if (!store || entryId <= through.current) return
    through.current = entryId
    const screen = parseNavigationTarget(target)
    if (screen?.kind !== 'screen' || screen.pluginId !== pluginId || document.hidden || !canRevealInEmptyWorkbench(store, conversationId) ||
      !store.getGroupedUi().screens.some(item => item.pluginId === pluginId && item.spec.id === screen.screenId)) return
    store.actions.openTarget(target, { split: true, focus: false, tabMode: 'pinned' })
  }, [store, conversationId])
}

export const ConversationVisibilityContext = createContext<ConversationVisibility | null>(null)

export function useConversationVisibility(): ConversationVisibility | null {
  return useContext(ConversationVisibilityContext)
}
