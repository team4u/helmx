/**
 * Composer-dock entry & attention-gated HUD (`COMPOSER_DOCK_SLOT`) for `builtin:btw`.
 *
 * Two focused branches over native Helmx primitives:
 * - Branch A (inside a temporary `#btw` thread): quiet 28px single-line strip with
 *   [Save as chat] (in-place `keep`) and [Discard] (`dismiss`);
 * - Branch B (inside a parent conversation): `/btw` command handler opening `#btw` in the
 *   right-stage native ConversationPane, plus an attention-gated `<DockTrayRow>` rendered
 *   ONLY while `#btw` is `working | blocked | error` or `unread === true` (`0px` otherwise).
 *
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ComposerController, ComposerScopeProps, ConversationSummary } from '@helmx/protocol/browser'
import {
  Button,
  DockTrayRow,
  HelmxIcon,
  IconButton,
  formatStopwatchMs,
  resolveLocalizedText,
} from '@helmx/ui'
import {
  useComposerCommand,
  useConversation,
  useConversations,
  usePluginAction,
  usePluginContext,
  usePluginLocale,
  usePluginSessionDocState,
  useSharedNowMs,
  type ComposerCommandInvokeMeta,
} from '@helmx/plugin-client'
import { BTW_COPY, btwActionFailedNotice, btwTrayOpenAria } from './copy.ts'
import {
  btwParentTrayStatusLabel,
  btwParentTrayStatusLight,
  deriveBtwTraySnippet,
  extractBtwConversationId,
  isBtwConversation,
  parseBtwParentPointer,
  parseBtwSessionState,
  shouldShowBtwParentTray,
} from './models.ts'
import {
  BTW_ACTION_ASK,
  BTW_ACTION_DISMISS,
  BTW_ACTION_KEEP,
  BTW_ACTION_STOP,
  BTW_COMMAND_ID,
  BTW_SESSION_DOC,
  type BtwSessionState,
} from './types.ts'

function BtwSessionStrip({
  conversationId,
  composer,
}: {
  conversationId: number
  composer: ComposerController | undefined
}): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }): string => resolveLocalizedText(text, locale)

  const docState = usePluginSessionDocState<unknown>(BTW_SESSION_DOC, { conversationId })
  const sessionState = parseBtwSessionState(docState.data)
  const readOnly = sessionState?.readOnly === true

  const askCtl = usePluginAction({
    notifyError: true,
    formatError: (err) =>
      btwActionFailedNotice('ask', err instanceof Error ? err.message : String(err), locale),
  })
  const keepCtl = usePluginAction({
    notifyError: true,
    formatError: (err) =>
      btwActionFailedNotice('keep', err instanceof Error ? err.message : String(err), locale),
  })
  const dismissCtl = usePluginAction({
    notifyError: true,
    formatError: (err) =>
      btwActionFailedNotice('dismiss', err instanceof Error ? err.message : String(err), locale),
  })

  const handleCommand = useCallback(
    (meta?: ComposerCommandInvokeMeta): void => {
      const args = meta?.args?.trim() ?? ''
      if (args !== '') {
        if (askCtl.pending) return
        void askCtl.run(
          BTW_ACTION_ASK,
          { question: args, conversationId, keepOpen: true, wait: false },
          {
            conversationId,
            onSuccess: (res) => {
              const nextId = extractBtwConversationId(res)
              if (nextId !== undefined) {
                ctx.openConversationDrawer(nextId)
              }
            },
          },
        )
        return
      }
      if (composer !== undefined) {
        composer.insertText('')
      }
    },
    [askCtl, composer, conversationId, ctx],
  )

  useComposerCommand(BTW_COMMAND_ID, handleCommand)

  const handleKeep = useCallback((): void => {
    if (keepCtl.pending || dismissCtl.pending) return
    void keepCtl.run(BTW_ACTION_KEEP, { conversationId }, { conversationId })
  }, [conversationId, dismissCtl.pending, keepCtl])

  const handleDismiss = useCallback((): void => {
    if (dismissCtl.pending || keepCtl.pending) return
    void dismissCtl.run(BTW_ACTION_DISMISS, { conversationId }, { conversationId })
  }, [conversationId, dismissCtl, keepCtl.pending])

  const hintText = t(readOnly ? BTW_COPY.sessionReadOnlyHint : BTW_COPY.sessionTempHint)

  return (
    <section className="btw-session-strip" aria-label={t(BTW_COPY.sessionStripAria)}>
      <div className="btw-session-strip-lead">
        <HelmxIcon name="message-square" size={13} className="btw-session-strip-icon" />
        <span className="btw-session-strip-text" title={hintText}>
          {hintText}
        </span>
      </div>
      <div className="btw-session-strip-actions">
        <Button
          type="button"
          variant="secondary"
          size="xs"
          pending={keepCtl.pending}
          disabled={keepCtl.pending || dismissCtl.pending}
          onClick={handleKeep}
        >
          {t(BTW_COPY.keepBtn)}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          pending={dismissCtl.pending}
          disabled={dismissCtl.pending || keepCtl.pending}
          onClick={handleDismiss}
        >
          {t(BTW_COPY.dismissBtn)}
        </Button>
      </div>
    </section>
  )
}

function BtwParentTrayRow({
  parentConversationId,
  pointer,
  summary,
}: {
  parentConversationId: number
  pointer: BtwSessionState
  summary: ConversationSummary
}): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }): string => resolveLocalizedText(text, locale)

  const isWorking = summary.status === 'working'
  const isBlocked = summary.status === 'blocked'
  const isError = summary.status === 'error'
  const isRunning = isWorking || isBlocked

  const { live } = useConversation(pointer.btwConversationId, {
    includeDetail: false,
    includeLive: isWorking,
  })
  const nowMs = useSharedNowMs(isWorking)

  const [turnStartedAt, setTurnStartedAt] = useState<number>(pointer.startedAt)
  const prevTurnRef = useRef<{ pointerId: string; wasWorking: boolean }>({
    pointerId: pointer.id,
    wasWorking: isWorking,
  })
  useEffect(() => {
    const prev = prevTurnRef.current
    if (prev.pointerId !== pointer.id) {
      prevTurnRef.current = { pointerId: pointer.id, wasWorking: isWorking }
      setTurnStartedAt(pointer.startedAt)
      return
    }
    if (isWorking && !prev.wasWorking) {
      setTurnStartedAt(Date.now())
    }
    prevTurnRef.current = { pointerId: pointer.id, wasWorking: isWorking }
  }, [isWorking, pointer.id, pointer.startedAt])

  const stopCtl = usePluginAction({
    notifyError: true,
    formatError: (err) =>
      btwActionFailedNotice('stop', err instanceof Error ? err.message : String(err), locale),
  })
  const dismissCtl = usePluginAction({
    notifyError: true,
    formatError: (err) =>
      btwActionFailedNotice('dismiss', err instanceof Error ? err.message : String(err), locale),
  })

  const handleStop = useCallback((): void => {
    if (stopCtl.pending) return
    void stopCtl.run(BTW_ACTION_STOP, { conversationId: parentConversationId }, { conversationId: parentConversationId })
  }, [parentConversationId, stopCtl])

  const handleDismiss = useCallback((): void => {
    if (dismissCtl.pending) return
    void dismissCtl.run(
      BTW_ACTION_DISMISS,
      { conversationId: parentConversationId },
      { conversationId: parentConversationId },
    )
  }, [dismissCtl, parentConversationId])

  const elapsed =
    isWorking && nowMs !== undefined
      ? formatStopwatchMs(Math.max(0, nowMs - turnStartedAt))
      : undefined
  const statusLight = btwParentTrayStatusLight(summary)
  const statusLabel = btwParentTrayStatusLabel(summary, locale)
  const snippet = deriveBtwTraySnippet(pointer, summary, live, locale)
  const rootClass = isBlocked
    ? 'dock-tray btw-dock-tray dock-tray-warn'
    : isError
      ? 'dock-tray btw-dock-tray btw-dock-error'
      : 'dock-tray btw-dock-tray'

  return (
    <div
      className={rootClass}
      role="region"
      aria-label={t(BTW_COPY.trayRegionAria)}
      data-status={summary.status}
    >
      <DockTrayRow
        classPrefix="btw-tray"
        status={statusLight}
        statusLabel={statusLabel}
        title={t(BTW_COPY.trayTitle)}
        elapsed={elapsed}
        live={
          <span className="dock-tray-row-live" title={snippet}>
            {snippet}
          </span>
        }
        onOpen={() => ctx.openConversationDrawer(pointer.btwConversationId)}
        openAriaLabel={btwTrayOpenAria(pointer.question, locale)}
        actions={
          isRunning ? (
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              icon="square"
              className="dock-tray-row-abort"
              pending={stopCtl.pending}
              disabled={stopCtl.pending}
              label={t(BTW_COPY.stopLabel)}
              onClick={handleStop}
            />
          ) : (
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              icon="x"
              className="dock-tray-row-abort"
              pending={dismissCtl.pending}
              disabled={dismissCtl.pending}
              label={t(BTW_COPY.dismissLabel)}
              onClick={handleDismiss}
            />
          )
        }
      />
    </div>
  )
}

function BtwParentDock({
  conversationId,
  composer,
}: {
  conversationId: number
  composer: ComposerController | undefined
}): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }): string => resolveLocalizedText(text, locale)

  const docState = usePluginSessionDocState<unknown>(BTW_SESSION_DOC, { conversationId })
  const pointer = parseBtwParentPointer(docState.data, conversationId)
  const conversations = useConversations()
  const btwConv = useConversation(pointer?.btwConversationId, {
    includeDetail: false,
    includeLive: false,
  })
  const btwSummary =
    btwConv.summary ??
    (pointer !== null ? conversations.find((c) => c.id === pointer.btwConversationId) : undefined)

  const askCtl = usePluginAction({
    notifyError: true,
    formatError: (err) =>
      btwActionFailedNotice('ask', err instanceof Error ? err.message : String(err), locale),
  })

  const handleCommand = useCallback(
    (meta?: ComposerCommandInvokeMeta): void => {
      const args = meta?.args?.trim() ?? ''
      if (args !== '') {
        if (askCtl.pending) return
        void askCtl.run(
          BTW_ACTION_ASK,
          { question: args, conversationId, keepOpen: true, wait: false },
          {
            conversationId,
            onSuccess: (res) => {
              const nextId = extractBtwConversationId(res)
              if (nextId !== undefined) {
                ctx.openConversationDrawer(nextId)
              }
            },
          },
        )
        return
      }

      if (pointer !== null && btwSummary !== undefined) {
        ctx.openConversationDrawer(pointer.btwConversationId)
        return
      }

      if (composer === undefined) return
      const draft = composer.draft
      if (draft.trim() === '') {
        composer.insertText('/btw ')
        return
      }
      if (draft.trimStart().startsWith('/btw')) {
        if (draft.trim() === '/btw' && !/\s$/.test(draft)) {
          composer.insertText(' ')
        } else {
          composer.insertText('')
        }
        return
      }
      ctx.notify(t(BTW_COPY.draftPreservedHint), 'info')
    },
    [askCtl, btwSummary, composer, conversationId, ctx, pointer, t],
  )

  useComposerCommand(BTW_COMMAND_ID, handleCommand)

  if (pointer === null || !shouldShowBtwParentTray(btwSummary)) {
    return null
  }

  return (
    <BtwParentTrayRow
      parentConversationId={conversationId}
      pointer={pointer}
      summary={btwSummary!}
    />
  )
}

export function BtwDockTray(props: Partial<ComposerScopeProps>): ReactNode {
  const ctx = usePluginContext()
  const conversationId = props.conversation?.id ?? ctx.conversationId
  const fallbackConv = useConversation(props.conversation === undefined ? conversationId : undefined, {
    includeDetail: false,
    includeLive: false,
  })
  if (conversationId === undefined) return null

  const conversation = props.conversation ?? fallbackConv.summary
  if (isBtwConversation(conversation)) {
    return <BtwSessionStrip conversationId={conversationId} composer={props.composer} />
  }
  return <BtwParentDock conversationId={conversationId} composer={props.composer} />
}
