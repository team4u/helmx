import { createKeyedReactivePort } from '@helmx/test-kit'
import type { PluginClientHostPort, PluginSessionDocKey, PluginSessionDocState } from '@helmx/plugin-client'
import { createBuiltinHostHarness } from './builtin-clients.js'

export function createSessionDocHost(pluginId: string, docName: string, initial: Record<string, PluginSessionDocState> = {}) {
  const states = createKeyedReactivePort<string, PluginSessionDocState>(Object.entries(initial))
  const subscribedKeys: PluginSessionDocKey[] = []
  const retriedKeys: PluginSessionDocKey[] = []
  const keyOf = (k: PluginSessionDocKey) => `${k.pluginId}/${k.docName}/${k.conversationId}`
  const empty: PluginSessionDocState = { hasValue: false, deleted: false, connected: false }
  const { port, setConversationSummary } = createBuiltinHostHarness({ pluginId })
  const hostPort: PluginClientHostPort = {
    ...port,
    subscribeSessionDoc(key, listener) {
      subscribedKeys.push(key)
      return states.subscribe(keyOf(key), listener)
    },
    getSessionDocState: key => states.get(keyOf(key)) ?? empty,
    retrySessionDoc: key => { retriedKeys.push(key) },
  }
  function publish(conversationId: number, state: PluginSessionDocState) {
    const key = keyOf({ pluginId, docName, conversationId })
    states.set(key, state)
  }
  return {
    hostPort, setConversationSummary, subscribedKeys, retriedKeys,
    setDocValue: (id: number, value: unknown) => publish(id, { value, hasValue: true, deleted: false, connected: true }),
    setDocError: (id: number, error: string) => publish(id, { ...empty, error }),
  }
}
