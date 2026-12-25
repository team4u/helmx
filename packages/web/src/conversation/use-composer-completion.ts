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
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSessionDocSnapshots, type DocState } from './use-session-doc-snapshots.js'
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
  resolveCompletionActionManifest,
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

const selectState = (state: DocState) => state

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
  const { ensurePluginDoc, invokePluginAction } = useStoreActions()
  const { locale, t } = useWebLocale()
  const trigger = token === null ? null : token.trigger
  const query = token?.query ?? ''

  // ---- All in-scope sources (trigger + scope filter, stable priority desc) ----
  const sources = useMemo(
    () => trigger !== null && trigger !== '/' ? completersForTrigger(completers, trigger, conversation, scopeTarget) : [],
    [trigger, completers, conversation, scopeTarget],
  )
  const categories = useMemo(() => buildCompletionCategories(sources, locale), [sources, locale])
  const lockedSource = lockedSourceKey ? sources.find(src => completionSourceKey(src.pluginId, src.spec.id) === lockedSourceKey) : undefined
  const lockedCategory = lockedSource && categories.find(cat => cat.key === lockedSourceKey)
  const mode = lockedSource ? 'locked' : sources.length >= 2 && query.trim() === '' ? 'categories' : 'results'
  // Only query/subscribe activeSources: category directory mode makes zero backend requests,
  // and locked mode queries only the chosen category.
  const activeSources = useMemo(() => {
    if (mode === 'categories') return []
    if (mode === 'locked' && lockedSource !== undefined) return [lockedSource]
    return sources
  }, [mode, lockedSource, sources])
  const { docs, docKeys, docErrorKeys, sessionTuples, actionSources } = useMemo(() => {
    const docs = []
    const sessionTuples = []
    const actionSources = []
    for (const { pluginId, spec } of activeSources) {
      const { source } = spec
      if (source.kind === 'doc') docs.push({ pluginId, name: source.name, key: `${pluginId}/${source.name}` })
      else if (source.kind === 'sessionDoc') sessionTuples.push({ pluginId, docName: source.name })
      else if (source.kind === 'action') actionSources.push({
        key: `${pluginId}/${spec.id}`,
        target: source.actionPluginId ?? pluginId,
        actionId: source.actionId,
      })
    }
    const docKeys = docs.map(doc => doc.key)
    return { docs, docKeys, docErrorKeys: docKeys.map(key => `doc:${key}`), sessionTuples, actionSources }
  }, [activeSources])
  const pluginDocs = usePluginDocsSubset(docKeys)
  const loadErrors = useLoadErrorsSubset(docErrorKeys)
  const actions = useCatalogActions(actionSources.length > 0)

  // Only request missing docs when the source selection changes, not on every doc update.
  useEffect(() => {
    for (const { pluginId, name, key } of docs) {
      if (!Object.hasOwn(pluginDocs, key)) void ensurePluginDoc(pluginId, name)
    }
  }, [docs, ensurePluginDoc])

  const sessionStates = useSessionDocSnapshots(conversationId, sessionTuples, selectState, true)

  // ---- action sources: debounce + generation race guard ----
  const [actionState, setActionState] = useState<ActionSourceState>(ACTION_IDLE)
  const actionGeneration = useRef(0)
  useEffect(() => {
    const generation = ++actionGeneration.current
    if (actionSources.length === 0) {
      setActionState(ACTION_IDLE)
      return
    }
    // Verify the real manifest and the input plan before invoking (unregistered
    // / non-idempotent / conversation-required without one are all rejected
    // explicitly).
    const manifestErrors: Record<string, string> = {}
    const runnable: Array<typeof actionSources[number] & { input: Record<string, unknown>; conversationId?: number }> = []
    for (const { key, target, actionId } of actionSources) {
      const manifest = resolveCompletionActionManifest(actions, target, actionId, t)
      if (typeof manifest === 'string') {
        manifestErrors[key] = manifest
        continue
      }
      const plan = buildCompletionActionCall(manifest, query, { conversationId, profileId }, t)
      if (plan.input === null) manifestErrors[key] = plan.error ?? t('composer.completion.fallbackUnsupported')
      else runnable.push({ key, target, actionId, input: plan.input, conversationId: plan.conversationId })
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
          invokePluginAction(entry.target, entry.actionId, entry.input, entry.conversationId),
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
  }, [query, contextKey, conversationId, profileId, invokePluginAction, actions, actionSources, t])

  // ---- Merge (pure render-time computation): preserve priority order across active sources ----
  return useMemo(() => {
    if (token === null || sources.length === 0) return EMPTY_SNAPSHOT
    const base = { hasSources: true, sourceCount: sources.length, mode, categories, query } as const
    if (mode === 'categories') return { ...EMPTY_SNAPSHOT, ...base }

    const groups: CompletionSourceGroupInput[] = []
    const errors: CompletionSourceError[] = []
    let loading = false
    const sessions = new Map(sessionTuples.map(({ pluginId, docName }, i) => [`${pluginId}\0${docName}`, sessionStates[i]]))
    for (const { pluginId, spec } of activeSources) {
      const { source } = spec
      const sourceId = completionSourceKey(pluginId, spec.id)
      let items: ComposerCompletionItem[] | null | undefined
      if (source.kind === 'action') {
        const message = actionState.errors[sourceId]
        if (message !== undefined) {
          errors.push({ source: sourceId, message })
          continue
        }
        // Keep server-side fuzzy / pinyin matching intact.
        if (actionState.contextKey === contextKey && actionState.query === query) items = actionState.results[sourceId]
        if (items === undefined) loading ||= actionState.loading
      } else {
        const key = `${pluginId}/${source.name}`
        let value: unknown
        if (source.kind === 'doc') {
          if (!Object.hasOwn(pluginDocs, key)) {
            const error = loadErrors[`doc:${key}`]
            if (error === undefined) loading = true
            else errors.push({ source: sourceId, message: t('composer.completion.docLoadFailed', { error }) })
            continue
          }
          value = pluginDocs[key]
        } else {
          if (conversationId === undefined) {
            errors.push({ source: sourceId, message: t('composer.completion.sessionDocNeedsConversation') })
            continue
          }
          const state = sessions.get(`${pluginId}\0${source.name}`)
          if (state?.error !== undefined) {
            errors.push({ source: key, message: state.error })
            continue
          }
          if (!state?.hasValue) {
            loading = true
            continue
          }
          value = state.value
        }
        const extracted = extractCompletionItems(value, source.itemsField, t)
        if (extracted.error !== undefined) errors.push({ source: source.kind === 'doc' ? sourceId : key, message: extracted.error })
        if (extracted.items !== null) items = filterByQuery(extracted.items, query)
      }
      if (items) groups.push({
        pluginId,
        specId: spec.id,
        groupLabel: resolveLocalizedText(spec.label, locale).trim(),
        ...(spec.icon !== undefined ? { icon: spec.icon } : {}),
        items,
      })
    }

    const merged = mergeCompletionItems(groups)
    const visible = selectVisibleCompletionGroups(merged.groups, { locked: mode === 'locked' })
    const matchedCategories =
      mode === 'results' && sources.length >= 2 && query.trim() !== ''
        ? matchCompletionCategories(categories, query)
        : []
    return {
      ...base,
      ...(lockedCategory !== undefined ? { lockedCategory } : {}),
      matchedCategories,
      items: visible.items,
      groups: visible.groups,
      total: merged.total,
      truncated: merged.truncated,
      loading,
      errors,
    }
  }, [token, mode, query, conversationId, contextKey, sessionTuples, sources.length, activeSources, categories, lockedCategory, pluginDocs, loadErrors, sessionStates, actionState, locale, t])
}
