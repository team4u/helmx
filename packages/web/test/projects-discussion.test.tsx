import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import type { TimelineRendererProps, ToolViewProps } from '@helmx/protocol/browser'
import type { ProjectDirectory } from '../../plugins/src/projects/contracts.js'
import { createBuiltinHostHarness, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

ensureHappyDom()
const pluginId = 'builtin:projects'
let Row: ComponentType<ToolViewProps>
let Work: ComponentType<ToolViewProps>
let Message: ComponentType<TimelineRendererProps>
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  const root = fileURLToPath(new URL('../../plugins/src/projects/client', import.meta.url))
  Row = (await importCompiledPluginClient(pluginId, root, 'discussion.tsx')).DiscussionRow as typeof Row
  const timeline = await importCompiledPluginClient(pluginId, root, 'timeline.tsx')
  Work = timeline.ProjectDispatchRow as typeof Work
  Message = timeline.ProjectMessage as typeof Message
})
beforeEach(() => resetHappyDom())
const topic = { title: 'Release', draft: 'Which platforms should we support?' }
const suggestion = { conversationId: 1, projectId: 'alpha', suggestions: [topic] }
const existing = { ...suggestion, suggestions: [{ ...topic, targetConversationId: 2 }] }
const reference = { provider: pluginId, id: 'alpha/1', label: 'Planning', target: 'conversation:1' }
const props = { conversationId: 1, callId: 't1', toolName: 'projects_suggest_discussion', status: 'done' as const, presentationMeta: suggestion }
const identity = { projectId: 'alpha', sourceConversationId: 1, targetConversationId: 2, dispatchId: 'work' }
const request = { ...identity, renderer: 'projects:dispatch' }
const blocker = { ...identity, recipientConversationId: 1, kind: 'blocked', reportId: 'blocked', delivery: 'delivered', summary: 'Missing test device', entryId: 17 }
const result = { ...blocker, kind: 'result', reportId: 'result', entryId: 26, summary: 'Passed on tablet' }
const dispatch = { ...identity, text: 'Check release', status: 'pending', reports: [] as (typeof blocker)[] }

function fixture(canCompare = false) {
  let directory: ProjectDirectory = { revision: 1, groups: [{ id: 'alpha', label: 'Alpha', profileId: 'design', nodeId: 'local', cwd: '/app' }], byConversation: { 1: 'alpha', 2: 'alpha' } }
  const state = { task: dispatch, blocked: false, delay: undefined as Promise<void> | undefined }
  const h = createBuiltinHostHarness({ pluginId, conversationId: 1, locale: 'zh-CN',
    conversations: [makeConversation(1, { title: 'Planning' }), makeConversation(2, { title: 'Release targets' })],
    onAction: async (_, action, input) => {
      if (action === 'dispatches') {
        assert.deepEqual(input, { projectId: 'alpha', dispatchId: 'work', limit: 1 })
        return { dispatches: [state.task], total: 1 }
      }
      assert.equal(action, 'suggest_discussion')
      if (state.blocked) throw new Error('project_archived')
      await state.delay
      return { ...input,
        profileId: 'design', cwd: '/app', nodeId: 'local', reference }
    },
  })
  const navigation = { active: false, canCompare, toggle() {}, openIfEmpty: () => false }
  Object.assign(h.port, { workbenchNavigation: () => ({ getSnapshot: () => navigation, subscribe: () => () => {} }) })
  const opens: unknown[] = []
  const listeners = new Set<() => void>()
  h.port.getPluginDocValue = () => directory
  h.port.subscribePluginDoc = (_, listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const profiles = [{ id: 'design' }], nodes = [{ id: 'local', kind: 'local' as const, online: true }]
  h.port.getProfiles = () => profiles
  h.port.getNodes = () => nodes
  h.port.subscribeProfiles = h.port.subscribeNodes = () => () => {}
  h.port.openAgentStandby = (profileId, options) => opens.push({ profileId, options })
  const revise = (patch: Partial<ProjectDirectory>) => act(async () => {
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
      nodeId: 'local', cwd: '/app', draftScope: { pluginId, id: 'alpha' }, onlyIfEmpty: true, appendText: topic.draft, references: [reference],
    } }])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('continue only navigates, alternate new draft drops the target and stale source or target cannot redirect', async () => {
  const h = fixture()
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
  await h.withMount(<Row {...props} presentationMeta={existing} />, async ({ container }) => {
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
    assert.match(h.logs.notices[0]!.message, /project_archived/)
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
    await h.withMount(<Row {...props} presentationMeta={existing} />, async ({ container }) => {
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
      if (change === 'defaults') assert.match(h.logs.notices[0]!.message, /项目设置已变更/)
    })
  }
})

test('structured MCP and run_action suggestions require the original source ID and recheck on click', async () => {
  for (const toolName of ['projects_suggest_discussion', 'mcp__helmx__projects_suggest_discussion', 'run_action', 'helmx_action', 'mcp__helmx__helmx_action']) {
    const h = fixture()
    const input = toolName.endsWith('action') ? { actionId: 'builtin:projects.suggest_discussion', input: suggestion } : suggestion
    const row = { ...props, toolName, input, presentationMeta: undefined }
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
  await h.withMount(<Row {...props} presentationMeta={batch} />, async ({ container }) => {
    assert.match(container.textContent!, /讨论建议 · 2.*Release.*Testing/)
    assert.deepEqual([h.logs.actions, h.opens, h.logs.screens, h.logs.splitScreens, h.logs.submissions], [[], [], [], [], []])
    await actClick(buttonByText(container, '开始讨论'))
    assert.ok(buttonByText(container, '继续讨论').disabled)
    assert.deepEqual(h.logs.actions.map(a => a.input), [{ ...suggestion, suggestions: [batch.suggestions[1]] }])
    await act(async () => done.resolve())
    assert.deepEqual(h.opens, [{ profileId: 'design', options: {
      split: true, nodeId: 'local', cwd: '/app', draftScope: { pluginId, id: 'alpha' }, onlyIfEmpty: true, appendText: 'Which browsers?', references: [reference],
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
      await rerender(<Row {...props} presentationMeta={{ ...suggestion, suggestions }} />)
      assert.doesNotMatch(container.textContent!, /开始讨论|继续讨论|另开会话/)
    }
  })
})

test('work updates from the assigned conversation and the matching dispatch, with separate source and detail actions', async () => {
  const h = fixture(true)
  let opened = false
  const detail = { label: 'Tool details', onOpen() { opened = true } }
  await h.withMount(<Work {...props} toolName="projects_dispatch" presentationMeta={request} detail={detail} />, async ({ container }) => {
    await h.updateConversation(makeConversation(2, { status: 'working', title: 'Tablet', doing: 'Running device tests' }))
    assert.match(container.textContent!, /工作进展.*#2.*Tablet.*Running device tests.*进行中/)
    assert.doesNotMatch(container.textContent!, /查看原文/)
    await actClick(buttonByText(container, /工作进展/))
    await actClick(container.querySelector('[aria-label="Tool details"]'))
    assert.ok(opened)
    assert.deepEqual(h.logs.splitScreens, ['conversation:2'])
    const live = { conversationId: 2, text: 'Three browsers passed', tools: [], updatedAt: 1 }
    h.port.getConversationLive = id => id === 2 ? live : undefined
    await h.updateConversation(makeConversation(2, { status: 'working', doing: 'thinking...' }))
    assert.match(container.textContent!, /Three browsers passed/)
    await h.updateConversation(makeConversation(2, { status: 'done' }))
    assert.match(container.textContent!, /本轮结束/)
    assert.doesNotMatch(container.textContent!, /工作回报/)
    h.state.task = { ...dispatch, status: 'blocked', reports: [{ ...blocker, delivery: 'pending' }] }
    await h.revise({})
    await h.updateConversation(makeConversation(2, { status: 'working', pendingAskCount: 1 }))
    assert.match(container.textContent!, /遇到阻塞.*Missing test device.*等待答复/)
    await actClick(buttonByText(container, '查看原文'))
    h.state.task = { ...dispatch, status: 'result', reports: [blocker, { ...result, delivery: 'pending' }] }
    await h.revise({})
    assert.match(container.textContent!, /工作回报.*Passed on tablet/)
    await actClick(buttonByText(container, '查看原文'))
    assert.deepEqual(h.logs.splitScreens, ['conversation:2', 'conversation:2?entry=17', 'conversation:2?entry=26'])
    h.state.task = { ...dispatch, status: 'result', reports: [blocker, result] }
    await h.revise({})
    assert.match(container.textContent!, /已委托.*Check release/)
    assert.doesNotMatch(container.textContent!, /Passed on tablet|查看原文/)
    await h.move(2)
    assert.doesNotMatch(container.textContent!, /Passed on tablet|查看原文|Tablet/)
  })
})

test('incoming requests link to the sender, routed reports link to the reporting conversation and retain their own summary', async () => {
  const h = fixture()
  const entry = (meta: object) => ({ id: 4, kind: 'helmx.input', data: { origin: 'agent', meta, text: 'Full message' } })
  await h.withMount(<Message entry={entry(request)} conversationId={2} />, async ({ container, rerender }) => {
    assert.match(container.textContent!, /收到委托.*#1.*Planning.*Check release/)
    await actClick(buttonByText(container, /收到委托/))
    const routed = { ...blocker, recipientConversationId: 3 }
    h.state.task = { ...dispatch, status: 'result', reports: [routed, result] }
    await h.revise({ byConversation: { 2: 'alpha', 3: 'alpha' } })
    const report = entry({ ...routed, renderer: 'projects:report' })
    await rerender(<Message entry={report} conversationId={3} />)
    assert.match(container.textContent!, /遇到阻塞.*#2.*Missing test device/)
    assert.doesNotMatch(container.textContent!, /Passed on tablet/)
    await actClick(buttonByText(container, /遇到阻塞/))
    await actClick(buttonByText(container, '查看原文'))
    assert.deepEqual(h.logs.screens, ['conversation:1', 'conversation:2', 'conversation:2?entry=17'])
    await rerender(<Message entry={report} conversationId={2} />)
    assert.doesNotMatch(container.textContent!, /查看原文|Missing test device/)
  })
})

test('native, run_action and ACP reports verify the ledger before linking and never dispatch work', async () => {
  for (const toolName of ['projects_report', 'mcp__helmx__projects_report', 'run_action', 'helmx_action', 'mcp__helmx__helmx_action']) {
    const h = fixture()
    h.state.task = { ...dispatch, status: 'result', reports: [blocker, result] }
    const input = toolName.endsWith('action') ? { actionId: 'builtin:projects.report', input: { dispatchId: 'work' } } : { dispatchId: 'work' }
    const row = { ...props, toolName, conversationId: 2, input, presentationMeta: toolName === 'projects_report' ? result : undefined, result: JSON.stringify(result) }
    await h.withMount(<Work {...row} />, async ({ container, rerender }) => {
      assert.match(container.textContent!, /工作回报.*#2 → #1.*Planning.*Passed on tablet.*已送达/)
      await actClick(buttonByText(container, /工作回报/))
      await actClick(buttonByText(container, '查看原文'))
      assert.deepEqual(h.logs.screens, ['conversation:1', 'conversation:2?entry=26'])
      await rerender(<Work {...row} conversationId={1} />)
      assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet/)
      await rerender(<Work {...row} status="error" result="Failed to deliver" />)
      assert.match(container.textContent!, /Failed to deliver/)
      assert.doesNotMatch(container.textContent!, /已送达|查看原文/)
      assert.deepEqual(h.logs.actions.map(a => a.actionId), ['dispatches'])
      assert.deepEqual(h.logs.submissions, [])
    })
  }
})

test('a pending or stored report does not imply that the original sender received it', async () => {
  for (const delivery of ['pending', 'stored']) {
    const h = fixture()
    const receipt = { ...result, delivery }
    Reflect.deleteProperty(receipt, 'recipientConversationId')
    h.state.task = { ...dispatch, status: 'result', reports: [receipt] }
    await h.withMount(<Work {...props} conversationId={2} toolName="projects_report" presentationMeta={receipt} />, async ({ container }) => {
      assert.match(container.textContent!, /工作回报.*#2.*Passed on tablet/)
      assert.doesNotMatch(container.textContent!, /→|Planning/)
      assert.ok(!container.querySelector('[aria-label="打开会话 #1"]'))
    })
  }
})

test('wrapped dispatch output is a lookup key only and cannot redirect across project conversations', async () => {
  const h = fixture()
  const row = { ...props, toolName: 'run_action', presentationMeta: undefined, input: { actionId: 'builtin:projects.dispatch', input: { projectId: 'alpha' } } }
  await h.withMount(<Work {...row} result={JSON.stringify(identity)} />, async ({ container, rerender }) => {
    await actClick(buttonByText(container, /工作进展/))
    assert.deepEqual(h.logs.screens, ['conversation:2'])
    await h.revise({ byConversation: { 1: 'alpha', 2: 'alpha', 3: 'alpha' } })
    for (const result of ['truncated', JSON.stringify({ ...identity, targetConversationId: 3 }), JSON.stringify({ ...identity, projectId: 'beta' })]) {
      await rerender(<Work {...row} result={result} />)
      assert.doesNotMatch(container.textContent!, /工作进展|Check release|Release targets/)
      assert.ok(!container.querySelector('button'))
    }
  })
})
