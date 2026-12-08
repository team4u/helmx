/**
 * Composer-dock entry & attention-gated HUD (`COMPOSER_DOCK_SLOT`) for `builtin:btw`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ComposerScopeProps, ConversationSummary } from '@helmx/protocol/browser'
import { Button, DockTrayRow, HelmxIcon, IconButton, formatStopwatchMs } from '@helmx/ui'
import {
  useComposerCommand,
  useConversation,
  useConversations,
  usePluginAction,
  usePluginContext,
  usePluginLocale,
  usePluginSessionDocState,
  usePluginTranslator,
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

function useBtwAction(verb: 'ask' | 'stop' | 'dismiss' | 'keep') {
  const locale = usePluginLocale()
  return usePluginAction({
    notifyError: true,
    formatError: (err) => btwActionFailedNotice(verb, err instanceof Error ? err.message : String(err), locale),
  })
}

function useBtwAsk(conversationId: number): { ask: (question: string) => void; pending: boolean } {
  const ctx = usePluginContext()
  const askCtl = useBtwAction('ask')
  const ask = useCallback(
    (question: string): void => {
      void askCtl.run(
        BTW_ACTION_ASK,
        { question, conversationId, keepOpen: true, wait: false },
        {
          conversationId,
          onSuccess: (res) => {
            const nextId = extractBtwConversationId(res)
            if (nextId !== undefined) ctx.openConversationDrawer(nextId)
          },
        },
      )
    },
    [askCtl, conversationId, ctx],
  )
  return { ask, pending: askCtl.pending }
}

function BtwSessionStrip({ conversationId }: { conversationId: number }): ReactNode {
  const t = usePluginTranslator()
  const docState = usePluginSessionDocState<unknown>(BTW_SESSION_DOC, { conversationId })
  const readOnly = parseBtwSessionState(docState.data)?.readOnly === true

  const { ask, pending: askPending } = useBtwAsk(conversationId)
  const keepCtl = useBtwAction('keep')
  const dismissCtl = useBtwAction('dismiss')
  const busy = keepCtl.pending || dismissCtl.pending

  useComposerCommand(
    BTW_COMMAND_ID,
    useCallback(
      (meta?: ComposerCommandInvokeMeta): boolean | void => {
        const args = meta?.args?.trim() ?? ''
        if (args === '') return false
        if (!askPending) ask(args)
      },
      [ask, askPending],
    ),
  )

  const hintText = t(readOnly ? BTW_COPY.sessionReadOnlyHint : BTW_COPY.sessionTempHint)

  return (
    <section className="btw-session-strip flex-between w-full text-sm" aria-label={t(BTW_COPY.sessionStripAria)}>
      <div className="flex-row flex-1 min-w-0">
        <HelmxIcon name="message-square" size={13} className="btw-session-strip-icon shrink-0" />
        <span className="truncate" title={hintText}>{hintText}</span>
      </div>
      <div className="flex-row-sm shrink-0">
        <Button
          type="button"
          variant="secondary"
          size="xs"
          pending={keepCtl.pending}
          disabled={busy}
          onClick={() => {
            if (!busy) void keepCtl.run(BTW_ACTION_KEEP, { conversationId }, { conversationId })
          }}
        >
          {t(BTW_COPY.keepBtn)}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          pending={dismissCtl.pending}
          disabled={busy}
          onClick={() => {
            if (!busy) void dismissCtl.run(BTW_ACTION_DISMISS, { conversationId }, { conversationId })
          }}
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
  const t = usePluginTranslator()

  const isWorking = summary.status === 'working'
  const isBlocked = summary.status === 'blocked'
  const isError = summary.status === 'error'
  const isRunning = isWorking || isBlocked

  const { live } = useConversation(pointer.btwConversationId, { includeDetail: false, includeLive: isWorking })
  const nowMs = useSharedNowMs(isWorking)

  const [turnStartedAt, setTurnStartedAt] = useState<number>(pointer.startedAt)
  const prevTurnRef = useRef({ pointerId: pointer.id, wasWorking: isWorking })
  useEffect(() => {
    const prev = prevTurnRef.current
    if (prev.pointerId !== pointer.id) setTurnStartedAt(pointer.startedAt)
    else if (isWorking && !prev.wasWorking) setTurnStartedAt(Date.now())
    prevTurnRef.current = { pointerId: pointer.id, wasWorking: isWorking }
  }, [isWorking, pointer.id, pointer.startedAt])

  const stopCtl = useBtwAction('stop')
  const dismissCtl = useBtwAction('dismiss')

  const elapsed = isWorking && nowMs !== undefined ? formatStopwatchMs(Math.max(0, nowMs - turnStartedAt)) : undefined
  const snippet = deriveBtwTraySnippet(pointer, summary, live, locale)
  const rootClass = isBlocked
    ? 'dock-tray btw-dock-tray dock-tray-warn'
    : isError
      ? 'dock-tray btw-dock-tray btw-dock-error'
      : 'dock-tray btw-dock-tray'

  const activeCtl = isRunning ? stopCtl : dismissCtl
  const activeAction = isRunning ? BTW_ACTION_STOP : BTW_ACTION_DISMISS

  return (
    <div className={rootClass} role="region" aria-label={t(BTW_COPY.trayRegionAria)} data-status={summary.status}>
      <DockTrayRow
        classPrefix="btw-tray"
        status={btwParentTrayStatusLight(summary)}
        statusLabel={btwParentTrayStatusLabel(summary, locale)}
        title={t(BTW_COPY.trayTitle)}
        elapsed={elapsed}
        live={<span className="dock-tray-row-live" title={snippet}>{snippet}</span>}
        onOpen={() => ctx.openConversationDrawer(pointer.btwConversationId)}
        openAriaLabel={btwTrayOpenAria(pointer.question, locale)}
        actions={
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            icon={isRunning ? 'square' : 'x'}
            className="dock-tray-row-abort"
            pending={activeCtl.pending}
            disabled={activeCtl.pending}
            label={t(isRunning ? BTW_COPY.stopLabel : BTW_COPY.dismissLabel)}
            onClick={() => {
              if (!activeCtl.pending) {
                void activeCtl.run(activeAction, { conversationId: parentConversationId }, { conversationId: parentConversationId })
              }
            }}
          />
        }
      />
    </div>
  )
}

function BtwParentDock({ conversationId }: { conversationId: number }): ReactNode {
  const ctx = usePluginContext()
  const docState = usePluginSessionDocState<unknown>(BTW_SESSION_DOC, { conversationId })
  const pointer = parseBtwParentPointer(docState.data, conversationId)
  const conversations = useConversations()
  const btwConv = useConversation(pointer?.btwConversationId, { includeDetail: false, includeLive: false })
  const btwSummary =
    btwConv.summary ?? (pointer !== null ? conversations.find((c) => c.id === pointer.btwConversationId) : undefined)

  const { ask, pending: askPending } = useBtwAsk(conversationId)

  useComposerCommand(
    BTW_COMMAND_ID,
    useCallback(
      (meta?: ComposerCommandInvokeMeta): boolean | void => {
        const args = meta?.args?.trim() ?? ''
        if (args !== '') {
          if (!askPending) ask(args)
          return
        }
        if (pointer !== null && btwSummary !== undefined) {
          ctx.openConversationDrawer(pointer.btwConversationId)
          return
        }
        return false
      },
      [ask, askPending, btwSummary, ctx, pointer],
    ),
  )

  if (pointer === null || !shouldShowBtwParentTray(btwSummary)) return null
  return <BtwParentTrayRow parentConversationId={conversationId} pointer={pointer} summary={btwSummary!} />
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
  return isBtwConversation(conversation) ? (
    <BtwSessionStrip conversationId={conversationId} />
  ) : (
    <BtwParentDock conversationId={conversationId} />
  )
}
