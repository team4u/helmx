import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { act } from 'react'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'
import type { TestStoreOverrides } from './helpers/store.js'

export const collaboration = 'builtin:collaboration'
const root = fileURLToPath(new URL('../../plugins/src/collaboration/client', import.meta.url))

export function loadCollaborationClient(module: string) {
  mountSharedPluginNamespaces({ realHooks: true })
  return importCompiledPluginClient(collaboration, root, module)
}

export function trackingSession() {
  const listeners = new Map<() => void, number>()
  let snapshot = { connected: true, hasValue: false, deleted: false, value: null as string | null }
  const actions = {
    subscribeSessionDoc(key, listener) {
      assert.equal(key.docName, 'tracking')
      listeners.set(listener, key.conversationId)
      return () => { listeners.delete(listener) }
    },
    getSessionDocState: () => snapshot,
  } satisfies TestStoreOverrides['actionOverrides']
  const update = async (value: string | null, connected = true) => {
    snapshot = { ...snapshot, hasValue: true, value, connected }
    await act(async () => { for (const listener of listeners.keys()) listener() })
  }
  return { actions, listeners, update }
}

export const trackingTransitions = [[null, 'Follow up'], ['open', 'Mark resolved'], ['resolved', 'Reopen'], ['open', 'Stop following']] as const
