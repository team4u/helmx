/**
 * useComposerSend 拆分为 composer-send/ 子 hook 后的契约测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeEach, test, vi } from 'vitest'
import { coderConversation as conv } from './helpers/composer-app.js'
import { conversationHooks } from './helpers/conversation-hooks.js'
import { act } from 'react'
import { selectionReference, type ConversationSummary } from '@helmx/protocol'
import { createComposerCommandRegistry } from '@helmx/plugin-client'
import { conversationsApi, coreRpc, pluginsApi } from '../src/lib/api.js'
import type { QualifiedCommand } from '../src/lib/commands-model.js'
import type { NextTurnModelOverride } from '../src/conversation/composer-model.js'
import { useComposerSend, type ComposerSendInput, type ComposerSendApi } from '../src/conversation/composer-send.js'
import { getRecoverableDraft, resetRecoverableDrafts } from '../src/conversation/composer-recovery.js'
import { useTimelineEntryActions } from '../src/conversation/timeline-actions.js'
import type { EditRequestTarget } from '../src/conversation/timeline-input.js'
import { flushAct, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makePlugin } from './helpers/fixtures.js'
import { applyEventFrame } from '../src/lib/live-state.js'
import { makeTestStore } from './helpers/store.js'

const pingCommand: QualifiedCommand = { pluginId: 'builtin:demo', spec: { id: 'ping', title: 'Ping', slash: 'ping', actionId: 'ping' } }

type HostProps = Partial<Omit<ComposerSendInput, 'textareaRef' | 'confirmGroupChange'>>
const { mountHook, unmountHooks } = conversationHooks()

async function mount(props: HostProps = {}, confirm?: (question: string) => Promise<boolean>) {
  let current = { conversation: conv(1), prefill: null, working: false, envConfigurable: false, slashPluginCommands: [], ...props }
  const store = makeTestStore({ conversations: [current.conversation] })
  const confirmation = { questions: [] as string[], accept: false }
  const textarea = document.createElement('textarea')
  const textareaRef = { current: textarea as HTMLTextAreaElement | null }
  const m = await mountHook(store, () => useComposerSend({
    confirmGroupChange: async message => { confirmation.questions.push(message); return confirm ? confirm(message) : confirmation.accept },
    ...current, textareaRef,
  }), { uiState: true })
  m.host.appendChild(textarea)
  return {
    ...m, confirmation,
    rerender: async (patch: HostProps) => {
      current = { ...current, ...patch }
      await m.rerender()
    },
    detachTextarea: () => { textareaRef.current = null },
  }
}

type Harness = Awaited<ReturnType<typeof mount>>
const actSend = (h: Harness, ...args: Parameters<ComposerSendApi['send']>) => act(async () => { await h.api().send(...args) })

const accepted = { status: 'accepted', submissionId: 1 } as const
function stubApi() {
  const submitInput = vi.fn<typeof conversationsApi.submitInput>().mockResolvedValue(accepted)
  conversationsApi.submitInput = conversationsApi.rewrite = submitInput
  const resets: number[] = [], compacts: string[] = []
  const actions: Array<{ pluginId: string; actionId: string }> = []
  conversationsApi.reset = async id => { resets.push(id); return conv(id) }
  conversationsApi.compact = (async (id: number, ins?: string) => { compacts.push(ins ?? ''); return { conversationId: id, summaryEntryId: 'e1', removedEntryIds: [] } }) as unknown as typeof conversationsApi.compact
  const invoke = vi.spyOn(pluginsApi, 'invokeAction').mockImplementation(async (pluginId, actionId) => { actions.push({ pluginId, actionId }); return { ok: true } })
  return { submitInput, invoke, submits: submitInput.mock.calls, actions, resets, compacts }
}

beforeEach(() => {
  const original = { ...conversationsApi }
  return () => {
    vi.restoreAllMocks()
    Object.assign(conversationsApi, original)
    unmountHooks()
    resetRecoverableDrafts()
    resetHappyDom()
  }
})

test('prefill/cancelEdit/insertTextState, send success/rollback, slash commands, envBlocker & sendExplicit', async () => {
  const api = stubApi()
  const [sending, newThreads]: [boolean[], number[]] = [[], []]
  const h = await mount({
    prefill: { text: '旧消息', entryId: 7, attachments: [{ id: 'art-1', name: 'a.txt', mimeType: 'text/plain', size: 3 }], tick: 1 },
    slashPluginCommands: [pingCommand], onNewThread: () => newThreads.push(1), onSendingChange: (s) => sending.push(s), envConfigurable: true,
  })
  assert.deepEqual([h.api().text, h.api().editingEntryId, h.api().attachments.length, h.api().readLiveDraft()], ['旧消息', 7, 1, '旧消息'])
  act(() => h.api().cancelEdit()); await h.rerender({})
  assert.deepEqual([h.api().text, h.api().editingEntryId, h.api().readLiveDraft()], ['', null, ''])

  await h.rerender({ prefill: { text: '旧消息', tick: 2 } })
  h.detachTextarea(); act(() => h.api().insertTextState('X'))
  assert.deepEqual([h.api().text, h.api().readLiveDraft(), h.api().editingEntryId], ['旧消息X', '旧消息X', null])

  // Send success + empty no-op
  act(() => h.api().setDraftState('  你好  ')); await actSend(h)
  assert.deepEqual([api.submits[0], h.api().text, sending], [[1, { text: '你好' }], '', [true, false]])
  await actSend(h); assert.equal(api.submits.length, 1)

  // Send failure rollback
  api.submitInput.mockRejectedValue(new Error('boom'))
  await h.rerender({ prefill: { text: '回滚消息', entryId: 9, tick: 3 } })
  await actSend(h)
  const failedEdit = api.submits[1]![1]
  assert.ok('entryId' in failedEdit)
  assert.deepEqual([failedEdit.entryId, h.api().text, h.api().editingEntryId, h.notices().at(-1)!.level, h.notices().at(-1)!.target], [9, '回滚消息', 9, 'error', { kind: 'conversation', conversationId: 1 }])
  api.submitInput.mockResolvedValue(accepted)
  act(() => h.api().cancelEdit())

  // Slash commands
  for (const text of ['/ping', '/new', '/clear', '/compact 保留结论']) { act(() => h.api().setDraftState(text)); await actSend(h) }
  assert.deepEqual([api.actions, newThreads, api.resets, api.compacts, api.submits.length, h.api().runningCommand], [[{ pluginId: 'builtin:demo', actionId: 'ping' }], [1], [1], ['保留结论'], 2, null])

  // Env blocker stability, block/strict, and reset
  const handle = h.api().handleEnvBlocker
  act(() => handle({ blocked: true, reason: '环境未保存' }))
  await h.rerender({}); assert.ok(h.api().envBlocker.blocked && h.api().handleEnvBlocker === handle)
  act(() => h.api().setDraftState('hello')); await actSend(h)
  assert.equal(api.submits.length, 2)
  assert.equal(h.notices().at(-1)!.title, 'Save or cancel the starting environment changes first')
  await act(async () => { await assert.rejects(() => h.api().send('steer', true), /Save or cancel the starting environment changes first/) })
  await h.rerender({ envConfigurable: false }); assert.equal(h.api().envBlocker.blocked, false)
  await actSend(h); assert.equal(api.submits.length, 3)

  // sendExplicit
  await h.rerender({ working: true }); act(() => h.api().setDraftState('草稿'))
  await act(async () => h.api().sendExplicit('  显式文本  '))
  await act(async () => h.api().sendExplicit('跟进', 'followUp'))
  assert.deepEqual(api.submits.slice(3).map(([, payload]) => [payload.text, payload.whenBusy, payload.attachments]), [['显式文本', 'steer', undefined], ['跟进', 'followUp', undefined]])
  assert.equal(h.api().text, '草稿')
  api.submitInput.mockRejectedValue(new Error('nope'))
  await act(async () => { await assert.rejects(() => h.api().sendExplicit('再试'), /nope/) })
  assert.equal(h.notices().at(-1)!.level, 'error')
})

test('send captures the text, attachment and reference staged in the same editor event', async () => {
  const api = stubApi()
  const h = await mount()
  const reference = { provider: 'core:workspace-file', kind: 'document', id: 'spec.md', label: 'Spec' }
  await act(async () => {
    const composer = h.api()
    composer.setDraftState('Review the spec')
    composer.stageAttachment({ artifactId: 'attachment', name: 'spec.pdf', mimeType: 'application/pdf', size: 200 })
    composer.stageReference(reference)
    const pending = composer.send()
    await assert.rejects(() => composer.send('steer', true), /already in flight|正在进行中/)
    await pending
  })
  assert.deepEqual(api.submits, [[1, { text: 'Review the spec', attachments: ['attachment'], references: [reference] }]])
  assert.deepEqual([h.api().text, h.api().attachments, h.api().references], ['', [], []])
})

function setGroup(h: Harness, group: string | null, active = true) {
  const pluginId = 'test:teams'
  act(() => h.store.updateLive(live => ({
    ...live,
    plugins: [makePlugin({ id: pluginId, enabled: active })],
    uiContributions: [{ pluginId, surface: 'sidebar.item', spec: {
      id: 'teams', label: 'Teams', target: 'screen:test:teams/teams',
      conversationGroups: { doc: 'directory', label: 'Team', groupParam: 'team' },
    } }],
    pluginDocs: { [`${pluginId}/directory`]: {
      revision: 1, defaultGroupId: 'home', groups: [{ id: 'home', label: 'Home' }, { id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }], byConversation: group ? { 1: group } : {},
    } },
  })))
}

test('automatic history edits keep their original CAS and retain the draft after a newer turn', async () => {
  const api = stubApi()
  const original = conv(1, { stateChangeSeq: 7 })
  const h = await mount({ conversation: original })
  const edit = { entryId: 9, expectedStateSeq: 7, text: 'Original question' }
  act(() => h.api().applyHistoryEdit(edit))
  act(() => h.api().setDraftState('Revised question'))
  await h.rerender({ conversation: { ...original, stateChangeSeq: 8, lastEntryId: 15 } })
  await actSend(h)
  assert.deepEqual([api.submits.length, h.api().text, h.api().editingEntryId], [0, 'Revised question', 9])
  assert.match(h.notices().at(-1)!.title, /conversation changed/)

  // Choosing the exact history row again is an explicit edit of that entry.
  await h.rerender({ prefill: { text: 'Revised question', entryId: 9, tick: 1 } })
  await actSend(h)
  assert.deepEqual(api.submits, [[1, { text: 'Revised question', entryId: 9, expectedStateSeq: 8 }]])
})

test('the personal assistant checks default group membership on send, rewrite and explicit input', async () => {
  const api = stubApi()
  const h = await mount({ conversation: conv(1, { profileId: 'assistant', hasGroupMembership: true, inDefaultGroup: true }), personalAssistant: true })
  setGroup(h, 'home')
  act(() => h.api().setDraftState('hello'))
  await actSend(h)
  await h.rerender({ prefill: { text: 'edited', entryId: 9, tick: 1 } })
  await actSend(h)
  await act(async () => h.api().sendExplicit('explicit'))
  assert.deepEqual(api.submits.map(([, message]) => message.meta), Array(3).fill({ 'test:teams': { scopeId: 'home' } }))
})

test('an assistant draft stays private across edits, disabled groups and session restore, until cleared', async () => {
  const api = stubApi()
  const h = await mount({ conversation: conv(1, { profileId: 'assistant', hasGroupMembership: true, inDefaultGroup: true }), personalAssistant: true })
  const moved = conv(1, { profileId: 'assistant', hasGroupMembership: true })
  const upload = vi.spyOn(conversationsApi, 'uploadArtifact')
  const check = vi.spyOn(coreRpc, 'call').mockResolvedValue(moved)
  setGroup(h, 'home')
  act(() => h.api().setDraftState('private'))
  setGroup(h, 'a')
  await h.rerender({ personalAssistant: false, conversation: moved })
  act(() => h.api().setDraftState('private notes'))
  assert.deepEqual(h.api().draftGroups, [{ pluginId: 'test:teams', id: 'home' }])
  await actSend(h)
  assert.match(h.notices().at(-1)!.title, /unavailable/)
  await act(async () => h.api().uploadFiles([new File(['secret'], 'private.txt')]))
  assert.equal(h.api().uploadTasks[0]?.status, 'failed')
  assert.equal(h.api().text, 'private notes')
  await h.rerender({ conversation: conv(2) })
  assert.equal(h.api().savedSessionDraft, null)
  await h.rerender({ conversation: moved })
  assert.equal(h.api().savedSessionDraft?.personalAssistant, true)
  act(() => h.api().restoreSavedSessionDraft())
  await act(async () => assert.rejects(h.api().composer.submit(), /unavailable/))
  assert.equal(h.api().text, 'private notes')
  // A stale local summary must still go through the default group upload check and kernel guard.
  setGroup(h, 'home')
  await h.rerender({ conversation: conv(1, { profileId: 'assistant', hasGroupMembership: true, inDefaultGroup: true }) })
  await act(async () => h.api().uploadFiles([new File(['secret'], 'private.txt')]))
  assert.equal(check.mock.calls.length, 1)
  assert.equal(upload.mock.calls.length, 0)
  assert.deepEqual(api.submits, [])
  setGroup(h, 'a')
  await actSend(h)
  assert.deepEqual(h.confirmation.questions, [])
  assert.equal(h.api().text, 'private notes')
  await h.rerender({ conversation: moved })
  act(() => h.api().setDraftState(''))
  act(() => h.api().setDraftState('project update'))
  await act(async () => h.api().retryUpload(h.api().uploadTasks[0]!.key))
  assert.equal(upload.mock.calls.length, 0)
  await actSend(h)
  assert.deepEqual(api.submits, [[1, { text: 'project update', meta: { 'test:teams': { scopeId: 'a' } } }]])
})

test('private rewrites keep their guard through a failed send and recovery in an ordinary tab', async () => {
  const api = stubApi()
  const h = await mount({ conversation: conv(1, { profileId: 'assistant', hasGroupMembership: true, inDefaultGroup: true }), personalAssistant: true })
  setGroup(h, 'home')
  await h.rerender({ prefill: { entryId: 9, tick: 1, text: 'private edit' } })
  const gate = deferred<typeof accepted>()
  api.submitInput.mockReturnValueOnce(gate.promise)
  let pending!: Promise<void>
  act(() => { pending = h.api().send() })
  const moved = conv(1, { profileId: 'assistant', hasGroupMembership: true })
  await h.rerender({ personalAssistant: false, conversation: moved })
  act(() => h.api().setDraftState('other'))
  await act(async () => { gate.reject(new Error('moved')); await pending })
  act(() => h.api().restoreRecoverableDraft())
  await actSend(h)
  assert.equal(api.submits.length, 1)
  assert.deepEqual([h.api().editingEntryId, h.api().text], [9, 'private edit'])
  await h.rerender({ conversation: conv(1, { profileId: 'assistant', hasGroupMembership: true, inDefaultGroup: true }) })
  await actSend(h)
  assert.deepEqual(api.submits[1]?.[1], { entryId: 9, expectedStateSeq: conv(1).stateChangeSeq, text: 'private edit',
    meta: { 'test:teams': { scopeId: 'home' } } })
})

test('a moved draft keeps its original group through edits, cancellation, session restore and failed submission', async () => {
  const api = stubApi()
  const h = await mount()
  const { questions } = h.confirmation
  setGroup(h, 'a')
  act(() => h.api().setDraftState('first'))
  setGroup(h, 'b')
  act(() => h.api().setDraftState('first edited'))
  assert.deepEqual(h.api().draftGroups, [{ pluginId: 'test:teams', id: 'a' }])
  await actSend(h)
  assert.match(questions[0]!, /Alpha.*Beta/)
  assert.equal(h.api().text, 'first edited')
  assert.equal(api.submits.length, 0)
  await h.rerender({ conversation: conv(2) })
  await h.rerender({ conversation: conv(1) })
  act(() => h.api().restoreSavedSessionDraft())
  await act(async () => { await assert.rejects(() => h.api().send(undefined, true), /cancelled/) })
  assert.equal(questions[1], questions[0])
  h.confirmation.accept = true
  api.submitInput.mockRejectedValue(new Error('stale directory'))
  await actSend(h)
  assert.equal(h.api().text, 'first edited')
  assert.deepEqual(api.submits[0]?.[1], { text: 'first edited', meta: { 'test:teams': { scopeId: 'b' } } })
  api.submitInput.mockResolvedValue(accepted)
  setGroup(h, 'home')
  await actSend(h)
  assert.match(questions.at(-1)!, /Alpha.*Home/)
  assert.deepEqual(api.submits[1]?.[1].meta, { 'test:teams': { scopeId: 'home' } })
  assert.equal(h.api().text, '')
})

test('references alone pin membership, and only real group changes require confirmation', async () => {
  const api = stubApi()
  const h = await mount()
  const { questions } = h.confirmation
  const reference = { provider: 'core:workspace-file', kind: 'document', id: 'spec.md', label: 'Spec' }
  setGroup(h, 'a')
  act(() => h.api().stageReference(reference))
  setGroup(h, 'home')
  await actSend(h)
  assert.match(questions[0]!, /Alpha.*Home/)
  assert.deepEqual(h.api().references, [reference])
  assert.equal(api.submits.length, 0)
  act(() => h.api().removeReference(reference))
  act(() => h.api().setDraftState('home draft'))
  setGroup(h, 'b')
  await actSend(h)
  assert.match(questions[1]!, /Home.*Beta/)
  setGroup(h, 'home')
  await actSend(h)
  assert.deepEqual(api.submits[0]?.[1], { text: 'home draft', meta: { 'test:teams': { scopeId: 'home' } } })
  act(() => h.api().setDraftState('ordinary'))
  await actSend(h)
  assert.deepEqual(api.submits[1]?.[1], { text: 'ordinary', meta: { 'test:teams': { scopeId: 'home' } } })
  setGroup(h, 'b')
  await h.rerender({ prefill: { text: 'edit', entryId: 8, tick: 1 } })
  await actSend(h)
  assert.deepEqual(api.submits[2]?.[1].meta, { 'test:teams': { scopeId: 'b' } })
  const edit = api.submits[2]![1]
  assert.ok('entryId' in edit)
  assert.equal(edit.entryId, 8)
  assert.equal(questions.length, 2)
})

test('a file selected before a move retains its original group during upload', async () => {
  const api = stubApi()
  const h = await mount()
  const gate = deferred<void>()
  const { questions } = h.confirmation
  conversationsApi.uploadArtifact = async (conversationId, file) => {
    await gate.promise
    return { id: 'art', conversationId, kind: 'upload', name: file.name, path: file.name, mimeType: 'text/plain', size: file.size, createdAt: 1 }
  }
  setGroup(h, 'a')
  let upload!: Promise<void>
  act(() => { upload = h.api().uploadFiles([new File(['spec'], 'spec.md')]) })
  setGroup(h, 'b')
  await act(async () => { gate.resolve(); await upload })
  await actSend(h)
  assert.match(questions[0]!, /Alpha.*Beta/)
  assert.equal(api.submits.length, 0)
  assert.equal(h.api().attachments[0]?.artifactId, 'art')
})

test('a model change settling in a hidden Activity clears only the original session preset', async () => {
  const api = stubApi()
  const h = await mount()
  act(() => {
    h.api().setDraftState('message')
    h.api().setModelOverride({ model: 'model/A', modelScope: 'session', fromTemplate: true })
  })
  const { modelOverride, clearModelOverride } = h.api()
  assert.equal(modelOverride?.model, 'model/A')
  await h.hide()
  act(() => clearModelOverride(modelOverride))
  await h.rerender({ conversation: { ...conv(1), model: 'model/B' } })
  await actSend(h)
  assert.deepEqual(api.submits, [[1, { text: 'message' }]])
})

test('keeps the temporary model with the draft on failure and on queue withdrawal', async () => {
  const api = stubApi()
  const staged: NextTurnModelOverride = { model: 'anthropic/claude-opus-4-6', thinkingLevel: 'high' }
  const h = await mount()
  api.submitInput.mockRejectedValue(new Error('transient'))
  act(() => { h.api().setDraftState('首次失败'); h.api().setModelOverride(staged) })
  await actSend(h)
  assert.deepEqual(api.submits[0]?.[1], { text: '首次失败', ...staged })
  assert.deepEqual(h.api().modelOverride, staged)

  api.submitInput.mockResolvedValue(accepted)
  await h.rerender({ working: true })
  await actSend(h)
  assert.equal(api.submits.length, 1)
  assert.deepEqual(h.api().modelOverride, staged)
  assert.equal(h.api().text, '首次失败')

  conversationsApi.withdraw = async () => ({ status: 'withdrawn', input: { text: '已撤回' } })
  await act(async () => h.api().withdrawQueuedInput({ id: 'q', submissionId: 1, text: '已撤回', origin: 'human', mode: 'followUp', createdAt: 1 }))
  assert.equal(h.api().text, '首次失败')
  assert.deepEqual(h.api().modelOverride, staged)
  assert.equal(h.api().recoverableDraft?.text, '已撤回')
  act(() => h.api().restoreRecoverableDraft())
  assert.equal(h.api().text, '已撤回')
  assert.equal(h.api().modelOverride, undefined)
  assert.deepEqual(h.api().recoverableDraft?.modelOverride, staged)
  act(() => h.api().restoreRecoverableDraft())
  await h.rerender({ working: false })
  await actSend(h)
  assert.deepEqual(api.submits[1]?.[1], { text: '首次失败', ...staged })
  assert.equal(h.api().modelOverride, undefined)
})

test('editing a history preview loads the original draft and preserves newer typing', async () => {
  const full = '完整历史消息'.repeat(200)
  const attachment = { id: 'history-art', name: 'source.md', mimeType: 'text/markdown', size: 64 }
  const onTimelineEditApplied = vi.fn()
  const h = await mount({ onTimelineEditApplied })
  let gate = deferred<void>()
  conversationsApi.getEntry = async (id, entryId) => {
    assert.equal(id, 1)
    await gate.promise
    return { id: entryId, kind: 'helmx.input', data: { text: full, origin: 'human', attachments: [attachment] } }
  }
  await h.rerender({ prefill: { text: '预览…', entryId: 7, truncated: true, tick: 1 } })
  assert.equal(h.api().text, '')
  assert.equal(onTimelineEditApplied.mock.calls.length, 0)
  await act(async () => gate.resolve())
  assert.equal(onTimelineEditApplied.mock.calls.length, 1)
  assert.equal(h.api().text, full)
  assert.equal(h.api().editingEntryId, 7)
  assert.equal(h.api().attachments[0]?.artifactId, attachment.id)

  gate = deferred<void>()
  await h.rerender({ prefill: { text: '另一条预览…', entryId: 8, truncated: true, tick: 2 } })
  act(() => h.api().setDraftState('编辑中的草稿'))
  await act(async () => gate.resolve())
  assert.equal(onTimelineEditApplied.mock.calls.length, 1)
  assert.equal(h.api().text, '编辑中的草稿')
  assert.equal(h.api().editingEntryId, 7)
})

test('P0-2/P0-3/P1-4: recoverableDraft on fail/switch/unmount, /clear /compact concurrency', async () => {
  const api = stubApi()
  const h = await mount({ prefill: { text: '未发送正文', entryId: 15, attachments: [{ id: 'art-fail', name: 'report.pdf', mimeType: 'application/pdf', size: 128 }], tick: 1 } })
  async function failSend(message: string, during: () => void | Promise<void>) {
    const gate = deferred<void>()
    api.submitInput.mockImplementation(async () => {
      await gate.promise
      return accepted
    })
    let pending!: Promise<void>
    act(() => { pending = h.api().send() })
    await flushAct()
    const action = during()
    if (action) await action
    await act(async () => { gate.reject(new Error(message)); await pending })
  }
  await failSend('network timeout', () => { act(() => h.api().setDraftState('新输入内容')) })
  const n1 = h.notices().at(-1)!
  assert.ok(h.api().text === '新输入内容' && h.api().editingEntryId === null && n1.level === 'error' && /network timeout/.test(n1.body ?? '') && /未发送正文/.test(n1.body ?? '') && /report\.pdf/.test(n1.body ?? ''))
  assert.deepEqual([h.api().recoverableDraft?.text, h.api().recoverableDraft?.entryId, h.api().recoverableDraft?.attachments.length], ['未发送正文', 15, 1])

  act(() => h.api().restoreRecoverableDraft())
  assert.deepEqual([h.api().text, h.api().editingEntryId, h.api().attachments[0]!.name], ['未发送正文', 15, 'report.pdf'])
  assert.deepEqual([h.api().recoverableDraft?.text, h.api().recoverableDraft?.attachments], ['新输入内容', []])
  act(() => h.api().dismissRecoverableDraft())

  await failSend('switched fail', () => h.rerender({ conversation: conv(2), prefill: null }))
  assert.ok(h.api().text === '' && getRecoverableDraft(1)?.text === '未发送正文')
  await h.rerender({ conversation: conv(1), prefill: null })
  assert.deepEqual([h.api().text, h.api().editingEntryId, h.api().attachments[0]!.name, getRecoverableDraft(1)], ['未发送正文', 15, 'report.pdf', null])

  await failSend('unmounted fail', () => { h.unmount() })
  assert.ok(/unmounted fail/.test(h.notices().at(-1)!.body ?? '') && getRecoverableDraft(1)?.text === '未发送正文')
  const re = await mount()
  assert.deepEqual([re.api().text, re.api().editingEntryId, re.api().attachments[0]!.name, getRecoverableDraft(1)], ['未发送正文', 15, 'report.pdf', null])
  re.unmount()

  // P1-4 /clear & /compact concurrency guard & strict error
  api.submitInput.mockResolvedValue(accepted)
  const hc = await mount()
  const resetGate = deferred<ConversationSummary>()
  conversationsApi.reset = (() => resetGate.promise) as typeof conversationsApi.reset
  act(() => hc.api().setDraftState('/clear'))
  let clearP!: Promise<void>
  act(() => { clearP = hc.api().send('steer', false) }); await flushAct()
  assert.equal(hc.api().text, '')
  act(() => hc.api().setDraftState('并发发送'))
  await act(async () => { await assert.rejects(() => hc.api().send('steer', true), /composer operation is already in flight|正在进行中/) })
  await act(async () => { resetGate.reject(new Error('reset refused')); await clearP })
  assert.ok(hc.api().text === '并发发送' && hc.notices().at(-1)!.level === 'error')
  conversationsApi.compact = (async () => { throw new Error('compact unavailable') }) as typeof conversationsApi.compact
  act(() => hc.api().setDraftState('/compact 保留结论'))
  await act(async () => { await assert.rejects(() => hc.api().send('steer', true), /compact unavailable/) })
  assert.ok(hc.api().text === '/compact 保留结论' && hc.notices().at(-1)!.level === 'error')
  act(() => hc.api().setDraftState('后续消息')); await actSend(hc)
  assert.equal(api.submits.at(-1)![1].text, '后续消息')
  hc.unmount()
})

test('withdrawQueuedInput: attachment-only dirty, unmount and timeline withdrawQueuedForEdit', async () => {
  const queued = { id: 'q1', submissionId: 1, text: '排队消息', mode: 'steer' as const, origin: 'human' as const, createdAt: 1, attachments: [{ id: 'q-art-1', name: 'spec.md', mimeType: 'text/markdown', size: 64 }] }
  conversationsApi.withdraw = (async () => ({ status: 'withdrawn' })) as typeof conversationsApi.withdraw
  const hw = await mount()
  await act(async () => hw.api().withdrawQueuedInput(queued))
  assert.deepEqual([hw.api().text, hw.api().readLiveDraft()], ['排队消息', '排队消息'])
  act(() => hw.api().setDraftState('正在输入'))
  await act(async () => hw.api().withdrawQueuedInput({ ...queued, submissionId: 2 }))
  assert.ok(hw.api().text === '正在输入' && hw.notices().at(-1)!.title === 'Queued message withdrawn')
  conversationsApi.withdraw = (async () => ({ status: 'already_placed', entryId: 42 })) as typeof conversationsApi.withdraw
  act(() => hw.api().cancelEdit())
  await act(async () => hw.api().withdrawQueuedInput({ ...queued, submissionId: 3 }))
  assert.deepEqual([hw.api().text, hw.api().editingEntryId], ['排队消息', 42])
  hw.unmount(); resetRecoverableDrafts()

  conversationsApi.withdraw = (async () => ({ status: 'withdrawn' })) as typeof conversationsApi.withdraw
  const hAtt = await mount({ prefill: { text: '', attachments: [{ id: 'cur-1', name: 'existing.png', mimeType: 'image/png', size: 10 }], tick: 1 } })
  await act(async () => hAtt.api().withdrawQueuedInput(queued))
  assert.deepEqual([hAtt.api().text, hAtt.api().attachments[0]!.artifactId, hAtt.api().recoverableDraft?.attachments[0]!.artifactId], ['', 'cur-1', 'q-art-1'])
  hAtt.unmount(); resetRecoverableDrafts()

  const w2 = deferred<Awaited<ReturnType<typeof conversationsApi.withdraw>>>()
  conversationsApi.withdraw = (() => w2.promise) as typeof conversationsApi.withdraw
  const h2 = await mount()
  const p2 = h2.api().withdrawQueuedInput(queued); await flushAct(); h2.unmount()
  w2.resolve({ status: 'already_placed', entryId: 88 }); await act(async () => p2)
  assert.deepEqual([getRecoverableDraft(1)?.text, getRecoverableDraft(1)?.entryId, getRecoverableDraft(1)?.attachments[0]!.name], ['排队消息', 88, 'spec.md'])
  const h2Re = await mount()
  assert.deepEqual([h2Re.api().text, h2Re.api().editingEntryId, h2Re.api().attachments[0]!.name, getRecoverableDraft(1)], ['排队消息', 88, 'spec.md', null])
  h2Re.unmount()

  const store = makeTestStore({ conversations: [conv(3)] })
  const editCalls: EditRequestTarget[] = []
  const m3 = await mountHook(store, () => useTimelineEntryActions(conv(3), t => editCalls.push(t)))
  const w3 = deferred<Awaited<ReturnType<typeof conversationsApi.withdraw>>>()
  conversationsApi.withdraw = (() => w3.promise) as typeof conversationsApi.withdraw
  const p3 = m3.api().withdrawQueuedForEdit(4, { text: '时间线撤回', attachments: [{ id: 'tl-1', name: 'notes.txt', mimeType: 'text/plain', size: 22 }] })
  await flushAct(); m3.unmount()
  w3.resolve({ status: 'withdrawn' }); await act(async () => p3)
  assert.ok(editCalls.length === 0 && getRecoverableDraft(3)?.text === '时间线撤回' && getRecoverableDraft(3)?.attachments[0]!.name === 'notes.txt' && /时间线撤回/.test(store.getNotices().at(-1)!.body ?? '') && /notes\.txt/.test(store.getNotices().at(-1)!.body ?? ''))
})

async function startPending(step: 'upload' | 'submit') {
  const api = stubApi()
  const h = await mount()
  const gate = deferred<void>()
  conversationsApi.uploadArtifact = async (conversationId, file) => {
    await gate.promise
    return { id: 'a', conversationId, kind: 'upload', name: file.name, path: file.name, size: 1, mimeType: file.type, createdAt: 1 }
  }
  api.submitInput.mockImplementationOnce(async () => { await gate.promise; return accepted })
  let pending!: Promise<void>
  act(() => {
    h.api().setDraftState('first')
    pending = step === 'upload' ? h.api().uploadFiles([new File(['x'], 'a.txt')]) : h.api().send()
  })
  const finish = (error?: Error) => act(async () => {
    if (error) gate.reject(error)
    else gate.resolve()
    await pending
  })
  return { h, finish, api }
}

test.each(['sparse', 'complete'] as const)('a failed send respects %s snapshot coverage after an editor closes', async conversationCoverage => {
  const { h, finish } = await startPending('submit')
  h.unmount()
  h.store.observeConversationSnapshot({ bootId: 'boot', seq: 7, conversationCoverage }, [])
  h.store.updateLive(state => ({ ...state, conversations: [] }))
  await finish(new Error('unavailable'))
  assert.equal(getRecoverableDraft(1)?.text, conversationCoverage === 'sparse' ? 'first' : undefined)
})

test('quoted handoff merges once with an existing draft and removes only the selected excerpt', async () => {
  const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
  const api = stubApi()
  const h = await mount()
  const port = createPluginClientHostPort(h.store)
  const source = { id: 'conversation:2', label: 'Two', target: 'conversation:2' }
  const first = selectionReference('First passage', source)
  const second = selectionReference('/clear @agent', source)
  act(() => { h.api().setDraftState('Local changes'); h.api().stageReference(first) })
  await act(async () => port.openTarget('conversation:1', { draft: { text: 'Question', references: [second] } }))
  await h.rerender({ staged: false })
  await h.rerender({ staged: true })
  assert.equal(h.api().text, 'Local changes\n\nQuestion')
  assert.deepEqual(h.api().references, [first, second])
  assert.equal(h.api().recoverableDraft, null)
  assert.equal(api.submits.length, 0)
  act(() => h.api().removeReference(second))
  await actSend(h)
  assert.deepEqual(api.submits, [[1, { text: 'Local changes\n\nQuestion', references: [first] }]])
})

test('a menu can prefill a source reference without text and preserve the target draft without sending', async () => {
  const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
  const api = stubApi()
  const h = await mount()
  const port = createPluginClientHostPort(h.store)
  const references = [{ provider: 'test:source', kind: 'document', id: '2', label: 'Two' }]
  act(() => h.api().setDraftState('Local changes'))
  await act(async () => port.openTarget('conversation:1', { draft: { text: '', references } }))
  assert.equal(h.api().text, 'Local changes')
  assert.deepEqual(h.api().recoverableDraft?.groups, [])
  act(() => h.api().restoreRecoverableDraft())
  assert.equal(h.api().text, '')
  assert.deepEqual(h.api().references, references)
  act(() => h.api().restoreRecoverableDraft())
  assert.equal(h.api().text, 'Local changes')
  assert.throws(() => port.openTarget('conversation:1', { draft: { text: ' ' } }))
  assert.equal(api.submits.length, 0)
})

test.each(['upload', 'submit'] as const)('%s 在途切换会话再返回，旧请求不能锁住或修改新编辑器', async step => {
  const { h, finish } = await startPending(step)
  const controller = h.api().composer
  await h.rerender({ conversation: conv(2) })
  const busy = h.api().sendInFlight
  await h.rerender({ conversation: conv(1) })
  act(() => h.api().setDraftState('new'))
  await finish()
  assert.deepEqual([busy, h.api().sendInFlight, h.api().text, h.api().attachments], [false, false, 'new', []])
  act(() => controller.setDraft('late'))
  assert.equal(h.api().text, 'new')
})

test('关闭上传进度仍等待文件上传完成并携带附件发送', async () => {
  const { h, finish, api } = await startPending('upload')
  act(() => h.api().dismissUpload(h.api().uploadTasks[0]!.key))
  await actSend(h)
  assert.deepEqual([api.submits, h.api().uploadTasks, h.api().uploading], [[], [], 1])
  await finish()
  await actSend(h)
  assert.deepEqual(api.submits, [[1, { text: 'first', attachments: ['a'] }]])
})

test.each([
  ['logout', true], ['logout', false], ['delete', true], ['delete', false],
] as const)('%s 后迟到的提交不重建会话历史或失败草稿，失败=%s', async (reason, failed) => {
  const { h, finish } = await startPending('submit')
  h.unmount()
  if (reason === 'logout') h.store.prepareLogoutHistoryReset()
  else {
    h.store.updateLive(state => applyEventFrame({ ...state, seq: 0 }, { seq: 1, event: { type: 'conversation.deleted', conversationId: 1 } }))
    h.store.observeConversationDeletion(1, 1)
    h.store.pruneDeletedConversation(1)
    assert.equal(h.store.getConversationSummary(1), undefined)
  }
  await finish(failed ? new Error('late') : undefined)
  const history = h.store.uiState.get({ owner: 'host', key: 'composer-input-history', scopeKey: 'conv:1' }, [], { tier: 'session' })
  assert.deepEqual([history, getRecoverableDraft(1)], [[], null])
})


test('opening a conversation with background stages one unsent draft and preserves both versions on conflict', async () => {
  const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
  const api = stubApi()
  const h = await mount()
  const port = createPluginClientHostPort(h.store)
  const references = [{ provider: 'test:project', kind: 'document', id: '1', label: 'One' }]
  const stage = (text: string) => act(async () => port.openTarget('conversation:1', { draft: { text, references } }))
  await stage('First topic')
  assert.equal(h.api().text, 'First topic')
  assert.deepEqual(h.api().references, references)
  act(() => h.api().setDraftState('Important edits'))
  await stage('Second topic')
  assert.equal(h.api().text, 'Important edits')
  assert.equal(h.api().recoverableDraft?.kind, 'prefill')
  act(() => h.api().restoreRecoverableDraft())
  assert.equal(h.api().text, 'Second topic')
  act(() => h.api().restoreRecoverableDraft())
  assert.equal(h.api().text, 'Important edits')
  assert.equal(api.submits.length, 0)
})

test.each(['upload', 'submit', 'management', 'local', 'plugin'] as const)('prefill recovery waits for %s and keeps the original attachments', async step => {
  const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
  const api = stubApi()
  const gate = deferred<void>()
  const commandRegistry = createComposerCommandRegistry()
  if (step === 'local') commandRegistry.register(pingCommand.pluginId, pingCommand.spec.id, () => gate.promise)
  const h = await mount({ commandRegistry, slashPluginCommands: [pingCommand] })
  setGroup(h, 'a')
  const port = createPluginClientHostPort(h.store)
  const upload = vi.spyOn(conversationsApi, 'uploadArtifact').mockImplementation(async (conversationId, file) => {
    await gate.promise
    return { id: 'original', conversationId, kind: 'upload', name: file.name, path: file.name, size: 1, mimeType: file.type, createdAt: 1 }
  })
  api.submitInput.mockImplementationOnce(async () => { await gate.promise; return accepted })
  conversationsApi.reset = async () => { await gate.promise; return conv(1) }
  api.invoke.mockImplementation(async () => { await gate.promise; return {} })
  const text = step === 'management' ? '/clear' : step === 'local' || step === 'plugin' ? '/ping' : 'original'
  act(() => h.api().setDraftState(text))
  await act(async () => port.openTarget('conversation:1', { draft: { text: 'project discussion' } }))
  const file = new File(['a'], 'a.txt')
  let pending!: Promise<void>
  act(() => {
    pending = step === 'upload' ? h.api().uploadFiles([file]) : h.api().send()
    h.api().restoreRecoverableDraft()
  })
  assert.equal(h.api().sendInFlight, true)
  await act(async () => {
    h.api().restoreRecoverableDraft()
    await h.api().uploadFiles([file])
    await assert.rejects(h.api().sendExplicit('another'), /already in flight/)
    h.api().runPluginCommandDirect(pingCommand)
  })
  assert.equal(h.api().recoverableDraft?.text, 'project discussion')
  assert.equal(h.api().text, step === 'upload' ? 'original' : '')
  assert.equal(upload.mock.calls.length, step === 'upload' ? 1 : 0)
  await act(async () => { gate.resolve(); await pending })
  assert.equal(h.api().sendInFlight, false)
  act(() => h.api().restoreRecoverableDraft())
  assert.deepEqual([h.api().text, h.api().attachments], ['project discussion', []])
  if (step === 'upload') {
    act(() => h.api().restoreRecoverableDraft())
    assert.deepEqual([h.api().text, h.api().attachments[0]?.artifactId], ['original', 'original'])
  }
})

test.each([true, false])('a targeted prefill isolates the saved draft, current attachment and further edits (typing=%s)', async typing => {
  const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
  const api = stubApi()
  const h = await mount({ conversation: conv(1, { profileId: 'assistant', hasGroupMembership: true, inDefaultGroup: true }), personalAssistant: true })
  const port = createPluginClientHostPort(h.store)
  const reference = { provider: 'core:workspace-file', kind: 'document', id: 'private.md', label: 'Private' }
  act(() => { h.api().setDraftState('private'); h.api().stageReference(reference) })
  await h.rerender({ conversation: conv(2), personalAssistant: false })
  act(() => h.api().setDraftState('unrelated'))
  await act(async () => port.openTarget('conversation:1', { draft: { text: 'discussion' } }))
  assert.deepEqual([h.api().text, h.api().recoverableDraft], ['unrelated', null])
  await h.rerender({ conversation: conv(1, { hasGroupMembership: true }) })
  const gate = deferred<void>()
  conversationsApi.uploadArtifact = async (conversationId, file) => {
    await gate.promise
    return { id: 'new', conversationId, kind: 'upload', name: file.name, path: file.name, size: 1, mimeType: file.type, createdAt: 1 }
  }
  let pending!: Promise<void>
  act(() => { pending = h.api().uploadFiles([new File(['a'], 'new.txt')]); h.api().restoreSavedSessionDraft() })
  assert.deepEqual([h.api().text, h.api().savedSessionDraft?.text], ['', 'private'])
  await act(async () => { gate.resolve(); await pending })
  if (typing) act(() => h.api().setDraftState('new message'))
  act(() => h.api().restoreRecoverableDraft())
  assert.deepEqual([h.api().text, h.api().attachments, h.api().references], ['discussion', [], []])
  act(() => h.api().restoreRecoverableDraft())
  assert.deepEqual([h.api().text, h.api().attachments, h.api().references], ['private', [], [reference]])
  await actSend(h)
  assert.deepEqual(api.submits, [])
  const lateRestore = h.api().restoreRecoverableDraft
  await h.rerender({ conversation: conv(2) })
  act(() => { lateRestore(); h.api().restoreSavedSessionDraft() })
  assert.deepEqual([h.api().text, h.api().recoverableDraft, h.api().attachments], ['unrelated', null, []])
  assert.equal(getRecoverableDraft(1)?.attachments[0]?.artifactId, 'new')
  assert.equal(getRecoverableDraft(1)?.text, typing ? 'new message' : '')
})

test('an explicit draft command owns its model overrides and cannot fall through to a main send on unload', async () => {
  const api = stubApi()
  const commandRegistry = createComposerCommandRegistry()
  const command = { ...pingCommand, spec: { ...pingCommand.spec, acceptsArgs: true, argField: 'question', requiresClient: true, composerDraft: true } } as const
  const h = await mount({ commandRegistry, slashPluginCommands: [command] })
  setGroup(h, 'a')
  const handle = vi.fn(async () => {})
  const remove = commandRegistry.register(command.pluginId, 'ping', handle)
  for (const modelScope of ['session', 'nextTurn'] as const) {
    act(() => {
      h.api().setDraftState('/ping Question')
      h.api().setModelOverride({ model: 'test/other', thinkingLevel: 'high', modelScope })
    })
    await actSend(h)
    assert.ok(handle.mock.calls.length > 0)
    assert.deepEqual(handle.mock.calls.at(-1), [{ args: 'Question', source: 'slash', draft: {
      expectedScope: { pluginId: 'test:teams', id: 'a' }, profileId: conv(1).profileId, ...(modelScope === 'session' ? { model: 'test/other', thinkingLevel: 'high' }
        : { nextTurnModel: 'test/other', nextTurnThinkingLevel: 'high' }),
    } }])
    assert.equal(h.api().modelOverride, undefined)
  }
  remove()
  act(() => h.api().setDraftState('/ping private'))
  await actSend(h)
  assert.equal(h.api().text, '/ping private')
  await h.rerender({ slashPluginCommands: [] })
  await actSend(h)
  assert.equal(h.api().text, '/ping private')
  await h.rerender({ conversation: conv(2) })
  await h.rerender({ conversation: conv(1) })
  act(() => h.api().restoreSavedSessionDraft())
  await actSend(h)
  assert.equal(h.api().text, '/ping private')
  assert.deepEqual([api.submits, api.actions], [[], []])
})

test('draft command settles only submitted content when references change in flight', async () => {
  const commandRegistry = createComposerCommandRegistry()
  const cmd = { ...pingCommand, spec: { ...pingCommand.spec, acceptsArgs: true, composerDraft: true } } as const
  const h = await mount({ commandRegistry, slashPluginCommands: [cmd] })
  setGroup(h, 'a')
  const gate = deferred<void>()
  commandRegistry.register(cmd.pluginId, 'ping', () => gate.promise)
  const ref = { id: 'one', label: 'File', provider: 'test:files', kind: 'document' }
  const next = { ...ref, id: 'two' }
  act(() => { h.api().setDraftState('Question'); h.api().stageReference(ref) })
  act(() => h.api().runDraftCommand(cmd))
  act(() => h.api().stageReference(next))
  await act(async () => { gate.resolve() })
  assert.deepEqual([h.api().text, h.api().references], ['', [next]])
})

test.each([false, true])('late command completion clears only its own saved draft (replaced=%s)', async replaced => {
  const commandRegistry = createComposerCommandRegistry()
  const cmd = { ...pingCommand, spec: { ...pingCommand.spec, acceptsArgs: true, composerDraft: true } } as const
  const h = await mount({ commandRegistry, slashPluginCommands: [cmd] })
  setGroup(h, 'a')
  const gate = deferred<void>()
  commandRegistry.register(cmd.pluginId, 'ping', () => gate.promise)
  act(() => h.api().setDraftState('Question'))
  act(() => h.api().runDraftCommand(cmd))
  await h.rerender({ conversation: conv(2) })
  await h.rerender({ conversation: conv(1) })
  if (replaced) act(() => h.api().setDraftState('Question'))
  await act(async () => gate.resolve())
  await h.rerender({ conversation: conv(2) })
  await h.rerender({ conversation: conv(1) })
  assert.equal(h.api().savedSessionDraft?.text, replaced ? 'Question' : undefined)
})

test('dismissing a banner twice consumes only the draft that was displayed', async () => {
  const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
  const h = await mount()
  const port = createPluginClientHostPort(h.store)
  act(() => h.api().setDraftState('current'))
  for (const text of ['first', 'second']) await act(async () => port.openTarget('conversation:1', { draft: { text } }))
  assert.equal(h.api().recoverableDraft?.text, 'first')
  const dismiss = h.api().dismissRecoverableDraft
  act(() => { dismiss(); dismiss() })
  assert.equal(h.api().recoverableDraft?.text, 'second')
  await h.rerender({ conversation: conv(2) })
  await h.rerender({ conversation: conv(1) })
  const dismissSaved = h.api().dismissSavedSessionDraft
  act(() => h.api().setDraftState('updated'))
  act(() => dismissSaved())
  await h.rerender({ conversation: conv(2) })
  await h.rerender({ conversation: conv(1) })
  assert.equal(h.api().savedSessionDraft?.text, 'updated')
})

test('a new environment blocker during group confirmation keeps the draft unsent', async () => {
  const api = stubApi()
  const h = await mount({ envConfigurable: true })
  setGroup(h, 'a')
  act(() => h.api().setDraftState('pending'))
  setGroup(h, 'b')
  h.confirmation.accept = true
  await act(async () => {
    const pending = h.api().send()
    h.api().handleEnvBlocker({ blocked: true, reason: 'changed' })
    await pending
  })
  assert.deepEqual([api.submits.length, h.api().text, h.api().sendInFlight], [0, 'pending', false])
})

test('retrying a failed upload preserves the project captured when selecting the file', async () => {
  const api = stubApi()
  const h = await mount()
  setGroup(h, 'a')
  conversationsApi.uploadArtifact = async () => { throw new Error('offline') }
  await act(async () => h.api().uploadFiles([new File(['data'], 'spec.txt')]))
  setGroup(h, 'b')
  conversationsApi.uploadArtifact = async (conversationId, file) => ({
    id: 'spec', conversationId, kind: 'upload', name: file.name, path: file.name, mimeType: 'text/plain', size: file.size, createdAt: 1,
  })
  await act(async () => h.api().retryUpload(h.api().uploadTasks[0]!.key))
  assert.equal(h.api().uploadTasks[0]?.status, 'failed')
  assert.equal(h.api().attachments.length, 0)
  assert.equal(api.submits.length, 0)
})

test.each(['working', 'ask'] as const)('group confirmation rechecks the temporary model when %s starts', async change => {
  const api = stubApi()
  const gate = deferred<boolean>()
  const h = await mount({}, () => gate.promise)
  setGroup(h, 'a')
  act(() => {
    h.api().setDraftState('original')
    h.api().setModelOverride({ model: 'test/other' })
  })
  setGroup(h, 'b')
  let pending!: Promise<void>
  act(() => { pending = h.api().send() })
  await h.rerender(change === 'working' ? { working: true } : { conversation: conv(1, { pendingAskCount: 1 }) })
  await act(async () => { gate.resolve(true); await pending })
  assert.deepEqual([api.submits.length, h.api().text, h.api().modelOverride?.model], [0, 'original', 'test/other'])
})

test('recovering a late failure keeps the session draft written by a newer editor', async () => {
  const { h, finish } = await startPending('submit')
  await h.rerender({ conversation: conv(2) })
  await h.rerender({ conversation: conv(1) })
  act(() => h.api().setDraftState('second'))
  await h.rerender({ conversation: conv(2) })
  await finish(new Error('late'))
  await h.rerender({ conversation: conv(1) })
  assert.deepEqual([h.api().text, h.api().recoverableDraft?.text], ['first', 'second'])
  act(() => h.api().restoreRecoverableDraft())
  assert.deepEqual([h.api().text, h.api().recoverableDraft?.text], ['second', 'first'])
})

test('the next draft persists before the pending send settles and excludes its attachments', async () => {
  const api = stubApi()
  const gate = deferred<typeof accepted>()
  api.submitInput.mockReturnValueOnce(gate.promise)
  const h = await mount()
  let pending!: Promise<void>
  act(() => {
    h.api().setDraftState('first')
    h.api().stageAttachment({ artifactId: 'first-file', name: 'test.txt', mimeType: 'text/plain', size: 2 })
    pending = h.api().send()
  })
  assert.equal(h.api().attachments[0]?.artifactId, 'first-file')
  act(() => h.api().setDraftState('second'))
  await h.rerender({ conversation: conv(2) })
  await act(async () => { gate.resolve(accepted); await pending })
  await h.rerender({ conversation: conv(1) })
  act(() => h.api().restoreSavedSessionDraft())
  assert.deepEqual([h.api().text, h.api().attachments], ['second', []])
})

test.each(['composer', 'timeline'] as const)('withdrawal in %s pins group before awaiting the response', async origin => {
  const api = stubApi()
  const h = await mount()
  const queued = { id: 'q', submissionId: 7, text: 'queued', mode: 'steer' as const, origin: 'human' as const, createdAt: 1 }
  const gate = deferred<Awaited<ReturnType<typeof conversationsApi.withdraw>>>()
  conversationsApi.withdraw = () => gate.promise
  setGroup(h, 'a')
  act(() => h.api().setDraftState('existing'))
  const timeline = await mountHook(h.store, () => useTimelineEntryActions(conv(1), () => {}))
  const pending = origin === 'composer' ? h.api().withdrawQueuedInput(queued) : timeline.api().withdrawQueuedForEdit(7, queued)
  timeline.unmount()
  setGroup(h, 'b')
  await act(async () => { gate.resolve({ status: 'withdrawn' }); await pending })
  act(() => h.api().restoreRecoverableDraft())
  await actSend(h)
  assert.equal(api.submits.length, 0)
  assert.match(h.confirmation.questions[0]!, /Alpha.*Beta/)
  assert.equal(h.api().text, 'queued')
})

test.each(['logout', 'delete', 'evicted tombstone', 'new boot'])('a late timeline withdrawal cannot recreate a draft after %s', async reason => {
  const h = await mount()
  const gate = deferred<Awaited<ReturnType<typeof conversationsApi.withdraw>>>()
  conversationsApi.withdraw = () => gate.promise
  const timeline = await mountHook(h.store, () => useTimelineEntryActions(conv(1), () => {}))
  const pending = timeline.api().withdrawQueuedForEdit(7, { text: 'old account' })
  timeline.unmount()
  h.unmount()
  if (reason === 'logout') h.store.prepareLogoutHistoryReset()
  else {
    h.store.updateLive(state => applyEventFrame({ ...state, seq: 0 }, { seq: 1, event: { type: 'conversation.deleted', conversationId: 1 } }))
    h.store.observeConversationDeletion(1, 1)
    if (reason === 'evicted tombstone') for (let id = 2; id < 5000; id++) h.store.observeConversationDeletion(id, id)
    if (reason === 'new boot') h.store.observeConversationSnapshot({ bootId: 'new', seq: 1, conversationCoverage: 'sparse' }, [])
    assert.equal(h.store.isConversationKnownDeleted(1), reason === 'delete')
  }
  gate.resolve({ status: 'withdrawn' })
  await pending
  assert.equal(getRecoverableDraft(1), null)
})
