/**
 * Composer-dock entry & attention-gated HUD (`COMPOSER_DOCK_SLOT`) for `builtin:btw`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ComposerScopeProps, ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Checkbox,
  DockTrayRow,
  HelmxIcon,
  IconButton,
  Input,
  PopoverContent,
  PopoverHeader,
  PopoverRoot,
  PopoverTrigger,
  formatStopwatchMs,
} from '@helmx/ui'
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
import { BTW_COPY, btwActionFailedNotice, btwTrayOpenAria, type BtwActionVerb } from './copy.ts'
import {
  btwParentTrayStatusLabel,
  btwParentTrayStatusLight,
  deriveBtwTraySnippet,
  extractBtwConversationId,
  extractLatestBtwReplyFromDetail,
  extractMarkdownChecklistItems,
  isBtwConversation,
  parseBtwParentPointer,
  parseBtwSessionState,
  parseBtwSlashArgs,
  resolveBtwCrossProfileId,
  shouldShowBtwParentTray,
} from './models.ts'
import {
  BTW_ACTION_ASK,
  BTW_ACTION_DISMISS,
  BTW_ACTION_JOIN,
  BTW_ACTION_KEEP,
  BTW_ACTION_STOP,
  BTW_COMMAND_ID,
  BTW_SESSION_DOC,
  type BtwSessionState,
} from './types.ts'

function useBtwAction(verb: BtwActionVerb) {
  const locale = usePluginLocale()
  return usePluginAction({
    notifyError: true,
    formatError: (err) => btwActionFailedNotice(verb, err instanceof Error ? err.message : String(err), locale),
  })
}

function useBtwAsk(conversationId: number): { ask: (rawArgs: string) => void; pending: boolean } {
  const ctx = usePluginContext()
  const askCtl = useBtwAction('ask')
  const ask = useCallback(
    (rawArgs: string): void => {
      const parsed = parseBtwSlashArgs(rawArgs)
      const payload: Record<string, unknown> = {
        question: parsed.question,
        conversationId,
        keepOpen: true,
        wait: false,
      }
      if (parsed.profileId !== undefined) payload['profileId'] = parsed.profileId
      void askCtl.run(BTW_ACTION_ASK, payload, {
        conversationId,
        onSuccess: (res) => {
          const nextId = extractBtwConversationId(res)
          if (nextId !== undefined) ctx.openConversationDrawer(nextId)
        },
      })
    },
    [askCtl, conversationId, ctx],
  )
  return { ask, pending: askCtl.pending }
}

function BtwJoinPopover({
  conversationId,
  crossProfileId,
  latestReply,
  disabled,
}: {
  conversationId: number
  crossProfileId?: string
  latestReply: string
  disabled: boolean
}): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const joinCtl = useBtwAction('join')
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const [dismissAfter, setDismissAfter] = useState(false)
  const [uncheckedIndices, setUncheckedIndices] = useState<ReadonlySet<number>>(() => new Set())

  const checklistItems = useMemo(() => extractMarkdownChecklistItems(latestReply), [latestReply])
  const hasChecklist = checklistItems.length > 0
  const selectedItems = useMemo(
    () => checklistItems.filter((_, index) => !uncheckedIndices.has(index)),
    [checklistItems, uncheckedIndices],
  )
  const canSubmit = !disabled && !joinCtl.pending && (!hasChecklist || selectedItems.length > 0)

  const handleOpenChange = (nextOpen: boolean): void => {
    setOpen(nextOpen)
    if (nextOpen) {
      setUncheckedIndices(new Set())
    }
  }

  const toggleItem = (index: number, checked: boolean): void => {
    setUncheckedIndices((prev) => {
      const next = new Set(prev)
      if (checked) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const handleSubmit = (): void => {
    if (!canSubmit) return
    const payload: Record<string, unknown> = { conversationId }
    const trimmedNote = note.trim()
    if (trimmedNote !== '') payload['note'] = trimmedNote
    if (hasChecklist && selectedItems.length < checklistItems.length) {
      payload['selected'] = selectedItems
    }
    if (dismissAfter) payload['dismiss'] = true

    void joinCtl.run(BTW_ACTION_JOIN, payload, {
      conversationId,
      onSuccess: () => {
        setOpen(false)
        setNote('')
        setDismissAfter(false)
        setUncheckedIndices(new Set())
        ctx.notify(t(BTW_COPY.joinSentNotice), 'info')
      },
    })
  }

  return (
    <PopoverRoot open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="secondary"
          size="xs"
          icon="corner-down-left"
          pending={joinCtl.pending}
          disabled={disabled || joinCtl.pending}
        >
          {t(BTW_COPY.joinBtn)}
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="btw-join-popover">
        <PopoverHeader
          title={t(BTW_COPY.joinPopoverTitle)}
          subtitle={t(hasChecklist ? BTW_COPY.joinPopoverSubtitle : BTW_COPY.joinPopoverPlainSubtitle)}
          trailing={crossProfileId !== undefined ? <Badge tone="accent" mono>{`@${crossProfileId}`}</Badge> : undefined}
          divider
        />
        <div className="btw-join-body flex-col gap-2">
          {hasChecklist ? (
            <div className="btw-join-checklist-section flex-col gap-1">
              <div className="flex-between text-xs text-muted">
                <span>{t(BTW_COPY.joinChecklistHeading)}</span>
                <span className="tabular-nums">{`${selectedItems.length}/${checklistItems.length}`}</span>
              </div>
              <div className="btw-join-checklist flex-col gap-1" tabIndex={0} role="region" aria-label={t(BTW_COPY.joinChecklistHeading)}>
                {checklistItems.map((item, idx) => (
                  <Checkbox
                    key={`${idx}:${item.slice(0, 32)}`}
                    checked={!uncheckedIndices.has(idx)}
                    onChange={(checked) => toggleItem(idx, checked)}
                    label={item}
                    className="btw-join-check-item"
                  />
                ))}
              </div>
              {selectedItems.length === 0 ? (
                <div className="btw-join-hint text-xs text-muted">{t(BTW_COPY.joinSelectNoneHint)}</div>
              ) : null}
            </div>
          ) : (
            <div className="btw-join-preview text-xs text-muted break-word">
              {latestReply.length <= 220 ? latestReply : `${latestReply.slice(0, 219).trimEnd()}…`}
            </div>
          )}

          <Input
            type="text"
            size="sm"
            value={note}
            placeholder={t(BTW_COPY.joinNotePlaceholder)}
            aria-label={t(BTW_COPY.joinNoteAria)}
            onChange={(ev) => setNote(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.nativeEvent?.isComposing || ev.keyCode === 229 || ev.nativeEvent?.keyCode === 229) return
              if (ev.key === 'Enter' && !ev.altKey && !ev.shiftKey && !ev.metaKey && !ev.ctrlKey && canSubmit) {
                ev.preventDefault()
                handleSubmit()
              }
            }}
          />

          <Checkbox
            checked={dismissAfter}
            onChange={setDismissAfter}
            label={t(BTW_COPY.joinDismissAfter)}
            className="btw-join-dismiss-opt"
          />

          <div className="btw-join-footer flex-row-sm">
            <div className="flex-1" />
            <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
              {t(BTW_COPY.joinCancelBtn)}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              icon="send"
              pending={joinCtl.pending}
              disabled={!canSubmit}
              onClick={handleSubmit}
            >
              {t(BTW_COPY.joinSubmitBtn)}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </PopoverRoot>
  )
}

function BtwSessionStrip({
  conversationId,
  conversation,
}: {
  conversationId: number
  conversation?: ConversationSummary
}): ReactNode {
  const t = usePluginTranslator()
  const docState = usePluginSessionDocState<unknown>(BTW_SESSION_DOC, { conversationId })
  const pointer = parseBtwSessionState(docState.data)
  const readOnly = pointer?.readOnly === true
  const btwConv = useConversation(conversationId, { includeDetail: false, includeLive: false })
  const summary = btwConv.summary ?? conversation
  const crossProfileId = resolveBtwCrossProfileId(pointer, undefined, summary?.profileId)
  const isIdle = summary !== undefined && summary.status !== 'working' && summary.status !== 'blocked'
  const latestReply = useMemo(() => extractLatestBtwReplyFromDetail(btwConv.detail, pointer), [btwConv.detail, pointer])
  const canJoin = isIdle && latestReply !== ''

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

  const hintText = t(
    readOnly
      ? BTW_COPY.sessionReadOnlyHint
      : crossProfileId !== undefined
        ? BTW_COPY.sessionCrossProfileHint
        : BTW_COPY.sessionTempHint,
  )

  return (
    <section className="btw-session-strip flex-between w-full text-sm" aria-label={t(BTW_COPY.sessionStripAria)}>
      <div className="flex-row flex-1 min-w-0">
        <HelmxIcon name="message-square" size={13} className="btw-session-strip-icon shrink-0" />
        {crossProfileId !== undefined ? (
          <Badge tone="accent" mono className="btw-profile-badge shrink-0">
            {`@${crossProfileId}`}
          </Badge>
        ) : null}
        <span className="truncate" title={hintText}>{hintText}</span>
      </div>
      <div className="flex-row-sm shrink-0">
        {canJoin ? (
          <BtwJoinPopover
            conversationId={conversationId}
            crossProfileId={crossProfileId}
            latestReply={latestReply}
            disabled={busy}
          />
        ) : null}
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
  parentProfileId,
  pointer,
  summary,
}: {
  parentConversationId: number
  parentProfileId?: string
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
  const crossProfileId = resolveBtwCrossProfileId(pointer, parentProfileId, summary.profileId)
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
        badge={crossProfileId !== undefined ? <Badge tone="accent" mono>{`@${crossProfileId}`}</Badge> : undefined}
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

function BtwParentDock({
  conversationId,
  parentProfileId,
}: {
  conversationId: number
  parentProfileId?: string
}): ReactNode {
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
  return (
    <BtwParentTrayRow
      parentConversationId={conversationId}
      parentProfileId={parentProfileId}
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
  return isBtwConversation(conversation) ? (
    <BtwSessionStrip conversationId={conversationId} conversation={conversation} />
  ) : (
    <BtwParentDock conversationId={conversationId} parentProfileId={conversation?.profileId} />
  )
}
