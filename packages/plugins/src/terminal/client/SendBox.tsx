/**
 * Quiet Surface Composer-grade Quick Input `SendBox` with `@` Workspace File Completion:
 * - Mirrors Helmx's Conversation `Composer` aesthetic (unified pill-rounded card, calm focus
 *   border, borderless sans textarea, integrated footer with `@ 文件` trigger, `仅插入`, and
 *   iconic 30x30px circular solid `arrow-up` Send button);
 * - Desktop (`mode="desktop"`): zero-reflow floating overlay dock anchored inside the terminal
 *   canvas (`pointer-events: none` wrapper + `max-width: 820px` inner) so toggling NEVER resizes
 *   xterm or triggers tmux reflow; `Escape` dismisses cleanly and returns focus to xterm;
 * - Mobile (`mode="mobile"`): inline panel directly above the precision 7x2 keybar;
 * - Multi-line auto-growing `<textarea>` with strict IME `isComposing` guard, bracketed-paste
 *   sanitization + 40ms submit delay, and restrained `min(420px, 100%)` `@` file autocomplete.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Button,
  Callout,
  HelmxIcon,
  IconButton,
  PopoverHeader,
  PopoverItem,
  useListKeyboardNav,
} from '@helmx/ui'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_INPUT_COPY,
  applyAtMentionSelection,
  dispatchSendBoxText,
  extractAtMentionContext,
  parseWorkspaceFileList,
  type AtMentionContext,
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
}

const MIN_TEXTAREA_HEIGHT_PX = 36
const MAX_TEXTAREA_HEIGHT_PX = 160
const DEFAULT_MENTION_DEBOUNCE_MS = 120
const MENTION_RESULT_LIMIT = 15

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
}: SendBoxProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()

  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [pendingMultiLineSubmit, setPendingMultiLineSubmit] = useState<boolean | null>(null)

  const [mention, setMention] = useState<AtMentionContext | null>(null)
  const [mentionItems, setMentionItems] = useState<WorkspaceFileItem[]>([])
  const [mentionLoading, setMentionLoading] = useState(false)
  const [mentionError, setMentionError] = useState(false)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const composingRef = useRef(false)
  const lastCompositionEndRef = useRef(0)
  const mentionReqSeqRef = useRef(0)

  useEffect(() => {
    if (autoFocus) {
      textareaRef.current?.focus()
    }
  }, [autoFocus])

  // Auto-grow textarea between 36px and 160px.
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextHeight = Math.min(
      Math.max(el.scrollHeight || MIN_TEXTAREA_HEIGHT_PX, MIN_TEXTAREA_HEIGHT_PX),
      MAX_TEXTAREA_HEIGHT_PX,
    )
    el.style.height = `${nextHeight}px`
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

  const handleInsertAtTrigger = useCallback((): void => {
    if (disabled || !terminalId) return
    const el = textareaRef.current
    const start = el?.selectionStart ?? text.length
    const end = el?.selectionEnd ?? text.length
    const before = text.slice(0, start)
    const after = text.slice(end)
    const needsLeadingSpace = before.length > 0 && !/\s$/.test(before)
    const insertion = needsLeadingSpace ? ' @' : '@'
    const nextValue = `${before}${insertion}${after}`
    const nextCursor = before.length + insertion.length
    setText(nextValue)
    setPendingMultiLineSubmit(null)
    setMention(extractAtMentionContext(nextValue, nextCursor))
    if (el) {
      el.focus()
      try {
        el.setSelectionRange(nextCursor, nextCursor)
      } catch {
        // Ignore selection range errors on detached inputs.
      }
    }
  }, [disabled, terminalId, text])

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
      if (disabled || sending || text.length === 0) return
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
          setText('')
          setMention(null)
          setPendingMultiLineSubmit(null)
        }
      } finally {
        setSending(false)
      }
    },
    [disabled, sending, text, getXterm, onSendSequence],
  )

  const handleChange = (e: ChangeEvent<HTMLTextAreaElement>): void => {
    const nextValue = e.target.value
    setText(nextValue)
    setPendingMultiLineSubmit(null)
    const cursor = e.target.selectionStart ?? nextValue.length
    setMention(extractAtMentionContext(nextValue, cursor))
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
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

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void executeDispatch(true)
    }
  }

  const hasContent = text.length > 0

  return (
    <div
      className={`term-sendbox-root term-sendbox-root--${mode}${className ? ` ${className}` : ''}`}
      data-testid="terminal-sendbox"
      data-mode={mode}
    >
      <div className="term-sendbox-inner">
        {mentionsOpen ? (
          <div
            className="term-sendbox-mentions"
            role="listbox"
            aria-label={t(TERMINAL_INPUT_COPY.mentionsHeader)}
            data-testid="terminal-sendbox-mentions"
          >
            <PopoverHeader
              title={t(TERMINAL_INPUT_COPY.mentionsHeader)}
              subtitle={mention.query ? `@${mention.query}` : '@'}
              divider
            />
            <div className="term-sendbox-mentions-list">
              {mentionLoading ? (
                <div className="term-sendbox-mentions-status">
                  {t(TERMINAL_INPUT_COPY.mentionsLoading)}
                </div>
              ) : mentionError ? (
                <div className="term-sendbox-mentions-status">
                  {t(TERMINAL_INPUT_COPY.mentionsUnavailable)}
                </div>
              ) : mentionItems.length === 0 ? (
                <div className="term-sendbox-mentions-status">
                  {t(TERMINAL_INPUT_COPY.mentionsEmpty)}
                </div>
              ) : (
                mentionItems.map((item, idx) => (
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
                ))
              )}
            </div>
          </div>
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

        <div className="term-sendbox-card">
          <textarea
            ref={textareaRef}
            rows={1}
            value={text}
            disabled={disabled}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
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
              disabled
                ? t(TERMINAL_INPUT_COPY.sendBoxPlaceholderDisabled)
                : t(TERMINAL_INPUT_COPY.sendBoxPlaceholder)
            }
            className="term-sendbox-textarea"
            data-testid="terminal-sendbox-input"
          />

          <div className="term-sendbox-footer">
            <div className="term-sendbox-footer-left">
              {terminalId ? (
                <button
                  type="button"
                  className="helmx-toolbar-pill"
                  disabled={disabled}
                  aria-label={t(TERMINAL_INPUT_COPY.sendBoxMentionAria)}
                  data-testid="terminal-sendbox-at-btn"
                  onPointerDown={(e) => e.preventDefault()}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleInsertAtTrigger}
                >
                  <HelmxIcon name="at-sign" size={12} />
                  <span>{t(TERMINAL_INPUT_COPY.sendBoxMentionTrigger)}</span>
                </button>
              ) : null}
              {mode === 'desktop' ? (
                <span className="term-sendbox-hint">{t(TERMINAL_INPUT_COPY.sendBoxHint)}</span>
              ) : null}
            </div>

            <div className="term-sendbox-footer-right">
              <Button
                variant="ghost"
                size="xs"
                icon="corner-down-right"
                disabled={disabled || sending || !hasContent}
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void executeDispatch(false)}
              >
                {t(TERMINAL_INPUT_COPY.sendBoxInsert)}
              </Button>
              {onClose ? (
                <IconButton
                  variant="ghost"
                  size="xs"
                  icon="x"
                  label={t(TERMINAL_INPUT_COPY.sendBoxClose)}
                  onPointerDown={(e) => e.preventDefault()}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={onClose}
                />
              ) : null}
              <button
                type="button"
                className="term-sendbox-send-btn"
                disabled={disabled || sending || !hasContent}
                aria-label={t(TERMINAL_INPUT_COPY.sendBoxSend)}
                title={t(TERMINAL_INPUT_COPY.sendBoxSend)}
                data-testid="terminal-sendbox-send"
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void executeDispatch(true)}
              >
                <HelmxIcon name={sending ? 'loader' : 'arrow-up'} size={15} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
