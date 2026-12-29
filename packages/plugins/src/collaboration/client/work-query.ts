import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { formatErrorMessage, usePluginClientHost, usePluginContext, type PluginClientHostPort } from '@helmx/plugin-client'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { WorkPage } from './work-model.ts'
import type { WorkDetail, WorkSummary } from '../work-contracts.ts'

export type QueryRevision = CollaborationRevision & { directoryRevision?: number }
type Snapshot = { ready?: boolean; data?: unknown; error?: string }
type Query = { checked?: QueryRevision; snapshot: Snapshot; listeners: Set<() => void> }

// The last mounted view releases the record, including any in-flight response. Never share across hosts.
const queries = new WeakMap<PluginClientHostPort, Map<string, Query>>()

function valid(query: Query, revision: QueryRevision, id?: string) {
  const previous = query.checked
  if (!previous || previous.generation !== revision.generation || previous.directoryRevision !== revision.directoryRevision) return false
  const gap = revision.revision - previous.revision
  return gap === 0 || (id !== undefined && gap > 0 && gap <= revision.recent.length && !revision.recent.slice(-gap).includes(id))
}

export function useWorkDetail(id: string, revision: QueryRevision) {
  return useSharedQuery<WorkDetail>('work_detail', { workId: id, range: 'global' }, revision, id)
}

export function useSharedQuery<T>(action: string, input: object | null, revision: QueryRevision, id?: string, delay = 0) {
  const host = usePluginClientHost()
  const { pluginId, callAction } = usePluginContext()
  const body = JSON.stringify(input)
  const key = `${pluginId}/${action}/${body}`
  const subscribe = useCallback((listener: () => void) => {
    if (body === 'null') return () => {}
    let cache = queries.get(host)
    if (!cache) queries.set(host, cache = new Map())
    let query = cache.get(key)
    if (!query) cache.set(key, query = { snapshot: {}, listeners: new Set() })
    query.listeners.add(listener)
    return () => {
      query.listeners.delete(listener)
      if (!query.listeners.size) cache.delete(key)
    }
  }, [host, key, body])
  // The view also checks live membership. Keep editors mounted for unrelated directory changes.
  // Single-record lookups must invalidate their navigation immediately.
  const retained = (query: Query) => !id && query.checked?.generation === revision.generation ? query.snapshot.data : undefined
  const read = () => {
    const query = queries.get(host)?.get(key)
    return query && (valid(query, revision, id) || retained(query)) ? query.snapshot : undefined
  }
  const result = useSyncExternalStore(subscribe, read, read)
  const refresh = useCallback((retry = false) => {
    const query = queries.get(host)?.get(key)
    if (!query) return
    const needsRefresh = retry || !valid(query, revision, id)
    const pending = { data: retained(query) }
    query.checked = revision
    if (!needsRefresh) return
    query.snapshot = pending
    const notify = () => query.listeners.forEach(listener => listener())
    notify()
    const finish = (snapshot: Snapshot) => {
      if (!query.listeners.size || query.snapshot !== pending) return
      query.snapshot = snapshot
      notify()
    }
    const load = async (restart = true): Promise<unknown> => {
      const args = JSON.parse(body)
      const first = await callAction(action, args, { intent: 'query' })
      if (id || action !== 'work') return first
      // Only summaries span pages. Detail records are fetched on demand by ID.
      const all = new Map<string, WorkSummary>()
      const unavailable = new Set<string>()
      let page = first as WorkPage
      const total = page.total
      let offset = 0
      while (true) {
        for (const issue of page.unavailable) unavailable.add(issue)
        for (const row of page.items) all.set(row.workId, row)
        offset += page.items.length
        if (!query.listeners.size || query.snapshot !== pending) return
        // A conversation rename can change full-text matches without advancing the work ledger.
        if (page.total !== total || offset < total && !page.items.length || offset > args.limit && all.size !== offset) {
          if (restart) return load(false)
          throw new Error('Work changed while loading. Retry the query.')
        }
        if (offset >= total) break
        page = await callAction(action, { ...args, offset }, { intent: 'query' }) as WorkPage
      }
      return { total: all.size, items: [...all.values()], unavailable: [...unavailable] }
    }
    void load().then(
      data => finish({ ready: true, data }),
      error => finish({ ...pending, error: formatErrorMessage(error) }),
    )
  }, [host, callAction, key, action, body, id, revision])
  useEffect(() => {
    if (body === 'null') return
    if (!delay) return refresh()
    const timer = setTimeout(refresh, delay)
    return () => clearTimeout(timer)
  }, [refresh, delay, body])
  const current = queries.get(host)?.get(key)
  return { ...result, ready: !!current && valid(current, revision, id) && !!result?.ready, data: result?.data as T | undefined, retry: () => refresh(true) }
}
