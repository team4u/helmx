import type { PluginClientHostPort, PluginSessionDocKey, PluginSessionDocState } from '@helmx/plugin-client'
import { createBuiltinHostHarness } from './builtin-clients.js'

export function createSessionDocHost(pluginId: string, docName: string, initial: Record<string, PluginSessionDocState> = {}) {
  const states = new Map(Object.entries(initial))
  const listeners = new Map<string, Set<() => void>>()
  const subscribedKeys: PluginSessionDocKey[] = []
  const retriedKeys: PluginSessionDocKey[] = []
  const keyOf = (k: PluginSessionDocKey) => `${k.pluginId}/${k.docName}/${k.conversationId}`
  const empty: PluginSessionDocState = { hasValue: false, deleted: false, connected: false }
  const hostPort: PluginClientHostPort = {
    ...createBuiltinHostHarness({ pluginId }).port,
    subscribeSessionDoc(key, listener) {
      subscribedKeys.push(key)
      const k = keyOf(key)
      const set = listeners.get(k) ?? new Set<() => void>()
      listeners.set(k, set)
      set.add(listener)
      return () => { set.delete(listener) }
    },
    getSessionDocState: key => states.get(keyOf(key)) ?? empty,
    retrySessionDoc: key => { retriedKeys.push(key) },
  }
  function publish(conversationId: number, state: PluginSessionDocState) {
    const key = keyOf({ pluginId, docName, conversationId })
    states.set(key, state)
    for (const notify of [...(listeners.get(key) ?? [])]) notify()
  }
  return {
    hostPort, subscribedKeys, retriedKeys,
    setDocValue: (id: number, value: unknown) => publish(id, { value, hasValue: true, deleted: false, connected: true }),
    setDocError: (id: number, error: string) => publish(id, { ...empty, error }),
  }
}
