import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, useState, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import type { NoteChoice, NoteScopeChoice, NoteSelection, NotesPickerProps, NotesVaultInfo, NotesVaultsResult, NoteTreeNode } from '../../plugins/src/notes/contracts.js'
import { startQueryClock } from './helpers/plugin-query-clock.js'
import { createBuiltinHostHarness, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'

ensureHappyDom()
const pluginId = 'builtin:notes'
let Picker: ComponentType<NotesPickerProps>
beforeAll(async () => {
  Picker = (await importBuiltinClientModule(pluginId, 'notes-picker.tsx')).NotesPicker as typeof Picker
})
beforeEach(() => resetHappyDom())

const local: NotesVaultInfo = { bindingId: 'a'.repeat(32), id: 'default', label: 'Home', path: '/home', nodeId: 'local', isDefault: true, online: true, exists: true }
const noteId = (v: NotesVaultInfo, path: string) => JSON.stringify([v.nodeId, v.id, v.bindingId, path])
const work: NotesVaultInfo = { ...local, bindingId: 'b'.repeat(32), id: 'work', label: 'Work', path: '/work', nodeId: 'remote', isDefault: false }
const nodes: HostNodesSlice = [{ id: 'local', kind: 'local', online: true }, { id: 'remote', kind: 'byom', online: true }]
const button = (name: string) => mustQuery<HTMLButtonElement>(document.body, `button[aria-label="${name}"]`)
async function choose(...labels: string[]) {
  for (const label of labels) await actClick(button(label))
}
const homeNote = 'Plan · Home · plan.md'
const workNote = 'Plan · Work · plan.md'

function setup(initial: NotesVaultInfo[] = [local, work]) {
  const state = {
    vaults: initial, nodes, load: undefined as (() => Promise<NotesVaultsResult>) | undefined,
    tree: (_vault: string): NoteTreeNode[] | Promise<NoteTreeNode[]> => [{ kind: 'file', path: 'plan.md', name: 'plan.md', title: 'Plan' }],
    hits: (): { vault: string; path: string }[] => state.vaults.filter(v => v.online).map(v => ({ vault: v.id, path: 'plan.md' })),
  }
  let sources = { vaults: initial.slice(1) }
  let meta = { rev: 1 }
  const h = createBuiltinHostHarness({ pluginId, onAction: async (_, action, args) => {
    if (action === 'vaults') return state.load ? state.load() : { vaults: state.vaults }
    if (action === 'index') {
      const vault = state.vaults.find(v => v.id === args.vault)!
      return { vault: vault.id, nodeId: vault.nodeId, vaultDir: vault.path, tree: await state.tree(vault.id) }
    }
    if (action === 'search') return { hits: state.hits() }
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
  let selection: NoteSelection[] = []
  function ScopeForm({ multiple = true, initialValue = [], disabledIds, disabledScopes }: {
    multiple?: boolean; initialValue?: NoteSelection[]; disabledIds?: string[]; disabledScopes?: NoteScopeChoice[]
  }) {
    const [value, setValue] = useState(initialValue)
    selection = value
    return <Picker includeScopes value={value} onChange={setValue} onValidityChange={onValidityChange} multiple={multiple}
      disabledIds={disabledIds} disabledScopes={disabledScopes} disabledReason="Already added" />
  }
  function clock() {
    const tick = startQueryClock()
    return async (event?: Parameters<typeof publish>[0]) => {
      if (event) await publish(event)
      await tick()
    }
  }
  const calls = (action: string) => h.logs.actions.filter(a => a.actionId === action)
  const indexed = () => calls('index').map(a => a.input.vault)
  const selectedIds = () => selection.map(c => 'reference' in c ? c.reference.id : c)
  return { ...h, state, publish, clock, selectedIds, Form, ScopeForm, selection: () => selection, valid: () => valid, listeners, calls, indexed }
}

test('picker coalesces source and meta notifications, ignores host telemetry and refreshes a live search without scanning unrelated vaults', async () => {
  const h = setup()
  await h.withMount(<h.Form />, async ({ container }) => {
    await choose(homeNote)
    const refresh = h.clock()
    await actType(mustQuery<HTMLInputElement>(container, 'input'), 'plan')
    await refresh()
    assert.ok(container.querySelector(`button[aria-label="${workNote}"]`))
    await choose(workNote)
    h.state.nodes = [...nodes.map(n => ({ ...n, lastSeenAt: 123 })), { id: 'unrelated', kind: 'byom', online: false }]
    await h.publish('nodes')
    await h.publish('sources')
    assert.ok(h.valid())
    h.state.vaults = [local, { ...work, label: 'Team' }]
    await h.publish('sources')
    assert.ok(!h.valid())
    await refresh('meta') // Vault refresh schedules a new search.
    await refresh()
    assert.ok(h.valid())
    assert.equal(checked('Plan · Team · plan.md'), 'true')
    assert.equal(checked(homeNote), 'true')
    assert.equal(h.calls('vaults').length, 2)
    assert.equal(h.calls('search').length, 2)
    assert.deepEqual(h.indexed(), ['default', 'work', 'default', 'work'])
  })
  assert.ok(!h.valid())
  assert.equal(h.listeners.size, 0)
})

test('a missing node invalidates a saved reference without picker metadata, and reconnect reprobes an initially offline folder', async () => {
  const h = setup([local, { ...work, online: false, exists: false }])
  h.state.nodes = nodes.slice(0, 1)
  const initialValue = [{ reference: { provider: pluginId, kind: 'note', id: noteId(work, 'plan.md'), label: 'Plan' } }]
  await h.withMount(<h.Form initialValue={initialValue} />, async () => {
    assert.ok(button('Work').disabled && !h.valid())
    assert.deepEqual(h.indexed(), ['default'])
    h.state.nodes = nodes
    h.state.vaults = [local, { ...work, exists: false }]
    const refresh = h.clock()
    await refresh('nodes')
    assert.ok(document.body.textContent?.includes('Folder unavailable'))
    assert.ok(button('Work').disabled && !h.valid())
    h.state.vaults = [local, work]
    await refresh('meta')
    assert.ok(h.valid())
    assert.equal(checked(workNote), 'true')
    h.state.vaults = [local, { ...work, bindingId: 'c'.repeat(32) }]
    await refresh('sources')
    assert.ok(!h.valid(), 'a remount at the same directory must not adopt the saved selection')
    h.state.vaults = [local, work]
    await refresh('sources')
    assert.ok(h.valid())
    h.state.nodes = nodes.slice(0, 1)
    await h.publish('nodes')
    assert.ok(!h.valid())
    await refresh()
    assert.ok(document.body.textContent?.includes('Remove unavailable'))
    assert.ok(button('Work').disabled)
  })
})

test('meta-only default root change and failed refresh keep saving blocked, ignoring late responses', async () => {
  const h = setup()
  const pending = deferred<NotesVaultsResult>()
  await h.withMount(<h.Form />, async ({ container }) => {
    await choose(homeNote, 'Work', workNote)
    assert.ok(h.valid())
    h.state.load = () => pending.promise
    const refresh = h.clock()
    await h.publish('meta')
    assert.ok(!h.valid())
    await refresh()
    assert.equal(h.calls('vaults').length, 2)
    h.state.load = async () => { throw new Error('vault probe failed') }
    await refresh('meta')
    assert.ok(container.textContent?.includes('vault probe failed'))
    assert.ok(!h.valid())
    h.state.load = undefined
    h.state.vaults = [{ ...local, path: '/new' }, work]
    await actClick(buttonByText(container, 'Retry'))
    await refresh()
    assert.ok(container.textContent?.includes('Remove unavailable'))
    await act(async () => pending.resolve({ vaults: [local, work] }))
    assert.ok(!h.valid())
    await actClick(buttonByText(container, 'Remove unavailable'))
    assert.ok(h.valid())
    assert.equal(checked(homeNote), 'false')
    assert.equal(checked(workNote), 'true')
  })
})

const scope = (vault: NotesVaultInfo, folder = ''): NoteScopeChoice => ({
  kind: 'noteScope', vault: vault.id, nodeId: vault.nodeId, vaultPath: vault.path, folder, label: folder ? `${vault.label} · ${folder}` : vault.label,
})
const folders: NoteTreeNode[] = [
  { kind: 'dir', name: 'Research', path: 'Research', children: [
    { kind: 'dir', name: 'Empty', path: 'Research/Empty', children: [] },
    { kind: 'file', name: 'a.md', path: 'Research/a.md', title: 'Alpha' },
    { kind: 'file', name: 'b.md', path: 'Research/b.md', title: 'Beta' },
  ] },
  { kind: 'dir', name: 'Research2', path: 'Research2' },
]
const folder = 'Select Home · Research'
const emptyFolder = 'Select Home · Research/Empty'
const alpha = 'Alpha · Home · Research/a.md'
const beta = 'Beta · Home · Research/b.md'
const checked = (label: string) => button(label).getAttribute('aria-checked')

test('scope mode selects a collapsed vault without loading its index and replaces only the selected descendants', async () => {
  const h = setup()
  const original = h.state.tree
  h.state.tree = vault => vault === 'default' ? folders : original(vault)
  await h.withMount(<h.ScopeForm />, async () => {
    await choose('Select Work')
    assert.deepEqual(h.selection(), [scope(work)])
    assert.deepEqual(h.indexed(), ['default'])
    await choose('Work')
    assert.ok(button(workNote).disabled && checked(workNote) === 'true')
    await choose('Research', emptyFolder, 'Select Home · Research2', alpha)
    assert.equal(checked(folder), 'mixed')
    assert.equal(checked('Select Home'), 'mixed')
    await choose(folder)
    assert.deepEqual(h.selection(), [scope(work), scope(local, 'Research2'), scope(local, 'Research')])
    assert.ok(button(alpha).disabled && button(emptyFolder).disabled)
    await choose('Home', 'Select Home')
    assert.deepEqual(h.selection(), [scope(work), scope(local)])
    await choose('Select Work', workNote)
    assert.deepEqual(h.selectedIds(), [scope(local), noteId(work, 'plan.md')])
    assert.equal(checked('Select Work'), 'mixed')
    await choose('Select Work')
    assert.deepEqual(h.selection(), [scope(local), scope(work)])
  })
})

test('single selection replaces a note with an empty directory or empty vault and includes future notes', async () => {
  const h = setup()
  h.state.tree = vault => vault === 'default' ? folders : []
  await h.withMount(<h.ScopeForm multiple={false} />, async () => {
    await choose('Research', alpha, emptyFolder)
    assert.deepEqual(h.selection(), [scope(local, 'Research/Empty')])
    await choose('Work', 'Select Work')
    assert.deepEqual(h.selection(), [scope(work)])
    assert.equal(checked(emptyFolder), 'false')
    h.state.tree = vault => vault === 'default' ? folders : [{ kind: 'file', name: 'new.md', path: 'new.md' }]
    const refresh = h.clock()
    await refresh('meta')
    assert.ok(h.valid())
    assert.ok(button('new.md · Work · new.md').disabled)
    assert.deepEqual(h.selection(), [scope(work)])
    await choose(folder)
    assert.deepEqual(h.selection(), [scope(local, 'Research')])
  })
})

test('saved scopes lock only their own subtree and a saved note still permits selecting its whole vault', async () => {
  const h = setup()
  h.state.tree = () => folders
  await h.withMount(<h.ScopeForm disabledScopes={[scope(work), scope(local, 'Research')]} />, async () => {
    assert.ok(button('Select Work').disabled && button(folder).disabled)
    await choose('Research')
    assert.ok(button(emptyFolder).disabled && button(alpha).disabled)
    await choose('Select Home · Research2')
    assert.deepEqual(h.selection(), [scope(local, 'Research2')])
  })
  const saved = [noteId(work, 'plan.md')]
  const other = setup()
  await other.withMount(<other.ScopeForm disabledIds={saved} />, async () => {
    await choose('Work')
    assert.ok(button(workNote).disabled)
    await choose('Select Work')
    assert.deepEqual(other.selection(), [scope(work)])
    assert.deepEqual(saved, [noteId(work, 'plan.md')])
  })
})

test('a scope search only offers matching notes and keeps hidden choices and coverage across vaults', async () => {
  const h = setup()
  h.state.tree = () => folders
  h.state.hits = () => [local, work].map(v => ({ vault: v.id, path: 'Research/a.md' }))
  await h.withMount(<h.ScopeForm initialValue={[scope(work, 'Research')]} />, async ({ container }) => {
    await choose('Research', beta)
    const input = mustQuery<HTMLInputElement>(container, 'input')
    const refresh = h.clock()
    await actType(input, 'Alpha')
    const workAlpha = 'Alpha · Work · Research/a.md'
    await refresh()
    assert.ok(container.querySelector(`button[aria-label="${workAlpha}"]`))
    assert.ok(!container.querySelector('button[aria-label^="Select "]'))
    assert.ok(!container.querySelector(`button[aria-label="${beta}"]`))
    assert.ok(button(workAlpha).disabled && checked(workAlpha) === 'true')
    await choose(alpha)
    assert.deepEqual(h.selectedIds(), [scope(work, 'Research'), noteId(local, 'Research/b.md'), noteId(local, 'Research/a.md')])
    await actType(input, '')
    assert.equal(checked(folder), 'mixed')
    assert.equal(checked('Select Work · Research'), 'true')
  })
})

test('refresh and source replacement keep the expanded tree, scroll and focus while rejecting stale index replies', async () => {
  const h = setup()
  h.state.tree = () => folders
  await h.withMount(<h.ScopeForm />, async ({ container }) => {
    await choose('Research', emptyFolder)
    const tree = mustQuery<HTMLElement>(container, '[role="group"][aria-label="Notes"]')
    const row = mustQuery<HTMLElement>(tree, `[role="treeitem"][aria-label="${alpha}"]`)
    row.focus()
    tree.scrollTop = 130
    const assertStable = () => {
      assert.ok(row.isConnected && !row.closest('[hidden]') && document.activeElement === row)
      assert.equal(tree.scrollTop, 130)
      assert.equal(button('Research').getAttribute('aria-expanded'), 'true')
      assert.deepEqual(h.selection(), [scope(local, 'Research/Empty')])
    }
    const late = deferred<NoteTreeNode[]>()
    h.state.tree = () => late.promise
    const refresh = h.clock()
    await h.publish('meta')
    assertStable()
    assert.ok(!h.valid())
    await refresh()
    assert.equal(h.calls('index').length, 2)
    assertStable()
    assert.ok(!h.valid())
    h.state.tree = () => [...folders, { kind: 'dir', name: 'Fresh', path: 'Fresh' }]
    await refresh('meta')
    assert.ok(h.valid())
    await act(async () => late.resolve([]))
    assertStable()
    assert.ok(button('Select Home · Fresh'))
    h.state.vaults = [{ ...local, path: '/replacement' }, work]
    await h.publish('meta')
    assertStable()
    await refresh()
    assert.ok(container.textContent?.includes('Remove unavailable'))
    assertStable()
    assert.ok(!h.valid())
    await actClick(buttonByText(container, 'Remove unavailable'))
    assert.ok(h.valid())
    await choose(folder)
    assert.deepEqual(h.selection(), [scope(h.state.vaults[0]!, 'Research')])
  })
})

test('an expanded offline vault keeps its last tree and selection read-only until it reconnects', async () => {
  const h = setup()
  await h.withMount(<h.ScopeForm />, async ({ container }) => {
    await choose('Work', workNote)
    const row = mustQuery<HTMLElement>(container, `[role="treeitem"][aria-label="${workNote}"]`)
    row.focus()
    h.state.nodes = nodes.slice(0, 1)
    const refresh = h.clock()
    await refresh('nodes')
    assert.ok(container.textContent?.includes('Remove unavailable'))
    assert.ok(!h.valid() && row.isConnected && !row.closest('[hidden]') && document.activeElement === row)
    assert.ok(button('Select Work').disabled)
    await choose(workNote)
    assert.equal(checked(workNote), 'true')
    h.state.nodes = nodes
    await refresh('nodes')
    assert.ok(h.valid())
    assert.ok(document.activeElement === row)
    assert.equal(checked(workNote), 'true')
  })
})

test('a folder also replaces selected descendants missing from a refreshed index', async () => {
  const h = setup()
  h.state.tree = () => folders
  await h.withMount(<h.ScopeForm />, async () => {
    await choose('Research', alpha, 'Select Home · Research2')
    h.state.tree = () => [{ kind: 'dir', name: 'Research', path: 'Research', children: [] }]
    const refresh = h.clock()
    await refresh('meta')
    assert.ok(document.body.textContent?.includes('Remove unavailable'))
    assert.ok(!h.valid())
    await choose(folder)
    assert.deepEqual(h.selection(), [scope(local, 'Research2'), scope(local, 'Research')])
    await actClick(buttonByText(document.body, 'Remove unavailable'))
    assert.deepEqual(h.selection(), [scope(local, 'Research')])
    assert.ok(h.valid())
  })
})

test('a removed folder stays invalid when collapsed or filtered, reappearing at the same location restores it', async () => {
  const h = setup()
  h.state.tree = () => folders
  await h.withMount(<h.ScopeForm />, async ({ container }) => {
    await choose(folder, 'Home', 'Select Work')
    h.state.tree = () => []
    const refresh = h.clock()
    await refresh('meta')
    assert.ok(container.textContent?.includes('Remove unavailable'))
    assert.ok(!h.valid())
    h.state.hits = () => []
    await actType(mustQuery<HTMLInputElement>(container, 'input'), 'unrelated')
    await refresh()
    assert.ok(container.textContent?.includes('No notes found'))
    assert.ok(!h.valid())
    h.state.tree = () => folders
    await refresh('meta')
    await refresh()
    assert.ok(h.valid())
    assert.deepEqual(h.selection(), [scope(local, 'Research'), scope(work)])
    assert.ok(!h.indexed().includes('work'))
  })
})
