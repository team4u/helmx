/**
 * Shared `<Activity>` keep-alive frame lifecycle hook used by ConversationWindowStage
 * and RightStageShell:
 * - mirrors the hidden child's dirty-draft snapshot into the external dirty registry;
 * - silently refreshes the conversation detail once a hidden keep-alive frame wakes up.
 */
import { useEffect, useRef } from 'react'
import {
  clearComposerDirty,
  clearConversationFormDirty,
  isComposerDirtySnapshot,
  setComposerDirty,
  setConversationFormDirty,
} from './composer-dirty.js'
import type { ConversationDirtySink } from './conversation-window-model.js'

export function useActivityFrameLifecycle({
  frameDirtyKey,
  conversationId,
  visible,
  loadConversationDetail,
}: {
  frameDirtyKey: string
  conversationId: number
  visible: boolean
  loadConversationDetail: (
    conversationId: number,
    force?: boolean,
    opts?: { silent?: boolean; limit?: number; turns?: number },
  ) => Promise<unknown>
}): ConversationDirtySink {
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const dirtySinkRef = useRef<ConversationDirtySink | null>(null)
  if (dirtySinkRef.current === null) {
    dirtySinkRef.current = { current: null, forms: new Map(), isHidden: !visible }
  }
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
    if (visible) {
      clearComposerDirty(frameDirtyKey)
      clearConversationFormDirty(formFrameDirtyKey)
      return
    }
    const snapshot = dirtySink.current
    if (snapshot !== null && isComposerDirtySnapshot(snapshot)) {
      setComposerDirty(frameDirtyKey, snapshot, conversationId)
    } else {
      clearComposerDirty(frameDirtyKey)
    }
    const hasDirtyForm = dirtySink.forms !== undefined && Array.from(dirtySink.forms.values()).some(Boolean)
    if (hasDirtyForm) {
      setConversationFormDirty(formFrameDirtyKey, true, conversationId)
    } else {
      clearConversationFormDirty(formFrameDirtyKey)
    }
    return () => {
      clearComposerDirty(frameDirtyKey)
      clearConversationFormDirty(formFrameDirtyKey)
    }
  }, [visible, frameDirtyKey, formFrameDirtyKey, conversationId, dirtySink])

  useEffect(() => {
    const wasVisible = wasVisibleRef.current
    wasVisibleRef.current = visible
    if (!visible || wasVisible) return
    void loadConversationDetail(conversationId, true, { silent: true })
  }, [visible, conversationId, loadConversationDetail])

  return dirtySink
}
