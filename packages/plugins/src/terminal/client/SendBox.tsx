/**
 * Quiet Surface Quick Input `SendBox` with unified `@` File Mention & `/` Shortcut Completion
 * (Radix `CompletionPopoverShell`), 3-modifier `beforeinput` passthrough, bracketed-paste warning,
 * ArrowUp/Down history recall, template slot expansion, and attachment upload.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import {
  useCallback, useEffect, useMemo, useRef, useState,
  type ChangeEvent, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent,
  type FormEvent, type KeyboardEvent, type ReactNode,
} from 'react'
import {
  Badge, Button, Callout, CompletionPopoverShell, DropdownMenu, DropdownMenuContent,
  DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator,
  DropdownMenuTrigger, EmptyState, HelmxIcon, IconButton, Kbd, LoadingState, PopoverHeader,
  PopoverItem, SplitButton, useListKeyboardNav, usePersistedState,
} from '@helmx/ui'
import {
  TemplateSlotComposer, createTemplateSession, parsePromptTemplate, renderTemplateText,
  updateTemplateSessionValue, usePluginContext, usePluginTranslator,
  type TemplateSessionState, type TemplateSlotComposerHandle,
} from '@helmx/plugin-client'
import {
  dataTransferHasFileDrag, extractDroppedFiles, extractPastedFilesFromClipboardData, formatAttachedPathsForTerminal,
} from './clipboard-links.ts'
import {
  MAX_SENDBOX_HEIGHT, MIN_SENDBOX_HEIGHT, TERMINAL_INPUT_COPY, TERMINAL_TEMPLATE_SLOT_FORMATS,
  applyAtMentionSelection, applyMobileModifiersToInput, clampSendBoxHeight, createKeybindingRunner,
  dispatchSendBoxText, extractAtMentionContext, extractKeybindingSendBoxText,
  extractSendBoxModifiedInput, extractSlashShortcutContext, filterSlashKeybindings,
  formatActiveModifiersLabel, hasActiveMobileModifier, hasLockedMobileModifier,
  parsePersistedSendBoxDraft, parsePersistedSendBoxHistory, parseWorkspaceFileList,
  pushSendBoxHistory, resolveShortcutIcon, resolveTerminalProcessContext,
  selectSendBoxSnippetKeybindings,
  type AtMentionContext, type KeybindingRunner, type MobileModifierState,
  type TerminalKeybinding, type TerminalPreferencesDoc, type WorkspaceFileItem, type XtermSendBoxTarget,
} from './keybindings.ts'
import { useTerminalPreferences } from './live-docs.ts'
import { ShortcutPopoverItem } from './ShortcutPopoverItem.tsx'

export interface SendBoxProps {
  terminalId?: string
  nodeId?: string
  activePresetId?: string
  activeProcess?: string
  foregroundCommand?: string
  processOverride?: string | null
  preferencesOverride?: TerminalPreferencesDoc
  disabled?: boolean
  mode?: 'desktop' | 'mobile'
  getXterm?: () => XtermSendBoxTarget | null
  onSendSequence: (sequence: string) => void
  onRunKeybinding?: (binding: TerminalKeybinding) => void
  onOpenShortcutsManager?: () => void
  onSaveDraftAsMacro?: (text: string, process?: string) => void
  onFocus?: () => void
  onClose?: () => void
  autoFocus?: boolean
  className?: string
  mentionDebounceMs?: number
  activeModifiers?: MobileModifierState
  onModifierIntercept?: (sequence: string) => void
  onConsumeOnceModifiers?: () => void
  onClearModifiers?: () => void
  pendingInsert?: { seq: number; text: string } | null
  onConsumePendingInsert?: (seq: number) => void
  onUploadAttachments?: (files: readonly File[]) => Promise<readonly string[]>
  onBlockedAttempt?: () => void
}

const PURE_MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock'])
const COMPLETION_NAV_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter'])
const KEYDOWN_SPECIAL_MAP: Readonly<Record<string, string>> = {
  Enter: '\r', Backspace: '\x7f', Delete: '\x1b[3~', Tab: '\t', Escape: '\x1b',
  ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
  Home: '\x1b[H', End: '\x1b[F', PageUp: '\x1b[5~', PageDown: '\x1b[6~', Insert: '\x1b[2~',
  F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS', F5: '\x1b[15~', F6: '\x1b[17~',
  F7: '\x1b[18~', F8: '\x1b[19~', F9: '\x1b[20~', F10: '\x1b[21~', F11: '\x1b[23~', F12: '\x1b[24~',
}

function focusAndSetCaret(el: HTMLTextAreaElement, pos: number): void {
  el.focus()
  try { el.setSelectionRange(pos, pos) } catch { /* ignore detached */ }
}

function spliceWithLeadingSpace(prev: string, start: number, end: number, chunk: string): { next: string; cursor: number } {
  const s = Math.max(0, Math.min(start, prev.length)), e = Math.max(s, Math.min(end, prev.length))
  const ins = `${s > 0 && !/\s/.test(prev.charAt(s - 1)) ? ' ' : ''}${chunk}`
  return { next: `${prev.slice(0, s)}${ins}${prev.slice(e)}`, cursor: s + ins.length }
}

export function SendBox(props: SendBoxProps): ReactNode {
  const {
    terminalId, nodeId, activePresetId, activeProcess, foregroundCommand, processOverride = null,
    preferencesOverride, disabled = false, mode = 'mobile', getXterm, onSendSequence, onRunKeybinding,
    onOpenShortcutsManager, onSaveDraftAsMacro, onFocus, onClose, autoFocus = false, className,
    mentionDebounceMs = 120, activeModifiers, onModifierIntercept, onConsumeOnceModifiers,
    onClearModifiers, pendingInsert, onConsumePendingInsert, onUploadAttachments, onBlockedAttempt,
  } = props

  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const prefs = useTerminalPreferences(preferencesOverride)

  const [text, setPersistedText, clearPersistedText] = usePersistedState<string>('sendbox-draft', '', {
    tier: 'local', scopeKey: terminalId ? `term:${terminalId}` : undefined, parse: parsePersistedSendBoxDraft, debounceMs: 150,
  })
  const setText = useCallback((next: string | ((prev: string) => string)): void => {
    if (typeof next === 'function') setPersistedText(next)
    else if (next === '') clearPersistedText()
    else setPersistedText(next)
  }, [setPersistedText, clearPersistedText])
  const [history, setHistory] = usePersistedState<string[]>('sendbox-history', [], { tier: 'local', parse: parsePersistedSendBoxHistory })

  const [sending, setSending] = useState(false)
  const [uploadingCount, setUploadingCount] = useState(0)
  const [pendingMultiLineSubmit, setPendingMultiLineSubmit] = useState<boolean | null>(null)
  const [mention, setMention] = useState<AtMentionContext | null>(null)
  const [mentionItems, setMentionItems] = useState<WorkspaceFileItem[]>([])
  const [mentionLoading, setMentionLoading] = useState(false)
  const [mentionError, setMentionError] = useState(false)
  const [dismissedSlashText, setDismissedSlashText] = useState<string | null>(null)
  const [slashActiveIndex, setSlashActiveIndex] = useState(0)
  const [templateSession, setTemplateSession] = useState<TemplateSessionState | null>(null)

  const uploadingAttachments = uploadingCount > 0
  const hasActiveMods = Boolean(activeModifiers && hasActiveMobileModifier(activeModifiers))
  const isModLocked = Boolean(activeModifiers && hasLockedMobileModifier(activeModifiers))
  const activeTemplateParsed = useMemo(() => (templateSession ? parsePromptTemplate(templateSession.template) : null), [templateSession])

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const templateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const fallbackRunnerRef = useRef<KeybindingRunner | null>(null)
  const historyIdxRef = useRef(-1)
  const historyDraftRef = useRef('')
  const lastInsertSeqRef = useRef(0)
  const addMenuOpenRef = useRef(false)
  const skipAddMenuCloseFocusRef = useRef(false)
  const composingRef = useRef(false)
  const lastCompEndRef = useRef(0)
  const lastInterceptAtRef = useRef(0)
  const mentionReqSeqRef = useRef(0)
  const didAutoFocusRef = useRef(false)
  const prevTerminalIdRef = useRef(terminalId)

  const latestRef = useRef({
    text, templateSession, activeTemplateParsed, activeModifiers, hasActiveMods, disabled,
    onSendSequence, onRunKeybinding, onModifierIntercept, onConsumeOnceModifiers, onConsumePendingInsert,
  })
  latestRef.current = {
    text, templateSession, activeTemplateParsed, activeModifiers, hasActiveMods, disabled,
    onSendSequence, onRunKeybinding, onModifierIntercept, onConsumeOnceModifiers, onConsumePendingInsert,
  }

  const clearMention = useCallback((): void => { setMention(null); setMentionItems([]); setMentionError(false) }, [])
  const scheduleFocusCaret = (pos: number): void => { setTimeout(() => { if (textareaRef.current?.isConnected) focusAndSetCaret(textareaRef.current, pos) }, 0) }
  const resetTextareaHeight = (): void => { const el = textareaRef.current; if (el) { el.style.height = `${MIN_SENDBOX_HEIGHT}px`; el.style.overflowY = 'hidden' } }

  useEffect(() => () => fallbackRunnerRef.current?.cancel(), [])
  useEffect(() => { if (disabled) fallbackRunnerRef.current?.cancel() }, [disabled])
  useEffect(() => {
    if (prevTerminalIdRef.current === terminalId) return
    prevTerminalIdRef.current = terminalId
    historyIdxRef.current = -1; historyDraftRef.current = ''
    clearMention(); setDismissedSlashText(null); setSlashActiveIndex(0); setPendingMultiLineSubmit(null); setTemplateSession(null)
  }, [terminalId, clearMention])

  const dispatchInterceptedRawKey = useCallback((rawKey: string): void => {
    const { activeModifiers: mods, onModifierIntercept: onInt, onSendSequence: onSend, onConsumeOnceModifiers: onCons } = latestRef.current
    if (!mods || !hasActiveMobileModifier(mods)) return
    const encoded = applyMobileModifiersToInput(rawKey, mods)
    lastInterceptAtRef.current = Date.now()
    ;(onInt ?? onSend)(encoded)
    onCons?.()
  }, [])

  const processBeforeInput = useCallback((inputType: string | undefined, data: string | null | undefined, preventDefault: () => void): void => {
    if (!latestRef.current.hasActiveMods || latestRef.current.disabled) return
    if (Date.now() - lastInterceptAtRef.current < 30) { preventDefault(); return }
    if (inputType === 'deleteContentBackward') { preventDefault(); dispatchInterceptedRawKey('\x7f') }
    else if (inputType === 'insertLineBreak') { preventDefault(); dispatchInterceptedRawKey('\r') }
    else if (inputType === 'insertText' && typeof data === 'string' && data.length === 1) { preventDefault(); dispatchInterceptedRawKey(data) }
  }, [dispatchInterceptedRawKey])

  useEffect(() => {
    const el = textareaRef.current
    if (!el || !hasActiveMods) return
    const onNativeBeforeInput = (event: Event): void => { const ie = event as InputEvent; processBeforeInput(ie.inputType, ie.data, () => ie.preventDefault()) }
    el.addEventListener('beforeinput', onNativeBeforeInput)
    return () => el.removeEventListener('beforeinput', onNativeBeforeInput)
  }, [hasActiveMods, processBeforeInput])

  useEffect(() => {
    if (!autoFocus) { didAutoFocusRef.current = false; return }
    if (didAutoFocusRef.current) return
    didAutoFocusRef.current = true
    if (textareaRef.current) focusAndSetCaret(textareaRef.current, latestRef.current.text.length)
  }, [autoFocus])

  const renderActiveTemplateSnapshot = useCallback((): string => {
    const { templateSession: sess, activeTemplateParsed: parsed, text: curText } = latestRef.current
    return sess && parsed ? renderTemplateText(parsed, sess.values) : curText
  }, [])

  const applySendBoxSnippetText = useCallback((snippetText: string): boolean => {
    historyIdxRef.current = -1; historyDraftRef.current = ''
    setPendingMultiLineSubmit(null); clearMention()
    const created = createTemplateSession(snippetText)
    if (created) { setTemplateSession(created.session); setDismissedSlashText(null); setText(''); return true }
    setTemplateSession(null)
    setDismissedSlashText(extractSlashShortcutContext(snippetText) !== null ? snippetText : null)
    setText(snippetText)
    scheduleFocusCaret(snippetText.length)
    return false
  }, [clearMention, setText])

  useEffect(() => {
    if (!pendingInsert || pendingInsert.seq === lastInsertSeqRef.current) return
    lastInsertSeqRef.current = pendingInsert.seq
    const insertion = pendingInsert.text
    latestRef.current.onConsumePendingInsert?.(pendingInsert.seq)
    if (!insertion) return
    if (latestRef.current.templateSession === null && latestRef.current.text === '' && createTemplateSession(insertion) !== null) {
      applySendBoxSnippetText(insertion); return
    }
    const baseText = latestRef.current.templateSession !== null ? renderActiveTemplateSnapshot() : null
    if (baseText !== null) setTemplateSession(null)
    historyIdxRef.current = -1; setDismissedSlashText(null); setPendingMultiLineSubmit(null)
    setText((prev) => {
      const source = baseText ?? prev, el = baseText === null ? textareaRef.current : null
      if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
        const start = el.selectionStart
        setTimeout(() => focusAndSetCaret(el, start + insertion.length), 0)
        return `${source.slice(0, start)}${insertion}${source.slice(el.selectionEnd)}`
      }
      const next = source === '' ? insertion : `${source}${insertion}`
      scheduleFocusCaret(next.length)
      return next
    })
  }, [pendingInsert, setText, applySendBoxSnippetText, renderActiveTemplateSnapshot])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const raw = el.scrollHeight
    el.style.height = `${clampSendBoxHeight(raw)}px`
    el.style.overflowY = raw > MAX_SENDBOX_HEIGHT ? 'auto' : 'hidden'
  }, [text])

  // --- Unified `@` File Mention & `/` Shortcut Completion ---
  const mentionQuery = mention?.query ?? null
  useEffect(() => {
    if (mentionQuery === null || !terminalId) { setMentionItems([]); setMentionLoading(false); setMentionError(false); return }
    const reqId = ++mentionReqSeqRef.current
    setMentionLoading(true); setMentionError(false)
    const timer = setTimeout(() => {
      void ctx.callAction('list_workspace_files', { id: terminalId, query: mentionQuery, limit: 15 })
        .then((raw) => { if (mentionReqSeqRef.current === reqId) { setMentionItems(parseWorkspaceFileList(raw)); setMentionLoading(false); setMentionError(false) } })
        .catch(() => { if (mentionReqSeqRef.current === reqId) { setMentionItems([]); setMentionLoading(false); setMentionError(true) } })
    }, mentionDebounceMs)
    return () => clearTimeout(timer)
  }, [ctx, terminalId, mentionQuery, mentionDebounceMs])

  const processContext = useMemo(() => resolveTerminalProcessContext({ activePresetId, activeProcess, foregroundCommand, processOverride }), [activePresetId, activeProcess, foregroundCommand, processOverride])
  const slashContext = !disabled && !hasActiveMods && templateSession === null && dismissedSlashText !== text ? extractSlashShortcutContext(text) : null
  const slashPartitioned = useMemo(() => slashContext !== null ? filterSlashKeybindings(prefs.keybindings, slashContext.query, { mode, activePresetId, activeProcess, foregroundCommand, processOverride }) : null, [slashContext, prefs.keybindings, mode, activePresetId, activeProcess, foregroundCommand, processOverride])
  const slashItems = slashPartitioned?.flat ?? []
  const slashOpen = slashContext !== null && slashItems.length > 0
  const mentionsOpen = !slashOpen && templateSession === null && mention !== null && Boolean(terminalId)
  const slashItemKeys = slashItems.map((kb) => kb.id).join('|')
  useEffect(() => { setSlashActiveIndex(0) }, [slashOpen, slashItemKeys])

  const selectMentionItem = useCallback((item: WorkspaceFileItem): void => {
    if (!mention) return
    const { nextValue, nextCursorPos } = applyAtMentionSelection(text, mention, item.path)
    setText(nextValue); clearMention()
    if (textareaRef.current) focusAndSetCaret(textareaRef.current, nextCursorPos)
  }, [mention, text, setText, clearMention])

  const selectSlashBinding = useCallback((binding: TerminalKeybinding): void => {
    if (disabled) return
    historyIdxRef.current = -1; historyDraftRef.current = ''; setPendingMultiLineSubmit(null); clearMention()
    if (binding.target === 'sendbox') { applySendBoxSnippetText(extractKeybindingSendBoxText(binding)); return }
    setDismissedSlashText(null); setText(''); resetTextareaHeight()
    if (latestRef.current.onRunKeybinding) latestRef.current.onRunKeybinding(binding)
    else { fallbackRunnerRef.current ??= createKeybindingRunner((seq) => latestRef.current.onSendSequence(seq)); void fallbackRunnerRef.current.run(binding) }
    if (textareaRef.current) focusAndSetCaret(textareaRef.current, 0)
  }, [disabled, clearMention, applySendBoxSnippetText, setText])

  const slashListNav = useListKeyboardNav({
    count: slashItems.length, initialIndex: 0, activeIndex: slashActiveIndex, onActiveIndexChange: setSlashActiveIndex, enabled: slashOpen,
    onSelect: (i) => { const p = slashItems[i]; if (p) selectSlashBinding(p) },
  })
  const mentionListNav = useListKeyboardNav({
    count: mentionItems.length, initialIndex: 0, enabled: mentionsOpen && mentionItems.length > 0,
    onSelect: (i) => { const p = mentionItems[i]; if (p) selectMentionItem(p) },
  })

  const executeDispatch = useCallback(async (submit: boolean, confirmMultiLine = false): Promise<void> => {
    const activeSess = latestRef.current.templateSession
    const payload = activeSess !== null ? renderActiveTemplateSnapshot() : text
    if (disabled) { if (activeSess !== null || payload.length > 0) onBlockedAttempt?.(); return }
    if (sending || uploadingAttachments || !payload) return
    if (activeSess !== null && templateHandleRef.current && !templateHandleRef.current.validateAndFocusMissing()) return
    setSending(true)
    try {
      const result = await dispatchSendBoxText({ term: getXterm?.() ?? null, text: payload, submit, sendSequence: onSendSequence, confirmMultiLine })
      if (result.multiLineNoBracketedWarning) { setPendingMultiLineSubmit(submit); return }
      if (result.dispatched) {
        setHistory((prev) => pushSendBoxHistory(prev, payload))
        historyIdxRef.current = -1; historyDraftRef.current = ''
        setTemplateSession(null); setText(''); setMention(null); setDismissedSlashText(null); setPendingMultiLineSubmit(null)
        resetTextareaHeight()
      }
    } finally { setSending(false) }
  }, [disabled, sending, uploadingAttachments, text, getXterm, onSendSequence, setHistory, setText, onBlockedAttempt, renderActiveTemplateSnapshot])

  const insertUploadedAttachmentPaths = useCallback(async (files: readonly File[]): Promise<void> => {
    if (!onUploadAttachments || disabled || files.length === 0) return
    const fromTemplate = latestRef.current.templateSession !== null
    const snapshot = fromTemplate ? renderActiveTemplateSnapshot() : latestRef.current.text
    const el = fromTemplate ? null : textareaRef.current
    const start = el?.selectionStart ?? snapshot.length, end = el?.selectionEnd ?? start
    setUploadingCount((p) => p + 1)
    try {
      const formatted = formatAttachedPathsForTerminal(await onUploadAttachments(files))
      if (!formatted) return
      if (latestRef.current.templateSession !== null) setTemplateSession(null)
      setText((prev) => {
        const base = fromTemplate ? snapshot : prev
        const useOrig = !fromTemplate && base === snapshot
        const { next, cursor } = spliceWithLeadingSpace(base, useOrig ? start : (el?.selectionStart ?? base.length), useOrig ? end : (el?.selectionEnd ?? base.length), formatted)
        scheduleFocusCaret(cursor)
        return next
      })
      setPendingMultiLineSubmit(null)
    } finally { setUploadingCount((p) => Math.max(0, p - 1)) }
  }, [disabled, onUploadAttachments, setText, renderActiveTemplateSnapshot])

  const handlePaste = useCallback((e: ReactClipboardEvent<Element>): void => {
    if (!onUploadAttachments || disabled) return
    const files = extractPastedFilesFromClipboardData(e.clipboardData)
    if (files.length === 0) return
    e.preventDefault(); e.stopPropagation(); void insertUploadedAttachmentPaths(files)
  }, [disabled, insertUploadedAttachmentPaths, onUploadAttachments])

  const handleTriggerAtMention = useCallback((): void => {
    if (disabled || !terminalId) return
    const fromTemplate = latestRef.current.templateSession !== null
    const current = fromTemplate ? renderActiveTemplateSnapshot() : latestRef.current.text
    if (fromTemplate) setTemplateSession(null)
    const el = fromTemplate ? null : textareaRef.current
    const start = el?.selectionStart ?? current.length
    const { next, cursor } = spliceWithLeadingSpace(current, start, el?.selectionEnd ?? start, '@')
    historyIdxRef.current = -1; setText(next); setPendingMultiLineSubmit(null)
    setMention(extractAtMentionContext(next, cursor)); scheduleFocusCaret(cursor)
  }, [disabled, terminalId, setText, renderActiveTemplateSnapshot])

  const handleChange = (e: ChangeEvent<HTMLTextAreaElement>): void => {
    const nextValue = e.target.value
    const restoreDraft = (): void => {
      const cursorPos = e.target.selectionStart
      e.target.value = text
      if (cursorPos !== null) {
        const delta = nextValue.length - text.length
        const restored = delta === 1 ? Math.max(0, cursorPos - 1) : delta === -1 ? Math.min(text.length, cursorPos + 1) : Math.min(text.length, cursorPos)
        try { e.target.setSelectionRange(restored, restored) } catch { /* ignore */ }
      }
    }
    const diff = extractSendBoxModifiedInput(text, nextValue)
    if (Date.now() - lastInterceptAtRef.current < 30 && diff !== null) { restoreDraft(); composingRef.current = false; return }
    if (hasActiveMods && !disabled && diff !== null && (!composingRef.current || /^[\x20-\x7e]$/.test(diff) || diff === '\r' || diff === '\x7f')) {
      restoreDraft(); composingRef.current = false; dispatchInterceptedRawKey(diff); return
    }
    historyIdxRef.current = -1; setDismissedSlashText(null); setText(nextValue); setPendingMultiLineSubmit(null)
    setMention(extractAtMentionContext(nextValue, e.target.selectionStart ?? nextValue.length))
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (hasActiveMods && !disabled) {
      if (PURE_MODIFIER_KEYS.has(e.key)) return
      const mapped = KEYDOWN_SPECIAL_MAP[e.key]
      if (mapped !== undefined) { e.preventDefault(); dispatchInterceptedRawKey(mapped); return }
      if (!e.nativeEvent?.isComposing && e.keyCode !== 229 && e.key.length === 1) { e.preventDefault(); dispatchInterceptedRawKey(e.key); return }
    }
    if (e.nativeEvent?.isComposing || composingRef.current || Date.now() - lastCompEndRef.current < 50 || e.keyCode === 229) return

    if (slashOpen || mentionsOpen) {
      if (e.key === 'Escape') { e.preventDefault(); if (slashOpen) setDismissedSlashText(text); else setMention(null); return }
      const nav = slashOpen ? slashListNav : mentionListNav
      if (slashOpen ? slashItems.length > 0 : mentionItems.length > 0) {
        if (e.key === 'Tab') {
          e.preventDefault()
          const idx = nav.activeIndex >= 0 ? nav.activeIndex : 0
          if (slashOpen) { const p = slashItems[idx]; if (p) selectSlashBinding(p) }
          else { const p = mentionItems[idx]; if (p) selectMentionItem(p) }
          return
        }
        if (COMPLETION_NAV_KEYS.has(e.key)) { nav.onKeyDown(e); return }
      }
    }

    if (e.key === 'Escape' && onClose) { e.preventDefault(); onClose(); return }

    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && history.length > 0) {
      const start = textareaRef.current?.selectionStart ?? 0, end = textareaRef.current?.selectionEnd ?? 0
      if (start === end) {
        if (e.key === 'ArrowUp' && (text === '' || !text.slice(0, start).includes('\n') || historyIdxRef.current >= 0)) {
          const nextIdx = historyIdxRef.current === -1 ? history.length - 1 : Math.max(0, historyIdxRef.current - 1)
          if (historyIdxRef.current === -1) historyDraftRef.current = text
          if (nextIdx !== historyIdxRef.current) {
            e.preventDefault(); historyIdxRef.current = nextIdx
            setDismissedSlashText(null); setText(history[nextIdx] ?? ''); setPendingMultiLineSubmit(null); setMention(null)
            return
          }
        } else if (e.key === 'ArrowDown' && historyIdxRef.current >= 0 && !text.slice(end).includes('\n')) {
          e.preventDefault(); setDismissedSlashText(null)
          if (historyIdxRef.current >= history.length - 1) { historyIdxRef.current = -1; setText(historyDraftRef.current) }
          else { historyIdxRef.current += 1; setText(history[historyIdxRef.current] ?? '') }
          setPendingMultiLineSubmit(null); setMention(null)
          return
        }
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void executeDispatch(true) }
  }

  const sendBoxSnippets = useMemo(() => selectSendBoxSnippetKeybindings(prefs.keybindings, { mode, activePresetId, activeProcess, foregroundCommand, processOverride }), [prefs.keybindings, mode, activePresetId, activeProcess, foregroundCommand, processOverride])
  const draftTextForSave = templateSession ? (activeTemplateParsed ? renderTemplateText(activeTemplateParsed, templateSession.values) : '') : text
  const canSaveDraftAsSnippet = Boolean(onSaveDraftAsMacro) && draftTextForSave.trim() !== ''
  const showUnifiedPlusMenu = sendBoxSnippets.length > 0 || canSaveDraftAsSnippet || Boolean(onOpenShortcutsManager) || (Boolean(onUploadAttachments) && Boolean(terminalId))
  const dispatchDisabled = disabled || sending || uploadingAttachments || (templateSession === null && text.length === 0)

  const activeCompletion = slashOpen && slashContext && slashPartitioned
    ? { kind: 'slash' as const, ariaLabel: t(TERMINAL_INPUT_COPY.slashShortcutsHeader), className: 'term-sendbox-mentions term-sendbox-slash', testId: 'terminal-sendbox-slash', queryLabel: processContext.effectiveProcess ? `${processContext.effectiveProcess} · /${slashContext.query}` : `/${slashContext.query}`, onClose: () => setDismissedSlashText(text) }
    : mentionsOpen && mention
      ? { kind: 'mention' as const, ariaLabel: t(TERMINAL_INPUT_COPY.mentionsHeader), className: 'term-sendbox-mentions', testId: 'terminal-sendbox-mentions', queryLabel: `@${mention.query}`, onClose: () => setMention(null) }
      : null

  return (
    <div className={`term-sendbox-root term-sendbox-root--${mode}${className ? ` ${className}` : ''}`} data-testid="terminal-sendbox" data-mode={mode}>
      <div className="term-sendbox-inner">
        {activeCompletion ? (
          <CompletionPopoverShell open anchor={cardRef.current} inputRef={textareaRef} side="top" align="start" sideOffset={6} collisionPadding={8} portalled escapeBehavior="prevent" ariaLabel={activeCompletion.ariaLabel} className={activeCompletion.className} contentProps={{ 'data-testid': activeCompletion.testId }} onClose={activeCompletion.onClose}>
            <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t(TERMINAL_INPUT_COPY.popoverNavHint)}</Kbd>}>
              <span className="helmx-completion-header-title"><span>{activeCompletion.ariaLabel}</span><span className="helmx-completion-query mono">{activeCompletion.queryLabel}</span></span>
            </PopoverHeader>
            {activeCompletion.kind === 'slash' && slashPartitioned ? (
              <div className="helmx-completion-list" role="listbox" aria-label={activeCompletion.ariaLabel}>
                {slashPartitioned.hasScoped && slashPartitioned.recommended.length > 0 && slashPartitioned.others.length > 0 ? <div className="helmx-completion-group-header">{t(TERMINAL_INPUT_COPY.kbRecommendedSection)}</div> : null}
                {slashPartitioned.recommended.map((kb, idx) => (
                  <ShortcutPopoverItem key={kb.id} binding={kb} optionRole active={slashListNav.activeIndex === idx} disabled={disabled} itemRef={slashListNav.getItemRef(idx)} onHover={(e) => slashListNav.hoverIndex(idx, e)} onSelect={selectSlashBinding} />
                ))}
                {slashPartitioned.others.length > 0 ? (
                  <div className="helmx-completion-group">
                    <div className="helmx-completion-group-header">{t(TERMINAL_INPUT_COPY.kbOtherPresetsSection)}</div>
                    {slashPartitioned.others.map((kb, idx) => {
                      const flatIndex = slashPartitioned.recommended.length + idx
                      return <ShortcutPopoverItem key={kb.id} binding={kb} optionRole showProcessBadges active={slashListNav.activeIndex === flatIndex} disabled={disabled} itemRef={slashListNav.getItemRef(flatIndex)} onHover={(e) => slashListNav.hoverIndex(flatIndex, e)} onSelect={selectSlashBinding} />
                    })}
                  </div>
                ) : null}
              </div>
            ) : mentionLoading ? (
              <LoadingState className="helmx-completion-state" label={t(TERMINAL_INPUT_COPY.mentionsLoading)} />
            ) : mentionError ? (
              <div className="helmx-completion-state" role="alert"><Callout tone="err">{t(TERMINAL_INPUT_COPY.mentionsUnavailable)}</Callout></div>
            ) : mentionItems.length === 0 ? (
              <div className="helmx-completion-state"><EmptyState compact title={t(TERMINAL_INPUT_COPY.mentionsEmpty)} /></div>
            ) : (
              <div className="helmx-completion-list" role="listbox" aria-label={activeCompletion.ariaLabel}>
                {mentionItems.map((item, idx) => (
                  <PopoverItem key={item.path} ref={mentionListNav.getItemRef(idx)} role="option" aria-selected={mentionListNav.activeIndex === idx} active={mentionListNav.activeIndex === idx} icon={item.icon || 'file'} meta={item.dir !== '' ? <span className="mono">{item.dir}</span> : undefined} onMouseDown={(e) => e.preventDefault()} onClick={() => selectMentionItem(item)}>
                    <span className="mono">{item.path}</span>
                  </PopoverItem>
                ))}
              </div>
            )}
          </CompletionPopoverShell>
        ) : null}

        {pendingMultiLineSubmit !== null ? (
          <Callout tone="warn">
            <div className="flex-between gap-2 flex-wrap">
              <span>{t(TERMINAL_INPUT_COPY.sendBoxMultiLineWarn)}</span>
              <div className="flex-row-sm shrink-0">
                <Button variant="ghost" size="xs" onClick={() => setPendingMultiLineSubmit(null)}>{t(TERMINAL_INPUT_COPY.cancel)}</Button>
                <Button variant="primary" size="xs" onClick={() => void executeDispatch(pendingMultiLineSubmit, true)}>{t(TERMINAL_INPUT_COPY.sendBoxSendAnyway)}</Button>
              </div>
            </div>
          </Callout>
        ) : null}

        <div
          ref={cardRef}
          className={`term-sendbox-card${hasActiveMods ? ' term-sendbox-card--mod-active' : ''}`}
          onDragOver={(e: ReactDragEvent<HTMLDivElement>) => { if (onUploadAttachments && !disabled && dataTransferHasFileDrag(e.dataTransfer)) { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy' } }}
          onDrop={(e: ReactDragEvent<HTMLDivElement>) => {
            if (!onUploadAttachments || disabled) return
            const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer)
            if (files.length === 0 && skippedDirectories.length === 0) return
            e.preventDefault(); e.stopPropagation()
            if (skippedDirectories.length > 0) ctx.notify(t(TERMINAL_INPUT_COPY.sendBoxDirectoryUnsupported), 'warning')
            if (files.length > 0) void insertUploadedAttachmentPaths(files)
          }}
        >
          {hasActiveMods && activeModifiers ? (
            <div className="term-sendbox-modifier-banner" data-testid="terminal-sendbox-modifier-banner">
              <div className="flex-row-sm flex-wrap min-w-0">
                <span>{t(TERMINAL_INPUT_COPY.sendBoxModifierDirect)}</span>
                <span className="mono term-sendbox-modifier-badge">{formatActiveModifiersLabel(activeModifiers)}</span>
                <span className="text-muted">{isModLocked ? t(TERMINAL_INPUT_COPY.sendBoxModifierLockedHint) : t(TERMINAL_INPUT_COPY.sendBoxModifierOnceHint)}</span>
              </div>
              {onClearModifiers ? <Button variant="inline" size="xs" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={onClearModifiers}>{t(TERMINAL_INPUT_COPY.cancel)}</Button> : null}
            </div>
          ) : null}

          {templateSession !== null ? (
            <div className="term-sendbox-slot-wrap" data-testid="terminal-sendbox-template-slots">
              <TemplateSlotComposer
                compact session={templateSession} browseNodeId={nodeId ?? 'local'} allowedFormats={TERMINAL_TEMPLATE_SLOT_FORMATS}
                disabled={disabled || sending} handleRef={templateHandleRef} onPasteFiles={handlePaste}
                onSlotChange={(name, val) => { setPendingMultiLineSubmit(null); setTemplateSession((p) => (p ? updateTemplateSessionValue(p, name, val).session : null)) }}
                onSubmit={() => void executeDispatch(true)}
                onEditAsText={() => { const exp = renderActiveTemplateSnapshot(); setTemplateSession(null); setPendingMultiLineSubmit(null); setDismissedSlashText(extractSlashShortcutContext(exp) !== null ? exp : null); setText(exp); scheduleFocusCaret(exp.length) }}
                onClear={() => { setTemplateSession(null); setPendingMultiLineSubmit(null); setDismissedSlashText(null); setText(''); scheduleFocusCaret(0) }}
              />
            </div>
          ) : null}

          <div className={`term-sendbox-row${templateSession !== null ? ' term-sendbox-row--slots' : ''}`}>
            {onUploadAttachments ? (
              <input ref={fileInputRef} type="file" multiple className="sr-only" tabIndex={-1} aria-hidden="true" data-testid="terminal-sendbox-file-input" onChange={(e) => { const f = e.target.files ? Array.from(e.target.files) : []; e.target.value = ''; if (f.length > 0) void insertUploadedAttachmentPaths(f) }} />
            ) : null}

            {showUnifiedPlusMenu ? (
              <DropdownMenu onOpenChange={(open) => { addMenuOpenRef.current = open; if (open) skipAddMenuCloseFocusRef.current = false }}>
                <DropdownMenuTrigger asChild>
                  <IconButton variant="ghost" size="sm" icon={uploadingAttachments ? <HelmxIcon name="loader" size={14} /> : <HelmxIcon name="plus" size={18} />} label={t(TERMINAL_INPUT_COPY.sendBoxAddMenu)} disabled={disabled || uploadingAttachments} className="term-sendbox-attach-btn" data-testid="terminal-sendbox-add-menu" onMouseDown={(e) => e.preventDefault()} />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  portalled align="start" side="top" sideOffset={8} className="term-sendbox-add-popover"
                  onCloseAutoFocus={(e) => {
                    if (addMenuOpenRef.current || skipAddMenuCloseFocusRef.current) { skipAddMenuCloseFocusRef.current = false; e.preventDefault(); return }
                    if (latestRef.current.templateSession !== null) { e.preventDefault(); templateHandleRef.current?.focusFirstSlot(); return }
                    if (textareaRef.current && !disabled) { e.preventDefault(); textareaRef.current.focus() }
                  }}
                >
                  {terminalId ? <DropdownMenuItem icon="at-sign" data-testid="terminal-sendbox-mention-trigger" onSelect={handleTriggerAtMention}>{t(TERMINAL_INPUT_COPY.sendBoxMentionFile)}</DropdownMenuItem> : null}
                  {onUploadAttachments ? <DropdownMenuItem icon="paperclip" data-testid="terminal-sendbox-attach-file" onSelect={() => { skipAddMenuCloseFocusRef.current = true; fileInputRef.current?.click() }}>{t(TERMINAL_INPUT_COPY.sendBoxAttachFile)}</DropdownMenuItem> : null}
                  {sendBoxSnippets.length > 0 ? (
                    <>
                      {terminalId || onUploadAttachments ? <DropdownMenuSeparator /> : null}
                      <div className="term-sendbox-add-scroll">
                        <DropdownMenuGroup>
                          <DropdownMenuLabel>{t(TERMINAL_INPUT_COPY.sendBoxSnippetsHeading)}</DropdownMenuLabel>
                          {sendBoxSnippets.map((kb) => {
                            const snippetText = extractKeybindingSendBoxText(kb), parsed = parsePromptTemplate(snippetText)
                            return (
                              <DropdownMenuItem key={kb.id} icon={parsed.hasSlots ? 'sliders' : resolveShortcutIcon(kb.icon)} trailing={parsed.hasSlots ? <Badge tone="neutral">{parsed.slots.length}</Badge> : undefined} data-testid={`terminal-sendbox-snippet-${kb.id}`} onSelect={() => { if (applySendBoxSnippetText(snippetText)) skipAddMenuCloseFocusRef.current = true }}>
                                {kb.label}
                              </DropdownMenuItem>
                            )
                          })}
                        </DropdownMenuGroup>
                      </div>
                    </>
                  ) : null}
                  {canSaveDraftAsSnippet || onOpenShortcutsManager ? (
                    <>
                      {terminalId || onUploadAttachments || sendBoxSnippets.length > 0 ? <DropdownMenuSeparator /> : null}
                      {canSaveDraftAsSnippet ? (
                        <DropdownMenuItem icon="bookmark-plus" data-testid="terminal-sendbox-save-snippet" onSelect={() => { skipAddMenuCloseFocusRef.current = true; onSaveDraftAsMacro?.(latestRef.current.templateSession ? latestRef.current.templateSession.template : draftTextForSave, processContext.effectiveProcess) }}>
                          {t(TERMINAL_INPUT_COPY.sendBoxSaveAsSnippet)}
                        </DropdownMenuItem>
                      ) : null}
                      {onOpenShortcutsManager ? (
                        <DropdownMenuItem icon="sliders" data-testid="terminal-sendbox-manage-snippets" onSelect={() => { skipAddMenuCloseFocusRef.current = true; onOpenShortcutsManager() }}>
                          {t(TERMINAL_INPUT_COPY.sendBoxManageSnippets)}
                        </DropdownMenuItem>
                      ) : null}
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : onUploadAttachments ? (
              <IconButton variant="ghost" size="sm" icon={uploadingAttachments ? 'loader' : 'paperclip'} label={t(TERMINAL_INPUT_COPY.sendBoxAttachFile)} disabled={disabled || uploadingAttachments} className="term-sendbox-attach-btn" data-testid="terminal-sendbox-attach-file" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={() => fileInputRef.current?.click()} />
            ) : terminalId ? (
              <IconButton variant="ghost" size="sm" icon="at-sign" label={t(TERMINAL_INPUT_COPY.sendBoxMentionFile)} disabled={disabled} className="term-sendbox-attach-btn" data-testid="terminal-sendbox-mention-trigger" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={handleTriggerAtMention} />
            ) : null}

            {templateSession !== null ? <div className="flex-1" /> : (
              <textarea
                ref={textareaRef} rows={1} value={text} disabled={disabled && hasActiveMods}
                onChange={handleChange} onKeyDown={handleKeyDown} onPaste={handlePaste} onFocus={onFocus}
                onBeforeInput={(e: FormEvent<HTMLTextAreaElement>) => { const ie = e.nativeEvent as InputEvent; processBeforeInput(ie.inputType, ie.data, () => e.preventDefault()) }}
                onCompositionStart={() => { composingRef.current = true }}
                onCompositionEnd={() => { composingRef.current = false; lastCompEndRef.current = Date.now() }}
                autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} enterKeyHint="send"
                aria-label={t(TERMINAL_INPUT_COPY.sendBoxTitle)}
                placeholder={disabled && hasActiveMods ? t(TERMINAL_INPUT_COPY.sendBoxPlaceholderDisabled) : t(TERMINAL_INPUT_COPY.sendBoxPlaceholder)}
                className="term-sendbox-textarea" data-testid="terminal-sendbox-input"
              />
            )}

            <SplitButton
              variant="contrast" size="sm" icon="arrow-up"
              mainLabel={t(TERMINAL_INPUT_COPY.sendBoxSend)} mainTitle={`${t(TERMINAL_INPUT_COPY.sendBoxSend)} (Enter)`}
              triggerLabel={t(TERMINAL_INPUT_COPY.sendBoxSendOptions)} triggerTitle={t(TERMINAL_INPUT_COPY.sendBoxSendOptions)}
              disabled={dispatchDisabled} pending={sending} preventFocusOnPress onAction={() => void executeDispatch(true)}
              testId="terminal-sendbox-split-send" mainTestId="terminal-sendbox-send" mainClassName="term-sendbox-split-main"
              triggerTestId="terminal-sendbox-send-menu" menuTestId="terminal-sendbox-send-dropdown" menuClassName="term-sendbox-split-menu"
              onCloseAutoFocus={(e) => { if (textareaRef.current && !disabled) { e.preventDefault(); textareaRef.current.focus() } }}
            >
              <DropdownMenuItem icon="arrow-up" description={t(TERMINAL_INPUT_COPY.sendBoxSendDesc)} shortcut={<Kbd size="sm" desktopOnly>Enter</Kbd>} data-testid="terminal-sendbox-menu-send" onSelect={() => void executeDispatch(true)}>{t(TERMINAL_INPUT_COPY.sendBoxSend)}</DropdownMenuItem>
              <DropdownMenuItem icon="corner-down-right" description={t(TERMINAL_INPUT_COPY.sendBoxInsertDesc)} data-testid="terminal-sendbox-menu-insert" onSelect={() => void executeDispatch(false)}>{t(TERMINAL_INPUT_COPY.sendBoxInsert)}</DropdownMenuItem>
            </SplitButton>
          </div>
        </div>
      </div>
    </div>
  )
}
