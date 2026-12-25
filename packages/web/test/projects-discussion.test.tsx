import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import type { ToolViewProps } from '@helmx/protocol/browser'
import type { ProjectDirectory } from '../../plugins/src/projects/contracts.js'
import { createBuiltinHostHarness, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

ensureHappyDom()
const pluginId = 'builtin:projects'
let Row: ComponentType<ToolViewProps>
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  const root = fileURLToPath(new URL('../../plugins/src/projects/client', import.meta.url))
  Row = (await importCompiledPluginClient(pluginId, root, 'discussion.tsx')).DiscussionRow as typeof Row
})
beforeEach(() => resetHappyDom())
const suggestion = { conversationId: 1, projectId: 'alpha', title: 'Release', draft: 'Which platforms should we support?' }
const reference = { provider: 'core:conversation', id: '1', label: 'Planning', target: 'conversation:1' }
const props = { conversationId: 1, callId: 't1', toolName: 'projects_suggest_discussion', status: 'done' as const, presentationMeta: suggestion }
function fixture() {
  let directory: ProjectDirectory = { revision: 1, groups: [{ id: 'alpha', label: 'Alpha' }], byConversation: { 1: 'alpha', 2: 'alpha' } }
  const state = { blocked: false }
  const h = createBuiltinHostHarness({ pluginId, conversationId: 1, locale: 'zh-CN',
    conversations: [makeConversation(1, { title: 'Planning' }), makeConversation(2, { title: 'Release targets' })],
    onAction: (_, action, input) => {
      assert.equal(action, 'suggest_discussion')
      if (state.blocked) throw new Error('project_archived')
      return { ...input, target: input.targetConversationId ? 'conversation:2' : 'screen:builtin:projects/projects?projectId=alpha',
        profileId: 'design', cwd: '/app', nodeId: 'local', reference }
    },
  })
  const opens: unknown[] = []
  const listeners = new Set<() => void>()
  h.port.getPluginDocValue = () => directory
  h.port.subscribePluginDoc = (_, listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const profiles = [{ id: 'design' }], nodes = [{ id: 'local', kind: 'local' as const, online: true }]
  h.port.getProfiles = () => profiles
  h.port.getNodes = () => nodes
  h.port.subscribeProfiles = h.port.subscribeNodes = () => () => {}
  h.port.openAgentStandby = (profileId, options) => opens.push({ profileId, options })
  const move = (id: number) => act(async () => {
    directory = { ...directory, revision: directory.revision + 1, byConversation: { ...directory.byConversation, [id]: 'beta' } }
    for (const listener of listeners) listener()
  })
  return { ...h, opens, move, state }
}

test('discussion suggestions stay inert until clicked and open an editable draft in the current project defaults', async () => {
  const h = fixture()
  await h.withMount(<Row {...props} />, async ({ container }) => {
    assert.deepEqual([h.logs.actions, h.opens, h.logs.screens, h.logs.submissions], [[], [], [], []])
    await actClick(buttonByText(container, '进入独立讨论'))
    assert.deepEqual(h.logs.actions.map(a => a.input), [suggestion])
    assert.deepEqual(h.opens, [{ profileId: 'design', options: {
      nodeId: 'local', cwd: '/app', draftScope: { pluginId, id: 'alpha' }, onlyIfEmpty: true, appendText: suggestion.draft, references: [reference],
    } }])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('continue only navigates, alternate new draft drops the target and stale source or target cannot redirect', async () => {
  const h = fixture()
  const existing = { ...suggestion, targetConversationId: 2 }
  await h.withMount(<Row {...props} presentationMeta={existing} />, async ({ container }) => {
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
  await h.withMount(<Row {...props} presentationMeta={{ ...suggestion, targetConversationId: 2 }} />, async ({ container }) => {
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
    await actClick(buttonByText(container, '进入独立讨论'))
    assert.match(h.logs.notices[0]!.message, /project_archived/)
    for (const patch of [{ conversationId: 5 }, { presentationMeta: undefined }, { status: 'error' as const }, { status: 'running' as const }]) {
      await rerender(<Row {...props} {...patch} />)
      assert.doesNotMatch(container.textContent!, /进入独立讨论/)
    }
    assert.deepEqual([h.logs.screens, h.opens, h.logs.submissions], [[], [], []])
  })
})
