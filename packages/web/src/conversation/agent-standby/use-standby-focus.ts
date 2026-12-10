/**
 * Standby textarea focus discipline:
 * - explicit New Topic focus requests commit synchronously inside the tap / keydown gesture
 *   so mobile browsers open the soft keyboard; a request that can never be served (profile
 *   not human-selectable once assets loaded) is cleared instead of lingering;
 * - implicit auto-focus waits for the next animation frame, only when this pane is the
 *   focused panel and no overlay (modal, drawer stack, open dialog) owns focus, and never
 *   while a send is in flight. Each standby identity auto-focuses once.
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { useActiveModal, useLocationTargets } from '../../lib/store-context.js'
import { isInlineRightStageViewport } from '../../lib/types.js'
import { useIsMobileViewport } from '../../lib/use-media-query.js'
import { useFocusComposerShortcut, type FocusComposerShortcutTarget } from '../composer-controller.js'
import {
  clearStandbyFocusRequest,
  getStandbyFocusRequest,
  shouldAutoFocusStandbyTextarea,
  useStandbyFocusRequest,
  type StandbyFocusRequest,
} from '../standby-model.js'

export interface StandbyFocusInput {
  panel: 'primary' | 'split'
  profileId: string
  /** Stable identity of this standby surface (panel + draft key): auto-focus once per identity. */
  standbyIdentity: string
  standbyReady: boolean
  assetsLoaded: boolean
  humanSelectable: boolean
  sending: boolean
  textareaRef: RefObject<HTMLTextAreaElement | null>
  templateComposerRef?: RefObject<FocusComposerShortcutTarget | null>
  paneRef: RefObject<HTMLDivElement | null>
}

export function useStandbyFocus(input: StandbyFocusInput): void {
  const { panel, profileId, standbyIdentity, standbyReady, assetsLoaded, humanSelectable, sending, textareaRef, templateComposerRef, paneRef } = input
  const { focusedPanel, rightOpen, rightMaximized } = useLocationTargets()
  const activeModal = useActiveModal()
  const rightOverlayOpen = rightOpen && !isInlineRightStageViewport()
  const isMobile = useIsMobileViewport()

  useFocusComposerShortcut({ textareaRef, templateComposerRef, panel })

  const autoFocusedKeyRef = useRef<string | null>(null)
  const focusRequest = useStandbyFocusRequest()
  const matchingFocusRequest =
    focusRequest !== null && focusRequest.panel === panel && focusRequest.profileId === profileId
      ? focusRequest
      : null
  const matchingFocusSeq = matchingFocusRequest?.seq ?? null
  const consumedFocusSeqRef = useRef<number | null>(null)

  const autoFocusContextRef = useRef({
    panel,
    focusedPanel,
    rightOpen,
    rightMaximized,
    rightOverlayOpen,
    activeModal,
    isMobile,
    sending,
  })
  autoFocusContextRef.current = {
    panel,
    focusedPanel,
    rightOpen,
    rightMaximized,
    rightOverlayOpen,
    activeModal,
    isMobile,
    sending,
  }

  const tryFocusTextarea = useCallback(
    (explicitReq: StandbyFocusRequest | null): boolean => {
      const el = textareaRef.current
      if (el === null || !el.isConnected || el.disabled) return false
      const ctx = autoFocusContextRef.current
      if (ctx.sending) return false
      const isExplicit = explicitReq !== null && explicitReq.explicit
      if (
        !shouldAutoFocusStandbyTextarea({
          panel: ctx.panel,
          focusedPanel: ctx.focusedPanel,
          rightOpen: ctx.rightOpen,
          rightMaximized: ctx.rightMaximized,
          rightOverlayOpen: ctx.rightOverlayOpen,
          activeModal: ctx.activeModal,
          isMobile: ctx.isMobile,
          explicitFocus: isExplicit,
          textarea: el,
          paneEl: paneRef.current,
        })
      ) {
        return false
      }
      el.focus({ preventScroll: true })
      const focused = typeof document === 'undefined' || document.activeElement === el
      if (!focused) return false
      if (explicitReq?.caret !== undefined) {
        const caret = explicitReq.caret === 'end' ? el.value.length : 0
        el.setSelectionRange(caret, caret)
      }
      autoFocusedKeyRef.current = standbyIdentity
      if (explicitReq !== null) {
        consumedFocusSeqRef.current = explicitReq.seq
        clearStandbyFocusRequest(explicitReq.seq)
      }
      return true
    },
    [standbyIdentity],
  )

  // Synchronously commit explicit New Topic focus inside the tap/keydown gesture so mobile browsers open the soft keyboard.
  useIsomorphicLayoutEffect(() => {
    if (matchingFocusRequest === null || matchingFocusRequest.seq === consumedFocusSeqRef.current) return
    if (!standbyReady) {
      if (assetsLoaded && !humanSelectable) {
        clearStandbyFocusRequest(matchingFocusRequest.seq)
      }
      return
    }
    tryFocusTextarea(matchingFocusRequest)
  }, [
    standbyIdentity,
    standbyReady,
    assetsLoaded,
    humanSelectable,
    focusedPanel,
    rightOpen,
    rightMaximized,
    activeModal,
    rightOverlayOpen,
    matchingFocusSeq,
    tryFocusTextarea,
  ])

  useEffect(() => {
    if (!standbyReady) return
    const pendingReq =
      matchingFocusRequest !== null && matchingFocusRequest.seq !== consumedFocusSeqRef.current
        ? matchingFocusRequest
        : null
    if (pendingReq === null && autoFocusedKeyRef.current === standbyIdentity) return
    const focusFromEffect = (): void => {
      const rawLive = getStandbyFocusRequest()
      const liveReq =
        rawLive !== null &&
        rawLive.panel === panel &&
        rawLive.profileId === profileId &&
        rawLive.seq !== consumedFocusSeqRef.current
          ? rawLive
          : null
      if (liveReq === null && autoFocusedKeyRef.current === standbyIdentity) return
      tryFocusTextarea(liveReq)
    }
    if (typeof requestAnimationFrame !== 'function') {
      focusFromEffect()
      return
    }
    const rafId = requestAnimationFrame(focusFromEffect)
    return () => cancelAnimationFrame(rafId)
  }, [
    standbyIdentity,
    standbyReady,
    focusedPanel,
    rightOpen,
    rightMaximized,
    activeModal,
    rightOverlayOpen,
    matchingFocusSeq,
    panel,
    profileId,
    tryFocusTextarea,
  ])
}
