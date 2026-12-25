/** Shared trigger-popover and auto-grow hooks for Composer and StandbyComposer. */
import { useCallback, useEffect, useState } from 'react'
import type { ComposerCompleterSpec, ContextReference, ConversationScopeTarget, ConversationSummary } from '@helmx/protocol/browser'
import { replaceSlashToken } from '../lib/commands-model.js'
import { isImeComposing } from '../lib/ime.js'
import type { QualifiedUiSpec } from '../lib/types.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { detectCompletionToken, replaceReferenceToken, replaceTriggerToken, type CompletionToken, type MergedCompletionItem } from './composer-completion-model.js'
import { focusWithCaret } from './conversation-stores.js'
import { useComposerCompletionSources, type CompletionSourceSnapshot } from './use-composer-completion.js'

export function autoGrowTextarea(el: HTMLTextAreaElement | null): void {
  if (!el) return
  el.style.height = '0px'
  el.style.height = `${el.scrollHeight}px`
}

export function useElementWidthResize(ref: { current: HTMLElement | null }, onResize: () => void): void {
  const onResizeStable = useStableCallback(onResize)
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let width = el.clientWidth
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return
      width = el.clientWidth
      onResizeStable()
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref, onResizeStable])
}

export interface UseComposerPopoversInput {
  textareaRef: { current: HTMLTextAreaElement | null }
  draftText: string
  readLiveDraft: () => string
  setDraftState: (next: string) => void
  completers: ReadonlyArray<QualifiedUiSpec<ComposerCompleterSpec>>
  conversation: ConversationSummary | undefined
  scopeTarget?: ConversationScopeTarget
  profileId?: string
  resetKey: string | number
  onStageReference?: (reference: ContextReference) => void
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

export function useComposerPopovers({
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
}: UseComposerPopoversInput): UseComposerPopoversResult {
  const [{ token, lockedSourceKey }, setPopover] = useState<{
    token: CompletionToken | null
    lockedSourceKey?: string
  }>({ token: null })
  const completionToken = token?.trigger === '/' ? null : token
  const slashOpen = token?.trigger === '/'
  const resetPopovers = useCallback(() => setPopover(prev => prev.token || prev.lockedSourceKey ? { token: null } : prev), [])
  useEffect(resetPopovers, [resetKey, resetPopovers])
  useEffect(() => { if (disabled || draftText === '') resetPopovers() }, [disabled, draftText, resetPopovers])

  const detectPopover = useCallback((value: string, caret: number) => {
    if (disabled) return
    const token = detectCompletionToken(value.slice(0, caret))
    if (!token) { resetPopovers(); return }
    setPopover(prev => ({
      token,
      lockedSourceKey: token.trigger !== '/' && prev.token?.trigger === token.trigger && prev.token.tokenStart === token.tokenStart
        ? prev.lockedSourceKey : undefined,
    }))
  }, [disabled, resetPopovers])

  const applyReplacement = (replace: (text: string, caret: number) => { next: string; nextCaret: number }) => {
    const el = textareaRef.current
    if (!el) { resetPopovers(); return }
    const text = readLiveDraft()
    const { next, nextCaret } = replace(text, el.selectionStart ?? text.length)
    setDraftState(next)
    resetPopovers()
    focusWithCaret(el, nextCaret)
  }

  const applySlashPick = useStableCallback((apply: string) => applyReplacement((t, c) => replaceSlashToken(t, c, apply)))
  const applyCompletionPick = useStableCallback((entry: MergedCompletionItem) => {
    applyReplacement((text, caret) => entry.item.reference !== undefined
      ? replaceReferenceToken(text, caret)
      : replaceTriggerToken(text, caret, entry.item.insertText))
    if (entry.item.reference !== undefined) onStageReference?.(entry.item.reference)
  })
  const changeCategory = useStableCallback((sourceKey?: string, options?: { clearQuery?: boolean }) => {
    const el = textareaRef.current
    if (options?.clearQuery && completionToken) {
      const text = readLiveDraft()
      const { trigger } = completionToken
      const { next, nextCaret } = replaceTriggerToken(text, el?.selectionStart ?? text.length, trigger)
      setDraftState(next)
      setPopover({ token: { trigger, query: '', tokenStart: nextCaret - trigger.length }, lockedSourceKey: sourceKey })
      if (el) focusWithCaret(el, nextCaret)
      return
    }
    setPopover(prev => ({ ...prev, lockedSourceKey: sourceKey }))
    if (el && document.activeElement !== el) focusWithCaret(el, el.selectionStart ?? readLiveDraft().length)
  })
  const clearCompletionCategory = useCallback(() => changeCategory(), [changeCategory])
  const closeCompletionPopover = useCallback(() => setPopover(prev => prev.token?.trigger === '/' ? prev : { token: null }), [])

  const completionSnapshot = useComposerCompletionSources({ token: completionToken, completers, lockedSourceKey, conversation, scopeTarget, profileId })
  const completionOpen = completionSnapshot.hasSources
  const completionTrigger = completionToken && completionToken.trigger !== '/' ? completionToken.trigger : '@'

  const handleTextareaKeyUp = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
      detectPopover(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length)
    }
  }, [detectPopover])
  const handleTextareaClick = useCallback((e: React.MouseEvent<HTMLTextAreaElement>) => {
    detectPopover(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length)
  }, [detectPopover])
  const shouldDeferKeyToPopover = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) =>
      (slashOpen || completionOpen) && !isImeComposing(e) && !e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey &&
      (e.key === 'Enter' || e.key === 'Tab' || e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Escape' ||
        (e.key === 'Backspace' && completionOpen && completionSnapshot.mode === 'locked' && (completionSnapshot.query ?? '') === '' &&
          e.currentTarget.selectionStart === e.currentTarget.selectionEnd)),
    [slashOpen, completionOpen, completionSnapshot.mode, completionSnapshot.query],
  )

  return {
    slashOpen,
    popoverQuery: slashOpen ? token.query : '',
    completionOpen,
    completionTrigger,
    completionSnapshot,
    detectPopover,
    handleTextareaKeyUp,
    handleTextareaClick,
    shouldDeferKeyToPopover,
    applySlashPick,
    closeSlashPopover: resetPopovers,
    applyCompletionPick,
    selectCompletionCategory: changeCategory,
    clearCompletionCategory,
    closeCompletionPopover,
    resetPopovers,
  }
}
