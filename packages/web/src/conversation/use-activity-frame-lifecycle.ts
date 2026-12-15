/** Shared `<Activity>` keep-alive frame lifecycle hook (dirty mirroring + silent wake refresh). */
import { useEffect, useRef } from 'react'
import {
  clearComposerDirty,
  clearConversationFormDirty,
  isComposerDirtySnapshot,
  setComposerDirty,
  setConversationFormDirty,
} from './conversation-stores.js'
import type { ConversationDirtySink } from './conversation-window-model.js'

export function useActivityFrameLifecycle({
  frameDirtyKey, conversationId, visible, loadConversationDetail,
}: {
  frameDirtyKey: string
  conversationId: number
  visible: boolean
  loadConversationDetail: (conversationId: number, force?: boolean, opts?: { silent?: boolean; limit?: number; turns?: number }) => Promise<unknown>
}): ConversationDirtySink {
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const mountedRef = useRef(true)
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])

  const dirtySinkRef = useRef<ConversationDirtySink | null>(null)
  dirtySinkRef.current ??= { current: null, forms: new Map(), isHidden: !visible }
  const dirtySink = dirtySinkRef.current
  dirtySink.isHidden = !visible
  dirtySink.publish = (snapshot) => {
    if (!mountedRef.current || visibleRef.current) return
    if (isComposerDirtySnapshot(snapshot)) setComposerDirty(frameDirtyKey, snapshot, conversationId)
    else clearComposerDirty(frameDirtyKey)
  }

  const wasVisibleRef = useRef(visible)
  const formFrameDirtyKey = `${frameDirtyKey}:forms`
  useEffect(() => {
    const clearBoth = () => { clearComposerDirty(frameDirtyKey); clearConversationFormDirty(formFrameDirtyKey) }
    if (visible) { clearBoth(); return }
    const snapshot = dirtySink.current
    if (snapshot !== null && isComposerDirtySnapshot(snapshot)) setComposerDirty(frameDirtyKey, snapshot, conversationId)
    else clearComposerDirty(frameDirtyKey)
    if (dirtySink.forms !== undefined && Array.from(dirtySink.forms.values()).some(Boolean)) {
      setConversationFormDirty(formFrameDirtyKey, true, conversationId)
    } else clearConversationFormDirty(formFrameDirtyKey)
    return clearBoth
  }, [visible, frameDirtyKey, formFrameDirtyKey, conversationId, dirtySink])

  useEffect(() => {
    const wasVisible = wasVisibleRef.current
    wasVisibleRef.current = visible
    if (visible && !wasVisible) void loadConversationDetail(conversationId, true, { silent: true })
  }, [visible, conversationId, loadConversationDetail])

  return dirtySink
}
