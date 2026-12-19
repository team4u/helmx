import { useRef } from 'react'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { useHelmxExternalStore } from '../store-context.js'
import type { WindowStageKind } from './cache-retention.js'

export function useRetainedConversationWindows(
  windows: readonly { conversationId: number }[],
  kind: WindowStageKind,
  enabled = true,
): void {
  const store = useHelmxExternalStore()
  const token = useRef(Symbol(`${kind}-conversation-windows`)).current
  useIsomorphicLayoutEffect(() => {
    if (!enabled || !store) return
    store.attachWindowStage(token, kind)
    return () => store.detachWindowStage(token)
  }, [enabled, kind, store, token])
  useIsomorphicLayoutEffect(() => {
    if (enabled && store) store.syncRetainedConversationWindows(token, windows.map((window) => window.conversationId))
  }, [enabled, kind, store, token, windows])
}
