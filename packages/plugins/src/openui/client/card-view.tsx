import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactNode,
} from 'react'
import type { UiNoticeLevel } from '@helmx/protocol/browser'
import { Callout, useIsomorphicLayoutEffect, useKeepAliveCleanup } from '@helmx/ui'
import { CodeBlockView, usePluginClientHost, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import { useCardProgram, type CardProgram } from './use-card-program.ts'
import { checkTree, type ReadyProgram } from '../program.js'
import { CardModalFeedbackContext, type EvalScope, type SpecActionOutcome, type SpecRenderContext } from './primitive-context.ts'
import { SequenceGate, setStatus, type StateMap, type StatusMap } from './card-runtime.ts'
import { cardCopy, cardTr } from './copy.ts'
import { shellTr } from './shell-copy.ts'
import { actionDiagnostic, issueSummary, pendingTitle, renderDiagnostic } from './shell-feedback.ts'
import { SpecNodeList } from './spec-primitives.tsx'
import { executeAction } from './spec-action.ts'
import { pickPinnableParams } from './workspace/pinned-model.ts'

export interface CardViewState {
  hasTitle: boolean
  available: boolean
  refreshing: boolean
}
export interface OpenUiCardViewProps {
  code: string
  conversationId?: number
  chrome?: 'standalone' | 'embedded'
  readOnlyPreview?: boolean
  streaming?: boolean
  initialState?: Record<string, unknown>
  onStateChange?: (state: StateMap) => void
  headerActions?: ReactNode
  onViewStateChange?: (state: CardViewState) => void
  refreshHandleRef?: MutableRefObject<(() => Promise<boolean>) | null>
}

export function OpenUiCardView(props: OpenUiCardViewProps): ReactNode {
  const result = useCardProgram(props.code, props.conversationId, props.initialState, props.streaming)
  return <PreparedCardView {...props} result={result} />
}

export function PreparedCardView({ result, ...props }: OpenUiCardViewProps & { result: CardProgram }) {
  const { code, conversationId, readOnlyPreview, streaming } = props
  const locale = usePluginLocale()
  if (result.waiting || (streaming && !result.ready))
    return <CodeBlockView.Pending label={shellTr(locale, 'pending')} title={pendingTitle(code)} />
  const block = { code, language: 'ui', conversationId, readOnlyPreview }
  if (result.paramError) return <CodeBlockView.Failure {...block} summary={shellTr(locale, 'paramsFailed')}
    diagnostic="invalid_saved_parameters" localDetail={result.paramError} />
  const { ready, issues } = result
  if (!ready) {
    const errors = issues.filter(issue => issue.severity === 'error')
    const diagnostic = errors.map(issue => `L${issue.line}:${issue.column} · ${issue.code} · ${issue.path} · ${issue.message} · ${issue.suggestion}`).join('\n') || 'Missing root'
    return <CodeBlockView.Failure {...block} summary={shellTr(locale, issueSummary(errors[0]?.code))} diagnostic={diagnostic}
      sensitiveSource={errors.some(issue => issue.code === 'invalid_secret')} />
  }
  const view = <ActiveCard key={`${conversationId}:${code}`} {...props} catalog={result.catalog} program={ready} />
  return streaming ? <div inert aria-busy="true">{view}</div> : view
}

function ActiveCard({
  program, catalog, streaming,
  code,
  conversationId,
  readOnlyPreview,
  chrome,
  onStateChange,
  onViewStateChange, headerActions,
  refreshHandleRef,
}: OpenUiCardViewProps & { program: ReadyProgram; catalog: CardProgram['catalog'] }) {
  const host = usePluginContext()
  const { getActionManifest } = usePluginClientHost()
  const locale = usePluginLocale()
  const { store } = program.view
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const readOnly = streaming || readOnlyPreview === true
  const block = { code, language: 'ui', conversationId, readOnlyPreview }
  const inline = useContext(CardModalFeedbackContext)
  const [notice, setNotice] = useState<{ message: string; tone: UiNoticeLevel }>()
  const notify = useCallback(
    (message: string, tone: UiNoticeLevel) => {
      if (inline) setNotice({ message, tone })
      else host.notify(message, tone)
    },
    [host, inline],
  )
  const [status, update] = useState<StatusMap>({})
  const [failure, setFailure] = useState<{ key: string; diagnostic: string }>()
  const gate = useRef(new SequenceGate()).current
  const pending = useRef(new Set<string>()).current
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>()).current
  const active = useRef(false)
  const blocked = useRef(readOnly)
  blocked.current = readOnly
  useEffect(() => {
    active.current = true
  }, [])
  useKeepAliveCleanup(() => {
    active.current = false
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  })

  const frame = useMemo(() => {
    try {
      const root = program.render()
      if (!streaming) checkTree(root, store, program.defaults, catalog)
      return { root }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }, [program, store, snapshot, streaming, catalog])
  blocked.current = readOnly || !frame.root
  // Only deliberate control edits may become pinned parameters. Result slots, @Set, forms and secrets never report state.
  const edits = useRef<StateMap>(Object.fromEntries([...program.bindKeys].map(key => [key, program.get(key)])))
  const editFailure = (error: unknown) => {
    update(prev => setStatus(prev, 'edit', { error: String(error) }))
    setFailure({ key: 'edit', diagnostic: 'state_write_failed' })
  }
  const beginEdit = (key: string, value: unknown) => {
    if (blocked.current || !active.current) return false
    try {
      const previous = program.get(key)
      const saved = edits.current[key]
      const version = gate.issue()
      program.write(key, value)
      gate.claim(`$${key}`, version)
      if (status['edit']) update(prev => setStatus(prev, 'edit', null))
      if (program.bindKeys.has(key)) {
        edits.current = { ...edits.current, [key]: value }
        onStateChange?.(pickPinnableParams(edits.current, program.bindKeys))
      }
      return () => {
        if (!active.current || !gate.claim(`$${key}`, version)) return
        try {
          program.write(key, previous)
        } catch (error) {
          editFailure(error)
        }
        if (program.bindKeys.has(key)) {
          edits.current = { ...edits.current, [key]: saved }
          onStateChange?.(pickPinnableParams(edits.current, program.bindKeys))
        }
      }
    } catch (error) {
      editFailure(error)
      return false
    }
  }
  const dispatch = useCallback(
    async (raw: unknown, scope: EvalScope, key: string, feedback = true): Promise<SpecActionOutcome> => {
      if (blocked.current || !active.current) return { ok: false, error: cardCopy('previewReadonly', locale) }
      if (pending.has(key)) return { ok: false, error: 'inflight' }
      pending.add(key)
      clearTimeout(timers.get(key))
      update(prev => setStatus(prev, key, { pending: true, succeeded: false, error: undefined }))
      try {
        await executeAction(
          raw,
          scope,
          program,
          host,
          getActionManifest,
          conversationId,
          locale,
          gate,
          () => active.current && !blocked.current,
        )
        if (active.current) {
          update(prev => setStatus(prev, key, { pending: false, succeeded: true }))
          timers.set(
            key,
            setTimeout(() => {
              timers.delete(key)
              if (active.current) update(prev => setStatus(prev, key, null))
            }, 1500),
          )
        }
        return { ok: true }
      } catch (error) {
        const secret = scope['$secret'] === true
        const message = secret
          ? cardTr(locale, 'Secret submission failed', '机密提交失败')
          : error instanceof Error
            ? error.message
            : String(error)
        if (active.current) {
          update(prev => setStatus(prev, key, { pending: false, error: message }))
          setFailure({ key, diagnostic: actionDiagnostic(raw, error) })
          if (!feedback) notify(message, 'error')
        }
        return { ok: false, error: message }
      } finally {
        pending.delete(key)
      }
    },
    [program, host, getActionManifest, conversationId, locale, notify, gate, pending, timers],
  )

  const refresh = frame.root?.props['refresh']
  const refreshing = !!status['refresh']?.pending
  const available = !!refresh && !readOnly
  useEffect(() => {
    if (!refreshHandleRef) return
    refreshHandleRef.current = available ? async () => (await dispatch(refresh, {}, 'refresh')).ok : null
    return () => {
      refreshHandleRef.current = null
    }
  }, [refresh, available, refreshHandleRef, dispatch])
  const hasTitle = !!frame.root?.props['title']
  useIsomorphicLayoutEffect(() => {
    onViewStateChange?.({ hasTitle, available, refreshing })
  }, [onViewStateChange, hasTitle, available, refreshing])

  const ctx: SpecRenderContext = {
    locale,
    readOnly,
    conversationId,
    scope: {},
    refreshing,
    notify,
    getState: program.get,
    beginEdit,
    setState: (key, value) => beginEdit(key, value) !== false,
    getActionManifest,
    renderChildren: (nodes, scope) => <SpecNodeList nodes={nodes} ctx={scope ? { ...ctx, scope, readOnly: true } : ctx} />,
    runAction: (raw, scope, key, feedback) => {
      void dispatch(raw, scope, key, feedback === 'inline')
    },
    runActionAsync: dispatch,
    isPending: key => !!status[key]?.pending,
    isSucceeded: key => !!status[key]?.succeeded,
    actionError: key => status[key]?.error,
    clearActionError: key => {
      update(prev => setStatus(prev, key, null))
    },
  }
  if (!frame.root) return <CodeBlockView.Failure {...block} summary={shellTr(locale, 'runtimeFailed')}
    diagnostic={renderDiagnostic(frame.error)} localDetail={frame.error} />
  const failed = failure && status[failure.key]?.error !== undefined ? failure : undefined
  return (
    <div
      className={chrome === 'embedded' ? 'openui-card-wrap openui-card-wrap--embedded' : 'openui-card-wrap'}
      inert={readOnly || undefined}
      data-openui-refreshing={refreshing || undefined}
    >
      {notice && <Callout tone={notice.tone === 'error' ? 'err' : 'info'}>{notice.message}</Callout>}
      {failed && <CodeBlockView.Failure {...block} diagnostic={failed.diagnostic} localDetail={status[failed.key]?.error}
        summary={shellTr(locale, failed.key === 'refresh' ? 'refreshFailed' : failed.key === 'edit' ? 'runtimeFailed' : 'actionFailed')} />}
      <SpecNodeList nodes={[frame.root]} ctx={ctx} headerActions={headerActions} />
    </div>
  )
}
