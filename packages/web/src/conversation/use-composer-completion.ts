/**
 * composerCompleter source subscription hook (always mounted with the Composer):
 * - doc / sessionDoc sources: reuse the host's existing public docs and the
 *   dedicated SSE subscription channels, subscribing on demand;
 * - action sources: 150ms debounce + generation race guard; the real manifest
 *   in store.actions is verified before invoking (present and idempotent:true
 *   to pass); the query carries the real conversationId;
 * - popover closed / conversation switched / source disabled / query changed:
 *   the generation advances and late responses are always discarded;
 * - per-source errors are collected explicitly (loading / empty / error stay
 *   distinguishable); one failing source never affects the others.
 * This module exports only hooks and pure types (no components), honoring the
 * .ts Fast Refresh rule.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useKeepAliveBoundary, type KeepAliveBoundaryHandle } from '@helmx/ui'
import {
  resolveLocalizedText,
  type ComposerCompleterSpec,
  type ComposerCompletionItem,
  type ConversationScopeTarget,
  type ConversationSummary,
} from '@helmx/protocol/browser'
import {
  useCatalogActions,
  useLoadErrorsSubset,
  usePluginDocsSubset,
  useStoreActions,
} from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { QualifiedUiSpec } from '../lib/types.js'
import {
  buildCompletionActionCall,
  buildCompletionCategories,
  completersForTrigger,
  completionSourceKey,
  extractCompletionItems,
  filterByQuery,
  getCompletionQueryDebounceMs,
  matchCompletionCategories,
  mergeCompletionItems,
  parseCompletionActionResult,
  selectVisibleCompletionGroups,
  verifyCompletionActionManifest,
  type CompletionCategoryOption,
  type CompletionGroup,
  type CompletionSourceGroupInput,
  type CompletionToken,
  type MergedCompletionItem,
} from './composer-completion-model.js'

export type CompletionPopoverMode = 'categories' | 'locked' | 'results'

export interface CompletionSourceError {
  /** Source identifier (pluginId/specId) for explicit per-source diagnosis. */
  source: string
  message: string
}

export interface CompletionSourceSnapshot {
  /** Whether the current trigger has registered sources in the conversation
   * scope (false: the popover stays closed, input is never intercepted). */
  hasSources: boolean
  /** Number of registered in-scope sources for the active trigger. */
  sourceCount?: number
  /** Active display mode: category directory, single locked category, or direct/cross-group results. */
  mode?: CompletionPopoverMode
  /** Priority-ordered category descriptors for the active trigger. */
  categories?: CompletionCategoryOption[]
  /** Locked category descriptor when `mode === 'locked'`. */
  lockedCategory?: CompletionCategoryOption
  /** Category jump options matching a non-empty query in multi-source `'results'` mode. */
  matchedCategories?: CompletionCategoryOption[]
  /** Current query text after the trigger symbol. */
  query?: string
  /** Query-filtered visible candidates (stably ordered by source priority and deduplicated). */
  items: MergedCompletionItem[]
  /** Visible candidate groups preserving per-source labels, icons and total counts. */
  groups?: CompletionGroup[]
  /** Filtered candidate total (excluding the merge-cap truncation). */
  total: number
  /** Hit the merge cap and was truncated (the popover must say so). */
  truncated: boolean
  /** Any active source still loading (doc not arrived / sessionDoc not connected /
   * action debouncing or request in flight). */
  loading: boolean
  errors: CompletionSourceError[]
}

const EMPTY_SNAPSHOT: CompletionSourceSnapshot = {
  hasSources: false,
  sourceCount: 0,
  mode: 'results',
  categories: [],
  matchedCategories: [],
  query: '',
  items: [],
  groups: [],
  total: 0,
  truncated: false,
  loading: false,
  errors: [],
}

interface ActionSourceState {
  loading: boolean
  contextKey: string
  /** Query string that produced `results` (empty when idle). */
  query: string
  /** `${pluginId}/${specId}` -> valid candidates. */
  results: Record<string, ComposerCompletionItem[]>
  errors: Record<string, string>
}

const ACTION_IDLE: ActionSourceState = { loading: false, contextKey: '', query: '', results: {}, errors: {} }

interface SessionDocTuple {
  pluginId: string
  docName: string
}

const EMPTY_SESSION_STATES: Array<{ tuple: SessionDocTuple; state: unknown }> = []
const sessionSnapshotCache = new WeakMap<(listener: () => void) => () => void, { keys: string; states: unknown[]; result: typeof EMPTY_SESSION_STATES }>()

type SessionDocSource = QualifiedUiSpec<ComposerCompleterSpec> & { spec: ComposerCompleterSpec & { source: { kind: 'sessionDoc'; name: string; itemsField: string } } }
type ActionSource = QualifiedUiSpec<ComposerCompleterSpec> & { spec: ComposerCompleterSpec & { source: { kind: 'action'; actionId: string; actionPluginId?: string } } }

export interface UseComposerCompletionSourcesInput {
  /** Current trigger token (null = popover closed: all sources unsubscribed,
   * late responses void). */
  token: CompletionToken | null
  completers: ReadonlyArray<QualifiedUiSpec<ComposerCompleterSpec>>
  /** Optional locked category source key (`${pluginId}/${specId}`) restricting queries to one group. */
  lockedSourceKey?: string | null
  conversation?: ConversationSummary
  /** Prospective scope target used when `conversation` is absent (standby draft). */
  scopeTarget?: ConversationScopeTarget
  /** Used by profileId-capable action sources when no conversation exists
   * (standby draft state). */
  profileId?: string
}

export function useComposerCompletionSources(input: UseComposerCompletionSourcesInput): CompletionSourceSnapshot {
  const { token, completers, lockedSourceKey = null, conversation, scopeTarget, profileId } = input
  const conversationId = conversation?.id
  const contextKey = `${conversationId ?? ''}:${profileId ?? ''}`
  const boundary = useKeepAliveBoundary()
  const {
    ensurePluginDoc,
    subscribeSessionDoc,
    retainSessionDoc,
    getSessionDocState,
    invokePluginAction,
  } = useStoreActions()
  const { locale, t } = useWebLocale()
  const trigger = token === null ? null : token.trigger
  const query = token?.query ?? ''

  // ---- All in-scope sources (trigger + scope filter, stable priority desc) ----
  const triggerSources = useMemo(
    () => (trigger !== null ? completersForTrigger(completers, trigger, conversation, scopeTarget) : []),
    [trigger, completers, conversation, scopeTarget],
  )
  const active = trigger === '@' || trigger === '#' || trigger === ':' || (
    trigger === '/' && triggerSources.some((source) => {
      const prefix = source.spec.queryPrefix
      return typeof prefix === 'string' && query.toLowerCase().startsWith(prefix.toLowerCase())
    })
  )
  const sources = useMemo(
    () => active
      ? triggerSources.filter((source) => {
          if (trigger !== '/') return true
          const prefix = source.spec.queryPrefix
          return typeof prefix === 'string' && query.toLowerCase().startsWith(prefix.toLowerCase())
        })
      : [],
    [active, trigger, triggerSources, query],
  )
  const hasSources = sources.length > 0
  const categories = useMemo(
    () => buildCompletionCategories(sources, locale),
    [sources, locale],
  )
  const lockedSource = useMemo(
    () =>
      lockedSourceKey !== null && lockedSourceKey !== ''
        ? sources.find((src) => completionSourceKey(src.pluginId, src.spec.id) === lockedSourceKey)
        : undefined,
    [sources, lockedSourceKey],
  )
  const lockedCategory = useMemo(
    () =>
      lockedSource !== undefined
        ? categories.find((cat) => cat.key === completionSourceKey(lockedSource.pluginId, lockedSource.spec.id))
        : undefined,
    [categories, lockedSource],
  )
  const mode: CompletionPopoverMode =
    lockedSource !== undefined
      ? 'locked'
      : sources.length >= 2 && query.trim() === ''
        ? 'categories'
        : 'results'
  // Only query/subscribe activeSources: category directory mode makes zero backend requests,
  // and locked mode queries only the chosen category.
  const activeSources = useMemo(() => {
    if (mode === 'categories') return []
    if (mode === 'locked' && lockedSource !== undefined) return [lockedSource]
    return sources
  }, [mode, lockedSource, sources])
  const sourceKey = useMemo(
    () => activeSources.map((s) => `${s.pluginId}/${s.spec.id}:${JSON.stringify(s.spec.source)}`).join('|'),
    [activeSources],
  )
  const docSources = useMemo(() => activeSources.filter((s) => s.spec.source.kind === 'doc'), [activeSources])
  const sessionDocSources = useMemo(
    () => activeSources.filter((s) => s.spec.source.kind === 'sessionDoc') as SessionDocSource[],
    [activeSources],
  )
  const actionSources = useMemo(
    () => activeSources.filter((s) => s.spec.source.kind === 'action') as ActionSource[],
    [activeSources],
  )
  const docKeys = useMemo(
    () => docSources.map((s) => `${s.pluginId}/${(s.spec.source as { name: string }).name}`),
    [docSources],
  )
  const docErrorKeys = useMemo(
    () => docKeys.map((key) => `doc:${key}`),
    [docKeys],
  )
  const pluginDocs = usePluginDocsSubset(docKeys)
  const loadErrors = useLoadErrorsSubset(docErrorKeys)
  const actions = useCatalogActions(active && actionSources.length > 0)

  // ---- doc sources: trigger ensurePluginDoc on demand (values are read at
  // render time from pluginDocs) ----
  const pluginDocsRef = useRef(pluginDocs)
  useEffect(() => {
    pluginDocsRef.current = pluginDocs
  }, [pluginDocs])
  useEffect(() => {
    if (docSources.length === 0) return
    for (const src of docSources) {
      const name = (src.spec.source as { name: string }).name
      if (!Object.hasOwn(pluginDocsRef.current, `${src.pluginId}/${name}`)) void ensurePluginDoc(src.pluginId, name)
    }
  }, [docSources, ensurePluginDoc])

  // ---- sessionDoc sources: dedicated SSE channel merged subscription
  // (stable snapshot identity; never subscribed without a conversation) ----
  const sessionTuples = useMemo<SessionDocTuple[]>(
    () => sessionDocSources.map((s) => ({ pluginId: s.pluginId, docName: s.spec.source.name })),
    [sessionDocSources],
  )
  const tuplesKey = useMemo(
    () => sessionTuples.map((t) => `${t.pluginId.length}:${t.pluginId}/${t.docName}`).join('|'),
    [sessionTuples],
  )
  const retainedTuplesRef = useRef<{
    boundary: KeepAliveBoundaryHandle
    retainFn: typeof retainSessionDoc
    identity: string
    release: () => void
    reg: { unregister: () => void; touch: () => void }
  } | null>(null)
  useEffect(() => {
    const releaseCurrent = (): void => {
      const current = retainedTuplesRef.current
      if (current === null) return
      retainedTuplesRef.current = null
      current.reg.unregister()
      current.release()
    }
    if (boundary === null || conversationId === undefined || sessionTuples.length === 0) {
      releaseCurrent()
      return
    }
    const identity = `${conversationId}:${tuplesKey}`
    const existing = retainedTuplesRef.current
    if (
      existing !== null &&
      existing.boundary === boundary &&
      existing.retainFn === retainSessionDoc &&
      existing.identity === identity
    ) {
      existing.reg.touch()
    } else {
      releaseCurrent()
      const offs = sessionTuples.map((t) => retainSessionDoc({ ...t, conversationId }))
      const release = (): void => {
        for (const off of offs) off()
      }
      const reg = boundary.registerCleanup(() => {
        if (retainedTuplesRef.current?.release === release) {
          retainedTuplesRef.current = null
        }
        release()
      })
      retainedTuplesRef.current = { boundary, retainFn: retainSessionDoc, identity, release, reg }
    }
    return () => {
      if (boundary.isHidden()) return
      releaseCurrent()
    }
  }, [boundary, retainSessionDoc, conversationId, tuplesKey, sessionTuples])
  const subscribeSession = useCallback(
    (listener: () => void) => {
      if (sessionTuples.length === 0 || conversationId === undefined) return () => {}
      const offs = sessionTuples.map((t) => subscribeSessionDoc({ ...t, conversationId }, listener))
      return () => { for (const off of offs) off() }
    },
    [sessionTuples, conversationId, subscribeSessionDoc],
  )
  const getSnapshot = useCallback(() => {
    if (sessionTuples.length === 0 || conversationId === undefined) return EMPTY_SESSION_STATES
    const states = sessionTuples.map((t) => getSessionDocState({ ...t, conversationId }))
    const cached = sessionSnapshotCache.get(subscribeSession)
    if (cached !== undefined && cached.keys === tuplesKey && states.every((s, i) => s === cached.states[i])) {
      return cached.result
    }
    const result = sessionTuples.map((t, i) => ({ tuple: t, state: states[i] }))
    sessionSnapshotCache.set(subscribeSession, { keys: tuplesKey, states, result })
    return result
  }, [sessionTuples, tuplesKey, conversationId, getSessionDocState, subscribeSession])
  const sessionStates = useSyncExternalStore(subscribeSession, getSnapshot, () => EMPTY_SESSION_STATES)

  // ---- action sources: debounce + generation race guard ----
  const [actionState, setActionState] = useState<ActionSourceState>(ACTION_IDLE)
  const actionGeneration = useRef(0)
  useEffect(() => {
    const generation = ++actionGeneration.current
    if (sourceKey === '' || actionSources.length === 0) {
      setActionState(ACTION_IDLE)
      return
    }
    // Verify the real manifest and the input plan before invoking (unregistered
    // / non-idempotent / conversation-required without one are all rejected
    // explicitly).
    const manifestErrors: Record<string, string> = {}
    const runnable: Array<{
      src: ActionSource
      target: string
      key: string
      input: Record<string, unknown>
      conversationId?: number
    }> = []
    for (const src of actionSources) {
      const target = src.spec.source.actionPluginId ?? src.pluginId
      const key = `${src.pluginId}/${src.spec.id}`
      const invalid = verifyCompletionActionManifest(actions, target, src.spec.source.actionId, t)
      if (invalid !== null) {
        manifestErrors[key] = invalid
        continue
      }
      const manifest = actions.find((a) => a.pluginId === target && a.id === src.spec.source.actionId)!
      const plan = buildCompletionActionCall(manifest, query, { conversationId, profileId }, t)
      if (plan.input === null) {
        manifestErrors[key] = plan.error ?? t('composer.completion.fallbackUnsupported')
        continue
      }
      runnable.push({
        src,
        target,
        key,
        input: plan.input,
        ...(plan.conversationId !== undefined ? { conversationId: plan.conversationId } : {}),
      })
    }
    if (runnable.length === 0) {
      setActionState({ loading: false, contextKey, query, results: {}, errors: manifestErrors })
      return
    }
    setActionState((prev) => ({
      loading: true,
      contextKey,
      query: prev.contextKey === contextKey ? prev.query : query,
      results: prev.contextKey === contextKey ? prev.results : {},
      errors: manifestErrors,
    }))
    const timer = setTimeout(() => {
      void Promise.allSettled(
        runnable.map((entry) =>
          invokePluginAction(entry.target, entry.src.spec.source.actionId, entry.input, entry.conversationId),
        ),
      ).then((settled) => {
        if (generation !== actionGeneration.current) return
        const results: Record<string, ComposerCompletionItem[]> = {}
        const errors: Record<string, string> = { ...manifestErrors }
        settled.forEach((entry, index) => {
          const item = runnable[index]!
          if (entry.status === 'rejected') {
            errors[item.key] = entry.reason instanceof Error ? entry.reason.message : String(entry.reason)
            return
          }
          const parsed = parseCompletionActionResult(entry.value, t)
          if (parsed.items === null) errors[item.key] = parsed.error ?? t('composer.completion.fallbackInvalidResult')
          else results[item.key] = parsed.items
        })
        setActionState({ loading: false, contextKey, query, results, errors })
      })
    }, getCompletionQueryDebounceMs())
    return () => {
      clearTimeout(timer)
      // The generation has already been advanced by the next effect run; this
      // cleanup only stops this timer.
    }
  }, [sourceKey, query, contextKey, conversationId, profileId, invokePluginAction, actions, actionSources, t])

  // ---- Merge (pure render-time computation): preserve priority order across active sources ----
  return useMemo(() => {
    if (token === null || !active) return EMPTY_SNAPSHOT
    if (mode === 'categories') {
      return {
        hasSources,
        sourceCount: sources.length,
        mode,
        categories,
        matchedCategories: [],
        query,
        items: [],
        groups: [],
        total: 0,
        truncated: false,
        loading: false,
        errors: [],
      }
    }

    const groups: CompletionSourceGroupInput[] = []
    const errors: CompletionSourceError[] = []
    let loading = false

    const sessionStateByKey = new Map<string, { value?: unknown; hasValue: boolean; error?: string }>()
    for (const entry of sessionStates) {
      sessionStateByKey.set(
        `${entry.tuple.pluginId}\u0000${entry.tuple.docName}`,
        entry.state as { value?: unknown; hasValue: boolean; error?: string },
      )
    }

    for (const src of activeSources) {
      const source = src.spec.source
      const sourceId = completionSourceKey(src.pluginId, src.spec.id)
      const groupLabel = resolveLocalizedText(src.spec.label, locale).trim()
      const groupIcon = src.spec.icon

      if (source.kind === 'doc') {
        const key = `${src.pluginId}/${source.name}`
        if (Object.hasOwn(pluginDocs, key)) {
          const extracted = extractCompletionItems(pluginDocs[key], source.itemsField, t)
          if (extracted.error !== undefined) errors.push({ source: sourceId, message: extracted.error })
          if (extracted.items !== null) {
            groups.push({
              pluginId: src.pluginId,
              specId: src.spec.id,
              groupLabel,
              ...(groupIcon !== undefined ? { icon: groupIcon } : {}),
              items: filterByQuery(extracted.items, query),
            })
          }
        } else {
          const loadError = loadErrors[`doc:${key}`]
          if (loadError !== undefined) {
            errors.push({ source: sourceId, message: t('composer.completion.docLoadFailed', { error: loadError }) })
          } else {
            loading = true
          }
        }
        continue
      }

      if (source.kind === 'sessionDoc') {
        if (conversationId === undefined) {
          errors.push({
            source: sourceId,
            message: t('composer.completion.sessionDocNeedsConversation'),
          })
          continue
        }
        const label = `${src.pluginId}/${source.name}`
        const state = sessionStateByKey.get(`${src.pluginId}\u0000${source.name}`)
        if (state === undefined) {
          loading = true
          continue
        }
        if (state.error !== undefined) {
          errors.push({ source: label, message: state.error })
          continue
        }
        if (!state.hasValue) {
          loading = true
          continue
        }
        const extracted = extractCompletionItems(state.value, source.itemsField, t)
        if (extracted.error !== undefined) errors.push({ source: label, message: extracted.error })
        if (extracted.items !== null) {
          groups.push({
            pluginId: src.pluginId,
            specId: src.spec.id,
            groupLabel,
            ...(groupIcon !== undefined ? { icon: groupIcon } : {}),
            items: filterByQuery(extracted.items, query),
          })
        }
        continue
      }

      if (source.kind === 'action') {
        const error = actionState.errors[sourceId]
        if (error !== undefined) {
          errors.push({ source: sourceId, message: error })
          continue
        }
        const items = actionState.contextKey === contextKey && actionState.query === query ? actionState.results[sourceId] : undefined
        if (items !== undefined) {
          // The server already filtered by query; the client does not filter
          // again (preserving server-side fuzzy / pinyin matching semantics).
          groups.push({
            pluginId: src.pluginId,
            specId: src.spec.id,
            groupLabel,
            ...(groupIcon !== undefined ? { icon: groupIcon } : {}),
            items,
          })
        } else if (actionState.loading) {
          loading = true
        }
      }
    }

    const merged = mergeCompletionItems(groups)
    const visible = selectVisibleCompletionGroups(merged.groups, { locked: mode === 'locked' })
    const matchedCategories =
      mode === 'results' && sources.length >= 2 && query.trim() !== ''
        ? matchCompletionCategories(categories, query)
        : []
    return {
      hasSources,
      sourceCount: sources.length,
      mode,
      categories,
      ...(lockedCategory !== undefined ? { lockedCategory } : {}),
      matchedCategories,
      query,
      items: visible.items,
      groups: visible.groups,
      total: merged.total,
      truncated: merged.truncated,
      loading,
      errors,
    }
  }, [token, active, mode, query, conversationId, contextKey, hasSources, sources.length, activeSources, categories, lockedCategory, pluginDocs, loadErrors, sessionStates, actionState, locale, t])
}
