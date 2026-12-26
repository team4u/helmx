import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, test } from 'vitest'
import { getStandbyDraft, standbyDraftKey } from '../src/conversation/agent-standby/standby-drafts.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { importBuiltinClientModule } from './helpers/builtin-clients.js'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { actClick, actType, buttonByText, ensureHappyDom, mustQuery, waitForCondition } from './helpers/dom-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import {
  DEFAULT_STANDBY_PROFILES, installStandbyFetch, resetStandbyHarness, standbyState as state,
} from './helpers/standby-app-harness.js'

ensureHappyDom()
const { withStoreRoot } = await import('./helpers/host-store.js')
const { ScreenHost } = await import('../src/screens/ScreenHost.js')
const pluginId = 'builtin:projects', screenId = 'projects', projectId = 'alpha'
const screen = { kind: 'screen' as const, pluginId, screenId }
const coordinate = { panel: 'primary' as const, profileId: 'assistant', nodeId: 'remote-1', cwd: '/project', draftScope: { pluginId, id: projectId } }
const ordinary = standbyDraftKey(coordinate)
let client: Record<string, unknown>
beforeAll(async () => { client = await importBuiltinClientModule(pluginId) })
afterEach(() => resetStandbyHarness(true))

function setup() {
  installStandbyFetch()
  seedPluginClientModule(pluginId, 'index.tsx', client)
  const conversation = makeConversation(1, { title: 'Planning' })
  const group = { id: projectId, label: 'Alpha', profileId: 'assistant', nodeId: coordinate.nodeId, cwd: coordinate.cwd }
  const doc = { revision: 1, groups: [group], byConversation: { 1: projectId } }
  return makeTestStore({
    primaryTarget: { ...screen, params: { projectId } }, conversations: [conversation], profiles: DEFAULT_STANDBY_PROFILES,
    models: [{ id: 'test/model', provider: 'test', modelId: 'model', available: true, thinkingLevels: ['off'] }], modelDefaults: { defaultModel: 'test/model' },
    plugins: [makePlugin({ id: pluginId, clientHashes: { 'index.tsx': 'seeded' } })],
    pluginDocs: { [`${pluginId}/directory`]: doc },
    uiContributions: [
      { pluginId, surface: 'screen', spec: { id: screenId, label: 'Projects', client: { module: 'index.tsx', export: 'ProjectsScreen' } } },
      { pluginId, surface: 'sidebar.item', spec: { id: screenId, label: 'Projects', target: `screen:${pluginId}/${screenId}`, conversationGroups: { doc: 'directory', label: 'Project', groupParam: 'projectId' } } },
    ],
    actionOverrides: {
      invokePluginAction: async (_, action) => {
        if (action === 'get') return { id: projectId, name: 'Alpha', resources: [], createdAt: 1, updatedAt: 1 }
        if (action === 'activity') return { items: [{ conversation, bucket: 'recent', executions: [] }], unavailable: [], total: 1 }
        if (action === 'artifacts') return { items: [], total: 0 }
        throw new Error(`Unexpected ${action}`)
      },
    },
  })
}
const page = <ScreenHost pluginId={pluginId} screenId={screenId} />

test('a project link opens the standard scoped editor and preserves unsent text when opening a recent topic', async () => {
  const store = setup()
  await withStoreRoot(store, page, async ({ host }) => {
    await actType(await waitForComposerEditor(host), 'keep this new topic')
    assert.equal(getStandbyDraft(ordinary).text, 'keep this new topic')
    await actClick(buttonByText(host, /Planning/))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.equal(getStandbyDraft(ordinary).text, 'keep this new topic')
    assert.deepEqual([state.createCalls, state.submitCalls], [[], []])
  })
})

test('a project topic uses the default profile and project workspace and retries without creating a second conversation', async () => {
  const store = setup()
  await withStoreRoot(store, page, async ({ host }) => {
    await actType(await waitForComposerEditor(host), 'coordinate')
    assert.equal(state.createCalls.length, 0)
    state.submitFailures = 1
    await actClick(mustQuery(host, '.btn-send'))
    await waitForCondition(() => !!host.querySelector('.agent-standby-error'))
    await actClick(mustQuery(host, '.agent-standby-error button'))
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual(state.createCalls, [{ profileId: 'assistant', nodeId: 'remote-1', cwd: '/project' }])
    assert.deepEqual(state.submitCalls[1], { id: 9, body: { text: 'coordinate', meta: { [pluginId]: { scopeId: projectId } } } })
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  })
})
