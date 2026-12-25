/** Shared `<Activity>` keep-alive frame lifecycle hook (dirty mirroring + silent wake refresh). */
import { useEffect, useRef } from 'react'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { useHelmxExternalStore } from '../lib/store-context.js'
import type { FocusedPanel } from '../lib/types.js'
import {
  clearComposerDirty,
  clearConversationFormDirty,
  isComposerDirtySnapshot,
  setComposerDirty,
  setConversationFormDirty,
} from './conversation-stores.js'
import type { ConversationDirtySink } from './conversation-window-model.js'

const hasDirtyForm = ({ forms }: ConversationDirtySink): boolean => forms !== undefined && Array.from(forms.values()).some(Boolean)

export function useActivityFrameLifecycle({
  panel, conversationId, visible, loadConversationDetail,
}: {
  panel: FocusedPanel
  conversationId: number
  visible: boolean
  loadConversationDetail: (conversationId: number, force?: boolean, opts?: { silent?: boolean; limit?: number; turns?: number }) => Promise<unknown>
}): ConversationDirtySink {
  const store = useHelmxExternalStore()
  const frameDirtyKey = `conversation-window:${panel}:${conversationId}`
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

  // The composer effects disconnect inside hidden Activity trees. The frame still owns its draft.
  useIsomorphicLayoutEffect(() => store?.registerConversationEditor(conversationId, panel, () =>
    (dirtySink.current !== null && isComposerDirtySnapshot(dirtySink.current)) || hasDirtyForm(dirtySink),
  ), [store, conversationId, panel, dirtySink])

  const wasVisibleRef = useRef(visible)
  const formFrameDirtyKey = `${frameDirtyKey}:forms`
  useEffect(() => {
    const clearBoth = () => { clearComposerDirty(frameDirtyKey); clearConversationFormDirty(formFrameDirtyKey) }
    if (visible) { clearBoth(); return }
    const snapshot = dirtySink.current
    if (snapshot !== null && isComposerDirtySnapshot(snapshot)) setComposerDirty(frameDirtyKey, snapshot, conversationId)
    else clearComposerDirty(frameDirtyKey)
    if (hasDirtyForm(dirtySink)) {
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
