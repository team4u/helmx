import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import type { ToolViewProps } from '@helmx/protocol/browser'
import { createBuiltinHostHarness, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation, makePluginSummary } from './helpers/fixtures.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

ensureHappyDom()
const pluginId = 'builtin:collaboration'
let Row: ComponentType<ToolViewProps>
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  const root = fileURLToPath(new URL('../../plugins/src/collaboration/client', import.meta.url))
  Row = (await importCompiledPluginClient(pluginId, root, 'discussion.tsx')).DiscussionRow as typeof Row
})
beforeEach(() => resetHappyDom())
const topic = { title: 'Release', draft: 'Which platforms should we support?' }
const scope = { pluginId: 'builtin:groups', id: 'alpha' }
const binding = { scope, directory: { pluginId: scope.pluginId, doc: 'groups' } }
const suggestion = { conversationId: 1, suggestions: [topic] }
const existing = { ...suggestion, suggestions: [{ ...topic, targetConversationId: 2 }] }
const reference = { provider: pluginId, id: '1/builtin:groups/alpha', label: 'Planning', target: 'conversation:1' }
const props = { conversationId: 1, callId: 't1', toolName: 'collaboration_suggest_discussion', status: 'done' as const, presentationMeta: { ...suggestion, ...binding } }
type Directory = {
  revision: number
  groups: Array<{ id: string; label: string; profileId?: string; nodeId?: string; cwd?: string; archived?: boolean }>
  byConversation: Record<string, string>
}

function fixture(canCompare = false, mode: 'scoped' | 'standalone' | 'disabled' = 'scoped') {
  let directory: Directory = { revision: 1, groups: [{ id: 'alpha', label: 'Alpha', profileId: 'design', nodeId: 'local', cwd: '/app' }], byConversation: { 1: 'alpha', 2: 'alpha' } }
  if (mode !== 'scoped') directory.byConversation = {}
  const state = { response: mode !== 'scoped' ? { scope: null, profileId: 'author', reference: { ...reference, id: '1' } }
    : { ...binding, profileId: 'design', cwd: '/app', nodeId: 'local', reference }, blocked: false, delay: undefined as Promise<void> | undefined }
  const h = createBuiltinHostHarness({ pluginId, conversationId: 1, locale: 'zh-CN',
    plugins: [makePluginSummary({ id: scope.pluginId, enabled: mode !== 'disabled' })],
    conversations: [makeConversation(1, { title: 'Planning', profileId: 'author' }), makeConversation(2, { title: 'Release targets' })],
    onAction: async (_, action, input) => {
      assert.equal(action, 'suggest_discussion')
      if (state.blocked) throw new Error('scope_archived')
      await state.delay
      return { ...input, ...state.response }
    },
  })
  const navigation = { active: false, canCompare, toggle() {}, openIfEmpty: () => false }
  Object.assign(h.port, { workbenchNavigation: () => ({ getSnapshot: () => navigation, subscribe: () => () => {} }) })
  const opens: unknown[] = []
  const listeners = new Set<() => void>()
  h.port.getPluginDocValue = key => {
    assert.notEqual(mode, 'disabled')
    assert.equal(key, 'builtin:groups/groups')
    return directory
  }
  h.port.subscribePluginDoc = (_, listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const profiles = [{ id: 'design' }, { id: 'author' }], nodes = [{ id: 'local', kind: 'local' as const, online: true }]
  h.port.getProfiles = () => profiles
  h.port.getNodes = () => nodes
  h.port.subscribeProfiles = h.port.subscribeNodes = () => () => {}
  h.port.openAgentStandby = (profileId, options) => opens.push({ profileId, options })
  const revise = (patch: Partial<Directory>) => act(async () => {
    directory = { ...directory, revision: directory.revision + 1, ...patch }
    for (const listener of listeners) listener()
  })
  const move = (id: number) => revise({ byConversation: { ...directory.byConversation, [id]: 'beta' } })
  return { ...h, opens, move, state, revise }
}

test('discussion suggestions stay inert until clicked and open an editable draft in the current project defaults', async () => {
  const h = fixture()
  await h.withMount(<Row {...props} />, async ({ container }) => {
    assert.deepEqual([h.logs.actions, h.opens, h.logs.screens, h.logs.submissions], [[], [], [], []])
    await actClick(buttonByText(container, '开始讨论'))
    assert.deepEqual(h.logs.actions.map(a => a.input), [suggestion])
    assert.deepEqual(h.opens, [{ profileId: 'design', options: {
      nodeId: 'local', cwd: '/app', draftScope: scope, onlyIfEmpty: true, appendText: topic.draft, references: [reference],
    } }])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('continue only navigates, alternate new draft drops the target and stale source or target cannot redirect', async () => {
  const h = fixture()
  await h.withMount(<Row {...props} presentationMeta={{ ...existing, ...binding }} />, async ({ container }) => {
    assert.match(container.textContent!, /Release targets/)
    await actClick(buttonByText(container, '继续讨论'))
    assert.deepEqual([h.logs.screens, h.opens, h.logs.submissions], [['conversation:2'], [], []])
    assert.deepEqual(h.logs.actions[0]?.input, existing)
    await h.move(2)
    assert.doesNotMatch(container.textContent!, /继续讨论|Release targets/)
    await actClick(buttonByText(container, '另开会话'))
    assert.equal(h.opens.length, 1)
    assert.deepEqual(h.logs.actions[1]?.input, suggestion)
    await h.move(1)
    assert.doesNotMatch(container.textContent!, /另开会话|继续讨论/)
  })
})

test('missing default profile blocks a new draft without blocking continuation of the existing conversation', async () => {
  const h = fixture()
  const profiles: [] = []
  h.port.getProfiles = () => profiles
  await h.withMount(<Row {...props} presentationMeta={{ ...existing, ...binding }} />, async ({ container }) => {
    await actClick(buttonByText(container, '另开会话'))
    assert.equal(h.opens.length, 0)
    assert.match(h.logs.notices[0]!.message, /角色不可用 · design/)
    await actClick(buttonByText(container, '继续讨论'))
    assert.deepEqual(h.logs.screens, ['conversation:2'])
  })
})

test('archived projects, forked history, missing metadata and failed suggestions never open a new draft', async () => {
  const h = fixture()
  h.state.blocked = true
  await h.withMount(<Row {...props} />, async ({ container, rerender }) => {
    await actClick(buttonByText(container, '开始讨论'))
    assert.match(h.logs.notices[0]!.message, /scope_archived/)
    for (const patch of [{ conversationId: 5 }, { presentationMeta: undefined }, { status: 'error' as const }, { status: 'running' as const }]) {
      await rerender(<Row {...props} {...patch} />)
      assert.doesNotMatch(container.textContent!, /开始讨论/)
    }
    assert.deepEqual([h.logs.screens, h.opens, h.logs.submissions], [[], [], []])
  })
})

test('late discussion responses cannot navigate after a move, archive, default change or node disconnect', async () => {
  for (const change of ['target', 'source', 'archive', 'defaults', 'node']) {
    const h = fixture()
    const done = deferred<void>()
    h.state.delay = done.promise
    await h.withMount(<Row {...props} presentationMeta={{ ...existing, ...binding }} />, async ({ container }) => {
      await actClick(buttonByText(container, change === 'target' ? '继续讨论' : '另开会话'))
      assert.equal(h.logs.actions.length, 1)
      if (change === 'target') await h.move(2)
      if (change === 'source') {
        await h.move(1)
        await h.updateConversation(makeConversation(2, { title: 'Private new title' }))
        assert.doesNotMatch(container.textContent!, /继续讨论|另开会话|Release targets|Private new title/)
      }
      if (change === 'archive' || change === 'defaults') {
        await h.revise({ groups: [{ id: 'alpha', label: 'Alpha', profileId: 'design', nodeId: 'local', cwd: '/new', archived: change === 'archive' }] })
      }
      if (change === 'node') {
        const offline = [{ id: 'local', kind: 'local' as const, online: false }]
        h.port.getNodes = () => offline
        await h.revise({})
      }
      await act(async () => done.resolve())
      assert.deepEqual([h.logs.screens, h.opens], [[], []], change)
      if (change === 'node') assert.match(h.logs.notices[0]!.message, /节点离线/)
      if (change === 'defaults') assert.match(h.logs.notices[0]!.message, /默认设置已变更/)
    })
  }
})

test('structured MCP and run_action suggestions require the original source ID and recheck on click', async () => {
  for (const toolName of ['collaboration_suggest_discussion', 'mcp__helmx__collaboration_suggest_discussion', 'run_action', 'helmx_action', 'mcp__helmx__helmx_action']) {
    const h = fixture()
    const input = toolName.endsWith('action') ? { actionId: 'builtin:collaboration.suggest_discussion', input: suggestion } : suggestion
    const row = { ...props, toolName, input, result: JSON.stringify({ ...suggestion, ...h.state.response }), presentationMeta: undefined }
    await h.withMount(<Row {...row} />, async ({ container, rerender }) => {
      assert.equal(h.logs.actions.length, 0)
      await actClick(buttonByText(container, '开始讨论'))
      assert.deepEqual(h.logs.actions[0]?.input, suggestion)
      assert.equal(h.opens.length, 1)
      await rerender(<Row {...row} conversationId={3} />)
      assert.doesNotMatch(container.textContent!, /开始讨论/)
    })
  }
})

test('one group presents distinct topics and revalidates only the human selection, with one request at a time', async () => {
  const h = fixture(true)
  const batch = { ...suggestion, suggestions: [...existing.suggestions, { title: 'Testing', draft: 'Which browsers?' }] }
  const done = deferred<void>()
  h.state.delay = done.promise
  await h.withMount(<Row {...props} presentationMeta={{ ...batch, ...binding }} />, async ({ container }) => {
    assert.match(container.textContent!, /讨论建议 · 2.*Release.*Testing/)
    assert.deepEqual([h.logs.actions, h.opens, h.logs.screens, h.logs.splitScreens, h.logs.submissions], [[], [], [], [], []])
    await actClick(buttonByText(container, '开始讨论'))
    assert.ok(buttonByText(container, '继续讨论').disabled)
    assert.deepEqual(h.logs.actions.map(a => a.input), [{ ...suggestion, suggestions: [batch.suggestions[1]] }])
    await act(async () => done.resolve())
    assert.deepEqual(h.opens, [{ profileId: 'design', options: {
      split: true, nodeId: 'local', cwd: '/app', draftScope: scope, onlyIfEmpty: true, appendText: 'Which browsers?', references: [reference],
    } }])
    await actClick(buttonByText(container, '继续讨论'))
    assert.deepEqual(h.logs.actions[1]?.input, existing)
    assert.deepEqual(h.logs.splitScreens, ['conversation:2'])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('a malformed or oversized group cannot expose even the first action in replay', async () => {
  const h = fixture()
  await h.withMount(<Row {...props} />, async ({ container, rerender }) => {
    for (const suggestions of [[], Array(6).fill(topic), [topic, null], [topic, { ...topic, draft: ' /new' }], [topic, { ...topic, targetConversationId: 1 }]]) {
      await rerender(<Row {...props} presentationMeta={{ ...props.presentationMeta, suggestions }} />)
      assert.doesNotMatch(container.textContent!, /开始讨论|继续讨论|另开会话/)
    }
  })
})

test('standalone discussions can open or resume without any group directory, including after the provider is disabled', async () => {
  for (const directory of [undefined, binding.directory]) {
    const h = fixture(false, 'disabled')
    const proposal = { ...existing, scope: null, directory }
    await h.withMount(<Row {...props} presentationMeta={proposal} />, async ({ container, rerender }) => {
      assert.doesNotMatch(container.textContent!, /Release targets/)
      await actClick(buttonByText(container, '继续讨论'))
      assert.deepEqual([h.logs.screens, h.opens], [['conversation:2'], []])
      await actClick(buttonByText(container, '另开会话'))
      assert.deepEqual(h.opens, [{ profileId: 'author', options: { onlyIfEmpty: true, appendText: topic.draft, references: [{ ...reference, id: '1' }] } }])
      assert.deepEqual(h.logs.actions.map(a => a.input), [existing, suggestion])
      assert.deepEqual(h.logs.submissions, [])
      await rerender(<Row {...props} />)
      assert.doesNotMatch(container.textContent!, /开始讨论/)
    })
  }
})

test('a changed scope returned on click cannot redirect a standalone or scoped proposal, even when both peers moved together', async () => {
  for (const standalone of [false, true]) {
    const h = fixture(false, standalone ? 'disabled' : 'scoped')
    const proposal = standalone ? { ...existing, scope: null } : { ...existing, ...binding }
    h.state.response.scope = { ...scope, id: 'beta' }
    await h.withMount(<Row {...props} presentationMeta={proposal} />, async ({ container }) => {
      await actClick(buttonByText(container, '继续讨论'))
      await actClick(buttonByText(container, '另开会话'))
      assert.deepEqual([h.logs.screens, h.opens, h.logs.submissions], [[], [], []])
      assert.match(h.logs.notices[0]!.message, /归属已变更/)
    })
  }
})

test('wrapped results must match the original input and include a scope snapshot', async () => {
  const h = fixture()
  const row = { ...props, toolName: 'run_action', presentationMeta: undefined, input: { actionId: 'builtin:collaboration.suggest_discussion', input: existing } }
  await h.withMount(<Row {...row} />, async ({ container, rerender }) => {
    for (const result of ['truncated', existing, { ...existing, ...binding, conversationId: 2 }, { ...suggestion, ...binding }, { ...existing, scope }]) {
      await rerender(<Row {...row} result={JSON.stringify(result)} />)
      assert.doesNotMatch(container.textContent!, /继续讨论|另开会话|Release targets/)
    }
    await rerender(<Row {...row} result={JSON.stringify({ ...existing, ...h.state.response })} />)
    assert.match(container.textContent!, /继续讨论/)
    await h.move(1)
    assert.doesNotMatch(container.textContent!, /继续讨论|另开会话|Release targets/)
    assert.deepEqual(h.logs.actions, [])
  })
})

test('a standalone proposal follows the active directory until either participant joins a group', async () => {
  const h = fixture(false, 'standalone')
  const proposal = { ...existing, scope: null, directory: binding.directory }
  await h.withMount(<Row {...props} presentationMeta={proposal} />, async ({ container }) => {
    await actClick(buttonByText(container, '继续讨论'))
    assert.deepEqual(h.logs.screens, ['conversation:2'])
    await h.move(2)
    assert.doesNotMatch(container.textContent!, /继续讨论|Release targets/)
    await actClick(buttonByText(container, '另开会话'))
    assert.deepEqual(h.opens, [{ profileId: 'author', options: { onlyIfEmpty: true, appendText: topic.draft, references: [{ ...reference, id: '1' }] } }])
    await h.move(1)
    assert.doesNotMatch(container.textContent!, /另开会话|继续讨论/)
  })
})
