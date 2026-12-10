/**
 * Quiet Surface Composer-grade Quick Input `SendBox` with `@` Workspace File Completion,
 * `/` Shortcut Macro Completion, active 3-modifier (`Ctrl`/`Alt`/`Shift`) `beforeinput`
 * passthrough, bracketed-paste warning, ArrowUp/Down history recall, and arbitrary attachment upload.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Badge,
  Button,
  Callout,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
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
  SplitButton,
  useListKeyboardNav,
  usePersistedState,
} from '@helmx/ui'
import {
  TemplateSlotComposer,
  createTemplateSession,
  parsePromptTemplate,
  renderTemplateText,
  updateTemplateSessionValue,
  usePluginContext,
  usePluginTranslator,
  type TemplateSessionState,
  type TemplateSlotComposerHandle,
} from '@helmx/plugin-client'
import {
  dataTransferHasFileDrag,
  extractDroppedFiles,
  extractPastedFilesFromClipboardData,
  formatAttachedPathsForTerminal,
} from './clipboard-links.ts'
import {
  MAX_SENDBOX_HEIGHT,
  MIN_SENDBOX_HEIGHT,
  TERMINAL_INPUT_COPY,
  TERMINAL_TEMPLATE_SLOT_FORMATS,
  applyAtMentionSelection,
  applyMobileModifiersToInput,
  clampSendBoxHeight,
  createKeybindingRunner,
  dispatchSendBoxText,
  extractAtMentionContext,
  extractKeybindingSendBoxText,
  extractSendBoxModifiedInput,
  extractSlashShortcutContext,
  filterSlashKeybindings,
  formatActiveModifiersLabel,
  hasActiveMobileModifier,
  hasLockedMobileModifier,
  parsePersistedSendBoxDraft,
  parsePersistedSendBoxHistory,
  parseWorkspaceFileList,
  pushSendBoxHistory,
  resolveShortcutIcon,
  resolveTerminalProcessContext,
  selectSendBoxSnippetKeybindings,
  type AtMentionContext,
  type KeybindingRunner,
  type MobileModifierState,
  type TerminalKeybinding,
  type TerminalPreferencesDoc,
  type WorkspaceFileItem,
  type XtermSendBoxTarget,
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

const DEFAULT_MENTION_DEBOUNCE_MS = 120
const MENTION_RESULT_LIMIT = 15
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

function focusAndSetCaret(el: HTMLTextAreaElement, pos: number): void {
  el.focus()
  try {
    el.setSelectionRange(pos, pos)
  } catch {
    /* ignore detached input selection errors */
  }
}

function spliceWithLeadingSpace(
  prev: string,
  start: number,
  end: number,
  chunk: string,
): { next: string; cursor: number } {
  const safeStart = Math.max(0, Math.min(start, prev.length))
  const safeEnd = Math.max(safeStart, Math.min(end, prev.length))
  const needsSpace = safeStart > 0 && !/\s/.test(prev.charAt(safeStart - 1))
  const insertion = `${needsSpace ? ' ' : ''}${chunk}`
  return {
    next: `${prev.slice(0, safeStart)}${insertion}${prev.slice(safeEnd)}`,
    cursor: safeStart + insertion.length,
  }
}

interface SendBoxCompletionPopoverProps {
  anchorRef: RefObject<HTMLDivElement | null>
  inputRef: RefObject<HTMLTextAreaElement | null>
  ariaLabel: string
  testId: string
  className: string
  onClose: () => void
  children: ReactNode
}

function SendBoxCompletionPopover({
  anchorRef,
  inputRef,
  ariaLabel,
  testId,
  className,
  onClose,
  children,
}: SendBoxCompletionPopoverProps): ReactNode {
  return (
    <Popover open onOpenChange={(next) => !next && onClose()}>
      <PopoverAnchor virtualRef={anchorRef} />
      <PopoverPortal>
        <PopoverContent
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className={className}
          aria-label={ariaLabel}
          data-testid={testId}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => e.preventDefault()}
          onInteractOutside={(e) => {
            const inputEl = inputRef.current
            if (inputEl && e.target instanceof Node && inputEl.contains(e.target)) {
              e.preventDefault()
            }
          }}
        >
          {children}
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}

export function SendBox({
  terminalId,
  nodeId,
  activePresetId,
  activeProcess,
  foregroundCommand,
  processOverride = null,
  preferencesOverride,
  disabled = false,
  mode = 'mobile',
  getXterm,
  onSendSequence,
  onRunKeybinding,
  onOpenShortcutsManager,
  onSaveDraftAsMacro,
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
  onConsumePendingInsert,
  onUploadAttachments,
  onBlockedAttempt,
}: SendBoxProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const prefs = useTerminalPreferences(preferencesOverride)

  const draftScopeKey = terminalId ? `term:${terminalId}` : undefined
  const [text, setPersistedText, clearPersistedText] = usePersistedState<string>(
    'sendbox-draft',
    '',
    {
      tier: 'local',
      scopeKey: draftScopeKey,
      parse: parsePersistedSendBoxDraft,
      debounceMs: 150,
    },
  )
  const setText = useCallback(
    (next: string | ((prev: string) => string)): void => {
      if (typeof next === 'function') {
        setPersistedText(next)
        return
      }
      if (next === '') {
        clearPersistedText()
        return
      }
      setPersistedText(next)
    },
    [setPersistedText, clearPersistedText],
  )
  const [sending, setSending] = useState(false)
  const [uploadingCount, setUploadingCount] = useState(0)
  const uploadingAttachments = uploadingCount > 0
  const [pendingMultiLineSubmit, setPendingMultiLineSubmit] = useState<boolean | null>(null)
  const [history, setHistory] = usePersistedState<string[]>('sendbox-history', [], {
    tier: 'local',
    parse: parsePersistedSendBoxHistory,
  })
  const historyIdxRef = useRef(-1)
  const historyDraftRef = useRef('')
  const lastInsertSeqRef = useRef(0)

  const [mention, setMention] = useState<AtMentionContext | null>(null)
  const [mentionItems, setMentionItems] = useState<WorkspaceFileItem[]>([])
  const [mentionLoading, setMentionLoading] = useState(false)
  const [mentionError, setMentionError] = useState(false)
  const [dismissedSlashText, setDismissedSlashText] = useState<string | null>(null)
  const [slashActiveIndex, setSlashActiveIndex] = useState(0)
  const [templateSession, setTemplateSession] = useState<TemplateSessionState | null>(null)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const templateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const addMenuOpenRef = useRef(false)
  const skipAddMenuCloseFocusRef = useRef(false)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const textRef = useRef(text)
  textRef.current = text
  const activeTemplateParsed = useMemo(
    () => (templateSession !== null ? parsePromptTemplate(templateSession.template) : null),
    [templateSession],
  )
  const templateSessionRef = useRef(templateSession)
  templateSessionRef.current = templateSession
  const activeTemplateParsedRef = useRef(activeTemplateParsed)
  activeTemplateParsedRef.current = activeTemplateParsed
  const composingRef = useRef(false)
  const lastCompositionEndRef = useRef(0)
  const lastInterceptedAtRef = useRef(0)
  const mentionReqSeqRef = useRef(0)

  const hasActiveMods = Boolean(activeModifiers && hasActiveMobileModifier(activeModifiers))
  const isModLocked = Boolean(activeModifiers && hasLockedMobileModifier(activeModifiers))

  const activeModifiersRef = useRef(activeModifiers)
  activeModifiersRef.current = activeModifiers
  const hasActiveModsRef = useRef(hasActiveMods)
  hasActiveModsRef.current = hasActiveMods
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const onSendSequenceRef = useRef(onSendSequence)
  onSendSequenceRef.current = onSendSequence
  const onRunKeybindingRef = useRef(onRunKeybinding)
  onRunKeybindingRef.current = onRunKeybinding
  const fallbackRunnerRef = useRef<KeybindingRunner | null>(null)
  useEffect(() => () => fallbackRunnerRef.current?.cancel(), [])
  useEffect(() => {
    if (disabled) fallbackRunnerRef.current?.cancel()
  }, [disabled])
  const onModifierInterceptRef = useRef(onModifierIntercept)
  onModifierInterceptRef.current = onModifierIntercept
  const onConsumeOnceModifiersRef = useRef(onConsumeOnceModifiers)
  onConsumeOnceModifiersRef.current = onConsumeOnceModifiers
  const onConsumePendingInsertRef = useRef(onConsumePendingInsert)
  onConsumePendingInsertRef.current = onConsumePendingInsert

  const prevTerminalIdRef = useRef(terminalId)
  useEffect(() => {
    if (prevTerminalIdRef.current === terminalId) return
    prevTerminalIdRef.current = terminalId
    historyIdxRef.current = -1
    historyDraftRef.current = ''
    setMention(null)
    setMentionItems([])
    setMentionError(false)
    setDismissedSlashText(null)
    setSlashActiveIndex(0)
    setPendingMultiLineSubmit(null)
    setTemplateSession(null)
  }, [terminalId])

  const dispatchInterceptedRawKey = useCallback((rawKey: string): void => {
    const mods = activeModifiersRef.current
    if (!mods || !hasActiveMobileModifier(mods)) return
    const encoded = applyMobileModifiersToInput(rawKey, mods)
    lastInterceptedAtRef.current = Date.now()
    if (onModifierInterceptRef.current) onModifierInterceptRef.current(encoded)
    else onSendSequenceRef.current(encoded)
    onConsumeOnceModifiersRef.current?.()
  }, [])

  const processBeforeInput = useCallback(
    (inputType: string | undefined, data: string | null | undefined, preventDefault: () => void): void => {
      if (!hasActiveModsRef.current || disabledRef.current) return
      if (Date.now() - lastInterceptedAtRef.current < INTERCEPT_DEDUP_MS) {
        preventDefault()
        return
      }
      if (inputType === 'deleteContentBackward') {
        preventDefault()
        dispatchInterceptedRawKey('\x7f')
      } else if (inputType === 'insertLineBreak') {
        preventDefault()
        dispatchInterceptedRawKey('\r')
      } else if (inputType === 'insertText' && typeof data === 'string' && data.length === 1) {
        preventDefault()
        dispatchInterceptedRawKey(data)
      }
    },
    [dispatchInterceptedRawKey],
  )

  useEffect(() => {
    const el = textareaRef.current
    if (!el || !hasActiveMods) return
    const handleNativeBeforeInput = (event: Event): void => {
      const inputEvent = event as InputEvent
      processBeforeInput(inputEvent.inputType, inputEvent.data, () => inputEvent.preventDefault())
    }
    el.addEventListener('beforeinput', handleNativeBeforeInput)
    return () => el.removeEventListener('beforeinput', handleNativeBeforeInput)
  }, [hasActiveMods, processBeforeInput])

  const didAutoFocusRef = useRef(false)
  useEffect(() => {
    if (!autoFocus) {
      didAutoFocusRef.current = false
      return
    }
    if (didAutoFocusRef.current) return
    didAutoFocusRef.current = true
    const el = textareaRef.current
    if (el) focusAndSetCaret(el, textRef.current.length)
  }, [autoFocus])

  const applySendBoxSnippetText = useCallback(
    (snippetText: string): boolean => {
      historyIdxRef.current = -1
      historyDraftRef.current = ''
      setPendingMultiLineSubmit(null)
      setMention(null)
      setMentionItems([])
      setMentionError(false)
      const created = createTemplateSession(snippetText)
      if (created !== null) {
        setTemplateSession(created.session)
        setDismissedSlashText(null)
        setText('')
        return true
      }
      setTemplateSession(null)
      setDismissedSlashText(extractSlashShortcutContext(snippetText) !== null ? snippetText : null)
      setText(snippetText)
      setTimeout(() => {
        if (textareaRef.current?.isConnected) focusAndSetCaret(textareaRef.current, snippetText.length)
      }, 0)
      return false
    },
    [setText],
  )

  const renderActiveTemplateSnapshot = useCallback((): string => {
    const sess = templateSessionRef.current
    const parsed = activeTemplateParsedRef.current
    if (sess !== null && parsed !== null) {
      return renderTemplateText(parsed, sess.values)
    }
    return textRef.current
  }, [])

  const handleTemplateSlotChange = useCallback((name: string, value: string): void => {
    setPendingMultiLineSubmit(null)
    setTemplateSession((prev) => (prev === null ? null : updateTemplateSessionValue(prev, name, value).session))
  }, [])

  const handleTemplateEditAsText = useCallback((): void => {
    const expanded = renderActiveTemplateSnapshot()
    setTemplateSession(null)
    setPendingMultiLineSubmit(null)
    setDismissedSlashText(extractSlashShortcutContext(expanded) !== null ? expanded : null)
    setText(expanded)
    setTimeout(() => {
      if (textareaRef.current?.isConnected) focusAndSetCaret(textareaRef.current, expanded.length)
    }, 0)
  }, [renderActiveTemplateSnapshot, setText])

  const handleTemplateClear = useCallback((): void => {
    setTemplateSession(null)
    setPendingMultiLineSubmit(null)
    setDismissedSlashText(null)
    setText('')
    setTimeout(() => {
      if (textareaRef.current?.isConnected) focusAndSetCaret(textareaRef.current, 0)
    }, 0)
  }, [setText])

  useEffect(() => {
    if (!pendingInsert || pendingInsert.seq === lastInsertSeqRef.current) return
    lastInsertSeqRef.current = pendingInsert.seq
    const insertion = pendingInsert.text
    onConsumePendingInsertRef.current?.(pendingInsert.seq)
    if (insertion === '') return
    if (templateSessionRef.current === null && textRef.current === '' && createTemplateSession(insertion) !== null) {
      applySendBoxSnippetText(insertion)
      return
    }
    const baseText =
      templateSessionRef.current !== null ? renderActiveTemplateSnapshot() : null
    if (baseText !== null) {
      setTemplateSession(null)
    }
    historyIdxRef.current = -1
    setDismissedSlashText(null)
    setPendingMultiLineSubmit(null)
    setText((prev) => {
      const source = baseText ?? prev
      const el = baseText === null ? textareaRef.current : null
      if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
        const start = el.selectionStart
        const nextCursor = start + insertion.length
        setTimeout(() => focusAndSetCaret(el, nextCursor), 0)
        return `${source.slice(0, start)}${insertion}${source.slice(el.selectionEnd)}`
      }
      const next = source === '' ? insertion : `${source}${insertion}`
      setTimeout(() => {
        if (textareaRef.current?.isConnected) focusAndSetCaret(textareaRef.current, next.length)
      }, 0)
      return next
    })
  }, [pendingInsert, setText, applySendBoxSnippetText, renderActiveTemplateSnapshot])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const rawScrollHeight = el.scrollHeight
    el.style.height = `${clampSendBoxHeight(rawScrollHeight)}px`
    el.style.overflowY = rawScrollHeight > MAX_SENDBOX_HEIGHT ? 'auto' : 'hidden'
  }, [text])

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
    return () => clearTimeout(timer)
  }, [ctx, terminalId, mentionQuery, mentionDebounceMs])

  const selectMentionItem = useCallback(
    (item: WorkspaceFileItem): void => {
      if (!mention) return
      const { nextValue, nextCursorPos } = applyAtMentionSelection(text, mention, item.path)
      setText(nextValue)
      setMention(null)
      setMentionItems([])
      setMentionError(false)
      if (textareaRef.current) focusAndSetCaret(textareaRef.current, nextCursorPos)
    },
    [mention, text, setText],
  )

  const slashContext =
    !disabled && !hasActiveMods && templateSession === null && dismissedSlashText !== text
      ? extractSlashShortcutContext(text)
      : null
  const processContext = useMemo(
    () =>
      resolveTerminalProcessContext({
        activePresetId,
        activeProcess,
        foregroundCommand,
        processOverride,
      }),
    [activePresetId, activeProcess, foregroundCommand, processOverride],
  )
  const slashPartitioned = useMemo(
    () =>
      slashContext !== null
        ? filterSlashKeybindings(prefs.keybindings, slashContext.query, {
            mode,
            activePresetId,
            activeProcess,
            foregroundCommand,
            processOverride,
          })
        : null,
    [slashContext, prefs.keybindings, mode, activePresetId, activeProcess, foregroundCommand, processOverride],
  )
  const slashItems = slashPartitioned?.flat ?? []
  const slashOpen = slashContext !== null && slashItems.length > 0
  const slashItemKeys = slashItems.map((kb) => kb.id).join('|')

  useEffect(() => {
    setSlashActiveIndex(0)
  }, [slashOpen, slashItemKeys])

  const selectSlashBinding = useCallback(
    (binding: TerminalKeybinding): void => {
      if (disabled) return
      historyIdxRef.current = -1
      historyDraftRef.current = ''
      setPendingMultiLineSubmit(null)
      setMention(null)
      setMentionItems([])
      setMentionError(false)

      if (binding.target === 'sendbox') {
        applySendBoxSnippetText(extractKeybindingSendBoxText(binding))
        return
      }

      setDismissedSlashText(null)
      setText('')
      const el = textareaRef.current
      if (el) {
        el.style.height = `${MIN_SENDBOX_HEIGHT}px`
        el.style.overflowY = 'hidden'
      }
      if (onRunKeybindingRef.current) {
        onRunKeybindingRef.current(binding)
      } else {
        if (fallbackRunnerRef.current === null) {
          fallbackRunnerRef.current = createKeybindingRunner((seq) => onSendSequenceRef.current(seq))
        }
        void fallbackRunnerRef.current.run(binding)
      }
      if (el) focusAndSetCaret(el, 0)
    },
    [disabled, setText, applySendBoxSnippetText],
  )

  const slashListNav = useListKeyboardNav({
    count: slashItems.length,
    initialIndex: 0,
    activeIndex: slashActiveIndex,
    onActiveIndexChange: setSlashActiveIndex,
    enabled: slashOpen,
    onSelect: (index) => {
      const picked = slashItems[index]
      if (picked) selectSlashBinding(picked)
    },
  })

  const mentionsOpen = !slashOpen && templateSession === null && mention !== null && Boolean(terminalId)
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
      const activeSess = templateSessionRef.current
      const payloadText = activeSess !== null ? renderActiveTemplateSnapshot() : text
      if (disabled) {
        if (activeSess !== null || payloadText.length > 0) onBlockedAttempt?.()
        return
      }
      if (sending || uploadingAttachments) return
      if (activeSess !== null) {
        if (templateHandleRef.current && !templateHandleRef.current.validateAndFocusMissing()) {
          return
        }
      }
      if (payloadText.length === 0) return
      setSending(true)
      try {
        const result = await dispatchSendBoxText({
          term: getXterm?.() ?? null,
          text: payloadText,
          submit,
          sendSequence: onSendSequence,
          confirmMultiLine,
        })
        if (result.multiLineNoBracketedWarning) {
          setPendingMultiLineSubmit(submit)
          return
        }
        if (result.dispatched) {
          setHistory((prev) => pushSendBoxHistory(prev, payloadText))
          historyIdxRef.current = -1
          historyDraftRef.current = ''
          setTemplateSession(null)
          setText('')
          setMention(null)
          setDismissedSlashText(null)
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
    [
      disabled,
      sending,
      uploadingAttachments,
      text,
      getXterm,
      onSendSequence,
      setHistory,
      setText,
      onBlockedAttempt,
      renderActiveTemplateSnapshot,
    ],
  )

  const insertUploadedAttachmentPaths = useCallback(
    async (files: readonly File[]): Promise<void> => {
      if (!onUploadAttachments || disabled || files.length === 0) return
      const fromTemplate = templateSessionRef.current !== null
      const snapshotText = fromTemplate ? renderActiveTemplateSnapshot() : textRef.current
      const el = fromTemplate ? null : textareaRef.current
      const start = el?.selectionStart ?? snapshotText.length
      const end = el?.selectionEnd ?? start
      setUploadingCount((prev) => prev + 1)
      try {
        const formatted = formatAttachedPathsForTerminal(await onUploadAttachments(files))
        if (formatted.length === 0) return
        if (templateSessionRef.current !== null) {
          setTemplateSession(null)
        }
        setText((prev) => {
          const base = fromTemplate ? snapshotText : prev
          const useOriginalRange = !fromTemplate && base === snapshotText
          const insertStart = useOriginalRange ? start : (el?.selectionStart ?? base.length)
          const insertEnd = useOriginalRange ? end : (el?.selectionEnd ?? insertStart)
          const { next, cursor } = spliceWithLeadingSpace(base, insertStart, insertEnd, formatted)
          setTimeout(() => {
            if (textareaRef.current?.isConnected) focusAndSetCaret(textareaRef.current, cursor)
          }, 0)
          return next
        })
        setPendingMultiLineSubmit(null)
      } finally {
        setUploadingCount((prev) => Math.max(0, prev - 1))
      }
    },
    [disabled, onUploadAttachments, setText, renderActiveTemplateSnapshot],
  )

  const handlePaste = useCallback(
    (e: ReactClipboardEvent<Element>): void => {
      if (!onUploadAttachments || disabled) return
      const files = extractPastedFilesFromClipboardData(e.clipboardData)
      if (files.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      void insertUploadedAttachmentPaths(files)
    },
    [disabled, insertUploadedAttachmentPaths, onUploadAttachments],
  )

  const handleCardDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>): void => {
      if (!onUploadAttachments || disabled || !dataTransferHasFileDrag(e.dataTransfer)) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'copy'
    },
    [disabled, onUploadAttachments],
  )

  const handleCardDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>): void => {
      if (!onUploadAttachments || disabled) return
      const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer)
      if (files.length === 0 && skippedDirectories.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      if (skippedDirectories.length > 0) {
        ctx.notify(t(TERMINAL_INPUT_COPY.sendBoxDirectoryUnsupported), 'warning')
      }
      if (files.length > 0) {
        void insertUploadedAttachmentPaths(files)
      }
    },
    [ctx, disabled, insertUploadedAttachmentPaths, onUploadAttachments, t],
  )

  const handleFileInputChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>): void => {
      const files = e.target.files ? Array.from(e.target.files) : []
      e.target.value = ''
      if (files.length > 0) void insertUploadedAttachmentPaths(files)
    },
    [insertUploadedAttachmentPaths],
  )

  const handleTriggerAtMention = useCallback((): void => {
    if (disabled || !terminalId) return
    const fromTemplate = templateSessionRef.current !== null
    const current = fromTemplate ? renderActiveTemplateSnapshot() : textRef.current
    if (fromTemplate) setTemplateSession(null)
    const el = fromTemplate ? null : textareaRef.current
    const start = el?.selectionStart ?? current.length
    const { next, cursor } = spliceWithLeadingSpace(current, start, el?.selectionEnd ?? start, '@')
    historyIdxRef.current = -1
    setText(next)
    setPendingMultiLineSubmit(null)
    setMention(extractAtMentionContext(next, cursor))
    setTimeout(() => {
      if (textareaRef.current?.isConnected) focusAndSetCaret(textareaRef.current, cursor)
    }, 0)
  }, [disabled, terminalId, setText, renderActiveTemplateSnapshot])

  const handleBeforeInput = (e: FormEvent<HTMLTextAreaElement>): void => {
    const nativeEvent = e.nativeEvent as InputEvent
    processBeforeInput(nativeEvent.inputType, nativeEvent.data, () => e.preventDefault())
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
          /* ignore */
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
    setDismissedSlashText(null)
    setText(nextValue)
    setPendingMultiLineSubmit(null)
    setMention(extractAtMentionContext(nextValue, e.target.selectionStart ?? nextValue.length))
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (hasActiveMods && !disabled) {
      if (PURE_MODIFIER_KEYS.has(e.key)) return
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

    const isComposing =
      Boolean(e.nativeEvent?.isComposing) ||
      composingRef.current ||
      Date.now() - lastCompositionEndRef.current < 50 ||
      e.keyCode === 229
    if (isComposing) return

    if (slashOpen) {
      if (e.key === 'Escape') {
        e.preventDefault()
        setDismissedSlashText(text)
        return
      }
      if (e.key === 'Tab') {
        e.preventDefault()
        const picked = slashItems[slashListNav.activeIndex >= 0 ? slashListNav.activeIndex : 0]
        if (picked) selectSlashBinding(picked)
        return
      }
      if (
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        e.key === 'Home' ||
        e.key === 'End' ||
        e.key === 'Enter'
      ) {
        slashListNav.onKeyDown(e)
        return
      }
    }

    if (mentionsOpen) {
      if (e.key === 'Escape') {
        e.preventDefault()
        setMention(null)
        return
      }
      if (mentionItems.length > 0) {
        if (e.key === 'Tab') {
          e.preventDefault()
          const picked = mentionItems[listNav.activeIndex >= 0 ? listNav.activeIndex : 0]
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
          if (historyIdxRef.current === -1) historyDraftRef.current = text
          if (nextIdx !== historyIdxRef.current) {
            e.preventDefault()
            historyIdxRef.current = nextIdx
            setDismissedSlashText(null)
            setText(history[nextIdx] ?? '')
            setPendingMultiLineSubmit(null)
            setMention(null)
            return
          }
        } else if (e.key === 'ArrowDown' && historyIdxRef.current >= 0 && onLastLine) {
          e.preventDefault()
          setDismissedSlashText(null)
          if (historyIdxRef.current >= history.length - 1) {
            historyIdxRef.current = -1
            setText(historyDraftRef.current)
          } else {
            historyIdxRef.current += 1
            setText(history[historyIdxRef.current] ?? '')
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

  const sendBoxSnippets = useMemo(
    () =>
      selectSendBoxSnippetKeybindings(prefs.keybindings, {
        mode,
        activePresetId,
        activeProcess,
        foregroundCommand,
        processOverride,
      }),
    [prefs.keybindings, mode, activePresetId, activeProcess, foregroundCommand, processOverride],
  )
  const draftTextForSave =
    templateSession !== null
      ? (activeTemplateParsed !== null ? renderTemplateText(activeTemplateParsed, templateSession.values) : '')
      : text
  const canSaveDraftAsSnippet = Boolean(onSaveDraftAsMacro) && draftTextForSave.trim() !== ''
  const hasPlusMenuExtras =
    sendBoxSnippets.length > 0 || canSaveDraftAsSnippet || Boolean(onOpenShortcutsManager)
  const showUnifiedPlusMenu =
    hasPlusMenuExtras || (Boolean(onUploadAttachments) && Boolean(terminalId))
  const dispatchDisabled =
    disabled || sending || uploadingAttachments || (templateSession === null && text.length === 0)

  return (
    <div
      className={`term-sendbox-root term-sendbox-root--${mode}${className ? ` ${className}` : ''}`}
      data-testid="terminal-sendbox"
      data-mode={mode}
    >
      <div className="term-sendbox-inner">
        {slashOpen && slashContext && slashPartitioned ? (
          <SendBoxCompletionPopover
            anchorRef={cardRef}
            inputRef={textareaRef}
            ariaLabel={t(TERMINAL_INPUT_COPY.slashShortcutsHeader)}
            testId="terminal-sendbox-slash"
            className="term-sendbox-mentions term-sendbox-slash"
            onClose={() => setDismissedSlashText(text)}
          >
            <PopoverHeader
              title={t(TERMINAL_INPUT_COPY.slashShortcutsHeader)}
              subtitle={
                processContext.effectiveProcess
                  ? `${processContext.effectiveProcess} · ${slashContext.query ? `/${slashContext.query}` : '/'}`
                  : slashContext.query
                    ? `/${slashContext.query}`
                    : '/'
              }
              trailing={
                <Kbd size="sm" desktopOnly>
                  {t(TERMINAL_INPUT_COPY.popoverNavHint)}
                </Kbd>
              }
              divider
            />
            <div
              className="term-sendbox-mentions-list"
              role="listbox"
              aria-label={t(TERMINAL_INPUT_COPY.slashShortcutsHeader)}
            >
              {slashPartitioned.hasScoped &&
              slashPartitioned.recommended.length > 0 &&
              slashPartitioned.others.length > 0 ? (
                <div className="term-shortcut-section-label">
                  {t(TERMINAL_INPUT_COPY.kbRecommendedSection)}
                </div>
              ) : null}
              {slashPartitioned.recommended.map((kb, idx) => (
                <ShortcutPopoverItem
                  key={kb.id}
                  binding={kb}
                  optionRole
                  active={slashListNav.activeIndex === idx}
                  disabled={disabled}
                  itemRef={slashListNav.getItemRef(idx)}
                  onHover={() => setSlashActiveIndex(idx)}
                  onSelect={selectSlashBinding}
                />
              ))}
              {slashPartitioned.others.length > 0 ? (
                <>
                  <div className="term-shortcut-section-label">
                    {t(TERMINAL_INPUT_COPY.kbOtherPresetsSection)}
                  </div>
                  {slashPartitioned.others.map((kb, idx) => {
                    const flatIndex = slashPartitioned.recommended.length + idx
                    return (
                      <ShortcutPopoverItem
                        key={kb.id}
                        binding={kb}
                        optionRole
                        showProcessBadges
                        active={slashListNav.activeIndex === flatIndex}
                        disabled={disabled}
                        itemRef={slashListNav.getItemRef(flatIndex)}
                        onHover={() => setSlashActiveIndex(flatIndex)}
                        onSelect={selectSlashBinding}
                      />
                    )
                  })}
                </>
              ) : null}
            </div>
          </SendBoxCompletionPopover>
        ) : mentionsOpen && mention ? (
          <SendBoxCompletionPopover
            anchorRef={cardRef}
            inputRef={textareaRef}
            ariaLabel={t(TERMINAL_INPUT_COPY.mentionsHeader)}
            testId="terminal-sendbox-mentions"
            className="term-sendbox-mentions"
            onClose={() => setMention(null)}
          >
            <PopoverHeader
              title={t(TERMINAL_INPUT_COPY.mentionsHeader)}
              subtitle={mention.query ? `@${mention.query}` : '@'}
              trailing={
                <Kbd size="sm" desktopOnly>
                  {t(TERMINAL_INPUT_COPY.popoverNavHint)}
                </Kbd>
              }
              divider
            />
            {mentionLoading ? (
              <LoadingState
                className="term-sendbox-mentions-status"
                label={t(TERMINAL_INPUT_COPY.mentionsLoading)}
              />
            ) : mentionError ? (
              <div className="term-sendbox-mentions-status" role="alert">
                <Callout tone="err">{t(TERMINAL_INPUT_COPY.mentionsUnavailable)}</Callout>
              </div>
            ) : mentionItems.length === 0 ? (
              <EmptyState
                compact
                className="term-sendbox-mentions-status"
                title={t(TERMINAL_INPUT_COPY.mentionsEmpty)}
              />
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
          </SendBoxCompletionPopover>
        ) : null}

        {pendingMultiLineSubmit !== null ? (
          <Callout tone="warn">
            <div className="flex-between gap-2 flex-wrap">
              <span>{t(TERMINAL_INPUT_COPY.sendBoxMultiLineWarn)}</span>
              <div className="flex-row-sm shrink-0">
                <Button variant="ghost" size="xs" onClick={() => setPendingMultiLineSubmit(null)}>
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
              <div className="flex-row-sm flex-wrap min-w-0">
                <span>{t(TERMINAL_INPUT_COPY.sendBoxModifierDirect)}</span>
                <span className="mono term-sendbox-modifier-badge">
                  {formatActiveModifiersLabel(activeModifiers)}
                </span>
                <span className="text-muted">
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

          {templateSession !== null ? (
            <div className="term-sendbox-slot-wrap" data-testid="terminal-sendbox-template-slots">
              <TemplateSlotComposer
                compact
                session={templateSession}
                browseNodeId={nodeId ?? 'local'}
                allowedFormats={TERMINAL_TEMPLATE_SLOT_FORMATS}
                disabled={disabled || sending}
                handleRef={templateHandleRef}
                onSlotChange={handleTemplateSlotChange}
                onSubmit={() => void executeDispatch(true)}
                onEditAsText={handleTemplateEditAsText}
                onClear={handleTemplateClear}
                onPasteFiles={handlePaste}
              />
            </div>
          ) : null}

          <div className={`term-sendbox-row${templateSession !== null ? ' term-sendbox-row--slots' : ''}`}>
            {onUploadAttachments ? (
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="sr-only"
                tabIndex={-1}
                aria-hidden="true"
                data-testid="terminal-sendbox-file-input"
                onChange={handleFileInputChange}
              />
            ) : null}

            {showUnifiedPlusMenu ? (
              <DropdownMenu
                onOpenChange={(open) => {
                  addMenuOpenRef.current = open
                  if (open) skipAddMenuCloseFocusRef.current = false
                }}
              >
                <DropdownMenuTrigger asChild>
                  <IconButton
                    variant="ghost"
                    size="sm"
                    icon={
                      uploadingAttachments ? (
                        <HelmxIcon name="loader" size={14} />
                      ) : (
                        <HelmxIcon name="plus" size={18} />
                      )
                    }
                    label={t(TERMINAL_INPUT_COPY.sendBoxAddMenu)}
                    disabled={disabled || uploadingAttachments}
                    className="term-sendbox-attach-btn"
                    data-testid="terminal-sendbox-add-menu"
                    onMouseDown={(e) => e.preventDefault()}
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  portalled
                  align="start"
                  side="top"
                  sideOffset={8}
                  className="term-sendbox-add-popover"
                  onCloseAutoFocus={(e) => {
                    if (addMenuOpenRef.current) {
                      e.preventDefault()
                      return
                    }
                    if (skipAddMenuCloseFocusRef.current) {
                      skipAddMenuCloseFocusRef.current = false
                      e.preventDefault()
                      return
                    }
                    if (templateSessionRef.current !== null) {
                      e.preventDefault()
                      templateHandleRef.current?.focusFirstSlot()
                      return
                    }
                    if (!textareaRef.current || disabled) return
                    e.preventDefault()
                    textareaRef.current.focus()
                  }}
                >
                  {terminalId ? (
                    <DropdownMenuItem
                      icon="at-sign"
                      data-testid="terminal-sendbox-mention-trigger"
                      onSelect={handleTriggerAtMention}
                    >
                      {t(TERMINAL_INPUT_COPY.sendBoxMentionFile)}
                    </DropdownMenuItem>
                  ) : null}
                  {onUploadAttachments ? (
                    <DropdownMenuItem
                      icon="paperclip"
                      data-testid="terminal-sendbox-attach-file"
                      onSelect={() => {
                        skipAddMenuCloseFocusRef.current = true
                        fileInputRef.current?.click()
                      }}
                    >
                      {t(TERMINAL_INPUT_COPY.sendBoxAttachFile)}
                    </DropdownMenuItem>
                  ) : null}
                  {sendBoxSnippets.length > 0 ? (
                    <>
                      {terminalId || onUploadAttachments ? <DropdownMenuSeparator /> : null}
                      <div className="term-sendbox-add-scroll">
                        <DropdownMenuGroup>
                          <DropdownMenuLabel>
                            {t(TERMINAL_INPUT_COPY.sendBoxSnippetsHeading)}
                          </DropdownMenuLabel>
                          {sendBoxSnippets.map((kb) => {
                            const snippetText = extractKeybindingSendBoxText(kb)
                            const parsed = parsePromptTemplate(snippetText)
                            return (
                              <DropdownMenuItem
                                key={kb.id}
                                icon={parsed.hasSlots ? 'sliders' : resolveShortcutIcon(kb.icon)}
                                trailing={
                                  parsed.hasSlots ? (
                                    <Badge tone="neutral">
                                      {parsed.slots.length}
                                    </Badge>
                                  ) : undefined
                                }
                                data-testid={`terminal-sendbox-snippet-${kb.id}`}
                                onSelect={() => {
                                  const enteredSlots = applySendBoxSnippetText(snippetText)
                                  if (enteredSlots) skipAddMenuCloseFocusRef.current = true
                                }}
                              >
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
                      {terminalId || onUploadAttachments || sendBoxSnippets.length > 0 ? (
                        <DropdownMenuSeparator />
                      ) : null}
                      {canSaveDraftAsSnippet ? (
                        <DropdownMenuItem
                          icon="bookmark-plus"
                          data-testid="terminal-sendbox-save-snippet"
                          onSelect={() => {
                            skipAddMenuCloseFocusRef.current = true
                            onSaveDraftAsMacro?.(
                              templateSessionRef.current !== null
                                ? templateSessionRef.current.template
                                : draftTextForSave,
                              processContext.effectiveProcess,
                            )
                          }}
                        >
                          {t(TERMINAL_INPUT_COPY.sendBoxSaveAsSnippet)}
                        </DropdownMenuItem>
                      ) : null}
                      {onOpenShortcutsManager ? (
                        <DropdownMenuItem
                          icon="sliders"
                          data-testid="terminal-sendbox-manage-snippets"
                          onSelect={() => {
                            skipAddMenuCloseFocusRef.current = true
                            onOpenShortcutsManager()
                          }}
                        >
                          {t(TERMINAL_INPUT_COPY.sendBoxManageSnippets)}
                        </DropdownMenuItem>
                      ) : null}
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : onUploadAttachments ? (
              <IconButton
                variant="ghost"
                size="sm"
                icon={uploadingAttachments ? 'loader' : 'paperclip'}
                label={t(TERMINAL_INPUT_COPY.sendBoxAttachFile)}
                disabled={disabled || uploadingAttachments}
                className="term-sendbox-attach-btn"
                data-testid="terminal-sendbox-attach-file"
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

            {templateSession !== null ? (
              <div className="flex-1" />
            ) : (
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
            )}

            <SplitButton
              variant="contrast"
              size="sm"
              icon="arrow-up"
              mainLabel={t(TERMINAL_INPUT_COPY.sendBoxSend)}
              mainTitle={`${t(TERMINAL_INPUT_COPY.sendBoxSend)} (Enter)`}
              triggerLabel={t(TERMINAL_INPUT_COPY.sendBoxSendOptions)}
              triggerTitle={t(TERMINAL_INPUT_COPY.sendBoxSendOptions)}
              disabled={dispatchDisabled}
              pending={sending}
              preventFocusOnPress
              onAction={() => void executeDispatch(true)}
              testId="terminal-sendbox-split-send"
              mainTestId="terminal-sendbox-send"
              mainClassName="term-sendbox-split-main"
              triggerTestId="terminal-sendbox-send-menu"
              menuTestId="terminal-sendbox-send-dropdown"
              menuClassName="term-sendbox-split-menu"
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
            </SplitButton>
          </div>
        </div>
      </div>
    </div>
  )
}
