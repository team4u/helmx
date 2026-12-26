import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { formatErrorMessage, usePluginClientHost, usePluginContext, type PluginClientHostPort } from '@helmx/plugin-client'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { DispatchList } from '../dispatch-actions.ts'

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
      if (action !== 'dispatches' || id) return first
      // Both map and timeline need anchors beyond the first ledger page. Stop on supersession.
      const { total, dispatches } = first as DispatchList
      if (!dispatches.length || total <= dispatches.length) return first
      const all = new Map(dispatches.map(row => [row.dispatchId, row]))
      for (let offset = dispatches.length; offset < total && query.listeners.size && query.snapshot === pending;) {
        const page = await callAction(action, { ...args, offset }, { intent: 'query' }) as DispatchList
        if (!page.dispatches.length) break
        for (const row of page.dispatches) all.set(row.dispatchId, row)
        offset += page.dispatches.length
      }
      return { total, dispatches: [...all.values()] }
    }
    void load().then(
      data => finish({ ready: true, data }),
      error => finish({ error: formatErrorMessage(error) }),
    )
  }, [host, callAction, key, action, body, id, revision])
  useEffect(() => refresh(), [refresh])
  const current = queries.get(host)?.get(key)
  return { ...result, ready: !!current && valid(current, revision, id) && !!result?.ready, data: result?.data as T | undefined, retry: () => refresh(true) }
}
