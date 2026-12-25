/**
 * Shared client-side hooks for builtin:plan sessionDoc subscription, optimistic action overrides,
 * and toggle action handling across PlanWorkbenchPanel, PlanActiveTray, PlanToolbarButton, and PlanMenuItem.
 */
import { useEffect, useRef, useState } from 'react'
import { resolveLocalizedText, type LocalizedText } from '@helmx/ui'
import { usePluginAction, usePluginLocale, usePluginSessionDocState } from '@helmx/plugin-client'
import { PLAN_COPY, planActionFailedNotice } from './copy.ts'
import { parsePlanSessionView } from './models.ts'
import { PLAN_SESSION_DOC, type PlanSessionView } from './types.ts'

const DEFAULT_NORMAL_VIEW: PlanSessionView = { mode: 'normal', awaitingApproval: false }

export function usePlanSessionView(conversationId: number) {
  const locale = usePluginLocale()
  const t = (text: LocalizedText) => resolveLocalizedText(text, locale)
  const docState = usePluginSessionDocState<unknown>(PLAN_SESSION_DOC, { conversationId })
  const rawDocRef = useRef<unknown>(docState.data)
  rawDocRef.current = docState.data

  const [pendingView, setPendingView] = useState<{ conversationId: number; baseDoc: unknown; view: PlanSessionView } | null>(null)
  useEffect(() => {
    setPendingView((prev) => (prev && prev.conversationId === conversationId && prev.baseDoc === docState.data ? prev : null))
  }, [conversationId, docState.data])

  const docView = parsePlanSessionView(docState.data)
  const hasActionOverride = pendingView !== null && pendingView.conversationId === conversationId && pendingView.baseDoc === docState.data
  const effectiveView = hasActionOverride ? pendingView.view : (docView ?? DEFAULT_NORMAL_VIEW)

  const applyViewOverride = (baseDoc: unknown, raw: unknown): void => {
    const parsed = parsePlanSessionView(raw)
    if (parsed && rawDocRef.current === baseDoc) setPendingView({ conversationId, baseDoc, view: parsed })
  }

  const formatActionError = (label: LocalizedText) => (err: unknown) =>
    planActionFailedNotice(t(label), err instanceof Error ? err.message : String(err), locale)

  return {
    locale,
    t,
    docState,
    docView,
    hasActionOverride,
    effectiveView,
    captureBaseDoc: () => rawDocRef.current,
    applyViewOverride,
    formatActionError,
  }
}

export interface PlanConversationToggleState {
  effectiveView: PlanSessionView
  docError?: string
  pending: boolean
  toggle: () => void
}

export function usePlanConversationToggle(conversationId: number): PlanConversationToggleState & ReturnType<typeof usePlanSessionView> {
  const session = usePlanSessionView(conversationId)
  const { docState, captureBaseDoc, applyViewOverride, formatActionError } = session
  const toggleAction = usePluginAction({ notifyError: true, formatError: formatActionError(PLAN_COPY.actionToggle) })

  const toggle = (): void => {
    if (toggleAction.pending) return
    const baseDoc = captureBaseDoc()
    void toggleAction.run('toggle', { conversationId }, { conversationId, onSuccess: (raw) => applyViewOverride(baseDoc, raw) })
  }

  return {
    ...session,
    ...(docState.status === 'error' && docState.error ? { docError: docState.error } : {}),
    pending: toggleAction.pending,
    toggle,
  }
}
