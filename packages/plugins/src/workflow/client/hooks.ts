/**
 * Shared client hooks for `builtin:workflow`:
 * - `useWorkflowRunsDoc` / `useWorkflowRunsSignal`: reactive plugin doc readers;
 * - `useInspectedRun`: lazy full-run `inspect` fetch with generation guard;
 * - `useWorkflowLibrary` / `useWorkflowPresets` / `useWorkflowRunsQuery`: unified action queries;
 * - `useWorkflowArgsState` & `useWorkflowTargetOptions`: shared form/target state for Library & Preset drawers.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { resolveLocalizedText, usePersistedState, type HelmxLocale } from '@helmx/ui'
import {
  useConversations,
  useHostNodes,
  useHostProfiles,
  usePluginAction,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  usePluginSessionDocState,
  type PluginDocLoadStatus,
} from '@helmx/plugin-client'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type {
  WorkflowNodeState,
  WorkflowPresetView,
  WorkflowRunStatus,
  WorkflowRunSummary,
  WorkflowRunsSignalDocState,
} from '../../contracts-types.js'
import {
  COPY,
  actionFailedNotice,
  formHydrateError,
  libListInvalid,
  workbenchResumeAllSkipped,
  workbenchResumeInvalidResult,
  workbenchResumeStarted,
} from './copy.js'
import {
  buildInitialFormState,
  compileFormValuesToArgs,
  extractSchemaFormFields,
  hydrateFormValuesFromJson,
  serializeFormValuesToJson,
  type ArgsFormFieldSpec,
  type ArgsFormValue,
} from './models.js'
import {
  asPlainRecord,
  extractWorkflowRunId,
  parseResumeFailedResult,
  parseSavedWorkflowList,
  parseWorkflowArgsInput,
  parseWorkflowPresetList,
  parseWorkflowRunList,
  type SavedWorkflowView,
} from './parsers.js'

export const PROFILE_DEFAULT_OPTION = '__default__'
const RUNS_SIGNAL_DOC_NAME = 'runs-signal'
const EMPTY_RUNS: ReadonlyArray<WorkflowRunSummary> = Object.freeze([])
const EMPTY_ID_LIST: string[] = []
const DEFAULT_MAX_PERSISTED_IDS = 64

export function useConversationsById(): {
  conversations: ReadonlyArray<ConversationSummary>
  conversationsById: ReadonlyMap<number, ConversationSummary>
} {
  const conversations = useConversations()
  const conversationsById = useMemo(
    () => new Map<number, ConversationSummary>(conversations.map((c) => [c.id, c])),
    [conversations],
  )
  return { conversations, conversationsById }
}

function sanitizePersistedIdList(ids: readonly string[], max: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    const trimmed = id.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= max) break
  }
  return out
}

function parsePersistedIds(raw: unknown, max = DEFAULT_MAX_PERSISTED_IDS): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return sanitizePersistedIdList(raw.filter((item): item is string => typeof item === 'string'), max)
}

export function usePersistedIdList(
  key: string,
  options: { scopeKey: string | undefined; enabled: boolean; max?: number },
): {
  ids: string[]
  idSet: ReadonlySet<string>
  add: (id: string) => void
  remove: (id: string) => void
  toggle: (id: string) => void
} {
  const max = options.max ?? DEFAULT_MAX_PERSISTED_IDS
  const parse = useCallback((raw: unknown) => parsePersistedIds(raw, max), [max])
  const [ids, setIds, clearIds] = usePersistedState<string[]>(key, EMPTY_ID_LIST, {
    tier: 'session',
    scopeKey: options.scopeKey,
    enabled: options.enabled,
    parse,
  })
  const idsRef = useRef(ids)
  idsRef.current = ids
  const idSet = useMemo(() => new Set(ids), [ids])

  const add = useCallback(
    (id: string): void => {
      const trimmed = id.trim()
      if (trimmed === '' || idsRef.current.includes(trimmed)) return
      const next = sanitizePersistedIdList([...idsRef.current, trimmed], max)
      idsRef.current = next
      setIds(next)
    },
    [max, setIds],
  )
  const remove = useCallback(
    (id: string): void => {
      if (!idsRef.current.includes(id)) return
      const next = idsRef.current.filter((item) => item !== id)
      idsRef.current = next
      if (next.length === 0) clearIds()
      else setIds(next)
    },
    [clearIds, setIds],
  )
  const toggle = useCallback((id: string): void => (idsRef.current.includes(id) ? remove(id) : add(id)), [add, remove])
  return { ids, idSet, add, remove, toggle }
}

export function launchExistingWorkflowRun(
  actionCtl: Pick<ReturnType<typeof usePluginAction>, 'run'>,
  opts: {
    run: Pick<WorkflowRunSummary, 'id' | 'conversationId'>
    kind: 'resume' | 'replay' | 'rerun'
    args?: unknown
    onSuccess?: (newRunId: string | undefined, raw: unknown) => void
    onError?: (message: string) => void
  },
): void {
  const { run, kind, args, onSuccess, onError } = opts
  const payload = {
    [kind === 'rerun' ? 'rerunFromRunId' : 'resumeFromRunId']: run.id,
    ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
    ...(args !== undefined ? { args } : {}),
  }
  void actionCtl.run('run', payload, {
    key: `${kind}:${run.id}`,
    onSuccess: (raw) => onSuccess?.(extractWorkflowRunId(raw), raw),
    ...(onError !== undefined ? { onError } : {}),
  })
}

export function useResumeFailedRuns(): {
  pending: boolean
  resumeFailed: (
    input: Record<string, unknown>,
    opts?: { notifyNoneAsInfo?: boolean; onDone?: () => void },
  ) => void
} {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const ctl = usePluginAction({
    notifyError: true,
    formatError: (err) =>
      actionFailedNotice(
        resolveLocalizedText(COPY.resume, locale),
        err instanceof Error ? err.message : String(err),
        locale,
      ),
  })
  const resumeFailed = (
    input: Record<string, unknown>,
    opts?: { notifyNoneAsInfo?: boolean; onDone?: () => void },
  ): void => {
    void ctl.run('resume_failed', input, {
      onSuccess: (raw) => {
        const parsed = parseResumeFailedResult(raw)
        if (parsed === undefined) {
          ctx.notify(workbenchResumeInvalidResult(locale), 'error')
          return
        }
        if (parsed.resumedCount > 0) {
          ctx.notify(workbenchResumeStarted(parsed.resumedCount, parsed.skippedCount, locale))
        } else if (opts?.notifyNoneAsInfo && parsed.skippedCount === 0) {
          ctx.notify(resolveLocalizedText(COPY.workbenchResumeNone, locale))
        } else {
          ctx.notify(workbenchResumeAllSkipped(parsed.skippedCount, locale), 'warning')
        }
        opts?.onDone?.()
      },
    })
  }
  return { pending: ctl.pending, resumeFailed }
}

export interface WorkflowRunsDocResult {
  runs: ReadonlyArray<WorkflowRunSummary>
  status: PluginDocLoadStatus
  retry: () => void
}

export function useWorkflowRunsDoc(conversationId: number | undefined): WorkflowRunsDocResult {
  const state = usePluginSessionDocState<{ runs?: WorkflowRunSummary[] }>(
    'runs',
    conversationId !== undefined ? { conversationId } : undefined,
  )
  return {
    runs: Array.isArray(state.data?.runs) ? state.data.runs : EMPTY_RUNS,
    status: state.status,
    retry: state.retry,
  }
}

export function useWorkflowRunsSignal(): WorkflowRunsSignalDocState | undefined {
  return usePluginDoc<WorkflowRunsSignalDocState>(RUNS_SIGNAL_DOC_NAME)
}

export interface InspectedRunState {
  loading: boolean
  error: string | undefined
  hasResult: boolean
  hasResolvedResult: boolean
  result: unknown
  nodes: ReadonlyArray<WorkflowNodeState> | undefined
  retry: () => void
}

export interface UseInspectedRunOptions {
  requireResult?: boolean
}

export function useInspectedRun(
  run: WorkflowRunSummary | undefined,
  enabled: boolean,
  options?: UseInspectedRunOptions,
): InspectedRunState {
  const ctx = usePluginContext()
  const ctxRef = useRef(ctx)
  ctxRef.current = ctx

  const [fetched, setFetched] = useState<
    { key: string; hasResult: boolean; result: unknown; nodes: ReadonlyArray<WorkflowNodeState> | undefined } | undefined
  >(undefined)
  const [loading, setLoading] = useState(false)
  const [errorState, setErrorState] = useState<{ key: string; message: string } | undefined>(undefined)
  const [nonce, setNonce] = useState(0)
  const generation = useRef(0)

  const runId = run?.id
  const requireResult = options?.requireResult ?? false
  const requireResultRef = useRef(requireResult)
  requireResultRef.current = requireResult

  const hasInlineResult = run?.result !== undefined
  const fetchKey = run !== undefined ? `${run.id}:${run.status}:${run.updatedAt}` : ''
  const cached = fetched !== undefined && fetched.key === fetchKey ? fetched : undefined
  const cacheSatisfied = cached !== undefined && (!requireResult || cached.hasResult)
  const needsInspect = runId !== undefined && enabled && !cacheSatisfied

  const retry = useCallback(() => {
    setErrorState(undefined)
    setNonce((n) => n + 1)
  }, [])

  useEffect(() => {
    if (!needsInspect || runId === undefined) {
      setLoading(false)
      return
    }
    const current = ++generation.current
    setLoading(true)
    setErrorState(undefined)
    void ctxRef.current
      .callAction('inspect', { runId })
      .then((raw) => {
        if (generation.current !== current) return
        const inspected = asPlainRecord(asPlainRecord(raw)?.['run'])
        if (inspected === undefined || inspected['id'] !== runId) {
          throw new Error(`Invalid inspect payload for ${runId}`)
        }
        const hasPayloadResult = Object.hasOwn(inspected, 'result')
        const nodes = Array.isArray(inspected['nodes']) ? (inspected['nodes'] as WorkflowNodeState[]) : undefined
        if (
          (requireResultRef.current && !hasPayloadResult) ||
          (!requireResultRef.current && !hasPayloadResult && nodes === undefined)
        ) {
          throw new Error(`Invalid inspect payload for ${runId}`)
        }
        setFetched({ key: fetchKey, hasResult: hasPayloadResult, result: hasPayloadResult ? inspected['result'] : undefined, nodes })
      })
      .catch((err: unknown) => {
        if (generation.current !== current) return
        setErrorState({ key: fetchKey, message: err instanceof Error ? err.message : String(err) })
      })
      .finally(() => {
        if (generation.current === current) setLoading(false)
      })
    return () => {
      generation.current += 1
    }
  }, [needsInspect, runId, fetchKey, nonce])

  return {
    loading,
    error: errorState?.key === fetchKey ? errorState.message : undefined,
    hasResult: hasInlineResult || run?.hasResult === true,
    hasResolvedResult: hasInlineResult || cached?.hasResult === true,
    result: hasInlineResult ? run?.result : cached?.result,
    nodes: cached?.nodes,
    retry,
  }
}

function useWorkflowActionQuery<T>(opts: {
  action: string
  input: Record<string, unknown>
  inputKey: string
  parse: (raw: unknown) => T | undefined
  invalidError: (locale: HelmxLocale) => string
  enabled?: boolean
  refreshKey?: number | string
  keepLoadingOnReload?: boolean
}): { data: T | undefined; loading: boolean; refreshing: boolean; error: string | undefined; reload: () => Promise<void> } {
  const { action, input, inputKey, parse, invalidError, enabled = true, refreshKey = 0, keepLoadingOnReload = false } = opts
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const ctxRef = useRef(ctx)
  ctxRef.current = ctx
  const localeRef = useRef(locale)
  localeRef.current = locale
  const inputRef = useRef(input)
  inputRef.current = input
  const parseRef = useRef(parse)
  parseRef.current = parse
  const invalidErrorRef = useRef(invalidError)
  invalidErrorRef.current = invalidError

  const [data, setData] = useState<T | undefined>(undefined)
  const [loading, setLoading] = useState(enabled)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [nonce, setNonce] = useState(0)
  const generation = useRef(0)
  const hasLoadedOnce = useRef(false)

  const reload = useCallback(async (): Promise<void> => {
    setNonce((n) => n + 1)
  }, [])

  useEffect(() => {
    if (!enabled) {
      setLoading(false)
      setRefreshing(false)
      return
    }
    const current = ++generation.current
    if (keepLoadingOnReload || !hasLoadedOnce.current) setLoading(true)
    else setRefreshing(true)
    setError(undefined)
    void ctxRef.current
      .callAction(action, inputRef.current)
      .then((raw) => {
        if (generation.current !== current) return
        const parsed = parseRef.current(raw)
        if (parsed === undefined) {
          setError(invalidErrorRef.current(localeRef.current))
        } else {
          hasLoadedOnce.current = true
          setData(parsed)
        }
      })
      .catch((err: unknown) => {
        if (generation.current !== current) return
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (generation.current === current) {
          setLoading(false)
          setRefreshing(false)
        }
      })
    return () => {
      generation.current += 1
    }
  }, [action, enabled, inputKey, refreshKey, nonce, keepLoadingOnReload])

  return { data, loading, refreshing, error, reload }
}

const EMPTY_INPUT = {}

export interface WorkflowLibraryState {
  items: SavedWorkflowView[] | undefined
  loading: boolean
  error: string | undefined
  reload: () => Promise<void>
}

export function useWorkflowLibrary(): WorkflowLibraryState {
  const q = useWorkflowActionQuery({
    action: 'list',
    input: EMPTY_INPUT,
    inputKey: '',
    parse: parseSavedWorkflowList,
    invalidError: libListInvalid,
    keepLoadingOnReload: true,
  })
  return { items: q.data, loading: q.loading, error: q.error, reload: q.reload }
}

export interface WorkflowPresetsState {
  presets: WorkflowPresetView[] | undefined
  loading: boolean
  error: string | undefined
  reload: () => Promise<void>
}

export function useWorkflowPresets(refreshKey: number | string = 0): WorkflowPresetsState {
  const q = useWorkflowActionQuery({
    action: 'preset_list',
    input: EMPTY_INPUT,
    inputKey: '',
    parse: parseWorkflowPresetList,
    invalidError: (l) => resolveLocalizedText(COPY.presetsListInvalid, l),
    refreshKey,
  })
  return { presets: q.data, loading: q.loading, error: q.error, reload: q.reload }
}

export interface UseWorkflowRunsQueryOptions {
  savedName?: string
  presetId?: string
  standalone?: boolean
  status?: WorkflowRunStatus
  limit?: number
  enabled?: boolean
  refreshKey?: number | string
}

export interface WorkflowRunsQueryState {
  runs: WorkflowRunSummary[] | undefined
  loading: boolean
  refreshing: boolean
  error: string | undefined
  reload: () => Promise<void>
}

export function useWorkflowRunsQuery(options: UseWorkflowRunsQueryOptions = {}): WorkflowRunsQueryState {
  const { savedName, presetId, standalone, status, limit = 100, enabled = true, refreshKey = 0 } = options
  const input: Record<string, unknown> = { limit }
  if (savedName !== undefined) input['savedName'] = savedName
  if (presetId !== undefined) input['presetId'] = presetId
  if (standalone !== undefined) input['standalone'] = standalone
  if (status !== undefined) input['status'] = status
  const inputKey = `${savedName ?? ''}|${presetId ?? ''}|${String(standalone ?? '')}|${status ?? ''}|${limit}`
  const q = useWorkflowActionQuery({
    action: 'runs',
    input,
    inputKey,
    parse: parseWorkflowRunList,
    invalidError: (l) => resolveLocalizedText(COPY.libRunsLoadError, l),
    enabled,
    refreshKey,
  })
  return { runs: q.data, loading: q.loading, refreshing: q.refreshing, error: q.error, reload: q.reload }
}

export function useWorkflowTargetOptions(selectedNodeId?: string): {
  nodeOptions: Array<{ value: string; label: string }>
  profileOptions: Array<{ value: string; label: string }>
  nodesLoading: boolean
} {
  const locale = usePluginLocale()
  const nodes = useHostNodes()
  const profiles = useHostProfiles()

  const nodeOptions = useMemo(() => {
    const opts = [{ value: 'local', label: resolveLocalizedText(COPY.libNodeLocalDefault, locale) }]
    for (const node of nodes ?? []) {
      if (node.id === 'local') continue
      const suffix = node.hostname ? ` (${node.hostname})` : ''
      const offline = node.online ? '' : locale === 'zh-CN' ? ' [离线]' : ' [offline]'
      opts.push({ value: node.id, label: `${node.id}${suffix}${offline}` })
    }
    if (selectedNodeId && selectedNodeId !== 'local' && !opts.some((o) => o.value === selectedNodeId)) {
      opts.push({
        value: selectedNodeId,
        label: locale === 'zh-CN' ? `${selectedNodeId} [未知]` : `${selectedNodeId} [unknown]`,
      })
    }
    return opts
  }, [nodes, selectedNodeId, locale])

  const profileOptions = useMemo(
    () => [
      { value: PROFILE_DEFAULT_OPTION, label: resolveLocalizedText(COPY.libProfileDefaultOption, locale) },
      ...(profiles ?? []).map((p) => ({
        value: p.id,
        label: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id,
      })),
    ],
    [profiles, locale],
  )

  return { nodeOptions, profileOptions, nodesLoading: nodes === undefined }
}

export interface WorkflowArgsStateResult {
  fields: ReadonlyArray<ArgsFormFieldSpec>
  supported: boolean
  mode: 'form' | 'json'
  jsonDraft: string
  formValues: Record<string, ArgsFormValue>
  fieldErrors: Record<string, string>
  error: string | undefined
  setError: (error: string | undefined) => void
  onModeChange: (next: 'form' | 'json') => void
  onJsonDraftChange: (next: string) => void
  onFieldChange: (key: string, value: ArgsFormValue) => void
  reset: (schema: Record<string, unknown> | undefined, initialArgs?: Record<string, unknown>) => void
  mergeDefaults: (schema: Record<string, unknown> | undefined) => void
  resolveArgs: (opts?: { objectOnly?: boolean }) => { ok: true; args: unknown } | { ok: false }
}

function hydrateArgsInit(
  schema: Record<string, unknown> | undefined,
  initialArgs?: Record<string, unknown>,
): { mode: 'form' | 'json'; jsonDraft: string; formValues: Record<string, ArgsFormValue>; touched: Record<string, boolean> } {
  const extracted = extractSchemaFormFields(schema)
  if (initialArgs !== undefined && Object.keys(initialArgs).length > 0) {
    const json = JSON.stringify(initialArgs, null, 2)
    if (extracted.supported) {
      const hydrated = hydrateFormValuesFromJson(extracted.fields, json)
      if (hydrated.ok) return { mode: 'form', jsonDraft: json, formValues: hydrated.values, touched: hydrated.touched }
    }
    const base = buildInitialFormState(extracted.fields)
    return { mode: 'json', jsonDraft: json, formValues: base.values, touched: base.touched }
  }
  const base = buildInitialFormState(extracted.fields)
  return { mode: extracted.supported ? 'form' : 'json', jsonDraft: '', formValues: base.values, touched: base.touched }
}

export function useWorkflowArgsState(
  schema: Record<string, unknown> | undefined,
  initialArgs?: Record<string, unknown>,
): WorkflowArgsStateResult {
  const locale = usePluginLocale()
  const extracted = useMemo(() => extractSchemaFormFields(schema), [schema])
  const [state, setState] = useState(() => hydrateArgsInit(schema, initialArgs))
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | undefined>(undefined)

  const reset = useCallback((nextSchema: Record<string, unknown> | undefined, nextArgs?: Record<string, unknown>) => {
    setState(hydrateArgsInit(nextSchema, nextArgs))
    setFieldErrors({})
    setError(undefined)
  }, [])

  const mergeDefaults = useCallback((nextSchema: Record<string, unknown> | undefined) => {
    if (nextSchema === undefined) return
    const nextExtracted = extractSchemaFormFields(nextSchema)
    if (nextExtracted.fields.length === 0) return
    setState((prev) => {
      const defaults = buildInitialFormState(nextExtracted.fields).values
      let changed = false
      const merged = { ...prev.formValues }
      for (const f of nextExtracted.fields) {
        if (!Object.hasOwn(merged, f.key) && Object.hasOwn(defaults, f.key)) {
          merged[f.key] = defaults[f.key]!
          changed = true
        }
      }
      const nextMode =
        nextExtracted.supported && prev.mode === 'json' && prev.jsonDraft === '' ? 'form' : prev.mode
      if (!changed && nextMode === prev.mode) return prev
      return { ...prev, mode: nextMode, formValues: merged }
    })
  }, [])

  const onModeChange = useCallback(
    (next: 'form' | 'json') => {
      setError(undefined)
      setFieldErrors({})
      if (next === 'json' && state.mode === 'form') {
        setState((prev) => ({
          ...prev,
          mode: 'json',
          jsonDraft: serializeFormValuesToJson(extracted.fields, prev.formValues, prev.touched),
        }))
        return
      }
      if (next === 'form' && state.mode === 'json') {
        const hydrated = hydrateFormValuesFromJson(extracted.fields, state.jsonDraft)
        if (!hydrated.ok) {
          setError(formHydrateError(hydrated.reason, hydrated.detail, locale))
          return
        }
        setState((prev) => ({ ...prev, mode: 'form', formValues: hydrated.values, touched: hydrated.touched }))
        return
      }
      setState((prev) => ({ ...prev, mode: next }))
    },
    [extracted.fields, locale, state.jsonDraft, state.mode],
  )

  const onJsonDraftChange = useCallback((next: string) => {
    setState((prev) => ({ ...prev, jsonDraft: next }))
    setError(undefined)
  }, [])

  const onFieldChange = useCallback((key: string, value: ArgsFormValue) => {
    setState((prev) => ({
      ...prev,
      formValues: { ...prev.formValues, [key]: value },
      touched: { ...prev.touched, [key]: true },
    }))
    setFieldErrors((prev) => {
      if (!Object.hasOwn(prev, key)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    setError(undefined)
  }, [])

  const resolveArgs = useCallback(
    (opts?: { objectOnly?: boolean }): { ok: true; args: unknown } | { ok: false } => {
      if (extracted.supported && state.mode === 'form') {
        const compiled = compileFormValuesToArgs(extracted.fields, state.formValues, state.touched, locale)
        if (!compiled.ok) {
          setFieldErrors(compiled.fieldErrors)
          setError(compiled.summary)
          return { ok: false }
        }
        setFieldErrors({})
        setError(undefined)
        return { ok: true, args: Object.keys(compiled.args).length > 0 ? compiled.args : undefined }
      }
      const parsed = parseWorkflowArgsInput(state.jsonDraft, locale)
      if (!parsed.ok) {
        setError(parsed.error)
        return { ok: false }
      }
      if (opts?.objectOnly && parsed.args !== undefined) {
        const rec = asPlainRecord(parsed.args)
        if (rec === undefined) {
          setError(resolveLocalizedText(COPY.presetsArgsObjectOnly, locale))
          return { ok: false }
        }
        setFieldErrors({})
        setError(undefined)
        return { ok: true, args: Object.keys(rec).length > 0 ? rec : undefined }
      }
      setFieldErrors({})
      setError(undefined)
      return { ok: true, args: parsed.args }
    },
    [extracted.fields, extracted.supported, locale, state.formValues, state.jsonDraft, state.mode, state.touched],
  )

  return {
    fields: extracted.fields,
    supported: extracted.supported,
    mode: state.mode,
    jsonDraft: state.jsonDraft,
    formValues: state.formValues,
    fieldErrors,
    error,
    setError,
    onModeChange,
    onJsonDraftChange,
    onFieldChange,
    reset,
    mergeDefaults,
    resolveArgs,
  }
}
