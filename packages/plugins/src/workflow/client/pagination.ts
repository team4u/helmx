import { useEffect, useMemo, useState } from 'react'
import { usePluginContext } from '@helmx/plugin-client'
import { parseTaskScope, useWorkflowTaskScope } from './task-scope.js'
import type { WorkflowRunStatus } from '../../contracts-types.js'
import { type ExecutionNode, type WorkflowTaskNode } from '../execution-status.js'
import type { WorkflowTaskScope } from '../task-scope.js'
import { useLatestRef, useT, useWorkflowRunsSignal } from './hooks.js'
import { COPY } from './copy.js'
import { asPlainRecord, parseWorkflowRunList } from './parsers.js'

interface PageInfo { total: number; version: string; nextCursor?: string }
interface TaskPage extends PageInfo {
  scope: WorkflowTaskScope
  tasks: ExecutionNode[]
  focusedTask?: ExecutionNode
  focusKey?: string
  focusRunId?: string
  resumableCount: number
}

type RequestKind = 'refresh' | 'head' | 'more'
interface PageQuery<T> {
  key: string
  refreshKey: string | number
  pages: T[]
  request?: RequestKind
  failedRequest?: RequestKind
  error?: string
}

function useWorkflowPages<T extends PageInfo>(options: {
  key: string; refreshKey: string | number; enabled: boolean; staleError: string
  fetchPage: (before?: string, signal?: AbortSignal) => Promise<T>
  isFresh?: (page: T) => boolean
}) {
  const { enabled, key, refreshKey, staleError } = options
  const fetchRef = useLatestRef(options.fetchPage)
  const isFreshRef = useLatestRef(options.isFresh)
  const [state, setState] = useState<PageQuery<T>>({ key, refreshKey, pages: [], request: 'refresh' })

  useEffect(() => {
    if (!enabled) return
    if (state.key !== key) {
      setState({ key, refreshKey, pages: [], request: 'refresh' })
    } else if (state.request === undefined && state.error === undefined && state.refreshKey !== refreshKey) {
      setState({ ...state, refreshKey, request: 'head' })
    }
  }, [enabled, key, refreshKey, state])

  useEffect(() => {
    const { pages, request } = state
    if (!enabled || state.key !== key || request === undefined) return
    const controller = new AbortController()
    const fetch = fetchRef.current
    const fetchPage = (before?: string) => fetch(before, controller.signal)
    const fetchPages = async () => {
      const previousHead = pages[0]
      if (request === 'more') {
        const page = await fetchPage(pages.at(-1)?.nextCursor)
        if (page.version === previousHead?.version && isFreshRef.current?.(previousHead) !== false) return [...pages, page]
      }
      const pageCount = Math.max(1, pages.length + (request === 'more' ? 1 : 0))
      for (let attempt = 0; attempt < 3 && !controller.signal.aborted; attempt++) {
        const head = await fetchPage()
        if (isFreshRef.current?.(head) === false) continue
        if (request === 'head' && head.version === previousHead?.version && head.nextCursor === previousHead.nextCursor) {
          return [head, ...pages.slice(1)]
        }
        const result = [head]
        let coherent = true
        for (let cursor = head.nextCursor; !controller.signal.aborted && cursor !== undefined && result.length < pageCount;) {
          const page = await fetchPage(cursor)
          if (page.version !== head.version) { coherent = false; break }
          result.push(page)
          cursor = page.nextCursor
        }
        if (coherent && isFreshRef.current?.(head) !== false) return result
      }
      throw new Error(staleError)
    }
    void fetchPages().then(pages => {
      if (controller.signal.aborted) return
      if (pages[0] && isFreshRef.current?.(pages[0]) === false) {
        // A descendant changed during the read. Retain the current window and read again.
        setState(current => current === state ? { ...state } : current)
        return
      }
      setState(current => current === state ? { ...state, pages, request: undefined } : current)
    }, error => {
      if (!controller.signal.aborted) setState(current => current === state
        ? { ...state, request: undefined, failedRequest: request, error: error instanceof Error ? error.message : String(error) } : current)
    })
    return () => controller.abort()
  }, [enabled, key, staleError, state, fetchRef, isFreshRef])

  const current = key === state.key ? state : undefined
  const cursor = current?.pages.at(-1)?.nextCursor
  return {
    pages: current?.pages, loading: enabled && (current === undefined || (current.pages.length === 0 && current.request !== undefined)),
    pending: current?.request !== undefined, loadingMore: current?.request === 'more', error: current?.error,
    hasMore: cursor !== undefined,
    loadMore: () => setState(prev => prev.key !== key || prev.request !== undefined || prev.pages.at(-1)?.nextCursor === undefined
      ? prev : { ...prev, request: 'more', error: undefined, failedRequest: undefined }),
    reload: () => setState(prev => prev.key !== key || prev.request !== undefined
      ? prev : { ...prev, request: prev.failedRequest ?? 'refresh', error: undefined, failedRequest: undefined }),
  }
}

function parsePageInfo(value: Record<string, unknown> | undefined): PageInfo | undefined {
  const total = value?.total, nextCursor = value?.nextCursor, version = value?.version
  if (typeof version !== 'string' || typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 || (nextCursor !== undefined && typeof nextCursor !== 'string')) return undefined
  return { total, nextCursor, version }
}

export function useWorkflowHistoryQuery({ q, savedName, presetId, standalone, status, enabled }: {
  q?: string; savedName?: string; presetId?: string; standalone?: boolean; status?: WorkflowRunStatus; enabled: boolean
}) {
  const { t } = useT(), ctx = usePluginContext(), signal = useWorkflowRunsSignal()
  const queryText = q?.trim()
  const input = {
    limit: 20, order: 'display', ...(queryText ? { q: queryText } : {}),
    ...(savedName !== undefined ? { savedName } : {}), ...(presetId !== undefined ? { presetId } : {}),
    ...(standalone !== undefined ? { standalone } : {}), ...(status !== undefined ? { status } : {}),
  }
  const query = useWorkflowPages({
    key: JSON.stringify([ctx.conversationId, input]), enabled, refreshKey: signal?.rev ?? 0, staleError: t(COPY.runPageChanged),
    async fetchPage(before) {
      const raw = await ctx.callAction('runs', before === undefined ? input : { ...input, before })
      const value = asPlainRecord(raw), info = parsePageInfo(value), runs = parseWorkflowRunList(raw)
      const resumableStandaloneCount = value?.resumableStandaloneCount, runningCount = value?.runningCount
      if (!info || !runs || typeof resumableStandaloneCount !== 'number' || typeof runningCount !== 'number') throw new Error(t(COPY.libRunsLoadError))
      return { ...info, runs, resumableStandaloneCount, runningCount }
    },
  })
  const runs = useMemo(() => query.pages && query.pages.length > 0
    ? [...new Map(query.pages.flatMap(page => page.runs.map(run => [run.id, run] as const))).values()]
    : undefined, [query.pages])
  return { ...query, runs, total: query.pages?.[0]?.total }
}

export function useWorkflowTaskQuery(conversationId: number | undefined, focusRunId: string | undefined) {
  const ctx = usePluginContext(), { t } = useT()
  const { scope, ready, error, retry, readCurrent } = useWorkflowTaskScope(conversationId)
  const query = useWorkflowPages<TaskPage>({
    key: JSON.stringify([conversationId, scope?.epoch]), enabled: ready,
    refreshKey: JSON.stringify([scope?.tasks, focusRunId]), staleError: t(COPY.runPageChanged),
    isFresh(page) {
      const current = readCurrent()
      return current !== undefined && page.scope.epoch === current.epoch && page.scope.tasks >= current.tasks
    },
    async fetchPage(before, signal) {
      const initial = readCurrent()
      if (!initial) throw new Error(t(COPY.workbenchLoadError))
      const raw = await ctx.callAction('task_page', { conversationId, before, focusRunId: before === undefined ? focusRunId : undefined }, {
        conversationId, intent: 'query', signal,
      })
      const value = asPlainRecord(raw), info = parsePageInfo(value), runs = parseWorkflowRunList(raw)
      const pageScope = parseTaskScope(value?.scope), resumableCount = value?.resumableCount
      if (!info || !runs || !Array.isArray(value?.tasks) || typeof resumableCount !== 'number' || pageScope?.epoch !== initial.epoch || pageScope.tasks < initial.tasks) {
        throw new Error(t(COPY.workbenchLoadError))
      }
      const runsById = new Map(runs.map(run => [run.id, run]))
      const decode = (task: WorkflowTaskNode): ExecutionNode => {
        const { runId, nodeIndex, children, runNode, ...node } = task
        const run = runId === undefined ? undefined : runsById.get(runId)
        return {
          ...node, run, runNode: nodeIndex === undefined ? runNode : run?.nodes?.[nodeIndex], children: children.map(decode),
        }
      }
      const tasks = (value.tasks as WorkflowTaskNode[]).map(decode)
      const focusedTask = value.focusedTask === undefined ? undefined : decode(value.focusedTask as WorkflowTaskNode)
      const focusKey = typeof value.focusKey === 'string' ? value.focusKey : undefined
      return { ...info, tasks, focusedTask, focusKey, focusRunId, resumableCount, scope: pageScope }
    },
  })
  return ready ? query : {
    ...query, pages: undefined, hasMore: false, loading: conversationId !== undefined && error === undefined, error, reload: retry,
  }
}
