import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { act } from 'react'
import { afterEach, beforeAll, test } from 'vitest'
import { getStandbyDraft, standbyDraftKey, updateStandbyDraft } from '../src/conversation/conversation-stores.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { readConversationDirectory } from '../src/overview/conversation-groups.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { actClick, actType, buttonByText, ensureHappyDom, mockMatchMedia, mustQuery, waitForCondition } from './helpers/dom-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'
import {
  DEFAULT_STANDBY_PROFILES, hasNotice, installStandbyFetch, makeGate, resetStandbyHarness, standbyState as state,
} from './helpers/standby-app-harness.js'

ensureHappyDom()
const { withStoreRoot } = await import('./helpers/host-store.js')
const { SidebarGroupMainSetup } = await import('../src/shell/SidebarGroupMainSetup.js')
const { ScreenHost } = await import('../src/screens/ScreenHost.js')
const pluginId = 'builtin:projects', screenId = 'projects', projectId = 'alpha'
const screen = { kind: 'screen' as const, pluginId, screenId }
const coordinate = { panel: 'primary' as const, profileId: 'assistant', nodeId: 'remote-1', cwd: '/project', draftScope: { pluginId, id: projectId } }
const ordinary = standbyDraftKey(coordinate)
const mainKey = standbyDraftKey({ ...coordinate, purpose: 'main' })
const modules = new Map<string, Record<string, unknown>>()
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  const root = fileURLToPath(new URL('../../plugins/src/projects/client', import.meta.url))
  for (const module of ['main.tsx', 'index.tsx']) modules.set(module, await importCompiledPluginClient(pluginId, root, module))
})
afterEach(() => resetStandbyHarness(true))

function setup(empty = false, mainConversationId?: number) {
  installStandbyFetch()
  for (const [module, client] of modules) seedPluginClientModule(pluginId, module, client)
  const conversations = [
    makeConversation(1, { title: 'Planning' }), makeConversation(2, { title: 'Roadmap' }),
    makeConversation(3, { title: 'Child', parentConversationId: 2 }), makeConversation(4, { title: 'Elsewhere' }),
    makeConversation(5, { title: 'Archive', tags: ['helmx:archived'] }), makeConversation(6, { title: 'Automated', ownedBy: 'helmx' }),
  ]
  const group = { id: projectId, label: 'Alpha', mainConversationId, profileId: 'assistant', nodeId: coordinate.nodeId, cwd: coordinate.cwd }
  const doc = { revision: 1, groups: [group], byConversation: empty ? {} : { 1: projectId, 2: projectId, 3: projectId, 5: projectId, 6: projectId } }
  const changes: unknown[] = []
  const flags = { conflict: false, navigated: 0, gate: undefined as Promise<void> | undefined }
  const store = makeTestStore({
    primaryTarget: { ...screen, params: { projectId, tab: 'home' } }, conversations, profiles: DEFAULT_STANDBY_PROFILES,
    models: [{ id: 'test/model', provider: 'test', modelId: 'model', available: true, thinkingLevels: ['off'] }], modelDefaults: { defaultModel: 'test/model' },
    plugins: [makePlugin({ id: pluginId, clientHashes: { 'main.tsx': 'seeded', 'index.tsx': 'seeded' } })],
    pluginDocs: { [`${pluginId}/directory`]: doc },
    uiContributions: [
      { pluginId, surface: 'screen', spec: { id: screenId, label: 'Projects', client: { module: 'index.tsx', export: 'ProjectsScreen' } } },
      { pluginId, surface: 'sidebar.item', spec: { id: screenId, label: 'Projects', target: `screen:${pluginId}/${screenId}`, conversationGroups: { doc: 'directory', label: 'Project', groupParam: 'projectId' } } },
      { pluginId, surface: 'plugin.slot', spec: { id: 'group-main-setup', target: `${pluginId}/group-main-setup`, client: { module: 'main.tsx', export: 'MainSetup' } } },
    ],
    actionOverrides: {
      invokePluginAction: async (_, action, input) => {
        if (action === 'get') return { id: projectId, mainConversationId, name: 'Alpha', resources: [], createdAt: 1, updatedAt: 1 }
        if (action === 'activity') return { items: [], unavailable: [], total: 0 }
        if (action === 'artifacts') return { items: [], total: 0 }
        if (action !== 'set_main') throw new Error(`Unexpected ${action}`)
        changes.push(input)
        if (flags.gate) await flags.gate
        if (flags.conflict) throw new Error('main changed')
        return {}
      },
    },
  })
  const directory = readConversationDirectory(store.getGroupedUi().sidebarItems[0]!, doc, 'en')!
  const row = <SidebarGroupMainSetup scope={{ directory, group }} onNavigate={() => { flags.navigated++ }} />
  return { store, row, changes, flags }
}
const click = (text: string | RegExp) => actClick(buttonByText(document.body, text))
const page = <ScreenHost pluginId={pluginId} screenId={screenId} />
const assignment = (conversationId: number) => ({ projectId, conversationId, expectedMainConversationId: null })

test('provider slot offers only visible top-level members, filters search and keeps a failed choice open', async () => {
  const { store, row, changes, flags } = setup()
  await withStoreRoot(store, row, async () => {
    await click('Set main conversation')
    const dialog = mustQuery(document.body, '[role="dialog"]')
    assert.match(dialog.textContent!, /plan and coordinate.*reports/)
    assert.doesNotMatch(dialog.textContent!, /Child|Elsewhere|Archive|Automated/)
    assert.match(dialog.textContent!, /Planning/)
    await actType(mustQuery<HTMLInputElement>(dialog, 'input'), '#2')
    assert.doesNotMatch(dialog.textContent!, /Planning/)
    flags.conflict = true
    await click(/Roadmap/)
    assert.match(dialog.textContent!, /main changed/)
    flags.conflict = false
    await click(/Roadmap/)
    assert.deepEqual(changes, [assignment(2), assignment(2)])
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.equal(state.createCalls.length, 0)
  })
})

test('mobile empty project offers creation without a search field, and cancellation leaves the original draft untouched', async () => {
  const viewport = mockMatchMedia(query => query.includes('max-width'), { innerWidth: 375 })
  try {
    const { store, row, changes, flags } = setup(true)
    const previous = updateStandbyDraft(ordinary, { text: 'ordinary draft', inputMeta: { other: 123 } })
    await withStoreRoot(store, row, async ({ host, rerender }) => {
      await click('Set main conversation')
      const sheet = mustQuery(document.body, '.helmx-mobile-sheet')
      assert.ok(!sheet.querySelector('input'))
      await click('New main conversation')
      assert.deepEqual(store.getPrimaryTarget(), { ...screen, params: { projectId, tab: 'new-main' } })
      assert.equal(flags.navigated, 1)
      await rerender(page)
      await actType(await waitForComposerEditor(host), 'plan our roadmap')
      assert.equal(getStandbyDraft(mainKey).text, 'plan our roadmap')
      await click('Cancel')
      assert.deepEqual(store.getPrimaryTarget(), { ...screen, params: { projectId, tab: 'home' } })
      assert.equal(getStandbyDraft(ordinary), previous)
      assert.equal(getStandbyDraft(mainKey).text, 'plan our roadmap')
      assert.deepEqual([state.createCalls, changes], [[], []])
    })
  } finally { viewport.restore() }
})

test('only accepted input sets main, even on retry after switching profiles and leaving the screen', async () => {
  const { store, row, changes, flags } = setup()
  const original = updateStandbyDraft(ordinary, { text: 'leave me alone' })
  await withStoreRoot(store, row, async ({ host, rerender }) => {
    await click('Set main conversation')
    await click('New main conversation')
    await rerender(page)
    await actType(await waitForComposerEditor(host), 'coordinate')
    await actClick(mustQuery(host, '.agent-standby-profile-trigger'))
    await actClick(mustQuery(document.body, '.agent-standby-profile-item[data-profile-id="coder"]'))
    assert.equal(state.createCalls.length, 0)
    state.submitFailures = 1
    await actClick(mustQuery(host, '.btn-send'))
    await waitForCondition(() => !!host.querySelector('.agent-standby-error'))
    assert.deepEqual(state.createCalls, [{ profileId: 'coder', nodeId: 'remote-1', cwd: '/project' }])
    assert.deepEqual(changes, [])
    flags.conflict = true
    const gate = state.submitGate = makeGate()
    await actClick(mustQuery(host, '.agent-standby-error button'))
    assert.ok(buttonByText(host, 'Cancel').disabled)
    assert.deepEqual(changes, [])
    await rerender(<div />)
    act(() => store.actions.openTarget({ kind: 'overview' }))
    await act(async () => { gate.resolve() })
    await waitForCondition(() => hasNotice(store, 'main changed'))
    assert.ok(hasNotice(store, 'Message sent to #9'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
    assert.deepEqual(changes, [assignment(9)])
    assert.equal(state.createCalls.length, 1)
    assert.deepEqual(state.submitCalls[1], { id: 9, body: { text: 'coordinate', meta: { [pluginId]: { scopeId: projectId } } } })
    assert.equal(getStandbyDraft(ordinary), original)
  })
})

test('restoring defaults preserves the main draft and plugin-handled input does not grant the main role', async () => {
  const { store, row, changes } = setup()
  const plainKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant', draftScope: coordinate.draftScope })
  const original = updateStandbyDraft(plainKey, { text: 'other' })
  await withStoreRoot(store, row, async ({ host, rerender }) => {
    await click('Set main conversation')
    await click('New main conversation')
    await rerender(page)
    await actType(await waitForComposerEditor(host), 'start planning')
    await actClick(mustQuery(host, '.agent-standby-env-bar'))
    await click('Restore defaults')
    assert.deepEqual(store.getPrimaryTarget(), { ...screen, params: { projectId, tab: 'new-main' } })
    state.inputHandled = true
    await actClick(mustQuery(host, '.btn-send'))
    await waitForCondition(() => !!host.querySelector('.agent-standby-error'))
    assert.match(host.textContent!, /plugin handled/)
    assert.deepEqual(changes, [])
    state.inputHandled = false
    await actClick(mustQuery(host, '.agent-standby-error button'))
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
    assert.deepEqual(changes, [assignment(9)])
    assert.deepEqual(state.createCalls, [{ profileId: 'assistant', nodeId: 'local' }])
    assert.equal(state.submitCalls[1]?.body.text, 'start planning')
    assert.equal(getStandbyDraft(plainKey), original)
  })
})

test('a competing assignment can remove the slot while the choice is still pending without losing its error', async () => {
  const { store, row, flags } = setup()
  const gate = makeGate()
  flags.gate = gate.promise
  flags.conflict = true
  await withStoreRoot(store, row, async ({ rerender }) => {
    await click('Set main conversation')
    await click(/Roadmap/)
    await rerender(<div />)
    await act(async () => { gate.resolve() })
    await waitForCondition(() => hasNotice(store, 'main changed'))
    assert.ok(hasNotice(store, 'Could not set #2 as main'))
  })
})

test('clearing the main draft releases its old project directory on the next open', async () => {
  const { store, row } = setup(true)
  await withStoreRoot(store, row, async ({ host, rerender }) => {
    await click('Set main conversation')
    await click('New main conversation')
    await rerender(page)
    const input = await waitForComposerEditor(host)
    await actType(input, 'temporary')
    await actType(input, '')
    await click('Cancel')
    await rerender(row)
    const next = { id: projectId, label: 'Alpha', profileId: 'assistant', nodeId: coordinate.nodeId, cwd: '/updated' }
    await act(async () => store.updateLive(s => ({ ...s, pluginDocs: { [`${pluginId}/directory`]: { revision: 2, groups: [next], byConversation: {} } } })))
    await click('Set main conversation')
    await click('New main conversation')
    await rerender(page)
    await actType(await waitForComposerEditor(host), 'updated workspace')
    const newKey = standbyDraftKey({ ...coordinate, cwd: '/updated', purpose: 'main' })
    assert.equal(getStandbyDraft(newKey).text, 'updated workspace')
    assert.equal(getStandbyDraft(mainKey).text, '')
  })
})

test('continuing the main conversation preserves the unsent new topic and does not submit any message', async () => {
  const { store, changes } = setup(false, 1)
  await withStoreRoot(store, page, async ({ host }) => {
    await actType(await waitForComposerEditor(host), 'keep this new topic')
    assert.equal(getStandbyDraft(ordinary).text, 'keep this new topic')
    await click('Continue main conversation')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.equal(getStandbyDraft(ordinary).text, 'keep this new topic')
    assert.deepEqual([state.createCalls, state.submitCalls, changes], [[], [], []])
  })
})
