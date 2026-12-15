/**
 * Shared trigger-popover and auto-grow hooks for the input area (used by both
 * the conversation Composer and the standby draft StandbyComposer):
 * - '/' opens the CommandPopover (commands and skills); '@' '#' ':' open the
 *   CompletionPopover (composerCompleter plugin sources);
 * - unified handling of input and caret movement (arrows / click) trigger
 *   detection, token replacement, caret restoration, switch/clear/disable
 *   resets and keyboard interception;
 * - unified ResizeObserver auto-growing so the two input areas never maintain
 *   forked logic.
 * This module exports only hooks / pure functions / TS types (no components),
 * honoring the .ts Fast Refresh rule.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ComposerCompleterSpec,
  ContextReference,
  ConversationScopeTarget,
  ConversationSummary,
} from '@helmx/protocol/browser'
import { isImeComposing } from '../lib/ime.js'
import type { QualifiedUiSpec } from '../lib/types.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { replaceSlashToken } from '../lib/commands-model.js'
import {
  detectCompletionToken,
  replaceTriggerToken,
  type CompletionToken,
  type MergedCompletionItem,
} from './composer-completion-model.js'
import { focusWithCaret } from './composer-controller.js'
import { useComposerCompletionSources, type CompletionSourceSnapshot } from './use-composer-completion.js'

/** Auto-adjust the textarea height to its content and container width. */
export function autoGrowTextarea(el: HTMLTextAreaElement | null): void {
  if (el === null) return
  el.style.height = '0px'
  el.style.height = `${el.scrollHeight}px`
}

/** Invoke the callback when the element's width changes (ResizeObserver), so
 * textarea height never lags in split views or on window resizes. */
export function useElementWidthResize(
  ref: { current: HTMLElement | null },
  onResize: () => void,
): void {
  const onResizeStable = useStableCallback(onResize)
  useEffect(() => {
    const el = ref.current
    if (el === null || typeof ResizeObserver === 'undefined') return
    let width = el.clientWidth
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return
      width = el.clientWidth
      onResizeStable()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref, onResizeStable])
}

export interface UseComposerPopoversInput {
  textareaRef: { current: HTMLTextAreaElement | null }
  draftText: string
  readLiveDraft: () => string
  setDraftState: (next: string) => void
  completers: ReadonlyArray<QualifiedUiSpec<ComposerCompleterSpec>>
  /** A real conversation (or an anchored standby conversation); undefined for
   * the pure draft state. */
  conversation: ConversationSummary | undefined
  /** Prospective scope target used when `conversation` is absent (standby draft). */
  scopeTarget?: ConversationScopeTarget
  /** Standby draft profile id (for action completion sources supporting
   * profileId when no conversation exists). */
  profileId?: string
  /** Switch key for the conversation or standby coordinate: any change closes
   * all popovers immediately and cancels in-flight queries. */
  resetKey: string | number
  /** Stage a structured ContextReference picked from a completion item carrying `reference`. */
  onStageReference?: (reference: ContextReference) => void
  /** States that forbid popover opening (read-only / sending). */
  disabled?: boolean
}

export interface UseComposerPopoversResult {
  slashOpen: boolean
  popoverQuery: string
  completionOpen: boolean
  completionTrigger: '@' | '#' | ':'
  completionSnapshot: CompletionSourceSnapshot
  detectPopover: (value: string, caret: number) => void
  handleTextareaKeyUp: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  handleTextareaClick: (e: React.MouseEvent<HTMLTextAreaElement>) => void
  shouldDeferKeyToPopover: (e: React.KeyboardEvent<HTMLTextAreaElement>) => boolean
  applySlashPick: (apply: string) => void
  closeSlashPopover: () => void
  applyCompletionPick: (entry: MergedCompletionItem) => void
  selectCompletionCategory: (sourceKey: string, options?: { clearQuery?: boolean }) => void
  clearCompletionCategory: () => void
  closeCompletionPopover: () => void
  resetPopovers: () => void
}

export function useComposerPopovers(input: UseComposerPopoversInput): UseComposerPopoversResult {
  const {
    textareaRef,
    draftText,
    readLiveDraft,
    setDraftState,
    completers,
    conversation,
    scopeTarget,
    profileId,
    resetKey,
    onStageReference,
    disabled = false,
  } = input
  const [popover, setPopover] = useState<'slash' | null>(null)
  const [popoverQuery, setPopoverQuery] = useState('')
  const [completionToken, setCompletionToken] = useState<CompletionToken | null>(null)
  const [lockedSourceKey, setLockedSourceKey] = useState<string | null>(null)
  const tokenSessionRef = useRef<{ trigger: '@' | '#' | ':'; tokenStart: number } | null>(null)

  const resetPopovers = useCallback((): void => {
    setPopover(null)
    setPopoverQuery('')
    tokenSessionRef.current = null
    setCompletionToken(null)
    setLockedSourceKey(null)
  }, [])

  useEffect(() => {
    resetPopovers()
  }, [resetKey, resetPopovers])

  useEffect(() => {
    if (disabled || draftText === '') resetPopovers()
  }, [disabled, draftText, resetPopovers])

  // Trigger detection: '/' opens the slash-command popover; '@' '#' ':' open
  // the unified plugin completion popover.
  const detectPopover = useCallback((value: string, caret: number): void => {
    if (disabled) return
    const token = detectCompletionToken(value.slice(0, caret))
    if (token === null) {
      resetPopovers()
      return
    }
    if (token.trigger === '/') {
      setPopover('slash')
      setPopoverQuery(token.query)
      tokenSessionRef.current = null
      setCompletionToken(null)
      setLockedSourceKey(null)
      return
    }
    setPopover(null)
    setPopoverQuery('')
    const prev = tokenSessionRef.current
    if (prev === null || prev.trigger !== token.trigger || prev.tokenStart !== token.tokenStart) {
      setLockedSourceKey(null)
    }
    tokenSessionRef.current = { trigger: token.trigger, tokenStart: token.tokenStart }
    setCompletionToken(token)
  }, [disabled, resetPopovers])

  const applySlash = (apply: string): void => {
    const el = textareaRef.current
    if (el === null) {
      setPopover(null)
      setPopoverQuery('')
      return
    }
    const currentText = readLiveDraft()
    const caret = el.selectionStart ?? currentText.length
    const { next, nextCaret } = replaceSlashToken(currentText, caret, apply)
    setDraftState(next)
    setPopover(null)
    setPopoverQuery('')
    focusWithCaret(el, nextCaret)
  }

  const applyCompletion = (insertText: string): void => {
    const el = textareaRef.current
    if (el === null) {
      tokenSessionRef.current = null
      setCompletionToken(null)
      setLockedSourceKey(null)
      return
    }
    const currentText = readLiveDraft()
    const caret = el.selectionStart ?? currentText.length
    const { next, nextCaret } = replaceTriggerToken(currentText, caret, insertText)
    setDraftState(next)
    tokenSessionRef.current = null
    setCompletionToken(null)
    setLockedSourceKey(null)
    focusWithCaret(el, nextCaret)
  }

  // The popover's onPick/onClose feed its global keyboard effect deps: stable
  // outlets that read the latest implementation when invoked.
  const applySlashPick = useStableCallback(applySlash)
  const closeSlashPopover = useStableCallback((): void => {
    setPopover(null)
    setPopoverQuery('')
  })
  const applyCompletionPick = useStableCallback((entry: MergedCompletionItem): void => {
    if (entry.item.reference !== undefined) {
      applyCompletion('')
      onStageReference?.(entry.item.reference)
      return
    }
    applyCompletion(entry.item.insertText)
  })
  const selectCompletionCategory = useStableCallback(
    (sourceKey: string, options?: { clearQuery?: boolean }): void => {
      setLockedSourceKey(sourceKey)
      const el = textareaRef.current
      if (options?.clearQuery && completionToken !== null && completionToken.trigger !== '/') {
        const currentText = readLiveDraft()
        const caret = el?.selectionStart ?? currentText.length
        const { next, nextCaret } = replaceTriggerToken(currentText, caret, completionToken.trigger)
        const nextTokenStart = nextCaret - completionToken.trigger.length
        tokenSessionRef.current = { trigger: completionToken.trigger, tokenStart: nextTokenStart }
        setDraftState(next)
        setCompletionToken({
          trigger: completionToken.trigger,
          query: '',
          tokenStart: nextTokenStart,
        })
        if (el !== null) focusWithCaret(el, nextCaret)
        return
      }
      if (el !== null && document.activeElement !== el) {
        focusWithCaret(el, el.selectionStart ?? readLiveDraft().length)
      }
    },
  )
  const clearCompletionCategory = useStableCallback((): void => {
    setLockedSourceKey(null)
    const el = textareaRef.current
    if (el !== null && document.activeElement !== el) {
      focusWithCaret(el, el.selectionStart ?? readLiveDraft().length)
    }
  })
  const closeCompletionPopover = useStableCallback((): void => {
    tokenSessionRef.current = null
    setCompletionToken(null)
    setLockedSourceKey(null)
  })

  const completionSnapshot = useComposerCompletionSources({
    token: completionToken,
    completers,
    lockedSourceKey,
    conversation,
    scopeTarget,
    profileId,
  })
  const slashOpen = popover !== null
  // A popover is truly open = trigger active AND registered sources exist in
  // the current scope; without sources nothing pops up and input is never
  // intercepted.
  const completionOpen = completionSnapshot.hasSources
  const completionTrigger = completionToken !== null && completionToken.trigger !== '/' ? completionToken.trigger : '@'

  const handleTextareaKeyUp = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
      detectPopover(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length)
    }
  }, [detectPopover])

  const handleTextareaClick = useCallback((e: React.MouseEvent<HTMLTextAreaElement>): void => {
    detectPopover(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length)
  }, [detectPopover])

  const shouldDeferKeyToPopover = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>): boolean =>
    (slashOpen || completionOpen) &&
    !isImeComposing(e) &&
    !e.altKey &&
    !e.shiftKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    (
      e.key === 'Enter' ||
      e.key === 'Tab' ||
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown' ||
      e.key === 'Escape' ||
      (e.key === 'Backspace' &&
        completionOpen &&
        completionSnapshot.mode === 'locked' &&
        (completionSnapshot.query ?? '') === '' &&
        e.currentTarget.selectionStart === e.currentTarget.selectionEnd)
    ),
  [slashOpen, completionOpen, completionSnapshot.mode, completionSnapshot.query])

  return {
    slashOpen,
    popoverQuery,
    completionOpen,
    completionTrigger,
    completionSnapshot,
    detectPopover,
    handleTextareaKeyUp,
    handleTextareaClick,
    shouldDeferKeyToPopover,
    applySlashPick,
    closeSlashPopover,
    applyCompletionPick,
    selectCompletionCategory,
    clearCompletionCategory,
    closeCompletionPopover,
    resetPopovers,
  }
}
