import { useMemo, useRef, useState, type ContextType, type ReactNode } from 'react'
import { ConversationPreview, ConversationPreviewContext, usePluginClientHost, type ConversationPreviewTarget, type ReusePreviewTarget } from '@helmx/plugin-client'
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

function documentPreview(modal: ActiveModal) {
  return isDocumentModal(modal) || modal?.kind === 'skill-preview' ? modal : null
}

// A streaming paragraph, task row or detail dialog can disappear while the reader is still typing.
export function ConversationPreviews({ children }: { children: ReactNode }) {
  const store = useHelmxExternalStore()!
  const host = usePluginClientHost()
  const [previews, setPreviews] = useState<Preview[]>([])
  const primaryId = useHelmxSelector(({ nav }) => nav.primaryTarget.kind === 'conversation' ? nav.primaryTarget.conversationId : undefined)
  const splitId = useHelmxSelector(({ nav }) => nav.rightOpen && nav.rightTarget?.kind === 'conversation' ? nav.rightTarget.conversationId : undefined)
  const visibleWorkspace = useMemo(() => [primaryId, splitId].filter(id => id !== undefined), [primaryId, splitId])
  const controller = useMemo<ContextType<typeof ConversationPreviewContext>>(() => {
    const registered = new Set<ReusePreviewTarget>()
    const reusePreview: ReusePreviewTarget = (target, beforeReuse) => {
      for (const reopen of registered) if (reopen(target, beforeReuse)) return true
      return false
    }
    const validate = ({ conversationId, askId }: ConversationPreviewTarget) => {
      if (askId === undefined || store.getConversationPendingAsks(conversationId).some(ask => ask.id === askId && ask.status === 'pending')) return true
      store.actions.pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('composer.ask.unavailable') })
      return false
    }
    const reuseWorkspace = ({ conversationId, entryId, askId }: ConversationPreviewTarget, beforeReuse?: () => void) => {
      const nav = store.getNavSlice()
      const panel = visiblePanel(nav, conversationId)
      if (!panel && !store.getConversationDraftPanel(conversationId)) return false
      beforeReuse?.()
      if (documentPreview(nav.activeModal) && store.getActiveModal() === nav.activeModal) store.actions.setActiveModal(null)
      if (panel) {
        store.runInBatch(() => {
          if (entryId === undefined) store.actions.setFocusedPanel(panel)
          else store.actions.openTarget({ kind: 'conversation', conversationId, entryId }, {
            split: panel === 'split', tabMode: panel === 'split' && nav.rightStage.activeKey === nav.rightStage.previewKey ? 'preview' : undefined,
          })
          if (askId !== undefined) store.patchNav({ requestedAsk: { conversationId, id: askId } })
        })
      } else if (resolveConversationSplit(store, conversationId, false)) host.openConversationInSplit(conversationId, entryId, askId)
      else host.openTarget(`conversation:${conversationId}${entryId === undefined ? '' : `?entry=${entryId}`}`, { askId })
      return true
    }
    return {
      validate,
      reuseWorkspace,
      reusePreview,
      registerPreview(reopen) {
        registered.add(reopen)
        return () => { registered.delete(reopen) }
      },
      open(id, entryId, origin, options) {
        const askId = options?.askId
        const target = { conversationId: id, entryId, askId }
        if (!validate(target) || reuseWorkspace(target) || reusePreview(target)) return
        const sourceModal = documentPreview(store.getActiveModal())
        setPreviews(list => [...list.filter(p => p.id !== id), { id, entryId, askId, origin, suspended: false, sourceModal }])
      },
    }
  }, [store, host])
  const context = useMemo(() => ({ ...controller, visibleWorkspace }), [controller, visibleWorkspace])
  return <ConversationPreviewContext.Provider value={context}>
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
