/**
 * Card runtime for builtin:json-render: owns `$data` / `$state` / `$result`, per-control pending / success /
 * error, late-result ordering, secret-safe failures, and the user-triggered refresh. `JsonCardView` is the
 * single implementation of the card; `index.tsx` (chat code block) and the workbench panel both render it.
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import type { UiNoticeLevel } from '@helmx/protocol/browser'
import { Callout } from '@helmx/ui'
import { usePluginContext, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { isDegradedNode, normalizeSpec, type NormalizedSpecNode } from './spec-normalize.ts'
import { resolveRefreshDirective, resolveSpecAction, type ResolvedSpecDirective } from './spec-action.ts'
import { JR_COPY, jrTr } from './copy.ts'
import type { EvalScope } from './evaluator.ts'
import { CardModalFeedbackContext, isSafeStateKey, type SpecActionOutcome, type SpecRenderContext } from './primitive-context.ts'
import {
  applyDispatchOutcome, buildInitialScope, safeActionError, scopeWith, SequenceGate, setStatus, writeState,
  type StateMap, type StatusMap,
} from './card-runtime.ts'
import { SpecNodeList } from './spec-primitives.tsx'
import { downloadExport, serializeExport } from './data-export.ts'

const SUCCEED_CONFIRM_MS = 1_500

/** Toolbar-facing refresh state published to the card shell. */
export interface CardRefreshState {
  /** A valid root `refresh` directive exists (the shell shows the button only then). */
  available: boolean
  refreshing: boolean
  error?: string
}

export interface JsonCardViewProps {
  /** Parsed spec object (model-authored, untrusted). */
  spec: Record<string, unknown>
  /** Raw source; the card only forwards it to the shell, it never re-parses it. */
  code?: string
  conversationId?: number
  chrome?: 'standalone' | 'embedded'
  /** Document-editor preview: every action entry is refused by the runtime (not only disabled controls). */
  readOnlyPreview?: boolean
  /** Workbench injection: initial `$state` (safe top-level keys only; overrides the root `state` object). */
  initialState?: Record<string, unknown>
  /** Reports `$state` after every successful write; the workbench persists only these user-bound parameters. */
  onStateChange?: (state: StateMap) => void
  /** Publishes refresh availability / progress / error so the shell toolbar can render a Refresh button. */
  onRefreshStateChange?: (state: CardRefreshState) => void
  /** Imperative refresh for the shell toolbar; `null` when the spec declares no usable `refresh`. */
  refreshHandleRef?: MutableRefObject<(() => Promise<boolean>) | null>
}

export function JsonCardView({
  spec, conversationId, chrome = 'standalone', readOnlyPreview = false, initialState, onStateChange,
  onRefreshStateChange, refreshHandleRef,
}: JsonCardViewProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  // Initial scope is captured once per spec identity: the root `data` never changes, `state`/`result` start
  // from the spec (the workbench `initialState` overrides `state`). Later prop changes must not reset user state.
  const initial = useMemo(() => buildInitialScope(spec, initialState), [spec, initialState])
  const initialStateMap = initial['$state'] as StateMap
  const data = initial['$data'] as StateMap

  const [state, setState] = useState<StateMap>(initialStateMap)
  const [result, setResult] = useState<StateMap>(initial['$result'] as StateMap)
  const [snapshotAt, setSnapshotAt] = useState<string | undefined>(undefined)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | undefined>(undefined)
  const [statusMap, setStatusMap] = useState<StatusMap>({})

  const inlineFeedback = useContext(CardModalFeedbackContext)
  const [notice, setNotice] = useState<{ message: string; tone: UiNoticeLevel }>()
  const mountedRef = useRef(true)
  const notify = useCallback((message: string, tone: UiNoticeLevel = 'info'): void => {
    if (inlineFeedback && mountedRef.current) setNotice({ message, tone })
    else ctx.notify(message, tone)
  }, [ctx, inlineFeedback])
  const inflightRef = useRef(new Set<string>())
  const refreshInflightRef = useRef(false)
  const gateRef = useRef(new SequenceGate())
  const lastFailedRef = useRef(new Map<string, { raw: unknown; scope: EvalScope }>())
  const succeedTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  // Latest values for async callbacks without re-creating `dispatch` (primitives hold it in props).
  const liveRef = useRef({ state, result, locale, conversationId, readOnlyPreview })
  liveRef.current = { state, result, locale, conversationId, readOnlyPreview }

  useEffect(() => {
    mountedRef.current = true
    const timers = succeedTimersRef.current
    return () => {
      mountedRef.current = false
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [])

  // Workbench sync: report `$state` only (never `$result`, never `$data`), after every successful write.
  useEffect(() => { onStateChange?.(state) }, [state]) // eslint-disable-line react-hooks/exhaustive-deps

  const scope: EvalScope = useMemo(() => scopeWith(data, state, result), [data, state, result])

  const markSucceeded = useCallback((key: string): void => {
    if (!mountedRef.current) return
    setStatusMap((prev) => setStatus(prev, key, { pending: false, succeeded: true }))
    const existing = succeedTimersRef.current.get(key)
    if (existing !== undefined) clearTimeout(existing)
    succeedTimersRef.current.set(key, setTimeout(() => {
      succeedTimersRef.current.delete(key)
      if (mountedRef.current) setStatusMap((prev) => setStatus(prev, key, { succeeded: false }))
    }, SUCCEED_CONFIRM_MS))
  }, [])

  /** Records a failure for inline display. Secret-bearing scopes are never kept for generic retry (#73). */
  const fail = useCallback((key: string, raw: unknown, actionScope: EvalScope, message: string, retainForRetry: boolean): void => {
    if (retainForRetry) lastFailedRef.current.set(key, { raw, scope: actionScope })
    else lastFailedRef.current.delete(key)
    if (!mountedRef.current) return
    setStatusMap((prev) => setStatus(prev, key, { pending: false, succeeded: false, error: message }))
  }, [])

  /** Shared dispatch core. Never throws; every failure becomes the outcome and an inline error. */
  const dispatch = useCallback(async (raw: unknown, actionScope: EvalScope, pendingKey: string, showInlineError = true): Promise<SpecActionOutcome> => {
    const live = liveRef.current
    if (live.readOnlyPreview) {
      notify(t(JR_COPY.previewReadonly), 'info')
      return { ok: false, error: t(JR_COPY.previewReadonly) }
    }
    if (inflightRef.current.has(pendingKey)) return { ok: false, error: 'inflight' }
    // A control may mark its own value as secret via the reserved `$secret` scope flag (runtime-owned key,
    // unreachable from spec expressions since the evaluator only resolves `$`-prefixed paths the scope owns).
    const carriesSecret = actionScope['$secret'] === true
    const reportFailure = (message: string, tone: 'warning' | 'error', retainForRetry = false): SpecActionOutcome => {
      if (showInlineError) fail(pendingKey, raw, actionScope, message, retainForRetry)
      else {
        if (mountedRef.current) setStatusMap((prev) => setStatus(prev, pendingKey, { pending: false, succeeded: false }))
        notify(message, tone)
      }
      return { ok: false, error: message }
    }
    let resolved: ReturnType<typeof resolveSpecAction>
    try {
      resolved = resolveSpecAction(raw, actionScope, live.conversationId, live.locale)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const text = jrTr(live.locale, `Invalid declarative action: ${msg}`, `声明式动作无效：${msg}`)
      return reportFailure(text, 'warning')
    }
    if (resolved.kind === 'invalid') {
      // Directive errors are declaration mistakes (never payload echoes); surface them verbatim.
      const text = jrTr(live.locale, `Invalid declarative action: ${resolved.message}`, `声明式动作无效：${resolved.message}`)
      return reportFailure(text, 'warning')
    }
    const secret = carriesSecret || resolved.secret === true
    // #38 / #73: a secret value may only travel as the input of a `helmx:action` (server-side schema + secret
    // stash). Any other directive would copy it into the conversation / state / a file where no redaction can
    // retract it, so those are refused outright rather than merely masked.
    if (secret && resolved.kind !== 'action') {
      const text = jrTr(live.locale,
        `Refused: a secret value can only be submitted through helmx:action (got ${resolved.kind === 'send' ? 'helmx:send' : resolved.kind})`,
        `已拒绝：secret 值只能经 helmx:action 提交（当前为 ${resolved.kind === 'send' ? 'helmx:send' : resolved.kind}）`)
      return reportFailure(text, 'warning')
    }

    inflightRef.current.add(pendingKey)
    const seq = gateRef.current.issue()
    // Results for the same `resultKey` share a slot so a slow earlier refresh cannot clobber a newer one.
    const slot = resolved.kind === 'action' && resolved.resultKey !== undefined ? `result:${resolved.resultKey}` : pendingKey
    lastFailedRef.current.delete(pendingKey)
    if (mountedRef.current) setStatusMap((prev) => setStatus(prev, pendingKey, { pending: true, succeeded: false, error: undefined }))

    let outcome: SpecActionOutcome
    try {
      if (resolved.kind === 'action') {
        // Real host path: the server validates `input` against the action schema and enforces permissions.
        const output = await ctx.callAction(resolved.actionId, resolved.input, {
          ...(resolved.pluginId !== undefined ? { pluginId: resolved.pluginId } : {}),
          ...(live.conversationId !== undefined ? { conversationId: live.conversationId } : {}),
        })
        outcome = { ok: true, result: output }
      } else if (resolved.kind === 'open') {
        if (resolved.target.startsWith('artifact:')) ctx.openArtifact(resolved.target.slice(9))
        else if (resolved.split) ctx.openSplitScreen(resolved.target)
        else ctx.openScreen(resolved.target)
        outcome = { ok: true }
      } else if (resolved.kind === 'send') {
        await ctx.submitInput(resolved.text, {
          conversationId: resolved.conversationId,
          ...(resolved.whenBusy !== undefined ? { whenBusy: resolved.whenBusy } : {}),
        })
        outcome = { ok: true }
      } else if (resolved.kind === 'export') {
        // Client-only: serialize with @data's budgets and download. Never touches the host or `$state`/`$result`.
        const exported = serializeExport(resolved.data, {
          format: resolved.format, locale,
          ...(resolved.filename !== undefined ? { filename: resolved.filename } : {}),
          ...(resolved.title !== undefined ? { title: resolved.title } : {}),
          ...(resolved.columns !== undefined ? { columns: resolved.columns } : {}),
        })
        downloadExport(exported)
        outcome = { ok: true, result: { format: exported.format, filename: exported.filename, rowCount: exported.rowCount } }
      } else {
        outcome = { ok: true }
      }
    } catch (error) {
      // #38: a secret-bearing failure must not echo the payload (host validation errors quote the value).
      outcome = { ok: false, error: safeActionError(error, secret, jrTr(live.locale, 'Request failed', '请求失败')) }
    }
    if (outcome.ok && resolved.kind === 'export' && typeof outcome.result === 'object' && outcome.result !== null) {
      const info = outcome.result as { filename: string; rowCount: number }
      notify(jrTr(live.locale, `Exported ${info.rowCount} rows to ${info.filename}`, `已导出 ${info.rowCount} 行到 ${info.filename}`), 'success')
    }

    inflightRef.current.delete(pendingKey)
    if (!mountedRef.current) return outcome

    const next = applyDispatchOutcome({ directive: resolved, outcome, seq, slot, state: liveRef.current.state, result: liveRef.current.result, initialState: initialStateMap, gate: gateRef.current })
    if (outcome.ok && next.applied) {
      if (next.state !== liveRef.current.state) setState(next.state)
      if (next.result !== liveRef.current.result) setResult(next.result)
      if (next.snapshotAt !== undefined) setSnapshotAt(next.snapshotAt)
      markSucceeded(pendingKey)
      if (resolved.kind === 'action' && liveRef.current.conversationId !== undefined) {
        notify(jrTr(liveRef.current.locale, `Action request submitted: ${resolved.actionId}`, `动作请求已提交：${resolved.actionId}`), 'info')
      } else if (resolved.kind === 'send') {
        const current = liveRef.current
        notify(resolved.conversationId === current.conversationId
          ? (secret ? jrTr(current.locale, 'Card command sent', '已发送卡片指令') : jrTr(current.locale, `Card command sent: ${resolved.text}`, `已发送卡片指令：${resolved.text}`))
          : jrTr(current.locale, `Sent to conversation #${resolved.conversationId}`, `已发送到会话 #${resolved.conversationId}`), 'info')
      }
    } else if (!outcome.ok && outcome.error !== 'inflight') {
      // A secret scope must not sit in the retry map: the user re-submits from the control's current value.
      return reportFailure(outcome.error, 'error', !secret)
    } else if (outcome.ok && !next.applied && next.error !== undefined) {
      // The host call succeeded but the result could not be stored (oversized): say so instead of pretending.
      return reportFailure(next.error, 'error')
    }
    return outcome
  }, [ctx, initialStateMap, markSucceeded, fail, notify, t])

  const runAction = useCallback((raw: unknown, actionScope: EvalScope, pendingKey: string, feedback?: 'inline'): void => {
    void dispatch(raw, actionScope, pendingKey, feedback === 'inline')
  }, [dispatch])

  const retryActionFor = useCallback((pendingKey: string): (() => void) | undefined => {
    const last = lastFailedRef.current.get(pendingKey)
    // Defensive: never replay a scope that carries a secret (such entries are not stored; this guards the invariant).
    if (last === undefined || last.scope['$secret'] === true) return
    return () => { void dispatch(last.raw, last.scope, pendingKey) }
  }, [dispatch])

  /** Toolbar refresh (#38): user click only; writes `$result.<resultKey>` and the snapshot time in place.
   *  Goes through the same sequence gate as button dispatches so a slow refresh never clobbers a newer result. */
  const refresh = useCallback(async (): Promise<boolean> => {
    // Read-only preview: the workbench toolbar calls this handle directly (bypassing the primitives' disabled UI),
    // so this is the runtime gate's real entry point. Refuse with the same notice `dispatch` uses — never silent.
    if (liveRef.current.readOnlyPreview) { notify(t(JR_COPY.previewReadonly), 'info'); return false }
    if (refreshInflightRef.current) return false
    const resolved = resolveRefreshDirective(spec['refresh'], scope, locale)
    if (resolved === null || resolved.kind === 'invalid') return false
    refreshInflightRef.current = true
    setRefreshError(undefined)
    setRefreshing(true)
    const directive: ResolvedSpecDirective = { kind: 'action', actionId: resolved.actionId, ...(resolved.pluginId !== undefined ? { pluginId: resolved.pluginId } : {}), input: resolved.input, resultKey: resolved.resultKey }
    const seq = gateRef.current.issue()
    const slot = `result:${resolved.resultKey}`
    try {
      // #38 / #153: the toolbar refresh is pinned to `intent: 'query'`, which narrows the call to actions the
      // *server* declares `readOnly: true` (re-verified after delegation, 403 `action_not_read_only` otherwise).
      // The client never self-certifies read-only-ness; the UI only shows the server's error inline.
      const output = await ctx.callAction(resolved.actionId, resolved.input, {
        ...(resolved.pluginId !== undefined ? { pluginId: resolved.pluginId } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        intent: 'query',
      })
      if (!mountedRef.current) return true
      const next = applyDispatchOutcome({ directive, outcome: { ok: true, result: output }, seq, slot, state: liveRef.current.state, result: liveRef.current.result, initialState: initialStateMap, gate: gateRef.current })
      if (!next.applied && next.error !== undefined) {
        // The server answered but the result is too large to store: show why, keep the previous snapshot.
        setRefreshError(next.error)
        return false
      }
      // A newer dispatch already claimed this slot: keep the newer snapshot and report the skip honestly.
      if (!next.applied) return false
      if (next.result !== liveRef.current.result) setResult(next.result)
      if (next.snapshotAt !== undefined) setSnapshotAt(next.snapshotAt)
      return true
    } catch (error) {
      if (mountedRef.current) setRefreshError(safeActionError(error, false, jrTr(locale, 'Refresh failed', '刷新失败')))
      return false
    } finally {
      refreshInflightRef.current = false
      if (mountedRef.current) setRefreshing(false)
    }
  }, [ctx, locale, conversationId, scope, spec, initialStateMap, notify, t])

  const refreshAvailable = useMemo(() => {
    const resolved = resolveRefreshDirective(spec['refresh'], scope, locale)
    return resolved !== null && resolved.kind !== 'invalid'
  }, [spec, scope, locale])

  // Shell bridge: imperative handle + observable state for the toolbar (the shell owns the button markup).
  useEffect(() => {
    if (refreshHandleRef !== undefined) refreshHandleRef.current = refreshAvailable ? refresh : null
    return () => { if (refreshHandleRef !== undefined) refreshHandleRef.current = null }
  }, [refreshHandleRef, refreshAvailable, refresh])
  useEffect(() => {
    onRefreshStateChange?.({ available: refreshAvailable, refreshing, ...(refreshError !== undefined ? { error: refreshError } : {}) })
  }, [onRefreshStateChange, refreshAvailable, refreshing, refreshError])

  const normalized = useMemo(() => normalizeSpec(spec, locale), [spec, locale])

  const renderCtxRef = useRef<SpecRenderContext | null>(null)
  const renderCtx = useMemo<SpecRenderContext>(() => {
    const pending = (key: string): boolean => statusMap[key]?.pending === true
    return {
      scope, locale, conversationId, pluginId: undefined, readOnly: readOnlyPreview, refreshing, snapshotAt,
      renderChildren: (children: NormalizedSpecNode[]) => <SpecNodeList nodes={children} ctx={renderCtxRef.current!} />,
      runAction,
      runActionAsync: dispatch,
      isPending: pending,
      isSucceeded: (key: string) => statusMap[key]?.succeeded === true,
      actionError: (key: string) => statusMap[key]?.error,
      clearActionError: (key: string) => {
        lastFailedRef.current.delete(key)
        setStatusMap((prev) => setStatus(prev, key, { error: undefined }))
      },
      retryActionFor,
      getState: (key: string) => (isSafeStateKey(key) ? liveRef.current.state[key] : undefined),
      setState: (key: string, value: unknown): boolean => {
        if (liveRef.current.readOnlyPreview) return false
        const written = writeState(liveRef.current.state, key, value)
        if (!written.ok) return false
        setState(written.state)
        return true
      },
      notify,
    }
  }, [scope, locale, conversationId, readOnlyPreview, refreshing, snapshotAt, statusMap, runAction, dispatch, retryActionFor, notify])
  renderCtxRef.current = renderCtx

  if (normalized.root === null) return null
  if (isDegradedNode(normalized.root)) {
    const reason = typeof normalized.root.props['reason'] === 'string' ? normalized.root.props['reason'] : t(JR_COPY.unknownReason)
    return <Callout tone="warn" title={t(JR_COPY.invalidSpecTitle)}><span>{reason}</span></Callout>
  }

  return (
    <div className={chrome === 'embedded' ? 'jr-card-wrap jr-card-wrap--embedded' : 'jr-card-wrap'} data-jr-refreshing={refreshing ? 'true' : undefined}>
      {notice && <Callout tone={notice.tone === 'error' ? 'err' : notice.tone === 'warning' ? 'warn' : notice.tone === 'success' ? 'ok' : 'info'}>
        <span role={notice.tone === 'error' ? 'alert' : 'status'}>{notice.message}</span>
      </Callout>}
      {refreshError !== undefined ? (
        <Callout tone="err" title={jrTr(locale, 'Refresh failed', '刷新失败')}><span>{refreshError}</span></Callout>
      ) : null}
      <SpecNodeList nodes={[normalized.root]} ctx={renderCtx} />
    </div>
  )
}
