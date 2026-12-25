import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, useState, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import type { NoteChoice, NotesPickerProps, NotesVaultInfo, NotesVaultsResult } from '../../plugins/src/notes/contracts.js'
import { createBuiltinHostHarness, importBuiltinClientModule, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'

ensureHappyDom()
const pluginId = 'builtin:notes'
let Picker: ComponentType<NotesPickerProps>
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  Picker = (await importBuiltinClientModule(pluginId, 'notes-picker.tsx')).NotesPicker as typeof Picker
})
beforeEach(() => resetHappyDom())

const local: NotesVaultInfo = { id: 'default', label: 'Home', path: '/home', nodeId: 'local', isDefault: true, online: true, exists: true }
const work: NotesVaultInfo = { ...local, id: 'work', label: 'Work', path: '/work', nodeId: 'remote', isDefault: false }
const nodes: HostNodesSlice = [{ id: 'local', kind: 'local', online: true }, { id: 'remote', kind: 'byom', online: true }]
const button = (name: string) => mustQuery<HTMLButtonElement>(document.body, `button[aria-label="${name}"]`)
const homeNote = 'Plan · Home · plan.md'
const workNote = 'Plan · Work · plan.md'

function setup(initial: NotesVaultInfo[] = [local, work]) {
  const state = { vaults: initial, nodes, load: undefined as (() => Promise<NotesVaultsResult>) | undefined }
  let sources = { vaults: initial.slice(1) }
  let meta = { rev: 1 }
  const h = createBuiltinHostHarness({ pluginId, onAction: (_, action, args) => {
    if (action === 'vaults') return state.load ? state.load() : { vaults: state.vaults }
    if (action === 'index') {
      const vault = state.vaults.find(v => v.id === args.vault)!
      return { vault: vault.id, nodeId: vault.nodeId, vaultDir: vault.path, tree: [{ kind: 'file', path: 'plan.md', name: 'plan.md', title: 'Plan' }] }
    }
    if (action === 'search') return { hits: state.vaults.filter(v => v.online).map(v => ({ vault: v.id, path: 'plan.md' })) }
    throw new Error(`Unexpected Notes action ${action}`)
  } })
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) }
  h.port.getNodes = () => state.nodes
  h.port.subscribeNodes = subscribe
  h.port.getPluginDocValue = key => key === `${pluginId}/sources` ? sources : key === `${pluginId}/meta` ? meta : undefined
  h.port.subscribePluginDoc = (_, listener) => subscribe(listener)
  const publish = (event: 'sources' | 'meta' | 'nodes') => act(async () => {
    if (event === 'sources') sources = { vaults: state.vaults.slice(1) }
    if (event === 'meta') meta = { rev: meta.rev + 1 }
    for (const listener of listeners) listener()
  })
  let valid = false
  const onValidityChange = (next: boolean) => { valid = next }
  function Form({ initialValue = [] }: { initialValue?: NoteChoice[] }) {
    const [value, setValue] = useState(initialValue)
    return <Picker value={value} onChange={setValue} onValidityChange={onValidityChange} multiple />
  }
  return { ...h, state, publish, Form, valid: () => valid, listeners, calls: (action: string) => h.logs.actions.filter(a => a.actionId === action) }
}

test('picker coalesces source and meta notifications, ignores host telemetry and refreshes a live search without scanning unrelated vaults', async () => {
  const h = setup()
  await h.withMount(<h.Form />, async ({ container }) => {
    await actClick(button(homeNote))
    await actType(mustQuery<HTMLInputElement>(container, 'input'), 'plan')
    await waitForCondition(() => !!container.querySelector(`button[aria-label="${workNote}"]`))
    await actClick(button(workNote))
    h.state.nodes = [...nodes.map(n => ({ ...n, lastSeenAt: 123 })), { id: 'unrelated', kind: 'byom', online: false }]
    await h.publish('nodes')
    await h.publish('sources')
    assert.ok(h.valid())
    h.state.vaults = [local, { ...work, label: 'Team' }]
    await h.publish('sources')
    assert.ok(!h.valid())
    await h.publish('meta')
    await waitForCondition(() => h.valid() && h.calls('search').length >= 2)
    assert.equal(button('Plan · Team · plan.md').getAttribute('aria-checked'), 'true')
    assert.equal(button(homeNote).getAttribute('aria-checked'), 'true')
    assert.equal(h.calls('vaults').length, 2)
    assert.equal(h.calls('search').length, 2)
    assert.deepEqual(h.calls('index').map(a => a.input.vault), ['default', 'work'])
  })
  assert.ok(!h.valid())
  assert.equal(h.listeners.size, 0)
})

test('a missing node invalidates a saved reference without picker metadata, and reconnect reprobes an initially offline folder', async () => {
  const h = setup([local, { ...work, online: false, exists: false }])
  h.state.nodes = nodes.slice(0, 1)
  const initialValue = [{ reference: { provider: pluginId, id: 'work:plan.md', label: 'Plan' } }]
  await h.withMount(<h.Form initialValue={initialValue} />, async () => {
    assert.ok(button('Work').disabled && !h.valid())
    assert.deepEqual(h.calls('index').map(a => a.input.vault), ['default'])
    h.state.nodes = nodes
    h.state.vaults = [local, { ...work, exists: false }]
    await h.publish('nodes')
    await waitForCondition(() => !!document.body.textContent?.includes('Folder unavailable'))
    assert.ok(button('Work').disabled && !h.valid())
    h.state.vaults = [local, work]
    await h.publish('meta')
    await waitForCondition(h.valid)
    assert.equal(button(workNote).getAttribute('aria-checked'), 'true')
    h.state.nodes = nodes.slice(0, 1)
    await h.publish('nodes')
    assert.ok(!h.valid())
    await waitForCondition(() => !!document.body.textContent?.includes('Remove unavailable'))
    assert.ok(button('Work').disabled)
  })
})

test('meta-only default root change and failed refresh keep saving blocked, ignoring late responses', async () => {
  const h = setup()
  const pending = deferred<NotesVaultsResult>()
  await h.withMount(<h.Form />, async ({ container }) => {
    await actClick(button(homeNote))
    await actClick(button('Work'))
    await actClick(button(workNote))
    assert.ok(h.valid())
    h.state.load = () => pending.promise
    await h.publish('meta')
    assert.ok(!h.valid())
    await waitForCondition(() => h.calls('vaults').length === 2)
    h.state.load = async () => { throw new Error('vault probe failed') }
    await h.publish('meta')
    await waitForCondition(() => !!container.textContent?.includes('vault probe failed'))
    assert.ok(!h.valid())
    h.state.load = undefined
    h.state.vaults = [{ ...local, path: '/new' }, work]
    await actClick(buttonByText(container, 'Retry'))
    await waitForCondition(() => !!container.textContent?.includes('Remove unavailable'))
    await act(async () => pending.resolve({ vaults: [local, work] }))
    assert.ok(!h.valid())
    await actClick(buttonByText(container, 'Remove unavailable'))
    assert.ok(h.valid())
    assert.equal(button(homeNote).getAttribute('aria-checked'), 'false')
    assert.equal(button(workNote).getAttribute('aria-checked'), 'true')
  })
})
