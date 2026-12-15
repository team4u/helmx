/** composerCompleter source subscription hook (doc / sessionDoc / debounced action). */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useKeepAliveBoundary, type KeepAliveBoundaryHandle } from '@helmx/ui'
import {
  resolveLocalizedText,
  type ComposerCompleterSpec,
  type ComposerCompletionItem,
  type ConversationScopeTarget,
  type ConversationSummary,
} from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useCatalogActions, useLoadErrorsSubset, usePluginDocsSubset, useStoreActions } from '../lib/store-context.js'
import type { QualifiedUiSpec } from '../lib/types.js'
import {
  buildCompletionActionCall,
  completersForTrigger,
  extractCompletionItems,
  filterByQuery,
  getCompletionQueryDebounceMs,
  mergeCompletionItems,
  parseCompletionActionResult,
  selectVisibleCompletionGroups,
  verifyCompletionActionManifest,
  type CompletionGroup,
  type CompletionSourceGroupInput,
  type CompletionToken,
  type MergedCompletionItem,
} from './composer-completion-model.js'

export interface CompletionSourceError { source: string; message: string }
export interface CompletionSourceSnapshot {
  hasSources: boolean
  sourceCount?: number
  items: MergedCompletionItem[]
  groups?: CompletionGroup[]
  total: number
  truncated: boolean
  loading: boolean
  errors: CompletionSourceError[]
}
export interface UseComposerCompletionSourcesInput {
  token: CompletionToken | null
  completers: ReadonlyArray<QualifiedUiSpec<ComposerCompleterSpec>>
  conversation?: ConversationSummary
  scopeTarget?: ConversationScopeTarget
  profileId?: string
}

const EMPTY_SNAPSHOT: CompletionSourceSnapshot = { hasSources: false, sourceCount: 0, items: [], groups: [], total: 0, truncated: false, loading: false, errors: [] }
interface ActionSourceState { loading: boolean; contextKey: string; results: Record<string, ComposerCompletionItem[]>; errors: Record<string, string> }
const ACTION_IDLE: ActionSourceState = { loading: false, contextKey: '', results: {}, errors: {} }
interface SessionDocTuple { pluginId: string; docName: string }
const EMPTY_SESSION_STATES: Array<{ tuple: SessionDocTuple; state: unknown }> = []
const sessionSnapshotCache = new WeakMap<(listener: () => void) => () => void, { keys: string; states: unknown[]; result: typeof EMPTY_SESSION_STATES }>()
type SessionDocSource = QualifiedUiSpec<ComposerCompleterSpec> & { spec: ComposerCompleterSpec & { source: { kind: 'sessionDoc'; name: string; itemsField: string } } }
type ActionSource = QualifiedUiSpec<ComposerCompleterSpec> & { spec: ComposerCompleterSpec & { source: { kind: 'action'; actionId: string; actionPluginId?: string } } }

export function useComposerCompletionSources({ token, completers, conversation, scopeTarget, profileId }: UseComposerCompletionSourcesInput): CompletionSourceSnapshot {
  const conversationId = conversation?.id
  const contextKey = `${conversationId ?? ''}:${profileId ?? ''}`
  const boundary = useKeepAliveBoundary()
  const { ensurePluginDoc, subscribeSessionDoc, retainSessionDoc, getSessionDocState, invokePluginAction } = useStoreActions()
  const { locale, t } = useWebLocale()
  const trigger = token?.trigger ?? null
  const query = token?.query ?? ''
  const active = trigger === '@' || trigger === '#' || trigger === ':'

  const sources = useMemo(() => (active && trigger !== null ? completersForTrigger(completers, trigger, conversation, scopeTarget) : []), [active, trigger, completers, conversation, scopeTarget])
  const sourceKey = useMemo(() => sources.map((s) => `${s.pluginId}/${s.spec.id}:${JSON.stringify(s.spec.source)}`).join('|'), [sources])
  const docSources = useMemo(() => sources.filter((s) => s.spec.source.kind === 'doc'), [sources])
  const sessionDocSources = useMemo(() => sources.filter((s) => s.spec.source.kind === 'sessionDoc') as SessionDocSource[], [sources])
  const actionSources = useMemo(() => sources.filter((s) => s.spec.source.kind === 'action') as ActionSource[], [sources])
  const docKeys = useMemo(() => docSources.map((s) => `${s.pluginId}/${(s.spec.source as { name: string }).name}`), [docSources])
  const docErrorKeys = useMemo(() => docKeys.map((k) => `doc:${k}`), [docKeys])
  const pluginDocs = usePluginDocsSubset(docKeys)
  const loadErrors = useLoadErrorsSubset(docErrorKeys)
  const actions = useCatalogActions(active && actionSources.length > 0)

  const pluginDocsRef = useRef(pluginDocs)
  useEffect(() => { pluginDocsRef.current = pluginDocs }, [pluginDocs])
  useEffect(() => {
    for (const src of docSources) {
      const name = (src.spec.source as { name: string }).name
      if (!Object.hasOwn(pluginDocsRef.current, `${src.pluginId}/${name}`)) void ensurePluginDoc(src.pluginId, name)
    }
  }, [docSources, ensurePluginDoc])

  const sessionTuples = useMemo<SessionDocTuple[]>(() => sessionDocSources.map((s) => ({ pluginId: s.pluginId, docName: s.spec.source.name })), [sessionDocSources])
  const tuplesKey = useMemo(() => sessionTuples.map((x) => `${x.pluginId.length}:${x.pluginId}/${x.docName}`).join('|'), [sessionTuples])
  const retainedRef = useRef<{ boundary: KeepAliveBoundaryHandle; retainFn: typeof retainSessionDoc; identity: string; release: () => void; reg: { unregister: () => void; touch: () => void } } | null>(null)

  useEffect(() => {
    const release = () => {
      const cur = retainedRef.current
      if (!cur) return
      retainedRef.current = null
      cur.reg.unregister()
      cur.release()
    }
    if (!boundary || conversationId === undefined || sessionTuples.length === 0) { release(); return }
    const identity = `${conversationId}:${tuplesKey}`
    const cur = retainedRef.current
    if (cur && cur.boundary === boundary && cur.retainFn === retainSessionDoc && cur.identity === identity) {
      cur.reg.touch()
    } else {
      release()
      const offs = sessionTuples.map((tuple) => retainSessionDoc({ ...tuple, conversationId }))
      const rel = () => { for (const off of offs) off() }
      const reg = boundary.registerCleanup(() => { if (retainedRef.current?.release === rel) retainedRef.current = null; rel() })
      retainedRef.current = { boundary, retainFn: retainSessionDoc, identity, release: rel, reg }
    }
    return () => { if (!boundary.isHidden()) release() }
  }, [boundary, retainSessionDoc, conversationId, tuplesKey, sessionTuples])

  const subscribeSession = useCallback((listener: () => void) => {
    if (sessionTuples.length === 0 || conversationId === undefined) return () => {}
    const offs = sessionTuples.map((tuple) => subscribeSessionDoc({ ...tuple, conversationId }, listener))
    return () => { for (const off of offs) off() }
  }, [sessionTuples, conversationId, subscribeSessionDoc])

  const getSnapshot = useCallback(() => {
    if (sessionTuples.length === 0 || conversationId === undefined) return EMPTY_SESSION_STATES
    const states = sessionTuples.map((tuple) => getSessionDocState({ ...tuple, conversationId }))
    const cached = sessionSnapshotCache.get(subscribeSession)
    if (cached && cached.keys === tuplesKey && states.every((s, i) => s === cached.states[i])) return cached.result
    const result = sessionTuples.map((tuple, i) => ({ tuple, state: states[i] }))
    sessionSnapshotCache.set(subscribeSession, { keys: tuplesKey, states, result })
    return result
  }, [sessionTuples, tuplesKey, conversationId, getSessionDocState, subscribeSession])
  const sessionStates = useSyncExternalStore(subscribeSession, getSnapshot, () => EMPTY_SESSION_STATES)

  const [actionState, setActionState] = useState<ActionSourceState>(ACTION_IDLE)
  const actionGen = useRef(0)
  useEffect(() => {
    const gen = ++actionGen.current
    if (!sourceKey || actionSources.length === 0) { setActionState(ACTION_IDLE); return }
    const manifestErrors: Record<string, string> = {}
    const runnable: Array<{ src: ActionSource; target: string; key: string; input: Record<string, unknown>; conversationId?: number }> = []
    for (const src of actionSources) {
      const target = src.spec.source.actionPluginId ?? src.pluginId
      const key = `${src.pluginId}/${src.spec.id}`
      const invalid = verifyCompletionActionManifest(actions, target, src.spec.source.actionId, t)
      if (invalid !== null) { manifestErrors[key] = invalid; continue }
      const manifest = actions.find((a) => a.pluginId === target && a.id === src.spec.source.actionId)!
      const plan = buildCompletionActionCall(manifest, query, { conversationId, profileId }, t)
      if (plan.input === null) { manifestErrors[key] = plan.error ?? t('composer.completion.fallbackUnsupported'); continue }
      runnable.push({ src, target, key, input: plan.input, ...(plan.conversationId !== undefined ? { conversationId: plan.conversationId } : {}) })
    }
    if (runnable.length === 0) { setActionState({ loading: false, contextKey, results: {}, errors: manifestErrors }); return }
    setActionState((prev) => ({ loading: true, contextKey, results: prev.contextKey === contextKey ? prev.results : {}, errors: manifestErrors }))
    const timer = setTimeout(() => {
      void Promise.allSettled(runnable.map((e) => invokePluginAction(e.target, e.src.spec.source.actionId, e.input, e.conversationId))).then((settled) => {
        if (gen !== actionGen.current) return
        const results: Record<string, ComposerCompletionItem[]> = {}
        const errors: Record<string, string> = { ...manifestErrors }
        settled.forEach((entry, i) => {
          const item = runnable[i]!
          if (entry.status === 'rejected') { errors[item.key] = entry.reason instanceof Error ? entry.reason.message : String(entry.reason); return }
          const parsed = parseCompletionActionResult(entry.value, t)
          if (parsed.items === null) errors[item.key] = parsed.error ?? t('composer.completion.fallbackInvalidResult')
          else results[item.key] = parsed.items
        })
        setActionState({ loading: false, contextKey, results, errors })
      })
    }, getCompletionQueryDebounceMs())
    return () => clearTimeout(timer)
  }, [sourceKey, query, contextKey, conversationId, profileId, invokePluginAction, actions, actionSources, t])

  return useMemo(() => {
    if (!token || !active) return EMPTY_SNAPSHOT
    const groups: CompletionSourceGroupInput[] = []
    const errors: CompletionSourceError[] = []
    let loading = false
    const sessionByKey = new Map(sessionStates.map((e) => [`${e.tuple.pluginId}\u0000${e.tuple.docName}`, e.state as { value?: unknown; hasValue: boolean; error?: string }] as const))

    for (const src of sources) {
      const source = src.spec.source
      const sourceId = `${src.pluginId}/${src.spec.id}`
      const groupLabel = resolveLocalizedText(src.spec.label, locale).trim()
      if (source.kind === 'doc') {
        const key = `${src.pluginId}/${source.name}`
        if (Object.hasOwn(pluginDocs, key)) {
          const ex = extractCompletionItems(pluginDocs[key], source.itemsField, t)
          if (ex.error) errors.push({ source: sourceId, message: ex.error })
          if (ex.items) groups.push({ pluginId: src.pluginId, specId: src.spec.id, groupLabel, items: filterByQuery(ex.items, query) })
        } else if (loadErrors[`doc:${key}`] !== undefined) {
          errors.push({ source: sourceId, message: t('composer.completion.docLoadFailed', { error: loadErrors[`doc:${key}`]! }) })
        } else loading = true
      } else if (source.kind === 'sessionDoc') {
        if (conversationId === undefined) { errors.push({ source: sourceId, message: t('composer.completion.sessionDocNeedsConversation') }); continue }
        const label = `${src.pluginId}/${source.name}`
        const st = sessionByKey.get(`${src.pluginId}\u0000${source.name}`)
        if (!st || !st.hasValue) {
          if (st?.error) errors.push({ source: label, message: st.error })
          else loading = true
          continue
        }
        if (st.error) { errors.push({ source: label, message: st.error }); continue }
        const ex = extractCompletionItems(st.value, source.itemsField, t)
        if (ex.error) errors.push({ source: label, message: ex.error })
        if (ex.items) groups.push({ pluginId: src.pluginId, specId: src.spec.id, groupLabel, items: filterByQuery(ex.items, query) })
      } else if (source.kind === 'action') {
        const err = actionState.errors[sourceId]
        if (err !== undefined) { errors.push({ source: sourceId, message: err }); continue }
        const items = actionState.contextKey === contextKey ? actionState.results[sourceId] : undefined
        if (items !== undefined) groups.push({ pluginId: src.pluginId, specId: src.spec.id, groupLabel, items })
        else if (actionState.loading) loading = true
      }
    }

    const merged = mergeCompletionItems(groups)
    const visible = selectVisibleCompletionGroups(merged.groups, query)
    return { hasSources: sources.length > 0, sourceCount: sources.length, items: visible.items, groups: visible.groups, total: merged.total, truncated: merged.truncated, loading, errors }
  }, [token, active, query, conversationId, contextKey, sources, pluginDocs, loadErrors, sessionStates, actionState, locale, t])
}
