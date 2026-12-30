import './helpers/register-happy-dom.js'
import { workspaceFileRef } from '@helmx/protocol/browser'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act } from 'react'
import { UiStateStore } from '@helmx/ui'
import { makeTestStore, createMemoryUiStateStorage } from './helpers/store.js'
import { actClick, ensureHappyDom, mustQuery, waitForCondition } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { makeGate, mountStandbyPane, resetStandbyHarness, standbyState, textarea, typeText } from './helpers/standby-app-harness.js'
import { TOPIC_KEY, getStandbyDraft, resetStandbyDrafts, updateStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import { TOPIC_FRAME, TOPIC_TAB } from '../src/lib/target-path-model.js'
import { formatLocationHash, parseLocationHash } from '../src/lib/url-hash-model.js'
import { startNewTopic } from '../src/shell/contextual-new-topic.js'

ensureHappyDom()
afterEach(() => resetStandbyHarness())
const options = { profiles: [{ id: 'coder' }, { id: 'writer' }], conversations: [makeConversation(1, { profileId: 'coder' })] }
const a = { kind: 'agent', profileId: 'coder', draftScope: { pluginId: 'team', id: 'a' } } as const
const b = { kind: 'agent', profileId: 'writer', draftScope: { pluginId: 'team', id: 'b' }, cwd: '/b' } as const
const draft = () => getStandbyDraft(TOPIC_KEY)

test('跨项目打开新话题原位更新唯一标签并保留输入和工作台', () => {
  const store = makeTestStore(options)
  store.actions.openTarget(a)
  updateStandbyDraft(TOPIC_KEY, { text: 'Alpha', envCustomized: true, envNodeId: 'gpu', envCwd: '/a' })
  store.actions.openTarget({ kind: 'overview' }, { split: true, focus: false })
  const before = store.getWorkspaceTabs().strip.tabs.map(t => t.key)
  store.actions.openTarget(b, { split: true })
  assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map(t => t.key), before)
  assert.deepEqual(store.getPrimaryTarget(), b)
  assert.equal(store.getRightTarget()?.kind, 'overview')
  assert.deepEqual([draft().text, draft().envCustomized, draft().envCwd], ['Alpha', false, undefined])
  store.actions.activateWorkspaceTab('c/1')
  store.actions.activateWorkspaceTab(TOPIC_TAB)
  assert.equal(draft().text, 'Alpha')
  assert.deepEqual(store.getPrimaryTarget(), b)
  assert.deepEqual(parseLocationHash(formatLocationHash(store.getLocationState())), store.getLocationState())
})

test('新话题入口复用后台工作台中的编辑器，收起、移动和锁定不复制标签', () => {
  const store = makeTestStore(options)
  store.actions.openTarget(a, { split: true })
  updateStandbyDraft(TOPIC_KEY, { text: 'Alpha' })
  store.actions.collapseRightStage()
  store.actions.openTarget({ kind: 'overview' })
  store.actions.openTarget(b)
  assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/1')
  assert.deepEqual(store.getRightTarget(), b)
  assert.equal(store.getRightOpen(), true)
  store.actions.setRightLocked(true)
  store.actions.activateWorkspaceTab('overview')
  store.actions.openTarget(a)
  assert.equal(store.getWorkspaceTabs().strip.activeKey, 'overview')
  assert.deepEqual(store.getRightStage().tabs, [a])
  assert.equal(store.getRightStageOwnerKey(), 'c/1')
  assert.equal(draft().text, 'Alpha')
})

test('历史链接不能在另一个工作台复制已有输入', () => {
  const store = makeTestStore(options)
  store.actions.openTarget(a, { split: true })
  updateStandbyDraft(TOPIC_KEY, { text: 'one editor' })
  store.actions.openTarget({ kind: 'overview' })
  store.navActions.applyExternalLocation({ primaryTarget: { kind: 'overview' }, rightFrame: b, activeModal: null })
  assert.deepEqual(store.getRightTarget(), b)
  assert.equal(store.getRightStageOwnerKey(), 'c/1')
  store.actions.activateWorkspaceTab('overview')
  assert.equal(store.getRightStage().tabs.length, 0)
  assert.equal(draft().text, 'one editor')
})

test('后台助手入口在重连后不能改写前台项目或复制新话题', () => {
  const store = makeTestStore({ ...options, conversations: [], primaryTarget: a, sseConnected: false })
  updateStandbyDraft(TOPIC_KEY, { text: 'Alpha' })
  store.actions.openTarget('assistant', { split: true, focus: false })
  store.setSseConnected(true)
  assert.deepEqual(store.getPrimaryTarget(), a)
  assert.equal(store.getRightStage().tabs.length, 0)
  assert.equal(draft().text, 'Alpha')
  assert.equal(store.settleTopicTab(a, 19), true)
})

test('删除其他会话后保留新话题的项目与角色', () => {
  const store = makeTestStore(options)
  store.actions.openTarget(b)
  updateStandbyDraft(TOPIC_KEY, { text: 'private B' })
  store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
  store.navActions.applyConversationDeletion(1, options.conversations[0])
  assert.deepEqual(store.getPrimaryTarget(), b)
  assert.equal(draft().text, 'private B')
})

test('主区助手迟到解析时保留工作台中的项目和输入', () => {
  const store = makeTestStore({ ...options, conversations: [], primaryTarget: { kind: 'assistant' }, sseConnected: false })
  store.actions.openTarget(a, { split: true })
  updateStandbyDraft(TOPIC_KEY, { text: 'private A' })
  store.setSseConnected(true)
  assert.deepEqual(store.getRightTarget(), a)
  assert.equal(store.topicPanel(), 'split')
  assert.equal(draft().text, 'private A')
})

test('后台主标签重连时不抢走前台工作台中的新话题', () => {
  const store = makeTestStore({ ...options, conversations: [], sseConnected: false })
  store.actions.openTarget('assistant', { tabMode: 'pinned' })
  store.actions.openTarget({ kind: 'profiles' })
  store.actions.openTarget(a, { split: true })
  updateStandbyDraft(TOPIC_KEY, { text: 'private A' })
  store.setSseConnected(true)
  assert.equal(store.getPrimaryTarget().kind, 'profiles')
  assert.deepEqual(store.getRightTarget(), a)
  assert.equal(store.topicPanel(), 'split')
})

test('打开其他设置预览后仍复用原工作台中的新话题', () => {
  const store = makeTestStore(options)
  store.actions.openTarget({ kind: 'profiles' })
  store.actions.openTarget(a, { split: true })
  updateStandbyDraft(TOPIC_KEY, { text: 'private A' })
  store.actions.openTarget({ kind: 'models' })
  store.actions.openTarget(b)
  assert.equal(store.topicPanel(), 'split')
  assert.deepEqual(store.getRightTarget(), b)
  assert.equal(draft().text, 'private A')
})
for (const placement of ['primary', 'split', 'owner'] as const) {
  test(`关闭 ${placement} 直接丢弃输入，最近关闭不带回新话题`, () => {
    const store = makeTestStore(options)
    store.actions.openTarget({ kind: 'overview' }, { tabMode: 'pinned' })
    store.actions.openTarget(a, { split: placement !== 'primary' })
    updateStandbyDraft(TOPIC_KEY, { text: 'discard', model: 'vendor/model', conversationId: 7 })
    if (placement === 'split') store.actions.closeRightTab(TOPIC_FRAME)
    else store.actions.closeWorkspaceTab(placement === 'primary' ? TOPIC_TAB : 'overview')
    assert.equal(store.topicPanel(), undefined)
    assert.deepEqual([draft().text, draft().model, draft().conversationId], ['', undefined, undefined])
    store.actions.reopenLastClosedWorkspaceTab()
    assert.equal(store.topicPanel(), undefined)
  })
}

test('切回标签、移动和提升保留选区、滚动位置与附件，环境变化阻止误发工作区引用', async () => {
  const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
  const input = textarea()
  const text = 'draft body with selected text'
  typeText(input, text)
  const file = new File(['x'], 'spec.md')
  await act(async () => updateStandbyDraft(TOPIC_KEY, {
    references: [{ ...workspaceFileRef({ cwd: '/repo' }, 'src/file.ts'), label: 'file.ts' }],
    localFiles: [{ key: 'one', file, name: file.name, size: file.size, mimeType: 'text/plain' }],
  }))
  input.setSelectionRange(6, 10, 'backward')
  input.scrollTop = 8
  await act(async () => store.actions.openTarget({ kind: 'overview' }))
  await act(async () => store.actions.activateWorkspaceTab(TOPIC_TAB))
  const selected = () => {
    const el = textarea()
    assert.deepEqual([el.value, el.selectionStart, el.selectionEnd, el.selectionDirection, el.scrollTop], [text, 6, 10, 'backward', 8])
    assert.ok(draft().localFiles[0]?.file === file)
  }
  selected()
  await act(async () => store.actions.moveWorkspaceTabToRightStage())
  assert.equal(store.getRightStage().activeKey, TOPIC_FRAME)
  selected()
  await act(async () => store.actions.promoteRightTargetToPrimary())
  selected()
  await act(async () => store.actions.openTarget({ kind: 'agent', profileId: 'assistant', cwd: '/other' }))
  assert.ok(document.querySelector('.agent-standby-env-error')?.textContent?.includes('working directory'))
  assert.ok(document.querySelector<HTMLButtonElement>('.btn-send')?.disabled)
  assert.equal(draft().references.length, 1)
})

test('后台首发原位替换并保留锁定、MRU 与前台焦点', async () => {
  const store = makeTestStore(options)
  await startNewTopic(store)
  const target = store.getPrimaryTarget()
  assert.ok(target.kind === 'agent')
  updateStandbyDraft(TOPIC_KEY, { text: 'Alpha', sending: true })
  store.actions.openTarget({ kind: 'overview' }, { split: true })
  store.actions.setRightLocked(true)
  store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
  const focused = store.getNavSlice().focusedPanel
  assert.equal(store.settleTopicTab(target, 91), false)
  assert.equal(store.getNavSlice().rightLockKey, 'c/91')
  assert.equal(store.getNavSlice().focusedPanel, focused)
  assert.deepEqual(store.getWorkspaceTabs().strip.mru.slice(0, 2), ['c/1', 'c/91'])
})

for (const phase of ['create', 'submit'] as const) {
  test(`关闭后重开同一目标，迟到的 ${phase} 不提交或替换新输入`, async () => {
    const target = { kind: 'agent', profileId: 'assistant' } as const
    const store = await mountStandbyPane(target)
    const gate = makeGate()
    standbyState[`${phase}Gate`] = gate
    typeText(textarea(), 'first')
    await actClick(mustQuery(document, '.btn-send'))
    await waitForCondition(() => standbyState.requests.some(r => r.operation === phase))
    await act(async () => {
      store.actions.closeWorkspaceTab(TOPIC_TAB)
      store.actions.openTarget(target)
    })
    typeText(textarea(), 'replacement')
    await act(async () => gate.resolve())
    assert.deepEqual(store.getPrimaryTarget(), target)
    assert.equal(draft().text, 'replacement')
    assert.equal(standbyState.submitCalls.length, phase === 'submit' ? 1 : 0)
  })
}

test('刷新只从链接获取目标，两个存储层都不保存新话题及首发状态', () => {
  const sessionStorage = createMemoryUiStateStorage()
  const localStorage = createMemoryUiStateStorage()
  const create = () => makeTestStore({ ...options, uiState: new UiStateStore({ sessionStorage, localStorage }) })
  const store = create()
  store.actions.openTarget(b, { split: true })
  updateStandbyDraft(TOPIC_KEY, { text: 'private text', conversationId: 19, model: 'vendor/model' })
  store.uiState.flushAll()
  for (const storage of [sessionStorage, localStorage]) {
    assert.doesNotMatch(JSON.stringify([...storage.data.values()]), /private text|vendor\/model|a\/writer|a:new/)
  }
  store.dispose()
  resetStandbyDrafts()
  const refreshed = create()
  assert.equal(refreshed.topicPanel(), undefined)
  refreshed.actions.openTarget(b)
  assert.deepEqual([draft().text, draft().model, draft().conversationId], ['', undefined, undefined])
})
