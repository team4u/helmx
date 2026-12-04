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
import { useActiveModal, useLocationTargets } from '../../lib/store-context.js'
import { isInlineRightStageViewport } from '../../lib/types.js'
import {
  focusComposerInput,
  isComposerInputElementDisabled,
  subscribeComposerInputMount,
  useFocusComposerShortcut,
} from '../composer-controller.js'
import { useIsMobile } from '../composer-model.js'
import {
  clearStandbyFocusRequest,
  getStandbyFocusRequest,
  shouldAutoFocusStandbyTextarea,
  useStandbyFocusRequest,
  type StandbyFocusRequest,
} from '../standby-model.js'
import { useIsomorphicLayoutEffect } from './use-isomorphic-layout-effect.js'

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
  paneRef: RefObject<HTMLDivElement | null>
}

export function useStandbyFocus(input: StandbyFocusInput): void {
  const { panel, profileId, standbyIdentity, standbyReady, assetsLoaded, humanSelectable, sending, textareaRef, paneRef } = input
  const { focusedPanel, rightOpen, rightMaximized } = useLocationTargets()
  const activeModal = useActiveModal()
  const rightOverlayOpen = rightOpen && !isInlineRightStageViewport()
  const isMobile = useIsMobile(680)

  useFocusComposerShortcut({ textareaRef, panel })

  const autoFocusedKeyRef = useRef<string | null>(null)
  const focusRequest = useStandbyFocusRequest()
  const matchingFocusRequest =
    focusRequest !== null && focusRequest.panel === panel && focusRequest.profileId === profileId
      ? focusRequest
      : null
  const matchingFocusSeq = matchingFocusRequest?.seq ?? null
  const consumedFocusSeqRef = useRef<number | null>(null)
  const pendingCaretEndSeqRef = useRef<number | null>(null)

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
      if (el === null || !el.isConnected || isComposerInputElementDisabled(el)) return false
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
      if (explicitReq?.caret !== undefined) {
        if (!focusComposerInput(textareaRef, explicitReq.caret)) {
          el.focus({ preventScroll: true })
        }
      } else {
        el.focus({ preventScroll: true })
      }
      const active = typeof document === 'undefined' ? null : document.activeElement
      const focused = typeof document === 'undefined' || active === el || (active !== null && el.contains(active))
      if (!focused) return false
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
    if (tryFocusTextarea(matchingFocusRequest) && matchingFocusRequest.caret === 'end') {
      pendingCaretEndSeqRef.current = matchingFocusRequest.seq
    }
  }, [
    standbyIdentity,
    standbyReady,
    assetsLoaded,
    humanSelectable,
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
    const unsubMount = subscribeComposerInputMount(textareaRef, focusFromEffect)
    if (typeof requestAnimationFrame !== 'function') {
      focusFromEffect()
      return () => {
        unsubMount()
      }
    }
    const rafId = requestAnimationFrame(focusFromEffect)
    return () => {
      unsubMount()
      cancelAnimationFrame(rafId)
    }
  }, [
    standbyIdentity,
    standbyReady,
    activeModal,
    rightOverlayOpen,
    matchingFocusSeq,
    panel,
    profileId,
    textareaRef,
    tryFocusTextarea,
  ])

  // Re-apply end caret placement after child MarkdownEditor effects sync controlled value.
  useEffect(() => {
    if (pendingCaretEndSeqRef.current === null) return
    pendingCaretEndSeqRef.current = null
    const el = textareaRef.current
    if (el === null || !el.isConnected || isComposerInputElementDisabled(el)) return
    const active = typeof document === 'undefined' ? null : document.activeElement
    const stillFocused =
      typeof document === 'undefined' || active === el || (active !== null && el.contains(active))
    if (stillFocused) {
      focusComposerInput(textareaRef, 'end')
    }
  })
}
