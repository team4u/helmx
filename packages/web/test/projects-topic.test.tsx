import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { getStandbyDraft, standbyDraftKey } from '../src/conversation/agent-standby/standby-drafts.js'
import { act } from 'react'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { actClick, actType, ensureHappyDom, mustQuery, waitForCondition } from './helpers/dom-harness.js'
import { cardById, withOverviewStoreRoot } from './helpers/overview-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import {
  DEFAULT_STANDBY_PROFILES, installStandbyFetch, makeGate, resetStandbyHarness, standbyState as state,
} from './helpers/standby-app-harness.js'

ensureHappyDom()
const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
const pluginId = 'builtin:projects', screenId = 'projects', projectId = 'alpha'
const overview = { kind: 'overview' as const, params: { fixed: '1', scope: `groups:${pluginId}/directory/${projectId}` } }
const docKey = `${pluginId}/directory`
const group = { id: projectId, label: 'Alpha', profileId: 'assistant', nodeId: 'remote-1', cwd: '/project' }
const coordinate = { panel: 'primary' as const, profileId: 'assistant', nodeId: 'remote-1', cwd: '/project', draftScope: { pluginId, id: projectId } }
afterEach(() => resetStandbyHarness(true))

function setup() {
  installStandbyFetch()
  return makeTestStore({
    primaryTarget: overview, conversations: [makeConversation(1, { title: 'Planning' })], profiles: DEFAULT_STANDBY_PROFILES,
    models: [{ id: 'test/model', provider: 'test', modelId: 'model', available: true, thinkingLevels: ['off'] }], modelDefaults: { defaultModel: 'test/model' },
    nodes: [{ id: 'remote-1', kind: 'byom', online: true }],
    plugins: [makePlugin({ id: pluginId })],
    pluginDocs: { [docKey]: { revision: 1, groups: [group], byConversation: {} } },
    uiContributions: [
      { pluginId, surface: 'sidebar.item', spec: { id: screenId, label: 'Projects', target: `screen:${pluginId}/${screenId}`, conversationGroups: { doc: 'directory', label: 'Project', groupParam: 'projectId' } } },
    ],
  })
}
const page = <ConversationOverview />

function linkMember(store: ReturnType<typeof setup>, id: number) {
  store.updateLive(live => ({ ...live, pluginDocs: { [docKey]: { revision: 2, groups: [group], byConversation: { [id]: projectId } } } }))
}

test('an empty project opens the scoped editor and preserves its draft when another member appears', async () => {
  const store = setup()
  const ordinary = standbyDraftKey(coordinate)
  await withOverviewStoreRoot(store, page, async ({ host }) => {
    await actType(await waitForComposerEditor(host), 'keep this new topic')
    assert.equal(getStandbyDraft(ordinary).text, 'keep this new topic')
    await act(async () => linkMember(store, 1))
    await actClick(cardById(host, 1))
    assert.equal(document.querySelector('.conversation-preview .text-muted.mono')?.textContent, '#1')
    assert.equal(store.getPrimaryTarget().kind, 'overview')
    assert.equal(getStandbyDraft(ordinary).text, 'keep this new topic')
    assert.deepEqual([state.createCalls, state.submitCalls], [[], []])
  })
})

test('a project topic uses the default profile and project workspace and retries without creating a second conversation', async () => {
  const store = setup()
  const ordinary = standbyDraftKey(coordinate)
  await withOverviewStoreRoot(store, page, async ({ host }) => {
    await actType(await waitForComposerEditor(host), 'coordinate')
    assert.equal(state.createCalls.length, 0)
    const gate = makeGate()
    state.submitGate = gate
    state.submitFailures = 1
    await actClick(mustQuery(host, '.btn-send'))
    await waitForCondition(() => getStandbyDraft(ordinary).conversationId === 9)
    await act(async () => linkMember(store, 9))
    assert.ok(host.querySelector('.agent-standby-embedded'))
    await act(async () => gate.resolve())
    await waitForCondition(() => !!host.querySelector('.agent-standby-error'))
    await actClick(mustQuery(host, '.agent-standby-error button'))
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual(state.createCalls, [{ profileId: 'assistant', nodeId: 'remote-1', cwd: '/project' }])
    assert.deepEqual(state.submitCalls[1], { id: 9, body: { text: 'coordinate', meta: { [pluginId]: { scopeId: projectId } } } })
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  })
})
