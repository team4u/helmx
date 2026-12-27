import * as React from 'react'
import { createKeyedReactivePort } from '@helmx/test-kit'
import { ComposerCommandContext, ConversationPreviewContext, MarkdownText, type PluginSessionDocKey, type PluginSessionDocState } from '@helmx/plugin-client'
import type { PluginClientContext } from '@helmx/protocol/browser'
import { createBuiltinHostHarness, pluginTree, type BuiltinData } from './builtin-clients.js'
import { withMountedRoot, type MountedDomRoot } from './dom-harness.js'

const e = React.createElement
const keyOf = (k: PluginSessionDocKey) => `${k.pluginId}/${k.docName}/${k.conversationId}`
const empty: PluginSessionDocState = { hasValue: false, deleted: false, connected: false }

export function createSessionDocHost(pluginId: string, docName: string, initial: Record<string, PluginSessionDocState> = {}, data: BuiltinData = {}) {
  const states = createKeyedReactivePort<string, PluginSessionDocState>(Object.entries(initial))
  const subscribedKeys: PluginSessionDocKey[] = []
  const retriedKeys: PluginSessionDocKey[] = []
  const { port: hostPort, store, setConversationSummary, preview, logs } = createBuiltinHostHarness({ pluginId, ...data })
  hostPort.subscribeSessionDoc = (key, listener) => {
    subscribedKeys.push(key)
    return states.subscribe(keyOf(key), listener)
  }
  hostPort.getSessionDocState = key => states.get(keyOf(key)) ?? empty
  hostPort.retrySessionDoc = key => { retriedKeys.push(key) }
  hostPort.markdown.view = ({ text, className, onLinkClick, conversationId }) =>
    e('div', { className: className ? `msg-ai-body ${className}` : 'msg-ai-body', 'data-md-conv-id': conversationId?.toString() },
      e(MarkdownText, { text, onLinkClick }))

  function publish(conversationId: number, state: PluginSessionDocState) {
    states.set(keyOf({ pluginId, docName, conversationId }), state)
  }
  function withRoot<T>(
    ctx: PluginClientContext, element: React.ReactElement, run: (root: MountedDomRoot) => T | Promise<T>,
    registry?: React.ContextType<typeof ComposerCommandContext>, strictMode = false,
  ) {
    function wrap(child: React.ReactElement) {
      const tree = pluginTree(store, hostPort, ctx, e(ConversationPreviewContext.Provider, { value: preview },
        registry ? e(ComposerCommandContext.Provider, { value: registry }, child) : child))
      return strictMode ? e(React.StrictMode, null, tree) : tree
    }
    return withMountedRoot(wrap(element), root => run({ ...root, rerender: next => root.rerender(wrap(next)) }))
  }
  return {
    hostPort, store, withRoot, previews: logs.previews, setConversationSummary, subscribedKeys, retriedKeys, setSessionState: states.set,
    setDocValue: (id: number, value: unknown) => publish(id, { value, hasValue: true, deleted: false, connected: true }),
    setDocError: (id: number, error: string) => publish(id, { ...empty, error }),
  }
}
