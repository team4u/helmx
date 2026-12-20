/** Shared trigger-popover and auto-grow hooks for Composer and StandbyComposer. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComposerCompleterSpec, ContextReference, ConversationScopeTarget, ConversationSummary } from '@helmx/protocol/browser'
import { replaceSlashToken } from '../lib/commands-model.js'
import { isImeComposing } from '../lib/ime.js'
import type { QualifiedUiSpec } from '../lib/types.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { detectCompletionToken, replaceTriggerToken, type CompletionToken, type MergedCompletionItem } from './composer-completion-model.js'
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
  namespacePrefixes?: ReadonlySet<string>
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
  namespacePrefixes,
  resetKey,
  onStageReference,
  disabled = false,
}: UseComposerPopoversInput): UseComposerPopoversResult {
  const [slashQuery, setSlashQuery] = useState<string | null>(null)
  const [completionToken, setCompletionToken] = useState<CompletionToken | null>(null)
  const [lockedSourceKey, setLockedSourceKey] = useState<string | null>(null)
  const tokenSessionRef = useRef<{ trigger: '@' | '#' | ':'; tokenStart: number } | null>(null)

  const resetPopovers = useCallback(() => {
    setSlashQuery(null)
    tokenSessionRef.current = null
    setCompletionToken(null)
    setLockedSourceKey(null)
  }, [])
  useEffect(resetPopovers, [resetKey, resetPopovers])
  useEffect(() => { if (disabled || draftText === '') resetPopovers() }, [disabled, draftText, resetPopovers])

  const detectPopover = useCallback((value: string, caret: number) => {
    if (disabled) return
    const token = detectCompletionToken(value.slice(0, caret))
    if (!token) { resetPopovers(); return }
    if (token.trigger === '/') {
      setSlashQuery(token.query)
      tokenSessionRef.current = null
      setCompletionToken(token)
      setLockedSourceKey(null)
      return
    }
    setSlashQuery(null)
    const prev = tokenSessionRef.current
    if (prev === null || prev.trigger !== token.trigger || prev.tokenStart !== token.tokenStart) {
      setLockedSourceKey(null)
    }
    tokenSessionRef.current = { trigger: token.trigger, tokenStart: token.tokenStart }
    setCompletionToken(token)
  }, [disabled, resetPopovers])

  const applyReplacement = (replacer: (text: string, caret: number) => { next: string; nextCaret: number }, close: (next: string, nextCaret: number) => void) => {
    const el = textareaRef.current
    if (!el) { close('', 0); return }
    const text = readLiveDraft()
    const { next, nextCaret } = replacer(text, el.selectionStart ?? text.length)
    setDraftState(next)
    close(next, nextCaret)
    focusWithCaret(el, nextCaret)
  }

  const applySlashPick = useStableCallback((apply: string) =>
    applyReplacement((t, c) => replaceSlashToken(t, c, apply), (_next, nextCaret) => {
      if (apply.startsWith('/') && apply.endsWith(':') && namespacePrefixes?.has(apply.slice(1)) === true) {
        const query = apply.slice(1)
        setSlashQuery(query)
        setCompletionToken({ trigger: '/', query, tokenStart: nextCaret - query.length - 1 })
        setLockedSourceKey(null)
        return
      }
      setSlashQuery(null)
      setCompletionToken(null)
      setLockedSourceKey(null)
    }),
  )
  const closeSlashPopover = useStableCallback(() => {
    setSlashQuery(null)
    setCompletionToken(null)
    setLockedSourceKey(null)
  })
  const clearCompletionState = () => {
    tokenSessionRef.current = null
    setCompletionToken(null)
    setLockedSourceKey(null)
  }
  const applyCompletionPick = useStableCallback((entry: MergedCompletionItem) => {
    const text = entry.item.reference !== undefined ? '' : entry.item.insertText
    applyReplacement((t, c) => replaceTriggerToken(t, c, text), clearCompletionState)
    if (entry.item.reference !== undefined) onStageReference?.(entry.item.reference)
  })
  const selectCompletionCategory = useStableCallback((sourceKey: string, options?: { clearQuery?: boolean }) => {
    setLockedSourceKey(sourceKey)
    const el = textareaRef.current
    if (options?.clearQuery && completionToken !== null && completionToken.trigger !== '/') {
      const text = readLiveDraft()
      const caret = el?.selectionStart ?? text.length
      const { next, nextCaret } = replaceTriggerToken(text, caret, completionToken.trigger)
      const nextTokenStart = nextCaret - completionToken.trigger.length
      tokenSessionRef.current = { trigger: completionToken.trigger, tokenStart: nextTokenStart }
      setDraftState(next)
      setCompletionToken({ trigger: completionToken.trigger, query: '', tokenStart: nextTokenStart })
      if (el !== null) focusWithCaret(el, nextCaret)
      return
    }
    if (el !== null && document.activeElement !== el) focusWithCaret(el, el.selectionStart ?? readLiveDraft().length)
  })
  const clearCompletionCategory = useStableCallback(() => {
    setLockedSourceKey(null)
    const el = textareaRef.current
    if (el !== null && document.activeElement !== el) focusWithCaret(el, el.selectionStart ?? readLiveDraft().length)
  })
  const closeCompletionPopover = useStableCallback(clearCompletionState)

  const completionSnapshot = useComposerCompletionSources({ token: completionToken, completers, lockedSourceKey, conversation, scopeTarget, profileId })
  const slashOpen = slashQuery !== null
  const completionOpen = completionToken?.trigger !== '/' && completionSnapshot.hasSources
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
    popoverQuery: slashQuery ?? '',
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
