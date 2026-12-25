/**
 * Composer-dock entry & attention-gated HUD (`COMPOSER_DOCK_SLOT`) for `builtin:btw`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ComposerScopeProps, ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, Checkbox, DockTrayRow, HelmxIcon, IconButton, Input, ModalDialog, Stack, formatStopwatchMs,
} from '@helmx/ui'
import {
  ConversationActivityLine, MarkdownView, truncateText, useComposerCommand, useConversation, useConversations, usePluginAction, usePluginContext,
  usePluginLocale, usePluginSessionDocState, usePluginTranslator, useSharedNowMs,
  type ComposerCommandInvokeMeta,
} from '@helmx/plugin-client'
import { BTW_COPY, btwActionFailedNotice, btwJoinSelectedCountLabel, btwTrayOpenAria, btwTurnLabel, type BtwActionVerb } from './copy.ts'
import {
  btwInterruptionHint, btwParentTrayStatusLabel, btwParentTrayStatusLight, deriveBtwTraySnippet, extractBtwConversationId,
  isBtwConversation, parseBtwParentPointer, parseBtwSessionState, parseBtwSlashArgs, resolveBtwCrossProfileId, shouldShowBtwParentTray,
} from './models.ts'
import {
  BTW_ACTION_ASK, BTW_ACTION_DISMISS, BTW_ACTION_JOIN, BTW_ACTION_KEEP, BTW_ACTION_STOP, BTW_ACTION_TURNS,
  BTW_COMMAND_ID, BTW_SESSION_DOC, type BtwSessionState, type BtwTurn, type BtwTurnsOutput,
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
  const ask = useCallback((rawArgs: string): void => {
    const parsed = parseBtwSlashArgs(rawArgs)
    const payload: Record<string, unknown> = { question: parsed.question, conversationId, keepOpen: true, wait: false }
    if (parsed.profileId !== undefined) payload['profileId'] = parsed.profileId
    void askCtl.run(BTW_ACTION_ASK, payload, {
      conversationId,
      onSuccess: (res) => { const nextId = extractBtwConversationId(res); if (nextId !== undefined) ctx.openConversationInSplit(nextId) },
    })
  }, [askCtl, conversationId, ctx])
  return { ask, pending: askCtl.pending }
}

function TurnAnswer({ answer, conversationId }: { answer: string; conversationId: number }) {
  const t = usePluginTranslator()
  const [expanded, setExpanded] = useState(false)
  const preview = truncateText(answer, 180, { trimEnd: true })
  return <div className="btw-answer text-sm break-word">
    {expanded || answer === preview
      ? <MarkdownView text={answer} conversationId={conversationId} />
      : <div className="text-muted">{preview}</div>}
    {answer !== preview && <Button size="xs" variant="inline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {t(expanded ? BTW_COPY.joinCollapse : BTW_COPY.joinExpand)}
    </Button>}
  </div>
}

function BtwJoinButton({ conversationId, crossProfileId, disabled }: { conversationId: number; crossProfileId?: string; disabled: boolean }) {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const locale = usePluginLocale()
  const list = useBtwAction('turns')
  const join = usePluginAction()
  const [turns, setTurns] = useState<BtwTurn[]>()
  const [selected, setSelected] = useState<number[]>([])
  const [note, setNote] = useState('')
  const [dismiss, setDismiss] = useState(false)
  const canSubmit = !disabled && !join.pending && selected.length > 0
  const open = () => void list.run<BtwTurnsOutput>(BTW_ACTION_TURNS, { conversationId }, {
    conversationId,
    onSuccess: result => {
      const last = result.turns.at(-1)
      if (!last) { ctx.notify(t(BTW_COPY.joinEmpty), 'info'); return }
      join.clearError()
      setDismiss(false)
      setTurns(result.turns)
      setSelected([last.id])
    },
  })
  const submit = () => {
    if (!canSubmit) return
    void join.run(BTW_ACTION_JOIN, {
      conversationId, turnIds: selected, ...(note.trim() ? { note: note.trim() } : {}), ...(dismiss ? { dismiss } : {}),
    }, {
      conversationId,
      onSuccess: () => {
        setTurns(undefined); setNote(''); setDismiss(false)
        ctx.notify(t(BTW_COPY.joinSentNotice), 'info')
      },
    })
  }
  return <>
    <Button variant="secondary" size="xs" icon="corner-down-left" pending={list.pending} disabled={disabled || list.pending} onClick={open}>
      {t(BTW_COPY.joinBtn)}
    </Button>
    {turns && <ModalDialog open fullscreenOnMobile title={t(BTW_COPY.joinTitle)} description={t(BTW_COPY.joinDescription)}
      titleExtra={crossProfileId && <Badge tone="accent" mono>{`@${crossProfileId}`}</Badge>}
      onClose={() => setTurns(undefined)} closeDisabled={join.pending} onSubmit={canSubmit ? submit : undefined}
      footer={<>
        <Button variant="ghost" size="sm" disabled={join.pending} onClick={() => setTurns(undefined)}>{t(BTW_COPY.joinCancelBtn)}</Button>
        <Button variant="primary" size="sm" icon="send" pending={join.pending} disabled={!canSubmit} onClick={submit}>
          {t(BTW_COPY.joinSubmitBtn)} {btwJoinSelectedCountLabel(selected.length, locale)}
        </Button>
      </>}>
      <Stack gap="md">
        <div>{turns.toReversed().map((turn, i) => <div key={turn.id} className="btw-turn flex-col gap-1">
          <Checkbox className="btw-question" checked={selected.includes(turn.id)} disabled={join.pending}
            onChange={checked => setSelected(prev => checked ? [...prev, turn.id] : prev.filter(id => id !== turn.id))}
            label={<><span className="text-muted">{btwTurnLabel(turns.length - i, locale)} · </span>{turn.question || t(BTW_COPY.joinNoText)}</>} />
          <TurnAnswer conversationId={conversationId} answer={turn.answer} />
        </div>)}</div>
        <Input value={note} disabled={join.pending} placeholder={t(BTW_COPY.joinNotePlaceholder)} aria-label={t(BTW_COPY.joinNoteAria)} onChange={e => setNote(e.target.value)} />
        <Checkbox checked={dismiss} disabled={join.pending} onChange={setDismiss} label={t(BTW_COPY.joinDismissAfter)} />
        {join.error && <Callout tone="err">{join.error}</Callout>}
      </Stack>
    </ModalDialog>}
  </>
}

function BtwSessionStrip({ conversationId, conversation }: { conversationId: number; conversation?: ConversationSummary }): ReactNode {
  const t = usePluginTranslator()
  const docState = usePluginSessionDocState<unknown>(BTW_SESSION_DOC, { conversationId })
  const pointer = parseBtwSessionState(docState.data)
  const btwConv = useConversation(conversationId, { includeDetail: false, includeLive: false })
  const summary = btwConv.summary ?? conversation
  const crossProfileId = resolveBtwCrossProfileId(pointer, undefined, summary?.profileId)
  const interruption = btwInterruptionHint(pointer, summary)
  const canJoin = pointer !== null && summary && summary.status !== 'working' && summary.status !== 'blocked' &&
    summary.completionSeq > (interruption || summary.status === 'error' ? 1 : 0)

  const { ask, pending: askPending } = useBtwAsk(conversationId)
  const keepCtl = useBtwAction('keep')
  const dismissCtl = useBtwAction('dismiss')
  const busy = keepCtl.pending || dismissCtl.pending

  useComposerCommand(BTW_COMMAND_ID, useCallback((meta?: ComposerCommandInvokeMeta): boolean | void => {
    const args = meta?.args?.trim() ?? ''
    if (args === '') return false
    if (!askPending) ask(args)
  }, [ask, askPending]))

  const sessionHint = pointer?.readOnly ? BTW_COPY.sessionReadOnlyHint : crossProfileId !== undefined ? BTW_COPY.sessionCrossProfileHint : BTW_COPY.sessionTempHint
  const hintText = t(interruption ?? (summary?.status === 'error' ? BTW_COPY.statusError : sessionHint))

  return (
    <section data-interrupted={interruption ? true : undefined} className="btw-session-strip flex-between w-full text-sm" aria-label={t(BTW_COPY.sessionStripAria)}>
      <div className="flex-row flex-1 min-w-0">
        <HelmxIcon name="message-square" size={13} className="btw-session-strip-icon shrink-0" />
        {crossProfileId !== undefined && !interruption ? <Badge tone="accent" mono className="btw-profile-badge">{`@${crossProfileId}`}</Badge> : null}
        <span className="truncate" role="status" title={summary?.status === 'error' ? summary.lastError ?? hintText : hintText}>{hintText}</span>
      </div>
      <div className="flex-row-sm shrink-0">
        {canJoin ? <BtwJoinButton key={conversationId} conversationId={conversationId} crossProfileId={crossProfileId} disabled={busy} /> : null}
        <Button type="button" variant="secondary" size="xs" pending={keepCtl.pending} disabled={busy} onClick={() => { if (!busy) void keepCtl.run(BTW_ACTION_KEEP, { conversationId }, { conversationId }) }}>
          {t(BTW_COPY.keepBtn)}
        </Button>
        <Button type="button" variant="ghost" size="xs" pending={dismissCtl.pending} disabled={busy} onClick={() => { if (!busy) void dismissCtl.run(BTW_ACTION_DISMISS, { conversationId }, { conversationId }) }}>
          {t(BTW_COPY.dismissBtn)}
        </Button>
      </div>
    </section>
  )
}

function BtwParentTrayRow(props: { parentConversationId: number; parentProfileId?: string; pointer: BtwSessionState; summary: ConversationSummary }): ReactNode {
  const { parentConversationId, parentProfileId, pointer, summary } = props
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  const isWorking = summary.status === 'working'
  const isBlocked = summary.status === 'blocked'
  const isError = summary.status === 'error'
  const isRunning = isWorking || isBlocked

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
  const activeCtl = isRunning ? stopCtl : dismissCtl
  const activeAction = isRunning ? BTW_ACTION_STOP : BTW_ACTION_DISMISS
  const interruption = btwInterruptionHint(pointer, summary)
  const snippet = isRunning ? undefined : deriveBtwTraySnippet(pointer, summary, locale)
  const crossProfileId = resolveBtwCrossProfileId(pointer, parentProfileId, summary.profileId)
  const rootClass = isBlocked ? 'dock-tray btw-dock-tray dock-tray-warn' : isError ? 'dock-tray btw-dock-tray btw-dock-error' : 'dock-tray btw-dock-tray'

  return (
    <div className={rootClass} role="region" aria-label={t(BTW_COPY.trayRegionAria)} data-status={summary.status}>
      <DockTrayRow
        classPrefix="btw-tray"
        status={interruption ? 'aborted' : btwParentTrayStatusLight(summary)}
        statusLabel={interruption ? t(interruption) : btwParentTrayStatusLabel(summary, locale)}
        title={t(BTW_COPY.trayTitle)}
        badge={crossProfileId !== undefined ? <Badge tone="accent" mono>{`@${crossProfileId}`}</Badge> : undefined}
        elapsed={isWorking && nowMs !== undefined ? formatStopwatchMs(Math.max(0, nowMs - turnStartedAt)) : undefined}
        live={isRunning ? (
          <ConversationActivityLine conversationId={pointer.btwConversationId} status={isBlocked ? 'blocked' : 'working'} className="dock-tray-row-live" />
        ) : <span className="dock-tray-row-live" title={snippet}>{snippet}</span>}
        onOpen={() => ctx.openConversationInSplit(pointer.btwConversationId)}
        openAriaLabel={btwTrayOpenAria(interruption ? `${t(interruption)} · ${pointer.question}` : pointer.question, locale)}
        actions={
          <IconButton
            type="button" variant="ghost" size="xs" icon={isRunning ? 'square' : 'x'} className="dock-tray-row-abort"
            pending={activeCtl.pending} disabled={activeCtl.pending} label={t(isRunning ? BTW_COPY.stopLabel : BTW_COPY.dismissLabel)}
            onClick={() => { if (!activeCtl.pending) void activeCtl.run(activeAction, { conversationId: parentConversationId }, { conversationId: parentConversationId }) }}
          />
        }
      />
    </div>
  )
}

function BtwParentDock({ conversationId, parentProfileId }: { conversationId: number; parentProfileId?: string }): ReactNode {
  const ctx = usePluginContext()
  const docState = usePluginSessionDocState<unknown>(BTW_SESSION_DOC, { conversationId })
  const pointer = parseBtwParentPointer(docState.data, conversationId)
  const conversations = useConversations()
  const btwConv = useConversation(pointer?.btwConversationId, { includeDetail: false, includeLive: false })
  const btwSummary = btwConv.summary ?? (pointer !== null ? conversations.find((c) => c.id === pointer.btwConversationId) : undefined)
  const { ask, pending: askPending } = useBtwAsk(conversationId)

  useComposerCommand(BTW_COMMAND_ID, useCallback((meta?: ComposerCommandInvokeMeta): boolean | void => {
    const args = meta?.args?.trim() ?? ''
    if (args !== '') { if (!askPending) ask(args); return }
    if (pointer !== null && btwSummary !== undefined) { ctx.openConversationInSplit(pointer.btwConversationId); return }
    return false
  }, [ask, askPending, btwSummary, ctx, pointer]))

  if (pointer === null || !shouldShowBtwParentTray(btwSummary, pointer)) return null
  return <BtwParentTrayRow parentConversationId={conversationId} parentProfileId={parentProfileId} pointer={pointer} summary={btwSummary!} />
}

export function BtwDockTray(props: Partial<ComposerScopeProps>): ReactNode {
  const ctx = usePluginContext()
  const conversationId = props.conversation?.id ?? ctx.conversationId
  const fallbackConv = useConversation(props.conversation === undefined ? conversationId : undefined, { includeDetail: false, includeLive: false })
  if (conversationId === undefined) return null
  const conversation = props.conversation ?? fallbackConv.summary
  return isBtwConversation(conversation)
    ? <BtwSessionStrip conversationId={conversationId} conversation={conversation} />
    : <BtwParentDock conversationId={conversationId} parentProfileId={conversation?.profileId} />
}
