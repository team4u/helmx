/**
 * Shared client hooks for `builtin:workflow`:
 * - `useT`, `useLatestRef`, `useAsyncRequest`, `useWorkflowAction`, `buildTargetPayload`;
 * - `useWorkflowRunsDoc`, `useWorkflowRunsSignal`, `useInspectedRun`, `useWorkflowLibrary`, `useWorkflowPresets`, `useWorkflowRunsQuery`;
 * - `useWorkflowArgsState`, `useWorkflowTargetOptions`, `usePersistedIdList`, `useResumeFailedRuns`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { resolveLocalizedText, useIsomorphicLayoutEffect, usePersistedState, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import {
  useConversations, useHostNodes, useHostProfiles, usePluginAction, usePluginContext, usePluginDoc,
  schemaFormErrorsFrom, schemaValuePath, usePluginLocale, usePluginSessionDocState, type RunPluginActionOptions,
} from '@helmx/plugin-client'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WorkflowNodeState, WorkflowRunStatus, WorkflowRunSummary, WorkflowRunsSignalDocState } from '../../contracts-types.js'
import { buildWorkflowDateRules, collectWorkflowDateFields, dateRuleDraftPointers, type WorkflowDateRuleDraft } from './date-rule-model.js'
import { COPY, dateRuleIssueMessage, actionFailedNotice, formHydrateError, libListInvalid, workbenchResumeInvalidResult, workbenchResumeOutcome } from './copy.js'
import {
  buildInitialFormState, compileFormValuesToArgs, extractSchemaFormFields, hydrateFormValuesFromJson,
  type ArgsFormFieldSpec, type ArgsFormValue,
} from './models.js'
import {
  asPlainRecord, extractWorkflowRunId, parseResumeFailedResult, parseSavedWorkflowList,
  parseWorkflowArgsInput, parseWorkflowPresetList, parseWorkflowRunList,
} from './parsers.js'

export const PROFILE_DEFAULT_OPTION = '__default__'
const EMPTY_RUNS: ReadonlyArray<WorkflowRunSummary> = Object.freeze([])
const EMPTY_IDS: string[] = []
const EMPTY_INPUT = {}

export function useT(): { locale: HelmxLocale; t: (text: LocalizedText) => string } {
  const locale = usePluginLocale()
  return { locale, t: (text: LocalizedText) => resolveLocalizedText(text, locale) }
}

export function useLatestRef<T>(value: T): MutableRefObject<T> {
  const ref = useRef(value)
  ref.current = value
  return ref
}

export function useWorkflowAction(labelFor: (actionId: string) => LocalizedText, notifyError = true) {
  const ctx = usePluginContext()
  const { locale, t } = useT()
  const { run, ...action } = usePluginAction({
    formatError: (err, id) => actionFailedNotice(t(labelFor(id)), err instanceof Error ? err.message : String(err), locale),
  })
  const runWithFeedback = useCallback(<T = unknown>(id: string, input?: unknown, options?: RunPluginActionOptions<T>) => {
    if (!notifyError || options?.onError) return run(id, input, options)
    return run(id, input, { ...options, onError: (message) => ctx.notify(message, 'error') })
  }, [ctx, notifyError, run])
  return { ...action, run: runWithFeedback }
}

interface LaunchTarget { nodeId: string; cwd: string; profileId: string }

export function buildTargetPayload(input: LaunchTarget & { args?: unknown }): Record<string, unknown> {
  const cwd = input.cwd.trim()
  return {
    ...(input.nodeId && input.nodeId !== 'local' ? { nodeId: input.nodeId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(input.profileId && input.profileId !== PROFILE_DEFAULT_OPTION ? { profileId: input.profileId } : {}),
    ...(input.args !== undefined ? { args: input.args } : {}),
  }
}

/** Launch, save-as-preset and preset editing must omit the same date-controlled arguments. */
export function resolveLaunchPayload(
  target: LaunchTarget, state: WorkflowArgsStateResult, drafts: WorkflowDateRuleDraft[], locale: HelmxLocale, objectOnly: boolean,
) {
  const built = buildWorkflowDateRules(drafts, collectWorkflowDateFields(state.fields))
  if (!built.ok) {
    state.setError(dateRuleIssueMessage(built.reason, built.index + 1, locale))
    return undefined
  }
  const resolved = state.resolveArgs({ objectOnly, omitPaths: [...dateRuleDraftPointers(drafts)] })
  if (!resolved.ok) return undefined
  return {
    ...buildTargetPayload({ ...target, args: resolved.args }),
    ...(built.rules.length ? { dateRules: built.rules } : {}),
  }
}

export function useConversationsById() {
  const conversations = useConversations()
  const conversationsById = useMemo(() => new Map<number, ConversationSummary>(conversations.map((c) => [c.id, c])), [conversations])
  return { conversations, conversationsById }
}

function sanitizePersistedIds(ids: readonly string[], max: number): string[] {
  const out: string[] = [], seen = new Set<string>()
  for (const id of ids) {
    const t = id.trim()
    if (t && !seen.has(t)) {
      seen.add(t)
      out.push(t)
      if (out.length >= max) break
    }
  }
  return out
}

export function usePersistedIdList(key: string, options: { scopeKey: string | undefined; enabled: boolean; max?: number }) {
  const max = options.max ?? 64
  const parse = useCallback((raw: unknown) => (Array.isArray(raw) ? sanitizePersistedIds(raw.filter((i): i is string => typeof i === 'string'), max) : undefined), [max])
  const [ids, setIds, clearIds] = usePersistedState<string[]>(key, EMPTY_IDS, { tier: 'session', scopeKey: options.scopeKey, enabled: options.enabled, parse })
  const idsRef = useLatestRef(ids)
  const idSet = useMemo(() => new Set(ids), [ids])
  const add = useCallback((id: string) => {
    const t = id.trim()
    if (!t || idsRef.current.includes(t)) return
    const next = sanitizePersistedIds([...idsRef.current, t], max)
    idsRef.current = next
    setIds(next)
  }, [max, setIds, idsRef])
  const remove = useCallback((id: string) => {
    if (!idsRef.current.includes(id)) return
    const next = idsRef.current.filter((item) => item !== id)
    idsRef.current = next
    if (next.length === 0) clearIds()
    else setIds(next)
  }, [clearIds, setIds, idsRef])
  const toggle = useCallback((id: string) => (idsRef.current.includes(id) ? remove(id) : add(id)), [add, remove, idsRef])
  return { ids, idSet, add, remove, toggle }
}

type WorkflowRunMutationOptions = Pick<RunPluginActionOptions<unknown>, 'key' | 'onError' | 'onSuccess'>

// Run details can disappear while a mutation is pending. The dialog's callbacks
// still need the outcome to decide where to surface it.
export function useWorkflowRunMutation(reportAfterUnmount: boolean) {
  const ctx = usePluginContext(), { locale, t } = useT()
  const mounted = useRef(false)
  const inFlight = useRef(false)
  const [pendingKey, setPendingKey] = useState<string>()
  useIsomorphicLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const run = async (actionId: 'abort' | 'run', input: unknown, options: WorkflowRunMutationOptions): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setPendingKey(options.key ?? actionId)
    let result: unknown
    try {
      result = await ctx.callAction(actionId, input)
    } catch (err) {
      if (mounted.current || reportAfterUnmount) {
        const label = t(actionId === 'abort' ? COPY.abort : options.key?.startsWith('rerun:') ? COPY.rerun : options.key?.startsWith('replay:') ? COPY.replay : COPY.resume)
        const message = actionFailedNotice(label, err instanceof Error ? err.message : String(err), locale)
        if (options.onError) options.onError(message, err)
        else ctx.notify(message, 'error')
      }
      return
    } finally {
      inFlight.current = false
      setPendingKey(undefined)
    }
    if (mounted.current || reportAfterUnmount) options.onSuccess?.(result)
  }
  return { pendingKey, pending: pendingKey !== undefined, run }
}

export function launchExistingWorkflowRun(
  actionCtl: { run: (actionId: 'run', input: unknown, options: WorkflowRunMutationOptions) => Promise<unknown> },
  { run, kind, args, onSuccess, onError }: {
    run: Pick<WorkflowRunSummary, 'id' | 'conversationId'>
    kind: 'resume' | 'replay' | 'rerun'
    args?: unknown
    onSuccess?: (newRunId: string | undefined, raw: unknown) => void
    onError?: (message: string) => void
  },
): void {
  void actionCtl.run(
    'run',
    { [kind === 'rerun' ? 'rerunFromRunId' : 'resumeFromRunId']: run.id, ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}), ...(args !== undefined ? { args } : {}) },
    { key: `${kind}:${run.id}`, onSuccess: (raw) => onSuccess?.(extractWorkflowRunId(raw), raw), ...(onError ? { onError } : {}) },
  )
}

export function useResumeFailedRuns() {
  const ctx = usePluginContext(), { locale, t } = useT(), ctl = useWorkflowAction(() => COPY.resume)
  const resumeFailed = (input: Record<string, unknown>, onDone?: () => void) => {
    void ctl.run('resume_failed', input, {
      onSuccess: (raw) => {
        const parsed = parseResumeFailedResult(raw)
        if (!parsed) { ctx.notify(workbenchResumeInvalidResult(locale), 'error'); return }
        const { resumedCount, skipped } = parsed
        if (skipped.length > 0) {
          const failedCount = skipped.filter((item) => item.kind === 'failed').length
          const body = skipped.map(({ runId, reason, kind }) => {
            const label = t(kind === 'failed' ? COPY.workbenchResumeFailed : COPY.workbenchResumeSkipped)
            return `${label} ${runId}: ${reason}`
          }).join(' · ')
          ctx.notify(workbenchResumeOutcome(resumedCount, skipped.length - failedCount, failedCount, locale),
            resumedCount === 0 && failedCount > 0 ? 'error' : 'warning', { body })
        } else {
          ctx.notify(resumedCount > 0 ? workbenchResumeOutcome(resumedCount, 0, 0, locale) : t(COPY.workbenchResumeNone), 'info')
        }
        onDone?.()
      },
    })
  }
  return { pending: ctl.pending, resumeFailed }
}

export function useWorkflowRunsDoc(conversationId: number | undefined) {
  const state = usePluginSessionDocState<{ runs?: WorkflowRunSummary[] }>('runs', conversationId !== undefined ? { conversationId } : undefined)
  return { runs: Array.isArray(state.data?.runs) ? state.data.runs : EMPTY_RUNS, status: state.status, retry: state.retry }
}
export const useWorkflowRunsSignal = (): WorkflowRunsSignalDocState | undefined => usePluginDoc<WorkflowRunsSignalDocState>('runs-signal')

export interface AsyncRequestState<T> {
  data: T | undefined; setData: Dispatch<SetStateAction<T | undefined>>
  loading: boolean; refreshing: boolean; error: string | undefined; reload: (silent?: boolean) => void
}

export function useAsyncRequest<T>(
  fetchFn: () => Promise<T>,
  { key, resetKey, enabled = true, keepLoadingOnReload = false }: { key: string; resetKey?: string; enabled?: boolean; keepLoadingOnReload?: boolean },
): AsyncRequestState<T> {
  const fetchRef = useLatestRef(fetchFn)
  const [data, setData] = useState<T | undefined>(undefined)
  const [loading, setLoading] = useState(enabled)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [trigger, setTrigger] = useState({ nonce: 0, silent: false })
  const generation = useRef(0), hasLoadedOnce = useRef(false), prevResetKey = useRef(resetKey)

  const reload = useCallback((silent = false) => setTrigger((p) => ({ nonce: p.nonce + 1, silent })), [])

  useEffect(() => {
    if (prevResetKey.current !== resetKey) {
      prevResetKey.current = resetKey
      hasLoadedOnce.current = false
      setData(undefined)
      setError(undefined)
    }
    if (!enabled) {
      setLoading(false)
      setRefreshing(false)
      return
    }
    const current = ++generation.current
    if (!(trigger.nonce > 0 && trigger.silent) && (keepLoadingOnReload || !hasLoadedOnce.current)) setLoading(true)
    else setRefreshing(true)
    setError(undefined)
    void fetchRef.current()
      .then((res) => {
        if (generation.current === current) {
          hasLoadedOnce.current = true
          setData(res)
        }
      })
      .catch((err: unknown) => {
        if (generation.current === current) setError(err instanceof Error ? err.message : String(err))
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
  }, [key, resetKey, enabled, keepLoadingOnReload, trigger, fetchRef])

  return { data, setData, loading, refreshing, error, reload }
}

export function useInspectedRun(run: WorkflowRunSummary | undefined, enabled: boolean, options?: { requireResult?: boolean }) {
  const ctx = usePluginContext()
  const runId = run?.id, requireResult = options?.requireResult ?? false, hasInlineResult = run?.result !== undefined
  const fetchKey = run ? `${run.id}:${run.status}:${run.updatedAt}` : ''
  const [fetched, setFetched] = useState<{ key: string; hasResult: boolean; result: unknown; nodes: ReadonlyArray<WorkflowNodeState> | undefined } | undefined>(undefined)
  const cached = fetched?.key === fetchKey ? fetched : undefined
  const needsInspect = runId !== undefined && enabled && !(cached && (!requireResult || cached.hasResult))

  const req = useAsyncRequest(async () => {
    const inspected = asPlainRecord(asPlainRecord(await ctx.callAction('inspect', { runId }))?.['run'])
    if (!inspected || inspected['id'] !== runId) throw new Error(`Invalid inspect payload for ${runId}`)
    const hasPayloadResult = Object.hasOwn(inspected, 'result')
    const nodes = Array.isArray(inspected['nodes']) ? (inspected['nodes'] as WorkflowNodeState[]) : undefined
    if ((requireResult && !hasPayloadResult) || (!requireResult && !hasPayloadResult && !nodes)) throw new Error(`Invalid inspect payload for ${runId}`)
    const next = { key: fetchKey, hasResult: hasPayloadResult, result: hasPayloadResult ? inspected['result'] : undefined, nodes }
    setFetched(next)
    return next
  }, { key: fetchKey, enabled: needsInspect, keepLoadingOnReload: true })

  return {
    loading: req.loading, error: needsInspect ? req.error : undefined,
    hasResult: hasInlineResult || run?.hasResult === true, hasResolvedResult: hasInlineResult || cached?.hasResult === true,
    result: hasInlineResult ? run?.result : cached?.result, nodes: cached?.nodes,
    retry: useCallback(() => req.reload(false), [req.reload]),
  }
}

function useWorkflowActionQuery<T>(opts: { action: string; input: Record<string, unknown>; inputKey: string; parse: (raw: unknown) => T | undefined; invalidError: (l: HelmxLocale) => string; enabled?: boolean; refreshKey?: number | string; keepLoadingOnReload?: boolean }) {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const req = useAsyncRequest(async () => {
    const parsed = opts.parse(await ctx.callAction(opts.action, opts.input))
    if (parsed === undefined) throw new Error(opts.invalidError(locale))
    return parsed
  }, { key: `${opts.action}|${opts.inputKey}|${String(opts.refreshKey ?? 0)}`, enabled: opts.enabled, keepLoadingOnReload: opts.keepLoadingOnReload })
  const reload = useCallback(async () => req.reload(false), [req.reload])
  return { data: req.data, loading: req.loading, refreshing: req.refreshing, error: req.error, reload }
}

export function useWorkflowLibrary() {
  const q = useWorkflowActionQuery({ action: 'list', input: EMPTY_INPUT, inputKey: '', parse: parseSavedWorkflowList, invalidError: libListInvalid, keepLoadingOnReload: true })
  return { items: q.data, loading: q.loading, error: q.error, reload: q.reload }
}

export function useWorkflowPresets(refreshKey: number | string = 0) {
  const q = useWorkflowActionQuery({ action: 'preset_list', input: EMPTY_INPUT, inputKey: '', parse: parseWorkflowPresetList, invalidError: (l) => resolveLocalizedText(COPY.presetsListInvalid, l), refreshKey })
  return { presets: q.data, loading: q.loading, error: q.error, reload: q.reload }
}

export function useWorkflowRunsQuery(options: { savedName?: string; presetId?: string; standalone?: boolean; status?: WorkflowRunStatus; limit?: number; enabled?: boolean; refreshKey?: number | string } = {}) {
  const { savedName, presetId, standalone, status, limit = 100, enabled = true, refreshKey = 0 } = options
  const input: Record<string, unknown> = { limit, ...(savedName !== undefined ? { savedName } : {}), ...(presetId !== undefined ? { presetId } : {}), ...(standalone !== undefined ? { standalone } : {}), ...(status !== undefined ? { status } : {}) }
  const q = useWorkflowActionQuery({
    action: 'runs', input, inputKey: `${savedName ?? ''}|${presetId ?? ''}|${String(standalone ?? '')}|${status ?? ''}|${limit}`,
    parse: parseWorkflowRunList, invalidError: (l) => resolveLocalizedText(COPY.libRunsLoadError, l), enabled, refreshKey,
  })
  return { runs: q.data, loading: q.loading, refreshing: q.refreshing, error: q.error, reload: q.reload }
}

export function useWorkflowTargetOptions(selectedNodeId?: string) {
  const { locale, t } = useT(), nodes = useHostNodes(), profiles = useHostProfiles()
  const nodeOptions = useMemo(() => {
    const opts = [{ value: 'local', label: t(COPY.libNodeLocalDefault) }]
    for (const n of nodes ?? []) {
      if (n.id === 'local') continue
      opts.push({ value: n.id, label: `${n.id}${n.hostname ? ` (${n.hostname})` : ''}${n.online ? '' : locale === 'zh-CN' ? ' [离线]' : ' [offline]'}` })
    }
    if (selectedNodeId && selectedNodeId !== 'local' && !opts.some((o) => o.value === selectedNodeId)) {
      opts.push({ value: selectedNodeId, label: locale === 'zh-CN' ? `${selectedNodeId} [未知]` : `${selectedNodeId} [unknown]` })
    }
    return opts
  }, [nodes, selectedNodeId, locale])
  const profileOptions = useMemo(() => [
    { value: PROFILE_DEFAULT_OPTION, label: t(COPY.libProfileDefaultOption) },
    ...(profiles ?? []).map((p) => ({ value: p.id, label: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id })),
  ], [profiles, locale])
  return { nodeOptions, profileOptions, nodesLoading: nodes === undefined }
}

export interface WorkflowArgsStateResult {
  fields: ReadonlyArray<ArgsFormFieldSpec>; supported: boolean; mode: 'form' | 'json'; jsonDraft: string
  formValues: Record<string, ArgsFormValue>; touched: Record<string, boolean>; fieldErrors: Record<string, string>; error: string | undefined
  setError: (error: string | undefined) => void; applyServerError: (message: string, error: unknown) => void; onModeChange: (next: 'form' | 'json', omitPaths?: readonly string[]) => void
  onJsonDraftChange: (next: string) => void; onFieldChange: (key: string, value: ArgsFormValue | undefined) => void
  reset: (schema: Record<string, unknown> | undefined, initialArgs?: Record<string, unknown>) => void
  mergeDefaults: (schema: Record<string, unknown> | undefined) => void
  resolveArgs: (opts?: { objectOnly?: boolean; omitPaths?: readonly string[] }) => { ok: true; args: unknown } | { ok: false }
}

function hydrateArgsInit(schema: Record<string, unknown> | undefined, initialArgs?: Record<string, unknown>) {
  const extracted = extractSchemaFormFields(schema)
  if (initialArgs && Object.keys(initialArgs).length > 0) {
    const json = JSON.stringify(initialArgs, null, 2)
    if (extracted.supported) {
      const h = hydrateFormValuesFromJson(extracted.fields, json)
      if (h.ok) return { mode: 'form' as const, jsonDraft: json, formValues: h.values, touched: h.touched }
    }
    const base = buildInitialFormState(extracted.fields)
    return { mode: 'json' as const, jsonDraft: json, formValues: base.values, touched: base.touched }
  }
  const base = buildInitialFormState(extracted.fields)
  return { mode: (extracted.supported ? 'form' : 'json') as 'form' | 'json', jsonDraft: '', formValues: base.values, touched: base.touched }
}

export function useWorkflowArgsState(schema: Record<string, unknown> | undefined, initialArgs?: Record<string, unknown>): WorkflowArgsStateResult {
  const { locale, t } = useT()
  const extracted = useMemo(() => extractSchemaFormFields(schema, { locale }), [schema, locale])
  const [state, setState] = useState(() => hydrateArgsInit(schema, initialArgs))
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | undefined>(undefined)

  const setFormError = useCallback((message: string | undefined) => {
    setFieldErrors({})
    setError(message)
  }, [])

  const applyServerError = useCallback((message: string, cause: unknown) => {
    setFieldErrors(schemaFormErrorsFrom(cause))
    setError(message)
  }, [])

  const reset = useCallback((nextSchema: Record<string, unknown> | undefined, nextArgs?: Record<string, unknown>) => {
    setState(hydrateArgsInit(nextSchema, nextArgs))
    setFormError(undefined)
  }, [setFormError])
  const mergeDefaults = useCallback((nextSchema: Record<string, unknown> | undefined) => {
    if (!nextSchema) return
    const nextExt = extractSchemaFormFields(nextSchema)
    if (nextExt.fields.length === 0) return
    setState((prev) => {
      const defaults = buildInitialFormState(nextExt.fields).values
      const merged = { ...prev.formValues }
      let changed = false
      for (const f of nextExt.fields) {
        if (!Object.hasOwn(merged, f.key) && Object.hasOwn(defaults, f.key)) {
          merged[f.key] = defaults[f.key]!
          changed = true
        }
      }
      const nextMode = nextExt.supported && prev.mode === 'json' && prev.jsonDraft === '' ? 'form' : prev.mode
      return !changed && nextMode === prev.mode ? prev : { ...prev, mode: nextMode, formValues: merged }
    })
  }, [])
  const onModeChange = useCallback((next: 'form' | 'json', omitPaths?: readonly string[]) => {
    setFormError(undefined)
    if (next === state.mode) return setState((p) => ({ ...p, mode: next }))
    const compiled = compileFormValuesToArgs(extracted.fields, state.formValues, state.touched, locale, true, omitPaths)
    const json = compiled.ok && Object.keys(compiled.args).length > 0 ? JSON.stringify(compiled.args, null, 2) : ''
    if (next === 'json') {
      if (!compiled.ok) {
        setFieldErrors(compiled.fieldErrors)
        setError(t(COPY.libArgsCannotSwitchToJson))
        return
      }
      return setState((p) => ({ ...p, mode: 'json', jsonDraft: json }))
    }
    if (compiled.ok && json === state.jsonDraft) return setState((p) => ({ ...p, mode: 'form' }))
    const hydrated = hydrateFormValuesFromJson(extracted.fields, state.jsonDraft)
    if (!hydrated.ok) return setError(formHydrateError(hydrated.reason, hydrated.detail, locale))
    setState((p) => ({ ...p, mode: 'form', formValues: hydrated.values, touched: hydrated.touched }))
  }, [extracted.fields, locale, setFormError, state, t])
  const onJsonDraftChange = useCallback((next: string) => {
    setState((p) => ({ ...p, jsonDraft: next }))
    setError(undefined)
  }, [])
  const onFieldChange = useCallback((key: string, value: ArgsFormValue | undefined) => {
    setState((p) => {
      const formValues = { ...p.formValues }
      if (value === undefined) delete formValues[key]
      else formValues[key] = value
      return { ...p, formValues, touched: { ...p.touched, [key]: true } }
    })
    setFieldErrors((p) => {
      const prefix = schemaValuePath('', key)
      return Object.fromEntries(Object.entries(p).filter(([path]) => path !== key && path !== prefix && !path.startsWith(`${prefix}/`)))
    })
    setError(undefined)
  }, [])
  const resolveArgs = useCallback((opts?: { objectOnly?: boolean; omitPaths?: readonly string[] }): { ok: true; args: unknown } | { ok: false } => {
    if (extracted.supported && state.mode === 'form') {
      const compiled = compileFormValuesToArgs(extracted.fields, state.formValues, state.touched, locale, false, opts?.omitPaths)
      if (!compiled.ok) {
        setFieldErrors(compiled.fieldErrors)
        setError(compiled.summary)
        return { ok: false }
      }
      setFormError(undefined)
      return { ok: true, args: Object.keys(compiled.args).length > 0 ? compiled.args : undefined }
    }
    const parsed = parseWorkflowArgsInput(state.jsonDraft, locale)
    if (!parsed.ok) {
      setError(parsed.error)
      return { ok: false }
    }
    if (opts?.objectOnly && parsed.args !== undefined) {
      const rec = asPlainRecord(parsed.args)
      if (!rec) {
        setError(t(COPY.presetsArgsObjectOnly))
        return { ok: false }
      }
      setFormError(undefined)
      return { ok: true, args: Object.keys(rec).length > 0 ? rec : undefined }
    }
    setFormError(undefined)
    return { ok: true, args: parsed.args }
  }, [extracted.fields, extracted.supported, locale, setFormError, state.formValues, state.jsonDraft, state.mode, state.touched])

  return { fields: extracted.fields, supported: extracted.supported, mode: state.mode, jsonDraft: state.jsonDraft, formValues: state.formValues, touched: state.touched, fieldErrors, error, setError: setFormError, applyServerError, onModeChange, onJsonDraftChange, onFieldChange, reset, mergeDefaults, resolveArgs }
}
