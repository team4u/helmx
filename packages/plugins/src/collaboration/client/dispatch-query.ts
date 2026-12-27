import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { formatErrorMessage, usePluginClientHost, usePluginContext, type PluginClientHostPort } from '@helmx/plugin-client'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { WorkPage } from './work-model.ts'
import type { DispatchList, WorkView } from '../work-view.ts'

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

export function useDispatchQuery(id: string, revision: QueryRevision) {
  return useSharedQuery<DispatchList>('dispatches', { dispatchId: id, limit: 1 }, revision, id)
}

export function useSharedQuery<T>(action: string, input: object, revision: QueryRevision, id?: string) {
  const host = usePluginClientHost()
  const { pluginId, callAction } = usePluginContext()
  const body = JSON.stringify(input)
  const key = `${pluginId}/${action}/${body}`
  const subscribe = useCallback((listener: () => void) => {
    let cache = queries.get(host)
    if (!cache) queries.set(host, cache = new Map())
    let query = cache.get(key)
    if (!query) cache.set(key, query = { snapshot: {}, listeners: new Set() })
    query.listeners.add(listener)
    return () => {
      query.listeners.delete(listener)
      if (!query.listeners.size) cache.delete(key)
    }
  }, [host, key])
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
    const load = async () => {
      const args = JSON.parse(body)
      const first = await callAction(action, args, { intent: 'query' })
      if (id || (action !== 'dispatches' && action !== 'work')) return first
      // Anchors and related work span pages. Discard overlaps and stop walking superseded reads.
      type Row = DispatchList['dispatches'][number] | WorkView
      const all = new Map<string, Row>()
      const unavailable = new Set<string>()
      const { total } = first as DispatchList | WorkPage
      let page = first as DispatchList | WorkPage
      let offset = 0
      while (true) {
        const rows = 'items' in page ? page.items : page.dispatches
        if ('items' in page) for (const issue of page.unavailable) unavailable.add(issue)
        for (const row of rows) all.set('workId' in row ? row.workId : row.dispatchId, row)
        offset += rows.length
        if (!rows.length || offset >= total || !query.listeners.size || query.snapshot !== pending) break
        page = await callAction(action, { ...args, offset }, { intent: 'query' }) as DispatchList | WorkPage
      }
      return action === 'work' ? { total, items: [...all.values()], unavailable: [...unavailable] } : { total, dispatches: [...all.values()] }
    }
    void load().then(
      data => finish({ ready: true, data }),
      error => finish({ ...pending, error: formatErrorMessage(error) }),
    )
  }, [host, callAction, key, action, body, id, revision])
  useEffect(() => refresh(), [refresh])
  const current = queries.get(host)?.get(key)
  return { ...result, ready: !!current && valid(current, revision, id) && !!result?.ready, data: result?.data as T | undefined, retry: () => refresh(true) }
}
