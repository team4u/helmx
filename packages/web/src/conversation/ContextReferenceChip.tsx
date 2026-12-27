import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { ConversationPreview } from '@helmx/plugin-client'
import {
  isPluginSummaryActive, parseNavigationTarget, REFERENCE_PREVIEW_SLOT,
  type ContextReference, type ConversationScopeTarget, type PluginSummary, type ReferencePreviewSlotProps,
} from '@helmx/protocol/browser'
import { Button, HelmxIcon, isElementVisibleInDocument, ModalDialog, type ModalDialogProps } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { previewIntent } from '../lib/preview-model.js'
import { activeRightStageFrame } from '../lib/right-stage-model.js'
import { useHelmxExternalStore, useOptionalGroupedUi, useOptionalPlugins, usePluginCatalogReady, useStoreActions } from '../lib/store-context.js'
import { matchesUiScope, type GroupedUiSpecs } from '../lib/types.js'
import { collectSlotItems } from '../ui/plugin-slot-model.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { contextReferenceTooltip, resolveContextReferenceAction } from './context-references.js'
import { useOpenWorkspaceFile } from './preview-blob-hooks.js'

function previewContribution(provider: string, plugins: readonly PluginSummary[] | undefined, ui: GroupedUiSpecs | undefined, scope: ConversationScopeTarget | undefined) {
  if (!plugins?.some(plugin => plugin.id === provider && isPluginSummaryActive(plugin)) || !ui) return undefined
  return collectSlotItems(ui.pluginSlots.filter(item => item.pluginId === provider), REFERENCE_PREVIEW_SLOT, condition => matchesUiScope(scope, condition))[0]
}

const PreviewConversation = createContext<{ id: number; locate: (entryId: number) => void; close: () => void } | null>(null)

type ConversationTarget = Extract<NonNullable<ReturnType<typeof parseNavigationTarget>>, { kind: 'conversation' }>
type OpenPreview = { kind: 'plugin' } | { kind: 'conversation'; target: ConversationTarget }

function ReferenceConversationDialog({ title, target, onClose, onCloseAutoFocus, onOpenInWorkbench }: {
  title: string
  target: ConversationTarget
  onClose: () => void
  onCloseAutoFocus: ModalDialogProps['onCloseAutoFocus']
  onOpenInWorkbench: (target: ConversationTarget) => void
}) {
  const { t } = useWebLocale()
  const [entryId, locate] = useState(target.entryId)
  return (
    <PreviewConversation.Provider value={{ id: target.conversationId, locate, close: onClose }}>
      <ConversationPreview title={title} view="chat" conversationId={target.conversationId} entryId={entryId}
        actions={<Button size="sm" onClick={() => onOpenInWorkbench({ ...target, entryId })}>{t('common.openInWorkbench')}</Button>}
        onClose={onClose} onCloseAutoFocus={onCloseAutoFocus} />
    </PreviewConversation.Provider>
  )
}

export interface ContextReferenceChipProps {
  reference: ContextReference
  surface: 'composer' | 'message'
  conversationId?: number
  scope?: ConversationScopeTarget
  children: ReactNode
}

export function ContextReferenceChip({ reference, surface, conversationId, scope, children }: ContextReferenceChipProps) {
  const store = useHelmxExternalStore()
  const { openFilePreview, openArtifactPreview, openRightWorkbench, openTarget } = useStoreActions()
  const openVerifiedFile = useOpenWorkspaceFile()
  const { t } = useWebLocale()
  const catalogReady = usePluginCatalogReady()
  const plugins = useOptionalPlugins()
  const ui = useOptionalGroupedUi()
  const enclosingConversation = useContext(PreviewConversation)
  const [preview, setPreview] = useState<OpenPreview>()
  const opened = useRef<OpenPreview | undefined>(undefined)
  const handoff = useRef(false)
  const origin = useRef<HTMLElement | null>(null)
  const action = resolveContextReferenceAction(reference, catalogReady ? plugins : undefined, ui)
  const canUseSlot = action.kind !== 'workspace' && action.kind !== 'artifact'
  const contribution = canUseSlot ? previewContribution(reference.provider, plugins, ui, scope) : undefined
  const contributionId = contribution?.spec.id
  const binding = useMemo(() => ({ preview, contributionId, target: reference.target }), [preview, contributionId, reference.target])
  const liveBinding = useRef<typeof binding | null>(null)
  useLayoutEffect(() => {
    liveBinding.current = binding
    return () => { liveBinding.current = null }
  }, [binding])
  const target = action.kind === 'target' ? parseNavigationTarget(action.target) : null
  const screenRoute = target?.kind === 'screen' && action.kind === 'target' && action.availability === 'available' ? action.target : undefined
  const pending = (action.kind === 'target' || action.kind === 'workbench') && action.availability === 'pending'
  const unavailableTarget = (action.kind === 'target' || action.kind === 'workbench') && action.availability !== 'available' ? action.target
    : action.kind === 'static' && plugins?.some(plugin => plugin.id === reference.provider && !isPluginSummaryActive(plugin)) ? reference.provider : undefined
  const unavailable = contribution === undefined && unavailableTarget !== undefined
  const canRoute = action.kind === 'artifact' ||
    (action.kind === 'workspace' && conversationId !== undefined) ||
    (action.kind === 'target' && action.availability === 'available') ||
    (action.kind === 'workbench' && action.availability === 'available' && conversationId !== undefined)
  const canOpen = contribution !== undefined || canRoute
  const message = surface === 'message'
  const title = unavailable ? t(pending ? 'conv.attachment.targetChecking' : 'conv.attachment.targetUnavailable', { target: unavailableTarget })
    : contextReferenceTooltip(reference)

  const showPreview = (next: OpenPreview) => {
    opened.current = next
    setPreview(next)
  }
  const close = (navigate?: () => void) => {
    handoff.current = navigate !== undefined
    opened.current = undefined
    setPreview(undefined)
    navigate?.()
  }
  const restoreFocus = (event: Event) => {
    if (handoff.current) {
      event.preventDefault()
      if (document.activeElement !== document.body) return
      const panel = store?.getFocusedPanel()
      const pane = panel && document.querySelector<HTMLElement>(`[data-helmx-region="${panel}"]`)
      if (pane && isElementVisibleInDocument(pane, { checkInert: true })) pane.focus({ preventScroll: true })
    } else if (origin.current && isElementVisibleInDocument(origin.current, { checkInert: true }) && document.activeElement === document.body) {
      event.preventDefault()
      origin.current.focus({ preventScroll: true })
    }
  }
  const openInWorkbench = (route: string | ConversationTarget) => {
    close(() => {
      enclosingConversation?.close()
      openTarget(route, { split: true })
    })
  }
  const isCurrentContribution = () => {
    if (!store || !preview || opened.current !== preview || liveBinding.current !== binding || !contribution) return false
    const currentScope = conversationId === undefined ? scope
      : store.getConversationSummary(conversationId) ?? store.getConversationDetail(conversationId)
    const currentPlugins = store.getLiveState().plugins
    const currentUi = store.getGroupedUi()
    return previewContribution(reference.provider, currentPlugins, currentUi, currentScope)?.spec.id === contribution.spec.id
  }
  const openScreenInWorkbench = !screenRoute || !store ? undefined : () => {
    if (!isCurrentContribution()) return
    const current = resolveContextReferenceAction(reference, store.getLiveState().plugins, store.getGroupedUi())
    if (current.kind === 'target' && current.availability === 'available') openInWorkbench(screenRoute)
  }

  function activate(event: MouseEvent<HTMLButtonElement>) {
    const direct = event.ctrlKey || event.metaKey
    if (action.kind === 'workspace' && conversationId !== undefined) {
      const request = { conversationId, ...action.file, ...previewIntent(event) }
      if (message) void openVerifiedFile(request)
      else openFilePreview(request)
      return
    }
    if (action.kind === 'artifact') {
      openArtifactPreview({ artifactId: action.artifactId, ...(conversationId !== undefined ? { conversationId } : {}), ...previewIntent(event) })
      return
    }
    handoff.current = false
    origin.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : event.currentTarget
    if (contribution && (!direct || !canRoute)) {
      showPreview({ kind: 'plugin' })
      return
    }
    if (action.kind === 'workbench' && action.availability === 'available' && conversationId !== undefined) {
      enclosingConversation?.close()
      openRightWorkbench({ tab: action.target, conversationId })
    } else if (action.kind === 'target' && action.availability === 'available') {
      if (!direct && target?.kind === 'conversation') {
        if (enclosingConversation?.id === target.conversationId) {
          if (target.entryId !== undefined) enclosingConversation.locate(target.entryId)
          return
        }
        const nav = store?.getNavSlice()
        const right = nav?.rightOpen ? activeRightStageFrame(nav.rightStage) : undefined
        const id = target.conversationId
        // Reuse an existing editor in view or holding a draft. Keep one full conversation dialog in the preview chain.
        if (!enclosingConversation && id !== conversationId && !store?.getConversationDraftPanel(id) &&
          !(nav?.primaryTarget.kind === 'conversation' && nav.primaryTarget.conversationId === id) &&
          !(right?.kind === 'conversation' && right.conversationId === id)) {
          showPreview({ kind: 'conversation', target })
          return
        }
      }
      enclosingConversation?.close()
      openTarget(action.target, direct && message ? { tabMode: 'pinned', history: 'push' } : { split: true })
    }
  }

  return <>
    {canOpen ? <button type="button" className={message ? 'msg-human-file-chip' : 'composer-file-ref-preview'} title={title}
      onMouseDown={message || (!contribution && target?.kind !== 'conversation') ? undefined : event => {
        // Leave the focused editor and its selection in place for ModalDialog to restore.
        if (event.currentTarget.closest('.composer-shell')?.contains(document.activeElement) &&
          document.activeElement?.matches('textarea, input, [contenteditable="true"]')) event.preventDefault()
      }} onClick={activate}>{children}</button>
      : !message && !unavailable ? children : <span className={message ? `msg-human-file-chip msg-human-file-chip-static${unavailable ? ' msg-human-file-chip-unavailable' : ''}` : 'composer-file-ref-unavailable'}
        role={unavailable ? 'link' : undefined} aria-disabled={unavailable || undefined} aria-busy={unavailable && pending || undefined} title={title}>{children}</span>}
    {preview?.kind === 'plugin' && <ModalDialog open size="lg" title={reference.label} onClose={close} onCloseAutoFocus={restoreFocus}>
      {contribution ? <PluginUiView key={contributionId} pluginId={contribution.pluginId} spec={contribution.spec} conversationId={conversationId}
        slotProps={{ reference, onClose: navigate => {
          if (isCurrentContribution()) close(navigate)
        }, ...(openScreenInWorkbench ? { onOpenInWorkbench: openScreenInWorkbench } : {}) } satisfies ReferencePreviewSlotProps} />
        : <div className="callout callout-warn" role="alert"><HelmxIcon name="alert-triangle" size={13} />{t('conv.attachment.referencePreviewUnavailable', { provider: reference.provider })}</div>}
    </ModalDialog>}
    {preview?.kind === 'conversation' && <ReferenceConversationDialog title={reference.label} target={preview.target}
      onClose={close} onCloseAutoFocus={restoreFocus} onOpenInWorkbench={openInWorkbench} />}
  </>
}
