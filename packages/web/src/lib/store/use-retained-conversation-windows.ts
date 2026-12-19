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
  const stageToken = useRef<symbol | null>(null)
  useIsomorphicLayoutEffect(() => {
    if (!enabled || !store) return
    const token = Symbol(`${kind}-conversation-windows`)
    stageToken.current = token
    store.attachWindowStage(token, kind)
    return () => {
      stageToken.current = null
      store.detachWindowStage(token)
    }
  }, [enabled, kind, store])
  useIsomorphicLayoutEffect(() => {
    if (store && stageToken.current !== null) {
      store.syncRetainedConversationWindows(stageToken.current, windows.map((window) => window.conversationId))
    }
  }, [enabled, kind, store, windows])
}
