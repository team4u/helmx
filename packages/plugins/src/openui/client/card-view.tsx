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
import { Callout, LoadingState, useIsomorphicLayoutEffect, useKeepAliveCleanup } from '@helmx/ui'
import { usePluginClientHost, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import { checkTree, prepareProgram, type ReadyProgram } from '../program.js'
import { CardModalFeedbackContext, type EvalScope, type SpecActionOutcome, type SpecRenderContext } from './primitive-context.ts'
import { SequenceGate, setStatus, type StateMap, type StatusMap } from './card-runtime.ts'
import { cardCopy, cardTr } from './copy.ts'
import { SpecNodeList } from './spec-primitives.tsx'
import { executeAction } from './spec-action.ts'
import { pickPinnableParams } from './workspace/pinned-model.ts'

export interface CardViewState {
  hasTitle: boolean
  available: boolean
  refreshing: boolean
  error?: string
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
  const { code, streaming = false, initialState } = props
  const locale = usePluginLocale()
  const { ready, issues } = useMemo(() => {
    const parsed = prepareProgram(code, streaming)
    if (parsed.ready && initialState && !streaming) {
      try {
        for (const [key, value] of Object.entries(pickPinnableParams(initialState, parsed.ready.bindKeys))) parsed.ready.write(key, value)
      } catch (error) {
        return { ready: null, issues: [{ message: String(error) }] }
      }
    }
    return parsed
  }, [code, streaming, initialState, props.conversationId])
  if (!ready) {
    if (streaming) return <LoadingState label={cardTr(locale, 'Generating card…', '正在生成卡片…')} />
    return (
      <Callout tone="err" title={cardTr(locale, 'Invalid OpenUI program', '交互卡片校验失败')}>
        <span role="alert">{issues[0]?.message ?? cardTr(locale, 'Missing root', '缺少根组件')}</span>
      </Callout>
    )
  }
  return <ActiveCard key={`${props.conversationId}:${code}`} {...props} program={ready} />
}

function ActiveCard({
  program,
  conversationId,
  streaming,
  readOnlyPreview,
  chrome,
  onStateChange,
  onViewStateChange,
  headerActions,
  refreshHandleRef,
}: OpenUiCardViewProps & { program: ReadyProgram }) {
  const host = usePluginContext()
  const { getActionManifest } = usePluginClientHost()
  const locale = usePluginLocale()
  const { store } = program.view
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const readOnly = streaming === true || readOnlyPreview === true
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
      if (!streaming) checkTree(root, store, program.defaults)
      return { root }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }, [program, store, snapshot, streaming])
  blocked.current = readOnly || !frame.root
  // Only deliberate control edits may become pinned parameters. Result slots, @Set, forms and secrets never report state.
  const edits = useRef<StateMap>(Object.fromEntries([...program.bindKeys].map(key => [key, program.get(key)])))
  const beginEdit = (key: string, value: unknown) => {
    if (blocked.current || !active.current) return false
    try {
      const previous = program.get(key)
      const saved = edits.current[key]
      const version = gate.issue()
      program.write(key, value)
      gate.claim(`$${key}`, version)
      if (program.bindKeys.has(key)) {
        edits.current = { ...edits.current, [key]: value }
        onStateChange?.(pickPinnableParams(edits.current, program.bindKeys))
      }
      return () => {
        if (!active.current || !gate.claim(`$${key}`, version)) return
        try {
          program.write(key, previous)
        } catch (error) {
          notify(String(error), 'error')
        }
        if (program.bindKeys.has(key)) {
          edits.current = { ...edits.current, [key]: saved }
          onStateChange?.(pickPinnableParams(edits.current, program.bindKeys))
        }
      }
    } catch (error) {
      notify(String(error), 'error')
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
  const refreshError = status['refresh']?.error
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
    onViewStateChange?.({ hasTitle, available, refreshing, error: refreshError })
  }, [onViewStateChange, hasTitle, available, refreshing, refreshError])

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
  if (!frame.root)
    return (
      <Callout tone="err">
        <span role="alert">{frame.error}</span>
      </Callout>
    )
  return (
    <div
      className={chrome === 'embedded' ? 'openui-card-wrap openui-card-wrap--embedded' : 'openui-card-wrap'}
      inert={streaming || undefined}
      data-openui-refreshing={refreshing || undefined}
    >
      {notice && <Callout tone={notice.tone === 'error' ? 'err' : 'info'}>{notice.message}</Callout>}
      {refreshError && <Callout tone="err">{refreshError}</Callout>}
      <SpecNodeList nodes={[frame.root]} ctx={ctx} headerActions={headerActions} />
    </div>
  )
}
