import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { formatErrorMessage, usePluginClientHost, usePluginContext, type PluginClientHostPort } from '@helmx/plugin-client'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { DispatchList } from '../dispatch-actions.ts'

type Snapshot = { ready?: boolean; data?: DispatchList; error?: string }
type Query = { checked?: CollaborationRevision; snapshot: Snapshot; listeners: Set<() => void> }

// The last mounted view releases the record, including any in-flight response. Never share across hosts.
const queries = new WeakMap<PluginClientHostPort, Map<string, Query>>()

function valid(query: Query, revision: CollaborationRevision, id: string) {
  const previous = query.checked
  if (!previous || previous.generation !== revision.generation) return false
  const gap = revision.revision - previous.revision
  return gap === 0 || (gap > 0 && gap <= revision.recent.length && !revision.recent.slice(-gap).includes(id))
}

export function useDispatchQuery(id: string, revision: CollaborationRevision) {
  const host = usePluginClientHost()
  const { pluginId, callAction } = usePluginContext()
  const key = `${pluginId}/${id}`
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
  // Invalidate links during render, before the refresh effect runs.
  const read = () => {
    const query = queries.get(host)?.get(key)
    return query && valid(query, revision, id) ? query.snapshot : undefined
  }
  const result = useSyncExternalStore(subscribe, read, read)
  const refresh = useCallback((retry = false) => {
    const query = queries.get(host)?.get(key)
    if (!query) return
    const needsRefresh = retry || !valid(query, revision, id)
    query.checked = revision
    if (!needsRefresh) return
    const pending = {}
    query.snapshot = pending
    const notify = () => query.listeners.forEach(listener => listener())
    notify()
    const finish = (snapshot: Snapshot) => {
      if (!query.listeners.size || query.snapshot !== pending) return
      query.snapshot = snapshot
      notify()
    }
    void callAction('dispatches', { dispatchId: id, limit: 1 }, { intent: 'query' }).then(
      data => finish({ ready: true, data: data as DispatchList }),
      error => finish({ error: formatErrorMessage(error) }),
    )
  }, [host, callAction, key, id, revision])
  useEffect(() => refresh(), [refresh])
  return { ...result, retry: () => refresh(true) }
}
