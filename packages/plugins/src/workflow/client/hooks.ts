/**
 * Shared client hooks for builtin:workflow:
 * - useWorkflowRunsDoc: wraps usePluginSessionDocState with frozen EMPTY_RUNS & status;
 * - useInspectedRun: lazy full-run `inspect` fetch with generation guard (gives expanded
 *   Workbench cards full `result` AND full `nodes` with `output`/`prompt`/`schema`);
 * - useWorkflowLibrary: fetches saved workflows once on mount + manual reload (locale-independent).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  usePluginContext,
  usePluginLocale,
  usePluginSessionDocState,
  type PluginDocLoadStatus,
} from '@helmx/plugin-client'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import { libListInvalid } from './copy.js'
import { asPlainRecord, parseSavedWorkflowList, type SavedWorkflowView } from './parsers.js'

const EMPTY_RUNS: ReadonlyArray<WorkflowRunSummary> = Object.freeze([])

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
  const runs = Array.isArray(state.data?.runs) ? state.data.runs : EMPTY_RUNS
  return {
    runs,
    status: state.status,
    retry: state.retry,
  }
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
        const rec = asPlainRecord(raw)
        const inspected = asPlainRecord(rec?.['run'])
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
        setFetched({
          key: fetchKey,
          hasResult: hasPayloadResult,
          result: hasPayloadResult ? inspected['result'] : undefined,
          nodes,
        })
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

  const hasResult = hasInlineResult || run?.hasResult === true
  const hasResolvedResult = hasInlineResult || (cached?.hasResult === true)
  const result = hasInlineResult ? run?.result : cached?.result
  const error = errorState?.key === fetchKey ? errorState.message : undefined
  return {
    loading,
    error,
    hasResult,
    hasResolvedResult,
    result,
    nodes: cached?.nodes,
    retry,
  }
}

export interface WorkflowLibraryState {
  items: SavedWorkflowView[] | undefined
  loading: boolean
  error: string | undefined
  reload: () => Promise<void>
}

export function useWorkflowLibrary(): WorkflowLibraryState {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const ctxRef = useRef(ctx)
  ctxRef.current = ctx
  const localeRef = useRef(locale)
  localeRef.current = locale

  const [items, setItems] = useState<SavedWorkflowView[] | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | undefined>(undefined)
  const generation = useRef(0)

  const reload = useCallback(async (): Promise<void> => {
    const current = ++generation.current
    setLoading(true)
    setError(undefined)
    try {
      const raw = await ctxRef.current.callAction('list', {})
      if (generation.current !== current) return
      const parsed = parseSavedWorkflowList(raw)
      if (parsed === undefined) {
        setError(libListInvalid(localeRef.current))
      } else {
        setItems(parsed)
      }
    } catch (err) {
      if (generation.current !== current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (generation.current === current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  return { items, loading, error, reload }
}
