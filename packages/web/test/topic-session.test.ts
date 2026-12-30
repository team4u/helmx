import './helpers/register-happy-dom.js'
import { workspaceFileRef } from '@helmx/protocol/browser'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act } from 'react'
import { mountStandbyPane, resetStandbyHarness, textarea, typeText } from './helpers/standby-app-harness.js'
import { UiStateStore } from '@helmx/ui'
import { makeTestStore, createMemoryUiStateStorage } from './helpers/store.js'
import { ensureHappyDom } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { configureTopic, getStandbyDraft, resetStandbyDrafts, updateStandbyDraft, clearStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import { guardTopicUnload } from '../src/conversation/agent-standby/standby-session.js'
import { hydrateTabRightStage, serializeTabRightStage } from '../src/lib/workspace-scene-model.js'
import { formatLocationHash, parseLocationHash } from '../src/lib/url-hash-model.js'
import { startNewTopic } from '../src/shell/contextual-new-topic.js'
import { draftAddress, standbyDraftScopeKey } from '../src/conversation/composer-persistence.js'

ensureHappyDom()
afterEach(() => resetStandbyHarness())
const options = { profiles: [{ id: 'coder' }], conversations: [makeConversation(1, { profileId: 'coder' })] }
const address = (id: string) => draftAddress(standbyDraftScopeKey(id))
const topic = (store: ReturnType<typeof makeTestStore>, right = false) => {
  const target = right ? store.getRightTarget() : store.getPrimaryTarget()
  assert.ok(target?.kind === 'agent' && target.draftId)
  return { ...target, draftId: target.draftId }
}

test('同目标复用正文和独立工作台，目录不同则隔离，误关恢复原 ID', async () => {
  const store = makeTestStore(options)
  await startNewTopic(store)
  const a = topic(store)
  updateStandbyDraft(a.draftId, { text: 'Alpha' })
  store.actions.openTarget({ kind: 'overview' }, { split: true, focus: false })
  await startNewTopic(store, { panel: 'primary', source: a })
  assert.deepEqual(topic(store), a)
  store.actions.openTarget({ ...a, draftId: 'e'.repeat(32) })
  assert.deepEqual(topic(store), a)
  store.actions.openTarget({ kind: 'agent', profileId: 'coder', cwd: '/other' })
  const b = topic(store)
  assert.notEqual(b.draftId, a.draftId)
  assert.equal(store.getRightStage().tabs.length, 0)
  await startNewTopic(store)
  assert.deepEqual(topic(store), b)
  updateStandbyDraft(b.draftId, { text: 'Beta' })
  store.actions.openTarget(a)
  assert.equal(store.getRightStage().tabs[0]?.kind, 'overview')
  store.actions.closeWorkspaceTab(`agent:draft:${a.draftId}`)
  store.actions.reopenLastClosedWorkspaceTab()
  assert.deepEqual(topic(store), a)
  assert.equal(store.getRightStage().tabs[0]?.kind, 'overview')
  store.actions.openTarget(b, { split: true })
  assert.deepEqual(topic(store, true), b)
  assert.deepEqual(parseLocationHash(formatLocationHash(store.getLocationState())), store.getLocationState())
  store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
  await startNewTopic(store, { panel: 'primary', source: a })
  assert.deepEqual(topic(store), a)
  assert.equal(getStandbyDraft(a.draftId).text, 'Alpha')
})

test('最近关闭恢复另一份草稿时保留仅剩的未发稿，工作台逐份恢复超过软上限的草稿', async () => {
  const store = makeTestStore({ ...options, primaryTarget: { kind: 'agent', profileId: 'coder' } })
  const a = topic(store)
  updateStandbyDraft(a.draftId, { text: 'A' })
  store.actions.openTarget({ kind: 'agent', profileId: 'coder', cwd: '/work' })
  const b = topic(store)
  updateStandbyDraft(b.draftId, { text: 'B' })
  store.actions.closeWorkspaceTab(`agent:draft:${b.draftId}`)
  store.actions.reopenLastClosedWorkspaceTab()
  assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map(tab => tab.key), [a, b].map(t => `agent:draft:${t.draftId}`))
  for (let i = 0; i < 13; i++) {
    store.actions.openTarget({ kind: 'agent', profileId: 'coder', cwd: `/work/${i}` }, { split: true })
    updateStandbyDraft(topic(store, true).draftId, { text: `work ${i}` })
  }
  const stage = store.getRightStage()
  assert.equal(stage.tabs.length, 13)
  assert.deepEqual(hydrateTabRightStage(serializeTabRightStage({ stage, collapsed: false, maximized: false }))?.stage, stage)
  store.actions.moveWorkspaceTabToRightStage(`agent:draft:${b.draftId}`)
  assert.deepEqual(topic(store), b)
  assert.deepEqual(store.getRightStage().tabs, stage.tabs)
})

test('最近关闭的工作台跟随移动到其他项目的草稿', async () => {
  const store = makeTestStore(options)
  store.actions.pinWorkspaceTab('c/1')
  store.actions.openTarget({ kind: 'overview' }, { tabMode: 'pinned' })
  store.actions.openTarget({ kind: 'agent', profileId: 'coder', draftScope: { pluginId: 'team', id: 'a' } }, { split: true })
  const original = topic(store, true)
  updateStandbyDraft(original.draftId, { text: 'project work' })
  store.actions.closeWorkspaceTab('overview')
  const moved = configureTopic(original.draftId, { ...original, draftScope: { pluginId: 'team', id: 'b' } })
  assert.ok(moved)
  store.updateTopicTargets(moved)
  assert.deepEqual(store.getWorkspaceTabs().recentlyClosed[0]?.right?.stage.tabs, [moved])
  store.actions.reopenLastClosedWorkspaceTab()
  assert.deepEqual(topic(store, true), moved)
})

test('主标签来回切换和移到工作台保留选区、滚动位置与附件，切换目录阻止误用工作区引用', async () => {
  const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
  const a = topic(store)
  const input = textarea()
  const text = 'draft body with selected text'
  typeText(input, text)
  const file = new File(['x'], 'spec.md')
  await act(async () => updateStandbyDraft(a.draftId, {
    references: [{ ...workspaceFileRef({ cwd: '/repo' }, 'src/file.ts'), label: 'file.ts' }],
    localFiles: [{ key: 'one', file, name: file.name, size: file.size, mimeType: 'text/plain' }],
  }))
  input.setSelectionRange(6, 10, 'backward')
  input.scrollTop = 8
  await act(async () => store.actions.openTarget({ kind: 'agent', profileId: 'assistant', cwd: '/second' }))
  const b = topic(store)
  assert.notEqual(a.draftId, b.draftId)
  typeText(textarea(), 'second')
  await act(async () => store.actions.activateWorkspaceTab(`agent:draft:${a.draftId}`))
  const selected = () => {
    const el = document.querySelector<HTMLTextAreaElement>(`[data-draft-id="${a.draftId}"] textarea.composer-textarea`)!
    assert.deepEqual([el.value, el.selectionStart, el.selectionEnd, el.selectionDirection, el.scrollTop], [text, 6, 10, 'backward', 8])
    assert.ok(getStandbyDraft(a.draftId).localFiles[0]?.file === file)
  }
  selected()
  await act(async () => store.actions.moveWorkspaceTabToRightStage())
  assert.deepEqual(topic(store, true), a)
  assert.deepEqual(topic(store), b)
  selected()
  await act(async () => store.actions.promoteRightTargetToPrimary())
  assert.deepEqual(topic(store), a)
  selected()
  await act(async () => store.actions.moveWorkspaceTabToRightStage())
  await act(async () => updateStandbyDraft(a.draftId, { envCustomized: true, envNodeId: 'local', envCwd: '/other' }))
  assert.ok(document.querySelector('.agent-standby-env-error')?.textContent?.includes('working directory'))
  assert.ok(document.querySelector<HTMLButtonElement>('.helmx-right-pane .btn-send')?.disabled)
  assert.equal(getStandbyDraft(a.draftId).references.length, 1)
})

test('后台首发精确替换标签，保留锁定、MRU 与前台焦点，关闭后成功仅替换最近关闭记录', async () => {
  const store = makeTestStore(options)
  await startNewTopic(store)
  const a = topic(store)
  updateStandbyDraft(a.draftId, { text: 'Alpha', sending: true })
  store.actions.openTarget({ kind: 'overview' }, { split: true })
  store.actions.setRightLocked(true)
  store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
  const focused = store.getNavSlice().focusedPanel
  clearStandbyDraft(a.draftId)
  assert.equal(store.settleTopicTab(a, 91), false)
  assert.equal(store.getNavSlice().rightLockKey, 'c/91')
  assert.equal(store.getNavSlice().focusedPanel, focused)
  assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/1')
  assert.deepEqual(store.getWorkspaceTabs().strip.mru.slice(0, 2), ['c/1', 'c/91'])
  await startNewTopic(store, { source: a, panel: 'primary' })
  const b = topic(store)
  updateStandbyDraft(b.draftId, { text: 'Beta', sending: true })
  store.actions.closeWorkspaceTab(`agent:draft:${b.draftId}`)
  clearStandbyDraft(b.draftId)
  assert.equal(store.settleTopicTab(b, 92), false)
  assert.equal(store.getWorkspaceTabs().recentlyClosed[0]?.key, 'c/92')
  assert.ok(!store.getWorkspaceTabs().targetByKey['c/92'])
  store.actions.reopenLastClosedWorkspaceTab()
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 92 })
})

test('同级工作台和收起的工作台都按草稿 ID 结算，后台提交保留当前视图', async () => {
  const store = makeTestStore(options)
  await startNewTopic(store, { panel: 'split' })
  const a = topic(store, true)
  updateStandbyDraft(a.draftId, { text: 'first', sending: true })
  await startNewTopic(store, { panel: 'split', source: a })
  assert.deepEqual(topic(store, true), a)
  store.actions.openTarget({ kind: 'agent', profileId: 'coder', cwd: '/other' }, { split: true })
  const b = topic(store, true)
  updateStandbyDraft(b.draftId, { text: 'second', sending: true })
  clearStandbyDraft(a.draftId)
  assert.equal(store.settleTopicTab(a, 81), false)
  assert.deepEqual(topic(store, true), b)
  store.actions.openTarget({ kind: 'overview' })
  clearStandbyDraft(b.draftId)
  assert.equal(store.settleTopicTab(b, 82), false)
  assert.equal(store.getPrimaryTarget().kind, 'overview')
  assert.equal(store.getRightStage().tabs.length, 0)
  store.actions.activateWorkspaceTab('c/1')
  assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 81 }, { kind: 'conversation', conversationId: 82 }])
  assert.equal(store.getRightStage().activeKey, 'c:82')
})

test('工作台关闭未发话题后，通过最近关闭恢复到主标签', async () => {
  const store = makeTestStore(options)
  await startNewTopic(store, { panel: 'split' })
  const target = topic(store, true)
  updateStandbyDraft(target.draftId, { text: 'parked' })
  store.actions.closeRightTab(store.getRightStage().activeKey)
  store.actions.reopenLastClosedWorkspaceTab()
  assert.deepEqual(topic(store), target)
  assert.equal(getStandbyDraft(target.draftId).text, 'parked')
})

test('草稿刷新只恢复本窗口完整内容、模型、环境及会话内上传记录，旧地址不能更换归属', async t => {
  const sessionStorage = createMemoryUiStateStorage()
  const localStorage = createMemoryUiStateStorage()
  const create = () => makeTestStore({ ...options, uiState: new UiStateStore({ sessionStorage, localStorage }) })
  const store = create()
  await startNewTopic(store)
  const a = topic(store)
  const upload = { artifactId: 'art-1', name: 'report.md', size: 5, mimeType: 'text/markdown' }
  const current = configureTopic(a.draftId, { ...a, draftScope: { pluginId: 'team', id: 'beta' } })
  assert.ok(current)
  store.actions.openTarget(current)
  const pendingRequest = { kind: 'submit' as const, requestId: crypto.randomUUID(), conversationId: 19,
    payload: { text: 'previous version', attachments: ['art-1'], meta: { team: { scopeId: 'beta' } } } }
  updateStandbyDraft(a.draftId, { text: 'only in session', conversationId: 19, pendingRequest, thinkingLevelSynced: true, uploaded: [upload], model: 'vendor/model',
    envCustomized: true, envNodeId: 'gpu', envCwd: '/work', thinkingLevel: 'high' })
  store.setSseConnected(false)
  updateStandbyDraft(a.draftId, { sending: false, error: 'offline' })
  const stop = guardTopicUnload(store.uiState)
  const warn = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  assert.ok(store.uiState.isSaved(address(a.draftId), 'session'))
  assert.equal(warn(), false)
  updateStandbyDraft(a.draftId, { text: 'second offline edit' })
  assert.equal(warn(), true)
  store.setSseConnected(true)
  assert.equal(warn(), false)
  updateStandbyDraft(a.draftId, { text: 'only in session' })
  assert.ok(![...localStorage.data.values()].some(value => value.includes(a.draftId) || value.includes('only in session')))
  stop()
  store.dispose()
  resetStandbyDrafts()
  const restored = create()
  t.onTestFinished(guardTopicUnload(restored.uiState))
  restored.actions.openTarget(a)
  assert.deepEqual(topic(restored), current)
  const draft = getStandbyDraft(a.draftId)
  assert.deepEqual(draft.pendingRequest, pendingRequest)
  assert.equal(draft.thinkingLevelSynced, true)
  assert.equal(draft.sending, false)
  assert.deepEqual([draft.text, draft.conversationId, draft.uploaded, draft.model, draft.envCwd, draft.thinkingLevel], ['only in session', 19, [upload], 'vendor/model', '/work', 'high'])
  for (const text of ['a'.repeat(16001), '中'.repeat(15000), 'api_key=secret-value']) {
    updateStandbyDraft(a.draftId, { text })
    assert.equal(restored.uiState.isSaved(address(a.draftId), 'session'), false)
    assert.equal(getStandbyDraft(a.draftId).text, text)
    assert.ok(warn())
  }
  updateStandbyDraft(a.draftId, { text: 'safe', localFiles: [{ key: 'file', name: 'x', size: 1, mimeType: 'text/plain', file: new File(['x'], 'x') }] })
  assert.ok(warn())
  restored.prepareLogoutHistoryReset()
  assert.equal(warn(), false)
  assert.equal(sessionStorage.length, 0)
})
