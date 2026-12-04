/**
 * Composer-dock ephemeral `/btw` side-question overlay (`COMPOSER_DOCK_SLOT`) for `builtin:btw`.
 * Returns `null` when idle and dismissed (0px height); intercepts `Escape` in capture phase so
 * dismissing `/btw` never triggers parent conversation abort.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { ComposerScopeProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  CopyButton,
  HelmxIcon,
  IconButton,
  Input,
  StatusLight,
  resolveLocalizedText,
} from '@helmx/ui'
import {
  MarkdownView,
  useComposerCommand,
  useConversation,
  usePluginAction,
  usePluginContext,
  usePluginLocale,
  usePluginSessionDocState,
  type ComposerCommandInvokeMeta,
} from '@helmx/plugin-client'
import {
  BTW_COPY,
  btwActionFailedNotice,
  btwMetaSummary,
  btwStatusText,
  btwToolStatusText,
  btwToolsCountLabel,
} from './copy.ts'
import {
  btwBadgeTone,
  btwStatusTone,
  deriveLiveAnswer,
  deriveLiveToolCalls,
  isBtwOverlayVisible,
  parseBtwSessionSnapshot,
} from './models.ts'
import {
  BTW_ACTION_ASK,
  BTW_ACTION_DISMISS,
  BTW_ACTION_STOP,
  BTW_COMMAND_ID,
  BTW_QUESTION_MAX_CHARS,
  BTW_SESSION_DOC,
  type BtwSessionSnapshot,
} from './types.ts'

function hasBlockingExternalOverlay(): boolean {
  if (typeof document === 'undefined') return false
  return (
    document.querySelector('[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]') !==
    null
  )
}

function isImeKeyDown(event: KeyboardEvent | ReactKeyboardEvent<HTMLInputElement>): boolean {
  const native = 'nativeEvent' in event ? event.nativeEvent : event
  return native.isComposing === true || native.keyCode === 229
}

function BtwOverlayTrayInner({
  conversationId,
}: {
  conversationId: number
}): ReactNode {
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }): string => resolveLocalizedText(text, locale)

  const docState = usePluginSessionDocState<unknown>(BTW_SESSION_DOC, { conversationId })
  const rawDocRef = useRef<unknown>(docState.data)
  rawDocRef.current = docState.data

  const snapshot = parseBtwSessionSnapshot(docState.data)
  const liveConversationId =
    snapshot !== null && snapshot.status === 'working' ? snapshot.btwConversationId : undefined
  const { live } = useConversation(liveConversationId, { includeDetail: false, includeLive: true })

  const [promptOpen, setPromptOpen] = useState(false)
  const [draftQuestion, setDraftQuestion] = useState('')
  const [toolsExpanded, setToolsExpanded] = useState(false)
  const [pendingDismiss, setPendingDismiss] = useState<{
    conversationId: number
    baseDoc: unknown
    id: string
  } | null>(null)
  const promptInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    setPendingDismiss((prev) =>
      prev !== null && prev.conversationId === conversationId && prev.baseDoc === docState.data
        ? prev
        : null,
    )
  }, [conversationId, docState.data])

  const effectiveSnapshot: BtwSessionSnapshot | null =
    snapshot !== null &&
    pendingDismiss !== null &&
    pendingDismiss.conversationId === conversationId &&
    pendingDismiss.baseDoc === docState.data &&
    pendingDismiss.id === snapshot.id
      ? null
      : snapshot

  const askAction = usePluginAction({
    notifyError: true,
    formatError: (err) =>
      btwActionFailedNotice('ask', err instanceof Error ? err.message : String(err), locale),
  })
  const stopAction = usePluginAction({
    notifyError: true,
    formatError: (err) =>
      btwActionFailedNotice('stop', err instanceof Error ? err.message : String(err), locale),
  })
  const dismissAction = usePluginAction({
    notifyError: true,
    formatError: (err) =>
      btwActionFailedNotice('dismiss', err instanceof Error ? err.message : String(err), locale),
  })

  const submitQuestion = useCallback(
    (rawQuestion: string) => {
      const question = rawQuestion.trim()
      if (question === '' || askAction.pending) return
      setPromptOpen(false)
      setDraftQuestion('')
      setToolsExpanded(false)
      setPendingDismiss(null)
      void askAction.run(
        BTW_ACTION_ASK,
        { question, conversationId, wait: false },
        { conversationId },
      )
    },
    [askAction, conversationId],
  )

  const handleComposerCommand = useCallback(
    (meta?: ComposerCommandInvokeMeta): void => {
      const args = meta?.args?.trim() ?? ''
      if (args !== '') {
        submitQuestion(args)
        return
      }
      setPromptOpen(true)
    },
    [submitQuestion],
  )

  useComposerCommand(BTW_COMMAND_ID, handleComposerCommand)

  useEffect(() => {
    if (!promptOpen) return
    promptInputRef.current?.focus()
  }, [promptOpen])

  const handleDismiss = useCallback((): void => {
    if (effectiveSnapshot === null) {
      setPromptOpen(false)
      return
    }
    if (effectiveSnapshot.status === 'working') {
      if (stopAction.pending || dismissAction.pending) return
      const snapId = effectiveSnapshot.id
      const baseDoc = rawDocRef.current
      void stopAction.run(BTW_ACTION_STOP, { conversationId }, {
        conversationId,
        onSuccess: () => {
          void dismissAction.run(BTW_ACTION_DISMISS, { conversationId }, {
            conversationId,
            onSuccess: () => {
              if (rawDocRef.current === baseDoc) {
                setPendingDismiss({ conversationId, baseDoc, id: snapId })
              }
              setPromptOpen(false)
            },
          })
        },
      })
      return
    }
    if (dismissAction.pending) return
    const snapId = effectiveSnapshot.id
    const baseDoc = rawDocRef.current
    void dismissAction.run(
      BTW_ACTION_DISMISS,
      { conversationId },
      {
        conversationId,
        onSuccess: () => {
          if (rawDocRef.current === baseDoc) {
            setPendingDismiss({ conversationId, baseDoc, id: snapId })
          }
          setPromptOpen(false)
        },
      },
    )
  }, [conversationId, dismissAction, effectiveSnapshot, stopAction])

  const handleStopOnly = useCallback((): void => {
    if (stopAction.pending || effectiveSnapshot === null || effectiveSnapshot.status !== 'working') return
    void stopAction.run(BTW_ACTION_STOP, { conversationId }, { conversationId })
  }, [conversationId, effectiveSnapshot, stopAction])

  const visible = isBtwOverlayVisible(promptOpen, effectiveSnapshot)

  useEffect(() => {
    if (!visible || typeof window === 'undefined') return
    const onCaptureKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.key !== 'Escape' || isImeKeyDown(event)) return
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (hasBlockingExternalOverlay()) return
      event.preventDefault()
      event.stopPropagation()
      if (promptOpen && effectiveSnapshot !== null) {
        setPromptOpen(false)
        return
      }
      handleDismiss()
    }
    window.addEventListener('keydown', onCaptureKeyDown, true)
    return () => window.removeEventListener('keydown', onCaptureKeyDown, true)
  }, [effectiveSnapshot, handleDismiss, promptOpen, visible])

  if (!visible) return null

  const displayAnswer = deriveLiveAnswer(effectiveSnapshot, live)
  const displayTools = deriveLiveToolCalls(effectiveSnapshot, live)
  const statusLabel = effectiveSnapshot !== null ? btwStatusText(effectiveSnapshot.status, locale) : undefined
  const metaSummary = effectiveSnapshot !== null ? btwMetaSummary(effectiveSnapshot, locale) : undefined
  const showTools = toolsExpanded || effectiveSnapshot?.status === 'working'

  const handleFormSubmit = (event: FormEvent): void => {
    event.preventDefault()
    submitQuestion(draftQuestion)
  }

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !isImeKeyDown(event)) {
      event.preventDefault()
      submitQuestion(draftQuestion)
    }
  }

  return (
    <section
      className="btw-overlay"
      aria-label={t(BTW_COPY.regionAria)}
      data-status={effectiveSnapshot?.status ?? 'prompt'}
    >
      <header className="btw-header">
        <div className="btw-header-left">
          {effectiveSnapshot !== null ? (
            <StatusLight
              size="sm"
              status={btwStatusTone(effectiveSnapshot.status)}
              label={statusLabel ?? ''}
            />
          ) : (
            <HelmxIcon name="message-square" size={13} />
          )}
          <Badge tone="neutral" mono className="btw-tag-chip">
            {t(BTW_COPY.badgeLabel)}
          </Badge>
          <span
            className="btw-header-title"
            title={effectiveSnapshot?.question ?? t(BTW_COPY.ephemeralTag)}
          >
            {effectiveSnapshot?.question ?? t(BTW_COPY.ephemeralTag)}
          </span>
          {effectiveSnapshot !== null && statusLabel !== undefined && (
            <Badge tone={btwBadgeTone(effectiveSnapshot.status)} className="btw-tag-chip">
              {statusLabel}
            </Badge>
          )}
          {effectiveSnapshot?.prefixInherited === true && (
            <Badge tone="neutral" className="btw-tag-chip">
              {t(BTW_COPY.cacheTag)}
            </Badge>
          )}
        </div>

        <div className="btw-header-actions">
          {effectiveSnapshot !== null && effectiveSnapshot.status === 'working' && (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              icon="square"
              pending={stopAction.pending}
              disabled={stopAction.pending}
              onClick={handleStopOnly}
            >
              {t(BTW_COPY.stopBtn)}
            </Button>
          )}
          {effectiveSnapshot !== null && effectiveSnapshot.status !== 'working' && (
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              icon="corner-down-right"
              label={t(BTW_COPY.askAnotherLabel)}
              onClick={() => setPromptOpen((open) => !open)}
            />
          )}
          {effectiveSnapshot !== null &&
            effectiveSnapshot.status !== 'working' &&
            displayAnswer !== '' && (
              <CopyButton text={displayAnswer} label={t(BTW_COPY.copyLabel)} />
            )}
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            icon="x"
            className="btw-dismiss-btn"
            label={t(BTW_COPY.dismissLabel)}
            pending={dismissAction.pending}
            disabled={dismissAction.pending}
            onClick={handleDismiss}
          />
        </div>
      </header>

      {promptOpen && (
        <form className="btw-prompt-bar" onSubmit={handleFormSubmit}>
          <div className="btw-prompt-input-wrap">
            <Input
              ref={promptInputRef}
              size="sm"
              value={draftQuestion}
              maxLength={BTW_QUESTION_MAX_CHARS}
              aria-label={t(BTW_COPY.inputAria)}
              placeholder={t(BTW_COPY.inputPlaceholder)}
              onChange={(event) => setDraftQuestion(event.target.value)}
              onKeyDown={handleInputKeyDown}
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            pending={askAction.pending}
            disabled={askAction.pending || draftQuestion.trim() === ''}
          >
            {t(BTW_COPY.submitBtn)}
          </Button>
        </form>
      )}

      {effectiveSnapshot !== null && (
        <div className="btw-body">
          {displayAnswer !== '' ? (
            <div className="btw-answer">
              <MarkdownView text={displayAnswer} conversationId={conversationId} />
            </div>
          ) : effectiveSnapshot.status === 'working' ? (
            <div className="btw-placeholder">
              <StatusLight size="sm" status="working" label={t(BTW_COPY.statusWorking)} />
              <span>{t(BTW_COPY.thinkingLabel)}</span>
            </div>
          ) : effectiveSnapshot.error === undefined ? (
            <div className="btw-placeholder">{t(BTW_COPY.emptyAnswer)}</div>
          ) : null}

          {effectiveSnapshot.error !== undefined && (
            <div className="btw-error-line" role="status">
              <HelmxIcon name="alert-circle" size={14} />
              <span>{effectiveSnapshot.error}</span>
            </div>
          )}

          {displayTools.length > 0 && (
            <div className="btw-tools-block">
              <button
                type="button"
                className="btw-tools-toggle"
                aria-expanded={showTools}
                onClick={() => setToolsExpanded((prev) => !prev)}
              >
                <HelmxIcon name={showTools ? 'chevron-down' : 'chevron-right'} size={12} />
                <span>{btwToolsCountLabel(displayTools.length, locale)}</span>
              </button>
              {showTools && (
                <div className="btw-tools-list">
                  {displayTools.map((tool) => (
                    <div key={tool.callId} className="btw-tool-row">
                      <StatusLight
                        size="sm"
                        status={
                          tool.status === 'running'
                            ? 'working'
                            : tool.status === 'error'
                              ? 'failed'
                              : 'done'
                        }
                        label={btwToolStatusText(tool.status, locale)}
                      />
                      <span className="btw-tool-name">{tool.name}</span>
                      {tool.summary !== undefined && (
                        <span className="btw-tool-summary" title={tool.summary}>
                          {tool.summary}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {effectiveSnapshot !== null && (
        <footer className="btw-footer">
          <div className="btw-footer-meta">
            <span>{t(BTW_COPY.ephemeralTag)}</span>
            {effectiveSnapshot.model !== undefined && (
              <span className="mono">{effectiveSnapshot.model}</span>
            )}
            {metaSummary !== undefined && <span>{metaSummary}</span>}
          </div>
          <span>{t(BTW_COPY.escHint)}</span>
        </footer>
      )}
    </section>
  )
}

export function BtwOverlayTray(props: Partial<ComposerScopeProps>): ReactNode {
  const ctx = usePluginContext()
  const conversationId = props.conversation?.id ?? ctx.conversationId
  if (conversationId === undefined) return null
  return <BtwOverlayTrayInner conversationId={conversationId} />
}
