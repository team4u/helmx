/**
 * useComposerSend 拆分为 composer-send/ 子 hook 后的契约测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { UiStateProvider } from '@helmx/ui'
import type { ConversationSummary } from '@helmx/protocol'
import { conversationsApi, pluginsApi } from '../src/lib/api.js'
import type { QualifiedCommand } from '../src/lib/commands-model.js'
import type { NextTurnModelOverride } from '../src/conversation/composer-model.js'
import { useComposerSend, type ComposerPrefill, type ComposerSendApi } from '../src/conversation/composer-send.js'
import { getRecoverableDraft, resetRecoverableDrafts } from '../src/conversation/conversation-stores.js'
import { useTimelineEntryActions } from '../src/conversation/timeline-actions.js'
import type { EditRequestTarget } from '../src/conversation/timeline-model.js'
import { ensureHappyDom, flushAct, mountDomRoot, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation, makePlugin } from './helpers/fixtures.js'
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'

ensureHappyDom()

const conv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: `会话 ${id}`, profileId: 'coder', cwd: '/w', model: 'p/m', thinkingLevel: 'off', createdAt: 0, updatedAt: 0, ...overrides })
const pingCommand: QualifiedCommand = { pluginId: 'builtin:demo', spec: { id: 'ping', title: 'Ping', slash: 'ping', actionId: 'ping' } }

interface HostProps {
  conversation: ConversationSummary; prefill: ComposerPrefill | null; working?: boolean; envConfigurable?: boolean
  slashPluginCommands?: ReadonlyArray<QualifiedCommand>
  onSendingChange?: (s: boolean) => void; onNewThread?: () => void
}

async function mount(props: HostProps) {
  const store = makeTestStore({ conversations: [props.conversation] })
  let current = props
  let latest!: ComposerSendApi
  const textarea = document.createElement('textarea')
  const textareaRef = { current: textarea as HTMLTextAreaElement | null }
  const Probe = (): React.ReactNode => {
    latest = useComposerSend({
      conversation: current.conversation, prefill: current.prefill, textareaRef,
      slashPluginCommands: current.slashPluginCommands ?? [], envConfigurable: current.envConfigurable ?? false, working: current.working ?? false,
      ...(current.onSendingChange ? { onSendingChange: current.onSendingChange } : {}),
      ...(current.onNewThread ? { onNewThread: current.onNewThread } : {}),
    })
    return null
  }
  const tree = () => React.createElement(HelmxExternalStoreContext.Provider, { value: store },
    React.createElement(UiStateProvider, { store: store.uiState }, React.createElement(Probe)))
  const m = await mountDomRoot(tree())
  m.host.appendChild(textarea)
  return {
    store, api: () => latest, notices: () => store.getNotices(),
    rerender: async (patch: Partial<HostProps>) => { current = { ...current, ...patch }; await m.rerender(tree()) },
    detachTextarea: () => { textareaRef.current = null }, unmount: m.unmount,
  }
}

type Harness = Awaited<ReturnType<typeof mount>>
const actSend = (h: Harness, ...args: Parameters<ComposerSendApi['send']>) => act(async () => { await h.api().send(...args) })

function stubApi(opts?: { submitGate?: Promise<void>; submitError?: Error }) {
  const orig = { submit: conversationsApi.submitInput, rewrite: conversationsApi.rewrite, reset: conversationsApi.reset, compact: conversationsApi.compact, invoke: pluginsApi.invokeAction }
  const [submits, resets, compacts, actions] = [[] as Array<{ id: number; payload: Record<string, unknown> }>, [] as number[], [] as string[], [] as Array<{ pluginId: string; actionId: string }>]
  conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => { submits.push({ id, payload }); if (opts?.submitGate) await opts.submitGate; if (opts?.submitError) throw opts.submitError; return { status: 'accepted', submissionId: 1 } }) as unknown as typeof conversationsApi.submitInput
  conversationsApi.rewrite = conversationsApi.submitInput
  conversationsApi.reset = (async (id: number) => { resets.push(id); return conv(id) }) as typeof conversationsApi.reset
  conversationsApi.compact = (async (id: number, ins?: string) => { compacts.push(ins ?? ''); return { conversationId: id, summaryEntryId: 'e1', removedEntryIds: [] } }) as unknown as typeof conversationsApi.compact
  pluginsApi.invokeAction = (async (pluginId: string, actionId: string) => { actions.push({ pluginId, actionId }); return { ok: true } }) as typeof pluginsApi.invokeAction
  return { submits, resets, compacts, actions, restore: () => { conversationsApi.submitInput = orig.submit; conversationsApi.rewrite = orig.rewrite; conversationsApi.reset = orig.reset; conversationsApi.compact = orig.compact; pluginsApi.invokeAction = orig.invoke } }
}

afterEach(() => { resetRecoverableDrafts(); resetHappyDom() })

test('prefill/cancelEdit/insertTextState, send success/rollback, slash commands, envBlocker & sendExplicit', async () => {
  const opts: { submitError?: Error } = {}
  const api = stubApi(opts)
  const [sending, newThreads]: [boolean[], number[]] = [[], []]
  const h = await mount({
    conversation: conv(1), prefill: { text: '旧消息', entryId: 7, attachments: [{ id: 'art-1', name: 'a.txt', mimeType: 'text/plain', size: 3 }], tick: 1 },
    slashPluginCommands: [pingCommand], onNewThread: () => newThreads.push(1), onSendingChange: (s) => sending.push(s), envConfigurable: true,
  })
  try {
    assert.deepEqual([h.api().text, h.api().editingEntryId, h.api().attachments.length, h.api().readLiveDraft()], ['旧消息', 7, 1, '旧消息'])
    act(() => h.api().cancelEdit()); await h.rerender({})
    assert.deepEqual([h.api().text, h.api().editingEntryId, h.api().readLiveDraft()], ['', null, ''])

    await h.rerender({ prefill: { text: '旧消息', tick: 2 } })
    h.detachTextarea(); act(() => h.api().insertTextState('X'))
    assert.deepEqual([h.api().text, h.api().readLiveDraft(), h.api().editingEntryId], ['旧消息X', '旧消息X', null])

    // Send success + empty no-op
    act(() => h.api().setDraftState('  你好  ')); await actSend(h)
    assert.deepEqual([api.submits[0], h.api().text, sending], [{ id: 1, payload: { text: '你好' } }, '', [true, false]])
    await actSend(h); assert.equal(api.submits.length, 1)

    // Send failure rollback
    opts.submitError = new Error('boom')
    await h.rerender({ prefill: { text: '回滚消息', entryId: 9, tick: 3 } })
    await actSend(h)
    assert.deepEqual([api.submits[1]!.payload.entryId, h.api().text, h.api().editingEntryId, h.notices().at(-1)!.level, h.notices().at(-1)!.target], [9, '回滚消息', 9, 'error', { kind: 'conversation', conversationId: 1 }])
    opts.submitError = undefined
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
    assert.deepEqual(api.submits.slice(3).map((s) => [s.payload.text, s.payload.whenBusy, s.payload.attachments]), [['显式文本', 'steer', undefined], ['跟进', 'followUp', undefined]])
    assert.equal(h.api().text, '草稿')
    opts.submitError = new Error('nope')
    await act(async () => { await assert.rejects(() => h.api().sendExplicit('再试'), /nope/) })
    assert.equal(h.notices().at(-1)!.level, 'error')
  } finally { api.restore(); h.unmount() }
})

test('send captures the text, attachment and reference staged in the same editor event', async () => {
  const api = stubApi()
  const h = await mount({ conversation: conv(1), prefill: null })
  const reference = { provider: 'core:workspace-file', id: 'spec.md', label: 'Spec' }
  try {
    await act(async () => {
      const composer = h.api()
      composer.setDraftState('Review the spec')
      composer.stageAttachment({ artifactId: 'attachment', name: 'spec.pdf', mimeType: 'application/pdf', size: 200 })
      composer.stageReference(reference)
      const pending = composer.send()
      await assert.rejects(() => composer.send('steer', true), /already in flight|正在进行中/)
      await pending
    })
    assert.deepEqual(api.submits, [{ id: 1, payload: { text: 'Review the spec', attachments: ['attachment'], references: [reference] } }])
    assert.deepEqual([h.api().text, h.api().attachments, h.api().references], ['', [], []])
  } finally {
    api.restore()
    h.unmount()
  }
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
      revision: 1, groups: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }], byConversation: group ? { 1: group } : {},
    } },
  })))
}

test('a moved draft keeps its original group through edits, cancellation, session restore and failed submission', async () => {
  const opts: { submitError?: Error } = {}
  const api = stubApi(opts)
  const h = await mount({ conversation: conv(1), prefill: null })
  const original = window.confirm
  const questions: string[] = []
  let confirm = false
  window.confirm = message => { questions.push(String(message)); return confirm }
  try {
    setGroup(h, 'a')
    act(() => h.api().setDraftState('first'))
    setGroup(h, 'b')
    act(() => h.api().setDraftState('first edited'))
    await actSend(h)
    assert.match(questions[0]!, /Alpha.*Beta/)
    assert.equal(h.api().text, 'first edited')
    assert.equal(api.submits.length, 0)
    await h.rerender({ conversation: conv(2) })
    await h.rerender({ conversation: conv(1) })
    act(() => h.api().restoreSavedSessionDraft())
    await act(async () => { await assert.rejects(() => h.api().send(undefined, true), /cancelled/) })
    assert.equal(questions[1], questions[0])
    confirm = true
    opts.submitError = new Error('stale directory')
    await actSend(h)
    assert.equal(h.api().text, 'first edited')
    assert.deepEqual(api.submits[0]?.payload, { text: 'first edited', meta: { 'test:teams': { scopeId: 'b' } } })
    opts.submitError = undefined
    setGroup(h, null)
    await actSend(h)
    assert.match(questions.at(-1)!, /Alpha.*No group/)
    assert.deepEqual(api.submits[1]?.payload.meta, { 'test:teams': { scopeId: null } })
    assert.equal(h.api().text, '')
  } finally { window.confirm = original; api.restore(); h.unmount() }
})

test('references alone pin membership, and only real group changes require confirmation', async () => {
  const api = stubApi()
  const h = await mount({ conversation: conv(1), prefill: null })
  const original = window.confirm
  const questions: string[] = []
  window.confirm = message => { questions.push(String(message)); return false }
  const reference = { provider: 'core:workspace-file', id: 'spec.md', label: 'Spec' }
  try {
    setGroup(h, 'a')
    act(() => h.api().stageReference(reference))
    setGroup(h, null)
    await actSend(h)
    assert.match(questions[0]!, /Alpha.*No group/)
    assert.deepEqual(h.api().references, [reference])
    assert.equal(api.submits.length, 0)
    act(() => h.api().removeReference(reference))
    act(() => h.api().setDraftState('unlinked'))
    setGroup(h, 'b')
    await actSend(h)
    assert.match(questions[1]!, /No group.*Beta/)
    setGroup(h, null)
    await actSend(h)
    assert.deepEqual(api.submits[0]?.payload, { text: 'unlinked', meta: { 'test:teams': { scopeId: null } } })
    act(() => h.api().setDraftState('ordinary'))
    setGroup(h, 'a', false)
    await actSend(h)
    assert.deepEqual(api.submits[1]?.payload, { text: 'ordinary' })
    setGroup(h, 'b')
    await h.rerender({ prefill: { text: 'edit', entryId: 8, tick: 1 } })
    await actSend(h)
    assert.deepEqual(api.submits[2]?.payload.meta, { 'test:teams': { scopeId: 'b' } })
    assert.equal(api.submits[2]?.payload.entryId, 8)
    assert.equal(questions.length, 2)
  } finally { window.confirm = original; api.restore(); h.unmount() }
})

test('a file selected before a move retains its original group during upload', async () => {
  const api = stubApi()
  const h = await mount({ conversation: conv(1), prefill: null })
  const originalConfirm = window.confirm
  const originalUpload = conversationsApi.uploadArtifact
  const gate = deferred<void>()
  const questions: string[] = []
  window.confirm = message => { questions.push(String(message)); return false }
  conversationsApi.uploadArtifact = async (conversationId, file) => {
    await gate.promise
    return { id: 'art', conversationId, kind: 'upload', name: file.name, path: file.name, mimeType: 'text/plain', size: file.size, createdAt: 1 }
  }
  try {
    setGroup(h, 'a')
    let upload!: Promise<void>
    act(() => { upload = h.api().uploadFiles([new File(['spec'], 'spec.md')]) })
    setGroup(h, 'b')
    await act(async () => { gate.resolve(); await upload })
    await actSend(h)
    assert.match(questions[0]!, /Alpha.*Beta/)
    assert.equal(api.submits.length, 0)
    assert.equal(h.api().attachments[0]?.artifactId, 'art')
  } finally { window.confirm = originalConfirm; conversationsApi.uploadArtifact = originalUpload; api.restore(); h.unmount() }
})

test('keeps the temporary model with the draft on failure and on queue withdrawal', async () => {
  const opts: { submitError?: Error } = {}
  const api = stubApi(opts)
  const originalWithdraw = conversationsApi.withdraw
  const staged: NextTurnModelOverride = { model: 'anthropic/claude-opus-4-6', thinkingLevel: 'high' }
  const h = await mount({ conversation: conv(1), prefill: null })
  try {
    opts.submitError = new Error('transient')
    act(() => { h.api().setDraftState('首次失败'); h.api().setModelOverride(staged) })
    await actSend(h)
    assert.deepEqual(api.submits[0]?.payload, { text: '首次失败', ...staged })
    assert.deepEqual(h.api().modelOverride, staged)

    opts.submitError = undefined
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
    assert.deepEqual(api.submits[1]?.payload, { text: '首次失败', ...staged })
    assert.equal(h.api().modelOverride, undefined)
  } finally { conversationsApi.withdraw = originalWithdraw; api.restore(); h.unmount() }
})

test('editing a history preview loads the original draft and preserves newer typing', async () => {
  const original = conversationsApi.getEntry
  const full = '完整历史消息'.repeat(200)
  const attachment = { id: 'history-art', name: 'source.md', mimeType: 'text/markdown', size: 64 }
  const h = await mount({ conversation: conv(1), prefill: null })
  try {
    let gate = deferred<void>()
    conversationsApi.getEntry = async (id, entryId) => {
      assert.equal(id, 1)
      await gate.promise
      return { id: entryId, kind: 'helmx.input', data: { text: full, origin: 'human', attachments: [attachment] } }
    }
    await h.rerender({ prefill: { text: '预览…', entryId: 7, truncated: true, tick: 1 } })
    assert.equal(h.api().text, '')
    await act(async () => gate.resolve())
    assert.equal(h.api().text, full)
    assert.equal(h.api().editingEntryId, 7)
    assert.equal(h.api().attachments[0]?.artifactId, attachment.id)

    gate = deferred<void>()
    act(() => h.api().applyHistoryEdit({ text: '另一条预览…', entryId: 8, truncated: true }))
    act(() => h.api().setDraftState('编辑中的草稿'))
    await act(async () => gate.resolve())
    assert.equal(h.api().text, '编辑中的草稿')
    assert.equal(h.api().editingEntryId, 7)
  } finally {
    conversationsApi.getEntry = original
    h.unmount()
  }
})

test('P0-2/P0-3/P1-4: recoverableDraft on fail/switch/unmount, withdrawQueuedInput & timeline recovery, /clear /compact concurrency', async () => {
  let gate = deferred<void>()
  const opts: { submitGate?: Promise<void> } = { submitGate: gate.promise }
  const api = stubApi(opts)
  const h = await mount({ conversation: conv(1), prefill: { text: '未发送正文', entryId: 15, attachments: [{ id: 'art-fail', name: 'report.pdf', mimeType: 'application/pdf', size: 128 }], tick: 1 } })
  try {
    let p!: Promise<void>
    act(() => { p = h.api().send() }); await flushAct()
    act(() => h.api().setDraftState('新输入内容'))
    await act(async () => { gate.reject(new Error('network timeout')); await p })
    const n1 = h.notices().at(-1)!
    assert.ok(h.api().text === '新输入内容' && h.api().editingEntryId === null && n1.level === 'error' && /network timeout/.test(n1.body ?? '') && /未发送正文/.test(n1.body ?? '') && /report\.pdf/.test(n1.body ?? ''))
    assert.deepEqual([h.api().recoverableDraft?.text, h.api().recoverableDraft?.entryId, h.api().recoverableDraft?.attachments.length], ['未发送正文', 15, 1])

    act(() => h.api().restoreRecoverableDraft())
    assert.deepEqual([h.api().text, h.api().editingEntryId, h.api().attachments[0]!.name, h.api().recoverableDraft], ['未发送正文', 15, 'report.pdf', null])

    gate = deferred<void>(); opts.submitGate = gate.promise
    act(() => { p = h.api().send() }); await flushAct(); await h.rerender({ conversation: conv(2), prefill: null })
    await act(async () => { gate.reject(new Error('switched fail')); await p })
    assert.ok(h.api().text === '' && getRecoverableDraft(1)?.text === '未发送正文')
    await h.rerender({ conversation: conv(1), prefill: null })
    assert.deepEqual([h.api().text, h.api().editingEntryId, h.api().attachments[0]!.name, getRecoverableDraft(1)], ['未发送正文', 15, 'report.pdf', null])

    gate = deferred<void>(); opts.submitGate = gate.promise
    act(() => { p = h.api().send() }); await flushAct(); h.unmount()
    await act(async () => { gate.reject(new Error('unmounted fail')); await p })
    assert.ok(/unmounted fail/.test(h.notices().at(-1)!.body ?? '') && getRecoverableDraft(1)?.text === '未发送正文')
    const re = await mount({ conversation: conv(1), prefill: null })
    assert.deepEqual([re.api().text, re.api().editingEntryId, re.api().attachments[0]!.name, getRecoverableDraft(1)], ['未发送正文', 15, 'report.pdf', null])
    re.unmount()

    // P1-4 /clear & /compact concurrency guard & strict error
    opts.submitGate = undefined
    const hc = await mount({ conversation: conv(1), prefill: null })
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
    assert.equal(api.submits.at(-1)!.payload.text, '后续消息')
    hc.unmount()
  } finally { api.restore() }

  // withdrawQueuedInput + P0-3 attachment-only dirty + unmount + timeline withdrawQueuedForEdit
  const origWithdraw = conversationsApi.withdraw
  const queued = { id: 'q1', submissionId: 1, text: '排队消息', mode: 'steer' as const, origin: 'human' as const, createdAt: 1, attachments: [{ id: 'q-art-1', name: 'spec.md', mimeType: 'text/markdown', size: 64 }] }
  try {
    conversationsApi.withdraw = (async () => ({ status: 'withdrawn' })) as typeof conversationsApi.withdraw
    const hw = await mount({ conversation: conv(1), prefill: null })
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
    const hAtt = await mount({ conversation: conv(1), prefill: { text: '', attachments: [{ id: 'cur-1', name: 'existing.png', mimeType: 'image/png', size: 10 }], tick: 1 } })
    await act(async () => hAtt.api().withdrawQueuedInput(queued))
    assert.deepEqual([hAtt.api().text, hAtt.api().attachments[0]!.artifactId, hAtt.api().recoverableDraft?.attachments[0]!.artifactId], ['', 'cur-1', 'q-art-1'])
    hAtt.unmount(); resetRecoverableDrafts()

    const w2 = deferred<Awaited<ReturnType<typeof conversationsApi.withdraw>>>()
    conversationsApi.withdraw = (() => w2.promise) as typeof conversationsApi.withdraw
    const h2 = await mount({ conversation: conv(1), prefill: null })
    const p2 = h2.api().withdrawQueuedInput(queued); await flushAct(); h2.unmount()
    w2.resolve({ status: 'already_placed', entryId: 88 }); await act(async () => p2)
    assert.deepEqual([getRecoverableDraft(1)?.text, getRecoverableDraft(1)?.entryId, getRecoverableDraft(1)?.attachments[0]!.name], ['排队消息', 88, 'spec.md'])
    const h2Re = await mount({ conversation: conv(1), prefill: null })
    assert.deepEqual([h2Re.api().text, h2Re.api().editingEntryId, h2Re.api().attachments[0]!.name, getRecoverableDraft(1)], ['排队消息', 88, 'spec.md', null])
    h2Re.unmount()

    const store = makeTestStore({ conversations: [conv(3)] })
    const editCalls: EditRequestTarget[] = []
    let withdrawTimeline!: (subId: number, target: EditRequestTarget) => Promise<void>
    const m3 = await mountDomRoot(React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(() => { withdrawTimeline = useTimelineEntryActions(conv(3), (t) => editCalls.push(t)).withdrawQueuedForEdit; return null })))
    const w3 = deferred<Awaited<ReturnType<typeof conversationsApi.withdraw>>>()
    conversationsApi.withdraw = (() => w3.promise) as typeof conversationsApi.withdraw
    const p3 = withdrawTimeline(4, { text: '时间线撤回', attachments: [{ id: 'tl-1', name: 'notes.txt', mimeType: 'text/plain', size: 22 }] })
    await flushAct(); m3.unmount()
    w3.resolve({ status: 'withdrawn' }); await act(async () => p3)
    assert.ok(editCalls.length === 0 && getRecoverableDraft(3)?.text === '时间线撤回' && getRecoverableDraft(3)?.attachments[0]!.name === 'notes.txt' && /时间线撤回/.test(store.getNotices().at(-1)!.body ?? '') && /notes\.txt/.test(store.getNotices().at(-1)!.body ?? ''))
  } finally { conversationsApi.withdraw = origWithdraw }
})
