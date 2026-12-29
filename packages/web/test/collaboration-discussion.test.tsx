import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { act, type ComponentType } from 'react'
import { afterEach, beforeAll, beforeEach, test } from 'vitest'
import { getStandbyDraft, standbyDirtyDraftKeys, standbyDraftKey, updateStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import { installStandbyFetch, resetStandbyHarness, standbyState } from './helpers/standby-app-harness.js'
import type { ToolViewProps } from '@helmx/protocol/browser'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { archiveQueryResponse } from './helpers/overview-harness.js'
import { actClick, actType, buttonByText, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation, makePluginSummary } from './helpers/fixtures.js'

ensureHappyDom()
let Row: ComponentType<ToolViewProps>
beforeAll(async () => {
  Row = (await loadCollaborationClient('discussion.tsx')).DiscussionRow as typeof Row
})
beforeEach(() => resetHappyDom())
afterEach(() => resetStandbyHarness())
const topic = { title: 'Release', draft: 'Which platforms should we support?' }
const described = { ...topic, description: 'Decide which devices to support.' }
const scope = { pluginId: 'builtin:groups', id: 'alpha' }
const binding = { scope }
const provider = { pluginId: scope.pluginId, doc: 'groups' }
const suggestion = { conversationId: 1, suggestions: [topic] }
const chosen = { ...suggestion, sourceCallId: 't1' }
const existing = { ...suggestion, suggestions: [{ ...topic, targetConversationId: 2 }] }
const reference = { provider: pluginId, id: '1/builtin:groups/alpha', label: 'Planning', target: 'conversation:1' }
const scopedDraft = (appendText: string, split = false) => [{ profileId: 'design', options: {
  ...(split && { split }), nodeId: 'local', cwd: '/app', draftScope: scope, onlyIfEmpty: true, appendText, references: [reference],
} }]
const independentDraft = [{ profileId: 'author', options: { onlyIfEmpty: true, appendText: topic.draft, references: [{ ...reference, id: '1' }] } }]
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
    plugins: [makePluginSummary({ id: scope.pluginId, enabled: mode !== 'disabled' }), makePluginSummary({ id: pluginId, enabled: true })],
    profiles: [{ id: 'design', name: 'Design' }, { id: 'author', name: 'Author' }],
    models: [{ id: 'test/model', provider: 'test', modelId: 'model', available: true, thinkingLevels: ['off'] }], modelDefaults: { defaultModel: 'test/model' },
    uiContributions: [{ pluginId: scope.pluginId, surface: 'sidebar.item', spec: { id: 'groups', label: 'Teams', target: 'screen:builtin:groups/teams',
      conversationGroups: { doc: provider.doc, label: 'Team', groupParam: 'team' } } }],
    pluginDocs: { [`${scope.pluginId}/groups`]: directory },
    conversations: [makeConversation(1, { title: 'Planning', profileId: 'author' }), makeConversation(2, { title: 'Release targets' })],
    onAction: async (_, action, input) => {
      if (action === 'discussion_source') {
        await state.delay
        return { ...input, scope: input.expectedScope, profileId: 'design', nodeId: 'local', cwd: '/app', reference: projectReference }
      }
      assert.equal(action, 'suggest_discussion')
      if (state.blocked) throw new Error('scope_archived')
      await state.delay
      return { ...input, ...state.response }
    },
  })
  h.store.actions.queryConversationTrees = async input => archiveQueryResponse(input, {
    ...h.store.getLiveState(), activePlugins: new Set([scope.pluginId]), pluginDocs: { [`${scope.pluginId}/groups`]: directory },
  })
  const navigation = { active: false, canCompare, toggle() {}, openIfEmpty: () => false }
  Object.assign(h.port, { workbenchNavigation: () => ({ getSnapshot: () => navigation, subscribe: () => () => {} }) })
  const opens: unknown[] = []
  const listeners = new Set<() => void>()
  h.port.getPluginDocValue = key => {
    if (key === `${pluginId}/scope-directory`) return mode === 'disabled' ? null : provider
    assert.notEqual(mode, 'disabled')
    assert.equal(key, 'builtin:groups/groups')
    return directory
  }
  h.port.subscribePluginDoc = (_, listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const profiles = [{ id: 'design' }, { id: 'author' }], nodes = [{ id: 'local', kind: 'local' as const, online: true }]
  h.port.getProfiles = () => profiles
  h.port.getNodes = () => nodes
  h.port.subscribeProfiles = h.port.subscribeNodes = () => () => {}
  h.port.openAgentStandby = (profileId, options) => { opens.push({ profileId, options }); return true }
  const revise = (patch: Partial<Directory>) => act(async () => {
    directory = { ...directory, revision: directory.revision + 1, ...patch }
    for (const listener of listeners) listener()
  })
  const move = (id: number) => revise({ byConversation: { ...directory.byConversation, [id]: 'beta' } })
  return { ...h, opens, move, state, revise }
}

test('discussion suggestions stay inert until clicked and open an editable draft in the current project defaults', async () => {
  const h = fixture()
  await h.withMount(<Row {...props} inputEntryId={41} />, async ({ container }) => {
    assert.deepEqual([h.logs.actions, h.opens, h.logs.screens, h.logs.submissions], [[], [], [], []])
    assert.match(container.textContent!, /Release/)
    assert.ok(container.querySelector('[aria-label="Release"][data-compact]'))
    assert.doesNotMatch(container.textContent!, /讨论建议|Which platforms/)
    await actClick(buttonByText(container, '开始讨论'))
    assert.deepEqual(h.logs.actions.map(a => a.input), [{ ...chosen, sourceEntryId: 41 }])
    assert.deepEqual(h.opens, scopedDraft(topic.draft))
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('one detail trigger per card opens the host dialog from the topic or batch heading, independently of draft actions', async () => {
  const h = fixture()
  const triggers: HTMLButtonElement[] = []
  const detail = { label: '查看详情', onOpen: (trigger: HTMLButtonElement) => triggers.push(trigger) }
  const withTarget = { ...described, targetConversationId: 2 }
  const proposal = { ...props.presentationMeta, suggestions: [withTarget] }
  await h.withMount(<Row {...props} presentationMeta={proposal} detail={detail} />, async ({ container, rerender }) => {
    assert.ok(!container.querySelector('[data-compact]'))
    const trigger = buttonByText(container, /Release/)
    assert.equal(trigger.title, detail.label)
    assert.equal(trigger.getAttribute('aria-haspopup'), 'dialog')
    assert.ok(trigger.textContent?.includes(described.description))
    assert.match(trigger.textContent!, /原会话 · Release targets/)
    assert.doesNotMatch(container.textContent!, /讨论建议|Which platforms/)
    await actClick(trigger)
    assert.ok(triggers[0] === trigger && document.activeElement === trigger)
    assert.deepEqual([h.logs.actions, h.opens, h.logs.screens], [[], [], []])
    await actClick(buttonByText(container, '另开会话'))
    assert.deepEqual(h.logs.actions[0]?.input, { ...chosen, suggestions: [described] })
    assert.deepEqual(h.opens, scopedDraft(topic.draft))
    const batch = { ...proposal, suggestions: [withTarget, { title: 'Testing', draft: 'Which browsers?' }] }
    await rerender(<Row {...props} presentationMeta={batch} detail={detail} />)
    const header = buttonByText(container, /讨论建议 · 2/)
    assert.equal(container.querySelectorAll('button[aria-haspopup="dialog"]').length, 1)
    assert.ok(container.textContent?.includes(described.description))
    assert.doesNotMatch(container.textContent!, /Which platforms|Which browsers/)
    await actClick(header)
    assert.ok(triggers.length === 2 && triggers[1] === header)
    assert.equal(h.logs.actions.length, 1)
  })
})

test('a failed directory check retains retry and detail access without exposing discussion actions', async () => {
  const h = fixture()
  const retries: string[] = []
  h.port.getLoadError = key => key === `doc:${scope.pluginId}/groups` ? 'directory offline' : undefined
  h.port.retryPluginDoc = async (id, name) => retries.push(`${id}/${name}`)
  let opened = false
  await h.withMount(<Row {...props} detail={{ label: '查看详情', onOpen: () => { opened = true } }} />, async ({ container }) => {
    assert.doesNotMatch(container.textContent!, /开始讨论/)
    await actClick(buttonByText(container, /directory offline/))
    assert.ok(opened)
    await actClick(buttonByText(container, '重试'))
    assert.deepEqual(retries, [`${scope.pluginId}/groups`])
    assert.deepEqual(h.logs.actions, [])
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
    assert.match(container.textContent!, /原会话不可用/)
    await actClick(buttonByText(container, '另开会话'))
    assert.equal(h.opens.length, 1)
    assert.deepEqual(h.logs.actions[1]?.input, chosen)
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

test.each(['target', 'source', 'archive', 'defaults', 'node'])('late discussion responses cannot navigate after a move, archive, default change or node disconnect (%s)', async change => {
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
})

test.each(['collaboration_suggest_discussion', 'mcp__helmx__collaboration_suggest_discussion', 'run_action', 'helmx_action', 'mcp__helmx__helmx_action'])('structured MCP and run_action suggestions require the original source ID and recheck on click (%s)', async toolName => {
  const h = fixture()
  const input = toolName.endsWith('action') ? { actionId: 'builtin:collaboration.suggest_discussion', input: suggestion } : suggestion
  const row = { ...props, toolName, input, result: JSON.stringify({ ...suggestion, ...h.state.response }), presentationMeta: undefined }
  await h.withMount(<Row {...row} />, async ({ container, rerender }) => {
    assert.equal(h.logs.actions.length, 0)
    await actClick(buttonByText(container, '开始讨论'))
    assert.deepEqual(h.logs.actions[0]?.input, chosen)
    assert.equal(h.opens.length, 1)
    await rerender(<Row {...row} conversationId={3} />)
    assert.doesNotMatch(container.textContent!, /开始讨论/)
  })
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
    assert.deepEqual(h.logs.actions.map(a => a.input), [{ ...chosen, suggestions: [batch.suggestions[1]] }])
    await act(async () => done.resolve())
    assert.deepEqual(h.opens, scopedDraft('Which browsers?', true))
    await actClick(buttonByText(container, '继续讨论'))
    assert.deepEqual(h.logs.actions[1]?.input, existing)
    assert.deepEqual(h.logs.splitScreens, ['conversation:2'])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('a malformed or oversized group cannot expose even the first action in replay', async () => {
  const h = fixture()
  await h.withMount(<Row {...props} />, async ({ container, rerender }) => {
    const invalidDescriptions = [1, null, '', ' ', 'a\nb', 'a'.repeat(241)].map(description => [topic, { ...topic, description }])
    for (const suggestions of [[], Array(6).fill(topic), [topic, null], ...invalidDescriptions, [topic, { ...topic, draft: ' /new' }], [topic, { ...topic, targetConversationId: 1 }]]) {
      await rerender(<Row {...props} presentationMeta={{ ...props.presentationMeta, suggestions }} />)
      assert.doesNotMatch(container.textContent!, /开始讨论|继续讨论|另开会话/)
    }
  })
})

test('standalone discussions can open or resume without any group directory, including after the provider is disabled', async () => {
  const h = fixture(false, 'disabled')
  const proposal = { ...existing, scope: null }
  await h.withMount(<Row {...props} presentationMeta={proposal} />, async ({ container, rerender }) => {
    assert.doesNotMatch(container.textContent!, /Release targets/)
    await actClick(buttonByText(container, '继续讨论'))
    assert.deepEqual([h.logs.screens, h.opens], [['conversation:2'], []])
    await actClick(buttonByText(container, '另开会话'))
    assert.deepEqual(h.opens, independentDraft)
    assert.deepEqual(h.logs.actions.map(a => a.input), [existing, chosen])
    assert.deepEqual(h.logs.submissions, [])
    await rerender(<Row {...props} />)
    assert.doesNotMatch(container.textContent!, /开始讨论/)
  })
})

test.each([false, true])('a changed scope returned on click cannot redirect a standalone or scoped proposal, even when both peers moved together (%s)', async standalone => {
  const h = fixture(false, standalone ? 'disabled' : 'scoped')
  const proposal = standalone ? { ...existing, scope: null } : { ...existing, ...binding }
  h.state.response.scope = { ...scope, id: 'beta' }
  await h.withMount(<Row {...props} presentationMeta={proposal} />, async ({ container }) => {
    await actClick(buttonByText(container, '继续讨论'))
    await actClick(buttonByText(container, '另开会话'))
    assert.deepEqual([h.logs.screens, h.opens, h.logs.submissions], [[], [], []])
    assert.match(h.logs.notices[0]!.message, /归属已变更/)
  })
})

test('a changed description on revalidation cannot open a different suggestion', async () => {
  const h = fixture()
  const proposal = { ...props.presentationMeta, suggestions: [described] }
  h.port.invokePluginAction = async () => ({ ...proposal, ...h.state.response, suggestions: [{ ...described, description: 'Changed' }] })
  await h.withMount(<Row {...props} presentationMeta={proposal} />, async ({ container }) => {
    await actClick(buttonByText(container, '开始讨论'))
    assert.deepEqual([h.opens, h.logs.screens, h.logs.submissions], [[], [], []])
  })
})

test('native suggestions count Unicode characters and reject inconsistent replay inputs', async () => {
  const h = fixture()
  const item = { title: '题'.repeat(119) + '𠮷', description: '摘'.repeat(239) + '𠮷', draft: '文'.repeat(1999) + '𠮷' }
  const input = { ...suggestion, suggestions: [item] }
  const row = { ...props, input, presentationMeta: { ...input, ...binding } }
  await h.withMount(<Row {...row} />, async ({ container, rerender }) => {
    assert.match(container.textContent!, /开始讨论/)
    for (const patch of [{ draft: 'Different' }, { description: 'Different' }, { title: 'Different' }]) {
      await rerender(<Row {...row} input={{ ...input, suggestions: [{ ...item, ...patch }] }} />)
      assert.doesNotMatch(container.textContent!, /开始讨论/)
    }
  })
})

test('wrapped proposals compare trimmed descriptions and reject additions, omissions and substitutions', async () => {
  const h = fixture()
  const input = { ...suggestion, suggestions: [{ ...described, description: ` ${described.description} ` }] }
  const row = { ...props, toolName: 'run_action', input: { actionId: 'builtin:collaboration.suggest_discussion', input }, presentationMeta: undefined }
  const result = (item: typeof topic) => JSON.stringify({ ...suggestion, suggestions: [item], ...h.state.response })
  await h.withMount(<Row {...row} result={result(described)} />, async ({ container, rerender }) => {
    assert.ok(container.textContent?.includes(described.description))
    await actClick(buttonByText(container, '开始讨论'))
    assert.deepEqual(h.logs.actions[0]?.input, { ...chosen, suggestions: [described] })
    for (const item of [topic, { ...described, description: 'Another topic' }]) {
      await rerender(<Row {...row} result={result(item)} />)
      assert.doesNotMatch(container.textContent!, /开始讨论/)
    }
    await rerender(<Row {...row} input={{ ...row.input, input: suggestion }} result={result(described)} />)
    assert.doesNotMatch(container.textContent!, /开始讨论/)
  })
})

test('wrapped results must match the original input and include a scope snapshot', async () => {
  const h = fixture()
  const row = { ...props, toolName: 'run_action', presentationMeta: undefined, input: { actionId: 'builtin:collaboration.suggest_discussion', input: existing } }
  await h.withMount(<Row {...row} />, async ({ container, rerender }) => {
    for (const result of ['truncated', existing, { ...existing, ...binding, conversationId: 2 }, { ...suggestion, ...binding }, { ...existing, scope: {} }]) {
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
  const proposal = { ...existing, scope: null }
  await h.withMount(<Row {...props} presentationMeta={proposal} />, async ({ container }) => {
    await actClick(buttonByText(container, '继续讨论'))
    assert.deepEqual(h.logs.screens, ['conversation:2'])
    await h.move(2)
    assert.doesNotMatch(container.textContent!, /继续讨论|Release targets/)
    await actClick(buttonByText(container, '另开会话'))
    assert.deepEqual(h.opens, independentDraft)
    await h.move(1)
    assert.doesNotMatch(container.textContent!, /另开会话|继续讨论/)
  })
})

const projectReference = { ...reference, id: '1/{"sourceEntryId":41,"sourceCallId":"t1","targetScope":{"pluginId":"builtin:groups","id":"alpha"}}', label: '#1', target: 'conversation:1?entry=41' }
const projectGroup = { id: 'alpha', label: 'Alpha', profileId: 'design', nodeId: 'local', cwd: '/app' }
const projectTopic = { ...topic, targetScope: scope }
const projectInput = { ...suggestion, suggestions: [projectTopic] }
const projectProps = { ...props, input: projectInput, inputEntryId: 41,
  presentationMeta: { ...projectInput, scope: null } }
const namedInput = { ...suggestion, suggestions: [{ ...projectTopic, targetConversationId: 2 }] }
const namedProps = { ...projectProps, input: namedInput, presentationMeta: { ...namedInput, scope: null } }
const projectButton = '单独讨论'
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!

test('a project card defaults to a new topic, verifies the selected peer and keeps background edits local when continuing', async () => {
  const h = fixture(true, 'standalone')
  await h.revise({ groups: [projectGroup], byConversation: { 2: scope.id } })
  await h.withMount(<Row {...projectProps} />, async ({ container }) => {
    assert.match(container.textContent!, /Release.*Alpha/)
    assert.doesNotMatch(container.textContent!, /Which platforms/)
    await actClick(buttonByText(container, projectButton))
    assert.match(dialog().textContent!, /新建会话/)
    assert.equal(dialog().querySelector('textarea')?.value, topic.draft)
    await actType(dialog().querySelector('textarea')!, 'Private edits')
    await actClick(dialog().querySelectorAll('[role="combobox"]')[1])
    await actClick([...document.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes('Release targets #2')))
    assert.match(dialog().textContent!, /Private edits.*保留已有草稿/)
    assert.deepEqual([h.logs.screens, h.opens, h.logs.submissions], [[], [], []])
    await actClick(buttonByText(dialog(), '打开会话'))
    assert.deepEqual(h.logs.actions.at(-1), { pluginId, actionId: 'discussion_source', input: {
      conversationId: 1, expectedScope: null, sourceEntryId: 41, sourceCallId: 't1', targetScope: scope, targetConversationId: 2,
    } })
    assert.equal(JSON.stringify(h.logs.actions).includes('Private edits'), false)
    assert.deepEqual([h.logs.splitScreens, h.opens, h.logs.submissions], [['conversation:2'], [], []])
  })
})

test('a static directory uses scoped server cards, observes live changes and never enumerates its membership map', async () => {
  const h = fixture(false, 'standalone')
  const members = { 2: scope.id, 3: scope.id }
  await h.revise({ byConversation: new Proxy(members, { ownKeys: () => assert.fail('Use point membership checks') }) })
  const reads: number[] = []
  const subscribe = h.port.subscribeConversationSummaryState
  h.port.subscribeConversationSummaryState = (id, listener) => { reads.push(id); return subscribe(id, listener) }
  const queries: (string | undefined)[] = []
  h.store.actions.queryConversationTrees = async input => {
    queries.push(input.scope)
    return archiveQueryResponse(input, {
      ...h.store.getLiveState(), activePlugins: new Set([scope.pluginId]),
      pluginDocs: { [`${scope.pluginId}/groups`]: { revision: 2, groups: [projectGroup], byConversation: members } },
    })
  }
  await h.withMount(<Row {...projectProps} />, async ({ container }) => {
    await actClick(buttonByText(container, projectButton))
    await h.updateConversation(makeConversation(2, { title: 'Revised title' }))
    await actClick(dialog().querySelectorAll('[role="combobox"]')[1])
    const options = [...document.querySelectorAll('[role="option"]')]
    assert.deepEqual(options.map(o => o.textContent), ['新建会话', 'Revised title #2'])
    assert.deepEqual(queries, ['groups:builtin:groups/groups/alpha', 'groups:builtin:groups/groups/alpha'])
    assert.deepEqual([...new Set(reads)], [1])
    await actClick(options[1])
    assert.ok(reads.includes(2))
    await h.revise({ byConversation: {} })
    assert.match(dialog().textContent!, /目标会话已变更/)
    assert.ok(buttonByText(dialog(), '打开会话').disabled)
  })
})

test('project suggestion uses the full embedded draft once, keeping a busy standby draft and sending only on explicit submit', async () => {
  installStandbyFetch()
  const h = fixture(false, 'standalone')
  const key = standbyDraftKey({ panel: 'primary', profileId: 'design', nodeId: 'local', cwd: '/app', draftScope: scope })
  const before = updateStandbyDraft(key, { text: 'Unsent', sending: true })
  h.port.conversationPane = ({ conversationId }) => <div>Accepted #{conversationId}</div>
  await h.withMount(<Row {...projectProps} />, async ({ container }) => {
    await actClick(buttonByText(container, projectButton))
    assert.ok(dialog().querySelector('.agent-standby-embedded textarea'))
    assert.ok(!dialog().classList.contains('helmx-mobile-sheet'))
    assert.equal(standbyDirtyDraftKeys().length, 2)
    await actType(dialog().querySelector('textarea')!, 'Edited text')
    assert.deepEqual([standbyState.createCalls, standbyState.submitCalls, h.opens], [[], [], []])
    await actClick(dialog().querySelector('.btn-send'))
    assert.deepEqual(standbyState.createCalls, [{ profileId: 'design', nodeId: 'local', cwd: '/app' }])
    assert.equal(standbyState.submitCalls[0]?.body.text, 'Edited text')
    assert.deepEqual(standbyState.submitCalls[0]?.body.references, [projectReference])
    assert.deepEqual(standbyState.submitCalls[0]?.body.meta, { [scope.pluginId]: { scopeId: scope.id } })
    assert.equal(getStandbyDraft(key), before)
    assert.match(dialog().textContent!, /Accepted #9/)
  })
})

test.each(['move', 'disable'])('a project proposal keeps unsent edits and local files across a directory %s', async change => {
  const h = fixture(false, 'standalone')
  await h.withMount(<Row {...projectProps} />, async ({ container }) => {
    await actClick(buttonByText(container, projectButton))
    await actType(dialog().querySelector('textarea')!, 'Edited before membership change')
    const key = standbyDirtyDraftKeys()[0]!
    const file = new File(['private'], 'local.txt')
    act(() => { updateStandbyDraft(key, { localFiles: [{ key: 'local', file, name: file.name, size: file.size, mimeType: file.type }] }) })
    if (change === 'move') await h.move(1)
    else {
      const get = h.port.getPluginDocValue
      h.port.getPluginDocValue = key => key === `${pluginId}/scope-directory` ? null : get(key)
      await h.revise({})
    }
    const editor = dialog().querySelector('textarea')!
    assert.equal(editor.value, 'Edited before membership change')
    assert.ok(editor.closest('[inert]'))
    assert.equal(getStandbyDraft(key).localFiles[0]?.file, file)
    assert.ok(dialog().querySelector('[aria-label="复制草稿"]'))
    assert.deepEqual([h.logs.screens, h.opens, h.logs.submissions], [[], [], []])
    await actClick(dialog().querySelector('[aria-label="关闭"],[aria-label="Close"]'))
    assert.equal(standbyDirtyDraftKeys().length, 0)
  })
})

test.each(['member', 'source', 'archive', 'deleted'])('a delayed project check cannot follow a changed %s', async change => {
  const h = fixture(false, 'standalone')
  const done = deferred<void>()
  await h.revise({ groups: [projectGroup], byConversation: { 2: scope.id } })
  await h.withMount(<Row {...namedProps} />, async ({ container }) => {
    await actClick(buttonByText(container, projectButton))
    h.state.delay = done.promise
    await actClick(buttonByText(dialog(), '打开会话'))
    assert.equal(h.logs.actions.length, 2)
    if (change === 'member') await h.move(2)
    if (change === 'source') await h.move(1)
    if (change === 'archive') await h.revise({ groups: [{ ...projectGroup, archived: true }] })
    if (change === 'deleted') await h.revise({ groups: [] })
    await act(async () => done.resolve())
    assert.deepEqual([h.logs.screens, h.opens, h.logs.submissions], [[], [], []])
  })
})

test('an explicitly named conversation stays pinned and replay rejects substitutions', async () => {
  const h = fixture(false, 'standalone')
  await h.revise({ byConversation: { 2: scope.id } })
  const input = namedInput
  const row = namedProps
  await h.withMount(<Row {...row} />, async ({ container, rerender }) => {
    await rerender(<Row {...row} input={{ ...input, suggestions: [{ ...input.suggestions[0], targetScope: { ...scope, id: 'beta' } }] }} />)
    assert.doesNotMatch(container.textContent!, /单独讨论/)
    await rerender(<Row {...row} />)
    await actClick(buttonByText(container, projectButton))
    await actClick(buttonByText(dialog(), '打开会话'))
    assert.equal(h.logs.actions[0]?.input.targetConversationId, 2)
    assert.deepEqual(h.logs.screens, ['conversation:2'])
  })
})
