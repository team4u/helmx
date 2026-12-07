/**
 * Quiet Surface Composer-grade Single-Row Quick Input `SendBox` with `@` Workspace File
 * Completion and `tern`-style active 3-modifier (`Ctrl`/`Alt`/`Shift`) `beforeinput` passthrough:
 * - Mirrors Helmx's Conversation `Composer` aesthetic (compact single-row pill card, calm focus
 *   border, borderless auto-growing sans textarea, and Composer-style `.term-sendbox-split-send`
 *   pill button with primary Send + dropdown for Send / Insert);
 * - Desktop (`mode="desktop"`): zero-reflow floating overlay dock anchored inside the terminal
 *   canvas (`pointer-events: none` wrapper + `max-width: 820px` inner) so toggling NEVER resizes
 *   xterm or triggers tmux reflow; `Escape` dismisses cleanly and returns focus to xterm;
 * - Mobile (`mode="mobile"`): slim inline bar directly above the flow mobile keybar;
 * - When `activeModifiers` has any active (`once` / `locked`) modifier, intercepts single-key
 *   `beforeinput` (`insertText`, `deleteContentBackward`, `insertLineBreak`), `keydown`, and
 *   IME-bypass `onChange` diffs with a `30ms` dedup guard, prevents draft pollution, applies
 *   `applyMobileModifiersToInput`, calls `onModifierIntercept(seq)`, and consumes `once` modifiers;
 * - Auto-growing `<textarea>` (`30px`..`120px`) with strict IME `isComposing` guard, bracketed-paste
 *   sanitization + 40ms submit delay, and restrained `min(420px, 100%)` `@` file autocomplete.
 * - `@` mentions render through the shared `@helmx/ui` Radix Popover surface (virtual anchor on the
 *   SendBox card, portalled so the `container-type` terminal viewport never captures or clips it);
 *   open/close auto focus is suppressed so the `<textarea>` keeps focus and keeps owning Escape.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Button,
  Callout,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  HelmxIcon,
  IconButton,
  Kbd,
  LoadingState,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverHeader,
  PopoverItem,
  PopoverPortal,
  useListKeyboardNav,
  usePersistedState,
} from '@helmx/ui'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import {
  dataTransferHasImageDrag,
  extractDroppedImageFiles,
  extractPastedImagesFromClipboardData,
  formatPastedImagePathsForTerminal,
} from './clipboard-links.ts'
import {
  MAX_SENDBOX_HEIGHT,
  MIN_SENDBOX_HEIGHT,
  TERMINAL_INPUT_COPY,
  applyAtMentionSelection,
  applyMobileModifiersToInput,
  clampSendBoxHeight,
  dispatchSendBoxText,
  extractAtMentionContext,
  extractSendBoxModifiedInput,
  formatActiveModifiersLabel,
  hasActiveMobileModifier,
  hasLockedMobileModifier,
  parsePersistedSendBoxHistory,
  parseWorkspaceFileList,
  pushSendBoxHistory,
  type AtMentionContext,
  type MobileModifierState,
  type WorkspaceFileItem,
  type XtermSendBoxTarget,
} from './keybindings.ts'

export interface SendBoxProps {
  terminalId?: string
  disabled?: boolean
  mode?: 'desktop' | 'mobile'
  getXterm?: () => XtermSendBoxTarget | null
  onSendSequence: (sequence: string) => void
  onFocus?: () => void
  onClose?: () => void
  autoFocus?: boolean
  className?: string
  /** Optional debounce override for `@` workspace file lookup (default 120ms). */
  mentionDebounceMs?: number
  /** Active 3-modifier state (`ctrl`/`alt`/`shift`) driving direct terminal key passthrough. */
  activeModifiers?: MobileModifierState
  /** Invoked with the modifier-encoded escape sequence when SendBox intercepts a key under active modifiers. */
  onModifierIntercept?: (sequence: string) => void
  /** Invoked after a modified key is intercepted so the host can clear `once` modifiers while keeping `locked`. */
  onConsumeOnceModifiers?: () => void
  /** Optional handler to clear all active modifiers from the inline indicator banner. */
  onClearModifiers?: () => void
  /** Pending macro text insertion (increment `seq` each time to insert & focus). */
  pendingInsert?: { seq: number; text: string } | null
  /** Uploads pasted/dropped/selected images and returns target-node paths to insert at caret. */
  onUploadImages?: (files: readonly File[]) => Promise<readonly string[]>
  /** Invoked when the user attempts to submit while `disabled` is true (e.g. to reveal a silent reconnect pill). */
  onBlockedAttempt?: () => void
}

const DEFAULT_MENTION_DEBOUNCE_MS = 120
const MENTION_RESULT_LIMIT = 15
/** Deduplication window (ms) preventing duplicate dispatch across keydown / beforeinput / change. */
const INTERCEPT_DEDUP_MS = 30

const PURE_MODIFIER_KEYS = new Set([
  'Control',
  'Shift',
  'Alt',
  'Meta',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
])

const KEYDOWN_SPECIAL_MAP: Readonly<Record<string, string>> = {
  Enter: '\r',
  Backspace: '\x7f',
  Delete: '\x1b[3~',
  Tab: '\t',
  Escape: '\x1b',
  ArrowUp: '\x1b[A',
  ArrowDown: '\x1b[B',
  ArrowRight: '\x1b[C',
  ArrowLeft: '\x1b[D',
  Home: '\x1b[H',
  End: '\x1b[F',
  PageUp: '\x1b[5~',
  PageDown: '\x1b[6~',
  Insert: '\x1b[2~',
  F1: '\x1bOP',
  F2: '\x1bOQ',
  F3: '\x1bOR',
  F4: '\x1bOS',
  F5: '\x1b[15~',
  F6: '\x1b[17~',
  F7: '\x1b[18~',
  F8: '\x1b[19~',
  F9: '\x1b[20~',
  F10: '\x1b[21~',
  F11: '\x1b[23~',
  F12: '\x1b[24~',
}

export function SendBox({
  terminalId,
  disabled = false,
  mode = 'mobile',
  getXterm,
  onSendSequence,
  onFocus,
  onClose,
  autoFocus = false,
  className,
  mentionDebounceMs = DEFAULT_MENTION_DEBOUNCE_MS,
  activeModifiers,
  onModifierIntercept,
  onConsumeOnceModifiers,
  onClearModifiers,
  pendingInsert,
  onUploadImages,
  onBlockedAttempt,
}: SendBoxProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()

  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [uploadingImages, setUploadingImages] = useState(false)
  const [pendingMultiLineSubmit, setPendingMultiLineSubmit] = useState<boolean | null>(null)
  const [history, setHistory] = usePersistedState<string[]>('sendbox-history', [], {
    tier: 'local',
    parse: parsePersistedSendBoxHistory,
  })
  const historyIdxRef = useRef<number>(-1)
  const historyDraftRef = useRef<string>('')
  const lastInsertSeqRef = useRef<number>(0)

  const [mention, setMention] = useState<AtMentionContext | null>(null)
  const [mentionItems, setMentionItems] = useState<WorkspaceFileItem[]>([])
  const [mentionLoading, setMentionLoading] = useState(false)
  const [mentionError, setMentionError] = useState(false)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const skipAddMenuCloseFocusRef = useRef(false)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const textRef = useRef<string>(text)
  textRef.current = text
  const composingRef = useRef(false)
  const lastCompositionEndRef = useRef(0)
  const lastInterceptedAtRef = useRef(0)
  const mentionReqSeqRef = useRef(0)

  const hasActiveMods = Boolean(activeModifiers && hasActiveMobileModifier(activeModifiers))
  const isModLocked = Boolean(activeModifiers && hasLockedMobileModifier(activeModifiers))

  const activeModifiersRef = useRef<MobileModifierState | undefined>(activeModifiers)
  activeModifiersRef.current = activeModifiers
  const hasActiveModsRef = useRef(hasActiveMods)
  hasActiveModsRef.current = hasActiveMods
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const onSendSequenceRef = useRef(onSendSequence)
  onSendSequenceRef.current = onSendSequence
  const onModifierInterceptRef = useRef(onModifierIntercept)
  onModifierInterceptRef.current = onModifierIntercept
  const onConsumeOnceModifiersRef = useRef(onConsumeOnceModifiers)
  onConsumeOnceModifiersRef.current = onConsumeOnceModifiers

  const dispatchInterceptedRawKey = useCallback((rawKey: string): void => {
    const mods = activeModifiersRef.current
    if (!mods || !hasActiveMobileModifier(mods)) return
    const encoded = applyMobileModifiersToInput(rawKey, mods)
    lastInterceptedAtRef.current = Date.now()
    if (onModifierInterceptRef.current) {
      onModifierInterceptRef.current(encoded)
    } else {
      onSendSequenceRef.current(encoded)
    }
    onConsumeOnceModifiersRef.current?.()
  }, [])

  const processBeforeInput = useCallback(
    (
      inputType: string | undefined,
      data: string | null | undefined,
      preventDefault: () => void,
    ): void => {
      if (!hasActiveModsRef.current || disabledRef.current) {
        return
      }

      if (Date.now() - lastInterceptedAtRef.current < INTERCEPT_DEDUP_MS) {
        preventDefault()
        return
      }

      if (inputType === 'deleteContentBackward') {
        preventDefault()
        dispatchInterceptedRawKey('\x7f')
        return
      }

      if (inputType === 'insertLineBreak') {
        preventDefault()
        dispatchInterceptedRawKey('\r')
        return
      }

      if (inputType === 'insertText' && typeof data === 'string' && data.length === 1) {
        preventDefault()
        dispatchInterceptedRawKey(data)
      }
    },
    [dispatchInterceptedRawKey],
  )

  // Native `beforeinput` listener ensures reliable mobile browser interception for
  // `insertText`, `deleteContentBackward`, and `insertLineBreak` under active modifiers.
  useEffect(() => {
    const el = textareaRef.current
    if (!el || !hasActiveMods) return

    const handleNativeBeforeInput = (event: Event): void => {
      const inputEvent = event as InputEvent
      processBeforeInput(inputEvent.inputType, inputEvent.data, () => {
        inputEvent.preventDefault()
      })
    }

    el.addEventListener('beforeinput', handleNativeBeforeInput)
    return () => {
      el.removeEventListener('beforeinput', handleNativeBeforeInput)
    }
  }, [hasActiveMods, processBeforeInput])

  // One-shot auto-focus guard so `<Activity mode="hidden" -> "visible">` effect replays
  // never steal focus or re-open the mobile keyboard when switching back to a kept-alive tab.
  const didAutoFocusRef = useRef(false)
  useEffect(() => {
    if (!autoFocus) {
      didAutoFocusRef.current = false
      return
    }
    if (didAutoFocusRef.current) return
    didAutoFocusRef.current = true
    textareaRef.current?.focus()
  }, [autoFocus])

  // Apply pending text insertion from SendBox-targeted macros.
  useEffect(() => {
    if (!pendingInsert || pendingInsert.seq === lastInsertSeqRef.current) return
    lastInsertSeqRef.current = pendingInsert.seq
    const insertion = pendingInsert.text
    if (insertion === '') return
    historyIdxRef.current = -1
    setPendingMultiLineSubmit(null)
    setText((prev) => {
      const el = textareaRef.current
      if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
        const start = el.selectionStart
        const end = el.selectionEnd
        const nextVal = `${prev.slice(0, start)}${insertion}${prev.slice(end)}`
        const nextCursor = start + insertion.length
        setTimeout(() => {
          el.focus()
          try {
            el.setSelectionRange(nextCursor, nextCursor)
          } catch {
            // Ignore selection errors on detached inputs.
          }
        }, 0)
        return nextVal
      }
      setTimeout(() => textareaRef.current?.focus(), 0)
      return prev === '' ? insertion : `${prev}${insertion}`
    })
  }, [pendingInsert])

  // Auto-grow textarea smoothly between 30px (single line) and 120px, matching TERN.
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const rawScrollHeight = el.scrollHeight
    const clamped = clampSendBoxHeight(rawScrollHeight)
    el.style.height = `${clamped}px`
    el.style.overflowY = rawScrollHeight > MAX_SENDBOX_HEIGHT ? 'auto' : 'hidden'
  }, [text])

  // Debounced `@` workspace file completion query.
  const mentionQuery = mention?.query ?? null
  useEffect(() => {
    if (mentionQuery === null || !terminalId) {
      setMentionItems([])
      setMentionLoading(false)
      setMentionError(false)
      return
    }

    const reqId = ++mentionReqSeqRef.current
    setMentionLoading(true)
    setMentionError(false)

    const timer = setTimeout(() => {
      void ctx
        .callAction('list_workspace_files', {
          id: terminalId,
          query: mentionQuery,
          limit: MENTION_RESULT_LIMIT,
        })
        .then((raw) => {
          if (mentionReqSeqRef.current !== reqId) return
          setMentionItems(parseWorkspaceFileList(raw))
          setMentionLoading(false)
          setMentionError(false)
        })
        .catch(() => {
          if (mentionReqSeqRef.current !== reqId) return
          setMentionItems([])
          setMentionLoading(false)
          setMentionError(true)
        })
    }, mentionDebounceMs)

    return () => {
      clearTimeout(timer)
    }
  }, [ctx, terminalId, mentionQuery, mentionDebounceMs])

  const selectMentionItem = useCallback(
    (item: WorkspaceFileItem): void => {
      if (!mention) return
      const { nextValue, nextCursorPos } = applyAtMentionSelection(text, mention, item.path)
      setText(nextValue)
      setMention(null)
      setMentionItems([])
      setMentionError(false)
      const el = textareaRef.current
      if (el) {
        el.focus()
        try {
          el.setSelectionRange(nextCursorPos, nextCursorPos)
        } catch {
          // Ignore selection range errors on detached inputs.
        }
      }
    },
    [mention, text],
  )

  const mentionsOpen = mention !== null && Boolean(terminalId)

  const listNav = useListKeyboardNav({
    count: mentionItems.length,
    initialIndex: 0,
    enabled: mentionsOpen && mentionItems.length > 0,
    onSelect: (index) => {
      const picked = mentionItems[index]
      if (picked) selectMentionItem(picked)
    },
  })

  const executeDispatch = useCallback(
    async (submit: boolean, confirmMultiLine = false): Promise<void> => {
      if (disabled) {
        if (text.length > 0) onBlockedAttempt?.()
        return
      }
      if (sending || text.length === 0) return
      setSending(true)
      try {
        const result = await dispatchSendBoxText({
          term: getXterm?.() ?? null,
          text,
          submit,
          sendSequence: onSendSequence,
          confirmMultiLine,
        })
        if (result.multiLineNoBracketedWarning) {
          setPendingMultiLineSubmit(submit)
          return
        }
        if (result.dispatched) {
          setHistory((prev) => pushSendBoxHistory(prev, text))
          historyIdxRef.current = -1
          historyDraftRef.current = ''
          setText('')
          setMention(null)
          setPendingMultiLineSubmit(null)
          const el = textareaRef.current
          if (el) {
            el.style.height = `${MIN_SENDBOX_HEIGHT}px`
            el.style.overflowY = 'hidden'
          }
        }
      } finally {
        setSending(false)
      }
    },
    [disabled, sending, text, getXterm, onSendSequence, setHistory, onBlockedAttempt],
  )

  const insertUploadedImagePaths = useCallback(
    async (files: readonly File[]): Promise<void> => {
      if (!onUploadImages || disabled || files.length === 0) return
      const el = textareaRef.current
      const start = el?.selectionStart ?? textRef.current.length
      const end = el?.selectionEnd ?? start
      setUploadingImages(true)
      try {
        const paths = await onUploadImages(files)
        const formatted = formatPastedImagePathsForTerminal(paths)
        if (formatted.length === 0) return
        setText((prev) => {
          const safeStart = Math.max(0, Math.min(start, prev.length))
          const safeEnd = Math.max(safeStart, Math.min(end, prev.length))
          const needsLeadingSpace = safeStart > 0 && !/\s/.test(prev.charAt(safeStart - 1))
          const insertion = `${needsLeadingSpace ? ' ' : ''}${formatted}`
          const next = `${prev.slice(0, safeStart)}${insertion}${prev.slice(safeEnd)}`
          const nextCursor = safeStart + insertion.length
          if (el) {
            queueMicrotask(() => {
              if (!el.isConnected) return
              el.focus()
              try {
                el.setSelectionRange(nextCursor, nextCursor)
              } catch {
                // Ignore selection range errors on detached inputs.
              }
            })
          }
          return next
        })
        setPendingMultiLineSubmit(null)
      } finally {
        setUploadingImages(false)
      }
    },
    [disabled, onUploadImages],
  )

  const handlePaste = useCallback(
    (e: ReactClipboardEvent<HTMLTextAreaElement>): void => {
      if (!onUploadImages || disabled) return
      const images = extractPastedImagesFromClipboardData(e.clipboardData)
      if (images.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      void insertUploadedImagePaths(images)
    },
    [disabled, insertUploadedImagePaths, onUploadImages],
  )

  const handleCardDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>): void => {
      if (!onUploadImages || disabled) return
      if (!dataTransferHasImageDrag(e.dataTransfer)) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'copy'
    },
    [disabled, onUploadImages],
  )

  const handleCardDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>): void => {
      if (!onUploadImages || disabled) return
      const images = extractDroppedImageFiles(e.dataTransfer)
      if (images.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      void insertUploadedImagePaths(images)
    },
    [disabled, insertUploadedImagePaths, onUploadImages],
  )

  const handleFileInputChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>): void => {
      const files = e.target.files ? Array.from(e.target.files) : []
      e.target.value = ''
      if (files.length === 0) return
      void insertUploadedImagePaths(files)
    },
    [insertUploadedImagePaths],
  )

  const handleTriggerAtMention = useCallback((): void => {
    if (disabled || !terminalId) return
    const el = textareaRef.current
    const current = textRef.current
    const start = el?.selectionStart ?? current.length
    const end = el?.selectionEnd ?? start
    const safeStart = Math.max(0, Math.min(start, current.length))
    const safeEnd = Math.max(safeStart, Math.min(end, current.length))
    const needsLeadingSpace = safeStart > 0 && !/\s/.test(current.charAt(safeStart - 1))
    const insertion = needsLeadingSpace ? ' @' : '@'
    const nextValue = `${current.slice(0, safeStart)}${insertion}${current.slice(safeEnd)}`
    const nextCursor = safeStart + insertion.length
    historyIdxRef.current = -1
    setText(nextValue)
    setPendingMultiLineSubmit(null)
    setMention(extractAtMentionContext(nextValue, nextCursor))
    if (el) {
      queueMicrotask(() => {
        if (!el.isConnected) return
        el.focus()
        try {
          el.setSelectionRange(nextCursor, nextCursor)
        } catch {
          // Ignore selection errors on detached inputs.
        }
      })
    }
  }, [disabled, terminalId])

  const handleBeforeInput = (e: FormEvent<HTMLTextAreaElement>): void => {
    const nativeEvent = e.nativeEvent as InputEvent
    processBeforeInput(nativeEvent.inputType, nativeEvent.data, () => {
      e.preventDefault()
    })
  }

  const handleChange = (e: ChangeEvent<HTMLTextAreaElement>): void => {
    const nextValue = e.target.value

    const restoreDraftValue = (): void => {
      const prevLen = text.length
      const nextLen = nextValue.length
      const cursorPos = e.target.selectionStart
      e.target.value = text
      if (cursorPos !== null) {
        const restored =
          nextLen === prevLen + 1
            ? Math.max(0, cursorPos - 1)
            : nextLen === prevLen - 1
              ? Math.min(prevLen, cursorPos + 1)
              : Math.min(prevLen, cursorPos)
        try {
          e.target.setSelectionRange(restored, restored)
        } catch {
          // Ignore selection restoration errors on unfocused inputs.
        }
      }
    }

    if (Date.now() - lastInterceptedAtRef.current < INTERCEPT_DEDUP_MS) {
      if (extractSendBoxModifiedInput(text, nextValue) !== null) {
        restoreDraftValue()
        composingRef.current = false
        return
      }
    }

    if (hasActiveMods && !disabled) {
      const diff = extractSendBoxModifiedInput(text, nextValue)
      if (diff !== null) {
        const isAsciiOrControl = /^[\x20-\x7e]$/.test(diff) || diff === '\r' || diff === '\x7f'
        if (!composingRef.current || isAsciiOrControl) {
          restoreDraftValue()
          composingRef.current = false
          dispatchInterceptedRawKey(diff)
          return
        }
      }
    }

    historyIdxRef.current = -1
    setText(nextValue)
    setPendingMultiLineSubmit(null)
    const cursor = e.target.selectionStart ?? nextValue.length
    setMention(extractAtMentionContext(nextValue, cursor))
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (hasActiveMods && !disabled) {
      if (PURE_MODIFIER_KEYS.has(e.key)) {
        return
      }

      const mappedSpecial = KEYDOWN_SPECIAL_MAP[e.key]
      if (mappedSpecial !== undefined) {
        e.preventDefault()
        dispatchInterceptedRawKey(mappedSpecial)
        return
      }

      if (!e.nativeEvent?.isComposing && e.keyCode !== 229 && e.key.length === 1) {
        e.preventDefault()
        dispatchInterceptedRawKey(e.key)
        return
      }
    }

    const recentlyComposed = Date.now() - lastCompositionEndRef.current < 50
    const isComposing =
      Boolean(e.nativeEvent?.isComposing) ||
      composingRef.current ||
      recentlyComposed ||
      e.keyCode === 229

    if (isComposing) return

    if (mentionsOpen) {
      if (e.key === 'Escape') {
        e.preventDefault()
        setMention(null)
        return
      }
      if (mentionItems.length > 0) {
        if (e.key === 'Tab') {
          e.preventDefault()
          const targetIdx = listNav.activeIndex >= 0 ? listNav.activeIndex : 0
          const picked = mentionItems[targetIdx]
          if (picked) selectMentionItem(picked)
          return
        }
        if (
          e.key === 'ArrowDown' ||
          e.key === 'ArrowUp' ||
          e.key === 'Home' ||
          e.key === 'End' ||
          e.key === 'Enter'
        ) {
          listNav.onKeyDown(e)
          return
        }
      }
    }

    if (e.key === 'Escape' && onClose) {
      e.preventDefault()
      onClose()
      return
    }

    // Recall previously sent SendBox entries with ArrowUp / ArrowDown when caret is at line boundary.
    if (
      (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      history.length > 0
    ) {
      const el = textareaRef.current
      const start = el?.selectionStart ?? 0
      const end = el?.selectionEnd ?? 0
      if (start === end) {
        const onFirstLine = !text.slice(0, start).includes('\n')
        const onLastLine = !text.slice(end).includes('\n')
        if (e.key === 'ArrowUp' && (text === '' || onFirstLine || historyIdxRef.current >= 0)) {
          const nextIdx =
            historyIdxRef.current === -1 ? history.length - 1 : Math.max(0, historyIdxRef.current - 1)
          if (historyIdxRef.current === -1) {
            historyDraftRef.current = text
          }
          if (nextIdx !== historyIdxRef.current) {
            e.preventDefault()
            historyIdxRef.current = nextIdx
            const recalled = history[nextIdx] ?? ''
            setText(recalled)
            setPendingMultiLineSubmit(null)
            setMention(null)
            return
          }
        } else if (e.key === 'ArrowDown' && historyIdxRef.current >= 0 && onLastLine) {
          e.preventDefault()
          if (historyIdxRef.current >= history.length - 1) {
            historyIdxRef.current = -1
            setText(historyDraftRef.current)
          } else {
            const nextIdx = historyIdxRef.current + 1
            historyIdxRef.current = nextIdx
            setText(history[nextIdx] ?? '')
          }
          setPendingMultiLineSubmit(null)
          setMention(null)
          return
        }
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void executeDispatch(true)
    }
  }

  const hasContent = text.length > 0
  const dispatchDisabled = disabled || sending || !hasContent

  return (
    <div
      className={`term-sendbox-root term-sendbox-root--${mode}${className ? ` ${className}` : ''}`}
      data-testid="terminal-sendbox"
      data-mode={mode}
    >
      <div className="term-sendbox-inner">
        {mentionsOpen && mention ? (
          <Popover open onOpenChange={(next) => {
            if (!next) setMention(null)
          }}>
            {/* Virtual anchor = the SendBox card: keeps the legacy `bottom: calc(100% + 6px); left: 0`
                placement above the card without adding a DOM wrapper or touching the xterm layout. */}
            <PopoverAnchor virtualRef={cardRef} />
            <PopoverPortal>
              <PopoverContent
                side="top"
                align="start"
                sideOffset={6}
                collisionPadding={8}
                className="term-sendbox-mentions"
                aria-label={t(TERMINAL_INPUT_COPY.mentionsHeader)}
                data-testid="terminal-sendbox-mentions"
                // The textarea must keep focus: caret, IME and list navigation all stay in the draft.
                onOpenAutoFocus={(e) => e.preventDefault()}
                onCloseAutoFocus={(e) => e.preventDefault()}
                // Escape stays owned by the textarea handler so only the mention layer closes
                // (a second Escape closes the SendBox itself).
                onEscapeKeyDown={(e) => e.preventDefault()}
                onInteractOutside={(e) => {
                  const inputEl = textareaRef.current
                  if (inputEl && e.target instanceof Node && inputEl.contains(e.target)) {
                    e.preventDefault()
                  }
                }}
              >
                <PopoverHeader
                  title={t(TERMINAL_INPUT_COPY.mentionsHeader)}
                  subtitle={mention.query ? `@${mention.query}` : '@'}
                  divider
                />
                {mentionLoading ? (
                  <LoadingState className="term-sendbox-mentions-status" label={t(TERMINAL_INPUT_COPY.mentionsLoading)} />
                ) : mentionError ? (
                  <div className="term-sendbox-mentions-status" role="alert">
                    <Callout tone="err">{t(TERMINAL_INPUT_COPY.mentionsUnavailable)}</Callout>
                  </div>
                ) : mentionItems.length === 0 ? (
                  <EmptyState compact className="term-sendbox-mentions-status" title={t(TERMINAL_INPUT_COPY.mentionsEmpty)} />
                ) : (
                  <div
                    className="term-sendbox-mentions-list"
                    role="listbox"
                    aria-label={t(TERMINAL_INPUT_COPY.mentionsHeader)}
                  >
                    {mentionItems.map((item, idx) => (
                      <PopoverItem
                        key={item.path}
                        ref={listNav.getItemRef(idx)}
                        role="option"
                        aria-selected={listNav.activeIndex === idx}
                        active={listNav.activeIndex === idx}
                        icon={item.icon || 'file'}
                        meta={item.dir !== '' ? item.dir : undefined}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => selectMentionItem(item)}
                      >
                        <span className="mono">{item.path}</span>
                      </PopoverItem>
                    ))}
                  </div>
                )}
              </PopoverContent>
            </PopoverPortal>
          </Popover>
        ) : null}

        {pendingMultiLineSubmit !== null ? (
          <Callout tone="warn">
            <div className="term-sendbox-warn-row">
              <span>{t(TERMINAL_INPUT_COPY.sendBoxMultiLineWarn)}</span>
              <div className="term-sendbox-warn-actions">
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setPendingMultiLineSubmit(null)}
                >
                  {t(TERMINAL_INPUT_COPY.cancel)}
                </Button>
                <Button
                  variant="primary"
                  size="xs"
                  onClick={() => void executeDispatch(pendingMultiLineSubmit, true)}
                >
                  {t(TERMINAL_INPUT_COPY.sendBoxSendAnyway)}
                </Button>
              </div>
            </div>
          </Callout>
        ) : null}

        <div
          ref={cardRef}
          className={`term-sendbox-card${hasActiveMods ? ' term-sendbox-card--mod-active' : ''}`}
          onDragOver={handleCardDragOver}
          onDrop={handleCardDrop}
        >
          {hasActiveMods && activeModifiers ? (
            <div
              className="term-sendbox-modifier-banner"
              data-testid="terminal-sendbox-modifier-banner"
            >
              <div className="term-sendbox-modifier-banner-text">
                <span>{t(TERMINAL_INPUT_COPY.sendBoxModifierDirect)}</span>
                <span className="mono term-sendbox-modifier-badge">
                  {formatActiveModifiersLabel(activeModifiers)}
                </span>
                <span className="term-sendbox-modifier-hint">
                  {isModLocked
                    ? t(TERMINAL_INPUT_COPY.sendBoxModifierLockedHint)
                    : t(TERMINAL_INPUT_COPY.sendBoxModifierOnceHint)}
                </span>
              </div>
              {onClearModifiers ? (
                <Button
                  variant="inline"
                  size="xs"
                  onPointerDown={(e) => e.preventDefault()}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={onClearModifiers}
                >
                  {t(TERMINAL_INPUT_COPY.cancel)}
                </Button>
              ) : null}
            </div>
          ) : null}

          <div className="term-sendbox-row">
            {onUploadImages ? (
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                multiple
                className="term-sendbox-file-input"
                tabIndex={-1}
                aria-hidden="true"
                data-testid="terminal-sendbox-image-input"
                onChange={handleFileInputChange}
              />
            ) : null}

            {onUploadImages && terminalId ? (
              <DropdownMenu
                onOpenChange={(open) => {
                  if (open) skipAddMenuCloseFocusRef.current = false
                }}
              >
                <DropdownMenuTrigger asChild>
                  <IconButton
                    variant="ghost"
                    size="sm"
                    icon={uploadingImages ? 'loader' : 'plus'}
                    label={t(TERMINAL_INPUT_COPY.sendBoxAddMenu)}
                    disabled={disabled || uploadingImages}
                    className="term-sendbox-attach-btn"
                    data-testid="terminal-sendbox-add-menu"
                    onMouseDown={(e) => e.preventDefault()}
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  portalled
                  align="start"
                  side="top"
                  sideOffset={6}
                  className="term-sendbox-add-popover"
                  onCloseAutoFocus={(e) => {
                    if (skipAddMenuCloseFocusRef.current) {
                      skipAddMenuCloseFocusRef.current = false
                      e.preventDefault()
                      return
                    }
                    if (!textareaRef.current || disabled) return
                    e.preventDefault()
                    textareaRef.current.focus()
                  }}
                >
                  <DropdownMenuItem
                    icon="at-sign"
                    data-testid="terminal-sendbox-mention-trigger"
                    onSelect={handleTriggerAtMention}
                  >
                    {t(TERMINAL_INPUT_COPY.sendBoxMentionFile)}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    icon="paperclip"
                    data-testid="terminal-sendbox-attach-image"
                    onSelect={() => {
                      skipAddMenuCloseFocusRef.current = true
                      fileInputRef.current?.click()
                    }}
                  >
                    {t(TERMINAL_INPUT_COPY.sendBoxAttachImage)}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : onUploadImages ? (
              <IconButton
                variant="ghost"
                size="sm"
                icon={uploadingImages ? 'loader' : 'paperclip'}
                label={t(TERMINAL_INPUT_COPY.sendBoxAttachImage)}
                disabled={disabled || uploadingImages}
                className="term-sendbox-attach-btn"
                data-testid="terminal-sendbox-attach-image"
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => fileInputRef.current?.click()}
              />
            ) : terminalId ? (
              <IconButton
                variant="ghost"
                size="sm"
                icon="at-sign"
                label={t(TERMINAL_INPUT_COPY.sendBoxMentionFile)}
                disabled={disabled}
                className="term-sendbox-attach-btn"
                data-testid="terminal-sendbox-mention-trigger"
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleTriggerAtMention}
              />
            ) : null}

            <textarea
              ref={textareaRef}
              rows={1}
              value={text}
              disabled={disabled && hasActiveMods}
              onChange={handleChange}
              onKeyDown={handleKeyDown}
              onBeforeInput={handleBeforeInput}
              onPaste={handlePaste}
              onFocus={onFocus}
              onCompositionStart={() => {
                composingRef.current = true
              }}
              onCompositionEnd={() => {
                composingRef.current = false
                lastCompositionEndRef.current = Date.now()
              }}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="send"
              aria-label={t(TERMINAL_INPUT_COPY.sendBoxTitle)}
              placeholder={
                disabled && hasActiveMods
                  ? t(TERMINAL_INPUT_COPY.sendBoxPlaceholderDisabled)
                  : t(TERMINAL_INPUT_COPY.sendBoxPlaceholder)
              }
              className="term-sendbox-textarea"
              data-testid="terminal-sendbox-input"
            />

            <DropdownMenu>
              <div
                className="term-sendbox-split-send"
                data-disabled={dispatchDisabled ? '' : undefined}
                data-testid="terminal-sendbox-split-send"
              >
                <button
                  type="button"
                  className="term-sendbox-split-main"
                  disabled={dispatchDisabled}
                  aria-label={t(TERMINAL_INPUT_COPY.sendBoxSend)}
                  title={`${t(TERMINAL_INPUT_COPY.sendBoxSend)} (Enter)`}
                  data-testid="terminal-sendbox-send"
                  onPointerDown={(e) => e.preventDefault()}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void executeDispatch(true)}
                >
                  <HelmxIcon
                    name={sending ? 'loader' : 'arrow-up'}
                    size={14}
                    className={sending ? 'term-shortcut-running-spin' : undefined}
                  />
                </button>
                <div className="term-sendbox-split-divider" />
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="term-sendbox-split-trigger"
                    disabled={dispatchDisabled}
                    aria-label={t(TERMINAL_INPUT_COPY.sendBoxSendOptions)}
                    title={t(TERMINAL_INPUT_COPY.sendBoxSendOptions)}
                    data-testid="terminal-sendbox-send-menu"
                    onMouseDown={(e) => e.preventDefault()}
                  >
                    <HelmxIcon name="chevron-down" size={12} />
                  </button>
                </DropdownMenuTrigger>
              </div>
              <DropdownMenuContent
                portalled
                align="end"
                side="top"
                sideOffset={6}
                className="term-sendbox-split-menu"
                data-testid="terminal-sendbox-send-dropdown"
                onCloseAutoFocus={(e) => {
                  if (!textareaRef.current || disabled) return
                  e.preventDefault()
                  textareaRef.current.focus()
                }}
              >
                <DropdownMenuItem
                  icon="arrow-up"
                  description={t(TERMINAL_INPUT_COPY.sendBoxSendDesc)}
                  shortcut={
                    <Kbd size="sm" desktopOnly>
                      Enter
                    </Kbd>
                  }
                  data-testid="terminal-sendbox-menu-send"
                  onSelect={() => void executeDispatch(true)}
                >
                  {t(TERMINAL_INPUT_COPY.sendBoxSend)}
                </DropdownMenuItem>
                <DropdownMenuItem
                  icon="corner-down-right"
                  description={t(TERMINAL_INPUT_COPY.sendBoxInsertDesc)}
                  data-testid="terminal-sendbox-menu-insert"
                  onSelect={() => void executeDispatch(false)}
                >
                  {t(TERMINAL_INPUT_COPY.sendBoxInsert)}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </div>
    </div>
  )
}
