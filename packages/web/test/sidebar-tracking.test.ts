import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, createElement } from 'react'
import { test } from 'vitest'
import { OVERVIEW_CARD_META_SLOT, type HelmxEventFrame } from '@helmx/protocol/browser'
import { applyEventFrame, applySnapshot } from '../src/lib/live-state.js'
import { useConversationTracking } from '../src/overview/use-conversation-tracking.js'
import { ensureHappyDom } from './helpers/dom-harness.js'
import { makePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()

test('conversation groups consume declared tracking docs once per provider and drops disabled providers', async t => {
  const plugin = makePlugin({ id: 'ext:tasks' })
  const other = makePlugin({ id: 'ext:issues' })
  const slot = (pluginId: string, id: string) => ({ pluginId, surface: 'plugin.slot', spec: {
    id, target: OVERVIEW_CARD_META_SLOT, trackingDoc: 'index', client: { module: 'index.tsx', export: 'Badge' },
  } })
  const ui = [slot(plugin.id, 'badge'), slot(plugin.id, 'another')]
  const requests: string[] = []
  const store = makeTestStore({
    authenticated: true,
    actionOverrides: { ensurePluginDoc: async (id, name) => { requests.push(`${id}/${name}`) } },
  })
  store.updateLive(prev => applySnapshot(prev, {
    bootId: 'test', seq: 0, conversations: [], pendingAsks: [], plugins: [plugin, other], ui: [...ui, slot(other.id, 'badge')],
    pluginDocs: [{ pluginId: other.id, name: 'index', value: { byConversation: { 1: 'resolved', 2: 'open' } } }],
  }))
  const { mountStoreRoot } = await import('./helpers/host-store.js')
  let tracking: ReturnType<typeof useConversationTracking> = new Map()
  function Probe() { tracking = useConversationTracking(); return null }
  const mounted = await mountStoreRoot(store, createElement(Probe))
  t.onTestFinished(mounted.unmount)
  const apply = (event: HelmxEventFrame['event']) => act(() => store.updateLive(prev => applyEventFrame(prev, { seq: prev.seq + 1, event })))
  const update = (value: unknown, name = 'index') => apply({ type: 'plugin.doc.updated', doc: { pluginId: plugin.id, name, value } })
  assert.deepEqual(requests, ['ext:tasks/index'])
  assert.deepEqual([...tracking], [[1, 'resolved'], [2, 'open']])
  update({ byConversation: { 1: 'open', 2: 'resolved', 3: 'resolved', '04': 'open', 0: 'open', 5: 'wrong' } })
  assert.deepEqual([...tracking], [[1, 'open'], [2, 'open'], [3, 'resolved']])
  const before = tracking
  update({ byConversation: { 4: 'open' } }, 'unrelated')
  assert.ok(tracking === before)
  update({ byConversation: { 3: 'open' } })
  assert.deepEqual(tracking, new Map([[1, 'resolved'], [2, 'open'], [3, 'open']]))
  apply({ type: 'plugin.changed', plugin: { ...plugin, enabled: false }, ui: [] })
  update({ byConversation: { 3: 'open' } })
  assert.deepEqual([...tracking], [[1, 'resolved'], [2, 'open']])
  apply({ type: 'plugin.changed', plugin, ui })
  assert.deepEqual(requests, ['ext:tasks/index', 'ext:tasks/index'])
  update({ byConversation: { 3: 'resolved' } })
  assert.equal(tracking.get(3), 'resolved')
})
