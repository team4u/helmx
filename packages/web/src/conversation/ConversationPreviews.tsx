import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ConversationPreview, ConversationPreviewContext, usePluginClientHost, type PreviewConversation } from '@helmx/plugin-client'
import { isElementVisibleInDocument } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isDocumentModal } from '../lib/preview-model.js'
import type { NavSlice } from '../lib/store/types.js'
import { useConversationSummary, useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { SPLIT_NARROW_MAX_WIDTH, type ActiveModal } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { resolveConversationSplit } from '../lib/workbench-navigation.js'

type Preview = { id: number; entryId?: number; askId?: string; origin?: HTMLElement; suspended: boolean; sourceModal: ActiveModal }

function visiblePanel({ primaryTarget, rightTarget, rightOpen }: NavSlice, id: number) {
  if (primaryTarget.kind === 'conversation' && primaryTarget.conversationId === id) return 'primary'
  if (rightOpen && rightTarget?.kind === 'conversation' && rightTarget.conversationId === id) return 'split'
}

// A streaming paragraph, task row or detail dialog can disappear while the reader is still typing.
export function ConversationPreviews({ children }: { children: ReactNode }) {
  const store = useHelmxExternalStore()!
  const host = usePluginClientHost()
  const [previews, setPreviews] = useState<Preview[]>([])
  const controller = useMemo<{ open: PreviewConversation }>(() => ({
    open(id, entryId, origin, options) {
      const askId = options?.askId
      if (askId !== undefined && !store.getConversationPendingAsks(id).some(ask => ask.id === askId && ask.status === 'pending')) {
        store.actions.pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('composer.ask.unavailable') })
        return
      }
      const nav = store.getNavSlice()
      const panel = visiblePanel(nav, id)
      const sourceModal = isDocumentModal(nav.activeModal) || nav.activeModal?.kind === 'skill-preview' ? nav.activeModal : null
      if (panel || store.getConversationDraftPanel(id)) {
        // Never mount another composer over the editor that owns this draft.
        if (sourceModal) store.actions.setActiveModal(null)
        if (panel) {
          store.runInBatch(() => {
            if (entryId === undefined) store.actions.setFocusedPanel(panel)
            else store.actions.openTarget({ kind: 'conversation', conversationId: id, entryId }, {
              split: panel === 'split', tabMode: panel === 'split' && nav.rightStage.activeKey === nav.rightStage.previewKey ? 'preview' : undefined,
            })
            if (askId !== undefined) store.patchNav({ requestedAsk: { conversationId: id, id: askId } })
          })
          return
        }
        const split = resolveConversationSplit(store, id, false)
        if (split) host.openConversationInSplit(id, entryId, askId)
        else host.openTarget(`conversation:${id}${entryId === undefined ? '' : `?entry=${entryId}`}`, { askId })
        return
      }
      setPreviews(list => [...list.filter(p => p.id !== id), { id, entryId, askId, origin, suspended: false, sourceModal }])
    },
  }), [store, host])
  return <ConversationPreviewContext.Provider value={controller}>
    {children}
    {previews.map(preview => <Reader key={preview.id} preview={preview}
      suspend={suspended => setPreviews(list => list.map(p => p === preview ? { ...p, suspended } : p))}
      close={() => setPreviews(list => list.filter(p => p !== preview))} />)}
  </ConversationPreviewContext.Provider>
}

function Reader({ preview, suspend, close }: { preview: Preview; suspend: (value: boolean) => void; close: () => void }) {
  const { id, entryId, askId, origin, suspended, sourceModal } = preview
  const store = useHelmxExternalStore()!
  const { t } = useWebLocale()
  const title = useConversationSummary(id)?.title || t('conv.labelWithId', { id })
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const leaving = useRef(false)
  const visible = useHelmxSelector(state => visiblePanel(state.nav, id))
  // Opening a suspended conversation from the sidebar transfers editing back to the workspace.
  useLayoutEffect(() => {
    if (visible) { leaving.current = true; close() }
  }, [visible, close])
  return <ConversationPreview conversationId={id} entryId={entryId} askId={askId} title={title} mobile={mobile} view="chat"
    suspended={suspended} onSuspendedChange={suspend} onClose={navigating => {
      leaving.current = !!navigating
      if (navigating && sourceModal && sourceModal === store.getActiveModal()) store.actions.setActiveModal(null)
      close()
    }}
    onCloseAutoFocus={event => {
      if (leaving.current) event.preventDefault()
      else if (origin && document.activeElement === document.body && isElementVisibleInDocument(origin, { checkInert: true })) {
        event.preventDefault()
        origin.focus({ preventScroll: true })
      }
    }} />
}
