/**
 * useComposerSend 拆分为 composer-send/ 子 hook 后的契约测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { conversationsApi, pluginsApi } from '../src/lib/api.js'
import type { QualifiedCommand } from '../src/lib/commands-model.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import type { ToastNotice } from '../src/lib/types.js'
import type { NextTurnModelOverride } from '../src/conversation/composer-model.js'
import { useComposerSend, type ComposerPrefill, type ComposerSendApi } from '../src/conversation/composer-send.js'
import { getRecoverableDraft, resetRecoverableDrafts } from '../src/conversation/composer-send/recoverable-draft.js'
import { useTimelineEntryActions } from '../src/conversation/timeline-actions.js'
import type { EditRequestTarget } from '../src/conversation/timeline-model.js'
import { ensureHappyDom, flushAct, mountDomRoot, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const conv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, {
    title: `会话 ${id}`,
    profileId: 'coder',
    cwd: '/w',
    model: 'p/m',
    thinkingLevel: 'off',
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  })

const pingCommand: QualifiedCommand = {
  pluginId: 'builtin:demo',
  spec: { id: 'ping', title: 'Ping', slash: 'ping', actionId: 'ping' },
}

interface HostProps {
  conversation: ConversationSummary
  prefill: ComposerPrefill | null
  working?: boolean
  envConfigurable?: boolean
  slashPluginCommands?: ReadonlyArray<QualifiedCommand>
  nextTurnOverride?: NextTurnModelOverride | null
  onConsumeNextTurnOverride?: (consumed: NextTurnModelOverride) => void
  onSendingChange?: (sending: boolean) => void
  onNewThread?: () => void
}

interface Harness {
  store: HelmxExternalStore
  api: () => ComposerSendApi
  textarea: HTMLTextAreaElement
  rerender: (patch: Partial<HostProps>) => Promise<void>
  notices: () => ToastNotice[]
  detachTextarea: () => void
  unmount: () => void
}

async function mount(props: HostProps): Promise<Harness> {
  const store = makeTestStore({ conversations: [props.conversation] })
  let current: HostProps = props
  let latest: ComposerSendApi | null = null
  const textarea = document.createElement('textarea')
  const textareaRef = { current: textarea as HTMLTextAreaElement | null }
  const Probe = (): React.ReactNode => {
    latest = useComposerSend({
      conversation: current.conversation,
      prefill: current.prefill,
      textareaRef,
      slashPluginCommands: current.slashPluginCommands ?? [],
      envConfigurable: current.envConfigurable ?? false,
      working: current.working ?? false,
      ...(current.nextTurnOverride !== undefined ? { nextTurnOverride: current.nextTurnOverride } : {}),
      ...(current.onConsumeNextTurnOverride !== undefined ? { onConsumeNextTurnOverride: current.onConsumeNextTurnOverride } : {}),
      ...(current.onSendingChange !== undefined ? { onSendingChange: current.onSendingChange } : {}),
      ...(current.onNewThread !== undefined ? { onNewThread: current.onNewThread } : {}),
    })
    return null
  }
  const tree = () =>
    React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(Probe))
  const m = await mountDomRoot(tree())
  m.host.appendChild(textarea)
  return {
    store,
    api: () => latest!,
    textarea,
    rerender: async (patch) => {
      current = { ...current, ...patch }
      await m.rerender(tree())
    },
    notices: () => store.getNotices(),
    detachTextarea: () => {
      textareaRef.current = null
    },
    unmount: m.unmount,
  }
}

interface SubmitCall {
  id: number
  payload: Record<string, unknown>
}

function stubApi(opts?: { submitGate?: Promise<void>; submitError?: Error }): {
  submits: SubmitCall[]
  resets: number[]
  compacts: string[]
  actions: Array<{ pluginId: string; actionId: string }>
  restore: () => void
} {
  const original = {
    submit: conversationsApi.submitInput,
    reset: conversationsApi.reset,
    compact: conversationsApi.compact,
    invoke: pluginsApi.invokeAction,
  }
  const submits: SubmitCall[] = []
  const resets: number[] = []
  const compacts: string[] = []
  const actions: Array<{ pluginId: string; actionId: string }> = []
  conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
    submits.push({ id, payload })
    if (opts?.submitGate !== undefined) await opts.submitGate
    if (opts?.submitError !== undefined) throw opts.submitError
    return { submissionId: 's1' }
  }) as unknown as typeof conversationsApi.submitInput
  conversationsApi.reset = (async (id: number) => {
    resets.push(id)
    return conv(id)
  }) as typeof conversationsApi.reset
  conversationsApi.compact = (async (id: number, instructions?: string) => {
    compacts.push(instructions ?? '')
    return { conversationId: id, summaryEntryId: 'e1', removedEntryIds: [] }
  }) as unknown as typeof conversationsApi.compact
  pluginsApi.invokeAction = (async (pluginId: string, actionId: string) => {
    actions.push({ pluginId, actionId })
    return { ok: true }
  }) as typeof pluginsApi.invokeAction
  return {
    submits,
    resets,
    compacts,
    actions,
    restore: () => {
      conversationsApi.submitInput = original.submit
      conversationsApi.reset = original.reset
      conversationsApi.compact = original.compact
      pluginsApi.invokeAction = original.invoke
    },
  }
}

const actSend = (h: Harness, ...args: Parameters<ComposerSendApi['send']>) =>
  act(async () => {
    await h.api().send(...args)
  })

afterEach(() => {
  resetRecoverableDrafts()
  resetHappyDom()
})

test('prefill 整体替换文本 / 锚点 / 附件且同 tick 只消费一次；cancelEdit 清空并同步活草稿', async () => {
  const api = stubApi()
  const attachments = [{ id: 'art-1', name: 'a.txt', mimeType: 'text/plain', size: 3 }]
  const h = await mount({ conversation: conv(1), prefill: { text: '旧消息', entryId: 7, attachments, tick: 1 } })
  try {
    assert.equal(h.api().text, '旧消息')
    assert.equal(h.api().editingEntryId, 7)
    assert.equal(h.api().attachments.length, 1)
    assert.equal(h.api().readLiveDraft(), '旧消息')

    act(() => h.api().cancelEdit())
    await h.rerender({})
    assert.equal(h.api().text, '')
    assert.equal(h.api().editingEntryId, null)
    assert.equal(h.api().readLiveDraft(), '')

    await h.rerender({ prefill: { text: '旧消息', tick: 2 } })
    assert.equal(h.api().text, '旧消息')
    assert.equal(h.api().editingEntryId, null)

    h.detachTextarea()
    act(() => h.api().insertTextState('X'))
    assert.equal(h.api().text, '旧消息X')
    assert.equal(h.api().readLiveDraft(), '旧消息X')
  } finally {
    api.restore()
    h.unmount()
  }
})

test('send 成功：乐观清空草稿、提交 origin=human、在途反馈 true→false；再次 send 空草稿不提交', async () => {
  const api = stubApi()
  const sending: boolean[] = []
  const h = await mount({ conversation: conv(1), prefill: null, onSendingChange: (s) => sending.push(s) })
  try {
    act(() => h.api().setDraftState('  你好  '))
    await actSend(h)
    assert.equal(api.submits.length, 1)
    assert.equal(api.submits[0]!.id, 1)
    assert.equal(api.submits[0]!.payload.text, '你好')
    assert.equal(api.submits[0]!.payload.origin, 'human')
    assert.equal(api.submits[0]!.payload.whenBusy, undefined)
    assert.equal(h.api().text, '')
    assert.deepEqual(sending, [true, false])
    await actSend(h)
    assert.equal(api.submits.length, 1)
  } finally {
    api.restore()
    h.unmount()
  }
})

test('send 失败：按冻结版本回滚文本与编辑目标，推送 updateFailed 错误通知（目标为该会话）', async () => {
  const api = stubApi({ submitError: new Error('boom') })
  const h = await mount({ conversation: conv(1), prefill: { text: '旧消息', entryId: 9, tick: 1 } })
  try {
    await actSend(h)
    assert.equal(api.submits[0]!.payload.replaceFromEntryId, 9)
    assert.equal(h.api().text, '旧消息')
    assert.equal(h.api().editingEntryId, 9)
    assert.equal(h.notices().length, 1)
    assert.equal(h.notices()[0]!.level, 'error')
    assert.deepEqual(h.notices()[0]!.target, { kind: 'conversation', conversationId: 1 })
  } finally {
    api.restore()
    h.unmount()
  }
})

test('精确命中插件斜杠命令走命令路径：调用插件 action、不提交、草稿清空；/new 与 /clear 作为会话命令即时执行', async () => {
  const api = stubApi()
  const newThreads: number[] = []
  const h = await mount({
    conversation: conv(1),
    prefill: null,
    slashPluginCommands: [pingCommand],
    onNewThread: () => newThreads.push(1),
  })
  try {
    act(() => h.api().setDraftState('/ping'))
    await actSend(h)
    assert.deepEqual(api.actions, [{ pluginId: 'builtin:demo', actionId: 'ping' }])
    assert.equal(api.submits.length, 0)
    assert.equal(h.api().text, '')
    assert.equal(h.api().runningCommand, null)

    act(() => h.api().setDraftState('/new'))
    await actSend(h)
    assert.deepEqual(newThreads, [1])
    assert.equal(h.api().text, '')

    act(() => h.api().setDraftState('/clear'))
    await actSend(h)
    assert.deepEqual(api.resets, [1])
    assert.equal(api.submits.length, 0)
    assert.equal(h.api().text, '')

    act(() => h.api().setDraftState('/compact 保留结论'))
    await actSend(h)
    assert.deepEqual(api.compacts, ['保留结论'])
    assert.equal(api.submits.length, 0)
  } finally {
    api.restore()
    h.unmount()
  }
})

test('环境阻断：handleEnvBlocker 跨渲染身份稳定；阻断期间 send 拒绝并通知、strict 抛错；envConfigurable 变 false 复位', async () => {
  const api = stubApi()
  const h = await mount({ conversation: conv(1), prefill: null, envConfigurable: true })
  try {
    const handle = h.api().handleEnvBlocker
    act(() => handle({ blocked: true, reason: '环境未保存' }))
    assert.equal(h.api().envBlocker.blocked, true)
    await h.rerender({})
    assert.ok(h.api().handleEnvBlocker === handle)
    act(() => h.api().setDraftState('hello'))
    await actSend(h)
    assert.equal(api.submits.length, 0)
    assert.equal(h.notices().at(-1)!.title, 'Save or cancel the starting environment changes first')
    assert.equal(h.api().text, 'hello')
    await assert.rejects(() => h.api().send('steer', true), /Save or cancel the starting environment changes first/)

    await h.rerender({ envConfigurable: false })
    assert.equal(h.api().envBlocker.blocked, false)
    await actSend(h)
    assert.equal(api.submits.length, 1)
  } finally {
    api.restore()
    h.unmount()
  }
})

test('sendExplicit：不消费草稿；working 时默认 steer、可显式 followUp；失败如实 reject 并通知', async () => {
  const opts: { submitError?: Error } = {}
  const api = stubApi(opts)
  const h = await mount({ conversation: conv(1), prefill: null, working: true })
  try {
    act(() => h.api().setDraftState('草稿'))
    await act(async () => h.api().sendExplicit('  显式文本  '))
    await act(async () => h.api().sendExplicit('跟进', 'followUp'))
    assert.equal(api.submits.length, 2)
    assert.equal(api.submits[0]!.payload.text, '显式文本')
    assert.equal(api.submits[0]!.payload.whenBusy, 'steer')
    assert.equal(api.submits[1]!.payload.whenBusy, 'followUp')
    assert.equal(api.submits[0]!.payload.attachments, undefined)
    assert.equal(h.api().text, '草稿')
    opts.submitError = new Error('nope')
    await assert.rejects(() => h.api().sendExplicit('再试'), /nope/)
    assert.equal(h.notices().at(-1)!.level, 'error')
  } finally {
    api.restore()
    h.unmount()
  }
})

test('withdrawQueuedInput：撤回成功且草稿干净时整体替换为排队输入；草稿非空时仅通知不覆盖', async () => {
  const origWithdraw = conversationsApi.withdraw
  const h = await mount({ conversation: conv(1), prefill: null })
  const queued = {
    id: 'q1',
    submissionId: 'sub-1',
    text: '排队消息',
    mode: 'steer' as const,
    origin: 'human' as const,
    createdAt: 1,
  }
  try {
    conversationsApi.withdraw = (async () => ({ status: 'withdrawn' })) as typeof conversationsApi.withdraw
    await act(async () => h.api().withdrawQueuedInput(queued))
    assert.equal(h.api().text, '排队消息')
    assert.equal(h.api().readLiveDraft(), '排队消息')
    act(() => h.api().setDraftState('正在输入'))
    await act(async () => h.api().withdrawQueuedInput({ ...queued, submissionId: 'sub-2' }))
    assert.equal(h.api().text, '正在输入')
    assert.equal(h.notices().at(-1)!.title, 'Queued message withdrawn')

    conversationsApi.withdraw = (async () => ({
      status: 'already_placed',
      entryId: 42,
    })) as typeof conversationsApi.withdraw
    act(() => h.api().cancelEdit())
    await act(async () => h.api().withdrawQueuedInput({ ...queued, submissionId: 'sub-3' }))
    assert.equal(h.api().text, '排队消息')
    assert.equal(h.api().editingEntryId, 42)
  } finally {
    conversationsApi.withdraw = origWithdraw
    h.unmount()
  }
})

test('nextTurnOverride：idle 发送（含 ownedBy=helmx）透传 model/thinkingLevel 且仅在成功后消费；失败保留，busy/编辑/Ask 忽略且不消费', async () => {
  const opts: { submitError?: Error } = {}
  const api = stubApi(opts)
  const consumed: NextTurnModelOverride[] = []
  const staged: NextTurnModelOverride = { model: 'anthropic/claude-opus-4-6', thinkingLevel: 'high' }
  const h = await mount({
    conversation: conv(1),
    prefill: null,
    nextTurnOverride: staged,
    onConsumeNextTurnOverride: (item) => consumed.push(item),
  })
  try {
    opts.submitError = new Error('transient failure')
    act(() => h.api().setDraftState('首次失败'))
    await actSend(h)
    assert.equal(api.submits[0]!.payload.model, 'anthropic/claude-opus-4-6')
    assert.equal(api.submits[0]!.payload.thinkingLevel, 'high')
    assert.equal(consumed.length, 0)

    opts.submitError = undefined
    await actSend(h)
    assert.deepEqual(consumed, [staged])

    await h.rerender({ working: true, nextTurnOverride: staged })
    act(() => h.api().setDraftState('忙时插话'))
    await actSend(h, 'steer')
    assert.equal(api.submits[2]!.payload.model, undefined)
    assert.equal(api.submits[2]!.payload.thinkingLevel, undefined)
    assert.equal(consumed.length, 1)

    await h.rerender({ working: false, conversation: conv(1, { pendingAskCount: 1 }), nextTurnOverride: staged })
    act(() => h.api().setDraftState('等待审批'))
    await actSend(h)
    assert.equal(api.submits[3]!.payload.model, undefined)
    assert.equal(consumed.length, 1)

    await h.rerender({ conversation: conv(1, { ownedBy: 'helmx' }), nextTurnOverride: staged })
    act(() => h.api().setDraftState('介入子代理'))
    await actSend(h)
    assert.equal(api.submits[4]!.payload.model, 'anthropic/claude-opus-4-6')
    assert.equal(api.submits[4]!.payload.thinkingLevel, 'high')
    assert.equal(consumed.length, 2)

    await h.rerender({ conversation: conv(1), nextTurnOverride: staged })
    act(() => h.api().applyHistoryEdit({ text: '编辑消息', entryId: 12 }))
    await actSend(h)
    assert.equal(api.submits[5]!.payload.replaceFromEntryId, 12)
    assert.equal(api.submits[5]!.payload.model, 'anthropic/claude-opus-4-6')
    assert.equal(api.submits[5]!.payload.thinkingLevel, 'high')
    assert.equal(consumed.length, 3)
  } finally {
    api.restore()
    h.unmount()
  }
})

test('P0-2：send 失败且新草稿已修改、卸载或切换会话时绝不覆盖新草稿，始终发带内容提示的错误通知并支持恢复', async () => {
  let gate = deferred<void>()
  const opts: { submitGate?: Promise<void> } = { submitGate: gate.promise }
  const api = stubApi(opts)
  const attachments = [{ id: 'art-fail', name: 'report.pdf', mimeType: 'application/pdf', size: 128 }]
  const h = await mount({ conversation: conv(1), prefill: { text: '未发送正文', entryId: 15, attachments, tick: 1 } })
  try {
    let pendingSend!: Promise<void>
    act(() => {
      pendingSend = h.api().send()
    })
    await flushAct()
    act(() => h.api().setDraftState('新输入内容'))
    await act(async () => {
      gate.reject(new Error('network timeout'))
      await pendingSend
    })
    assert.equal(h.api().text, '新输入内容')
    assert.equal(h.api().editingEntryId, null)
    const n1 = h.notices().at(-1)!
    assert.equal(n1.level, 'error')
    assert.deepEqual(n1.target, { kind: 'conversation', conversationId: 1 })
    assert.match(n1.body ?? '', /network timeout/)
    assert.match(n1.body ?? '', /未发送正文/)
    assert.match(n1.body ?? '', /report\.pdf/)
    assert.equal(h.api().recoverableDraft?.text, '未发送正文')
    assert.equal(h.api().recoverableDraft?.entryId, 15)
    assert.equal(h.api().recoverableDraft?.attachments.length, 1)

    act(() => h.api().restoreRecoverableDraft())
    assert.equal(h.api().text, '未发送正文')
    assert.equal(h.api().editingEntryId, 15)
    assert.equal(h.api().attachments[0]!.name, 'report.pdf')
    assert.equal(h.api().recoverableDraft, null)

    gate = deferred<void>()
    opts.submitGate = gate.promise
    let switchSend!: Promise<void>
    act(() => {
      switchSend = h.api().send()
    })
    await flushAct()
    await h.rerender({ conversation: conv(2), prefill: null })
    await act(async () => {
      gate.reject(new Error('switched fail'))
      await switchSend
    })
    const n2 = h.notices().at(-1)!
    assert.equal(n2.level, 'error')
    assert.deepEqual(n2.target, { kind: 'conversation', conversationId: 1 })
    assert.match(n2.body ?? '', /未发送正文/)
    assert.equal(h.api().text, '')
    assert.equal(getRecoverableDraft(1)?.text, '未发送正文')

    await h.rerender({ conversation: conv(1), prefill: null })
    assert.equal(h.api().text, '未发送正文')
    assert.equal(h.api().editingEntryId, 15)
    assert.equal(h.api().attachments[0]!.name, 'report.pdf')
    assert.equal(getRecoverableDraft(1), null)

    gate = deferred<void>()
    opts.submitGate = gate.promise
    let unmountSend!: Promise<void>
    act(() => {
      unmountSend = h.api().send()
    })
    await flushAct()
    h.unmount()
    await act(async () => {
      gate.reject(new Error('unmounted fail'))
      await unmountSend
    })
    const n3 = h.notices().at(-1)!
    assert.equal(n3.level, 'error')
    assert.deepEqual(n3.target, { kind: 'conversation', conversationId: 1 })
    assert.match(n3.body ?? '', /unmounted fail/)
    assert.match(n3.body ?? '', /未发送正文/)
    assert.equal(getRecoverableDraft(1)?.text, '未发送正文')

    const remounted = await mount({ conversation: conv(1), prefill: null })
    try {
      assert.equal(remounted.api().text, '未发送正文')
      assert.equal(remounted.api().editingEntryId, 15)
      assert.equal(remounted.api().attachments[0]!.name, 'report.pdf')
      assert.equal(getRecoverableDraft(1), null)
    } finally {
      remounted.unmount()
    }
  } finally {
    api.restore()
  }
})

test('P0-3：withdrawQueuedInput 仅附件非空也视为 draftModified；卸载/切换后持久化恢复槽位并通知（含 timeline withdrawQueuedForEdit）', async () => {
  const origWithdraw = conversationsApi.withdraw
  const queued = {
    id: 'q1',
    submissionId: 'sub-att',
    text: '撤回排队输入',
    mode: 'steer' as const,
    origin: 'human' as const,
    createdAt: 1,
    attachments: [{ id: 'q-art-1', name: 'spec.md', mimeType: 'text/markdown', size: 64 }],
  }
  try {
    conversationsApi.withdraw = (async () => ({ status: 'withdrawn' })) as typeof conversationsApi.withdraw
    const h = await mount({
      conversation: conv(1),
      prefill: {
        text: '',
        attachments: [{ id: 'cur-1', name: 'existing.png', mimeType: 'image/png', size: 10 }],
        tick: 1,
      },
    })
    await act(async () => h.api().withdrawQueuedInput(queued))
    assert.equal(h.api().text, '')
    assert.equal(h.api().attachments.length, 1)
    assert.equal(h.api().attachments[0]!.artifactId, 'cur-1')
    assert.match(h.notices().at(-1)!.body ?? '', /撤回排队输入/)
    assert.match(h.notices().at(-1)!.body ?? '', /spec\.md/)
    assert.equal(h.api().recoverableDraft?.attachments[0]!.artifactId, 'q-art-1')
    h.unmount()
    resetRecoverableDrafts()

    const w2 = deferred<Awaited<ReturnType<typeof conversationsApi.withdraw>>>()
    conversationsApi.withdraw = (() => w2.promise) as typeof conversationsApi.withdraw
    const h2 = await mount({ conversation: conv(1), prefill: null })
    const p2 = h2.api().withdrawQueuedInput(queued)
    await flushAct()
    h2.unmount()
    w2.resolve({ status: 'already_placed', entryId: 88 })
    await act(async () => p2)
    assert.equal(getRecoverableDraft(1)?.text, '撤回排队输入')
    assert.equal(getRecoverableDraft(1)?.entryId, 88)
    assert.equal(getRecoverableDraft(1)?.attachments[0]!.name, 'spec.md')
    assert.match(h2.notices().at(-1)!.body ?? '', /撤回排队输入/)
    assert.match(h2.notices().at(-1)!.body ?? '', /spec\.md/)

    const h2Remount = await mount({ conversation: conv(1), prefill: null })
    assert.equal(h2Remount.api().text, '撤回排队输入')
    assert.equal(h2Remount.api().editingEntryId, 88)
    assert.equal(h2Remount.api().attachments[0]!.name, 'spec.md')
    assert.equal(getRecoverableDraft(1), null)
    h2Remount.unmount()

    const store = makeTestStore({ conversations: [conv(3)] })
    const editCalls: EditRequestTarget[] = []
    let latestWithdraw!: (subId: string, target: EditRequestTarget) => Promise<void>
    const TimelineProbe = () => {
      latestWithdraw = useTimelineEntryActions(conv(3), (target) => editCalls.push(target)).withdrawQueuedForEdit
      return null
    }
    const m3 = await mountDomRoot(
      React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(TimelineProbe)),
    )
    const w3 = deferred<Awaited<ReturnType<typeof conversationsApi.withdraw>>>()
    conversationsApi.withdraw = (() => w3.promise) as typeof conversationsApi.withdraw
    const p3 = latestWithdraw('sub-t', {
      text: '时间线撤回',
      attachments: [{ id: 'tl-1', name: 'notes.txt', mimeType: 'text/plain', size: 22 }],
    })
    await flushAct()
    m3.unmount()
    w3.resolve({ status: 'withdrawn' })
    await act(async () => p3)
    assert.equal(editCalls.length, 0)
    assert.equal(getRecoverableDraft(3)?.text, '时间线撤回')
    assert.equal(getRecoverableDraft(3)?.attachments[0]!.name, 'notes.txt')
    assert.match(store.getNotices().at(-1)!.body ?? '', /时间线撤回/)
    assert.match(store.getNotices().at(-1)!.body ?? '', /notes\.txt/)
  } finally {
    conversationsApi.withdraw = origWithdraw
  }
})

test('P1-4：/clear 与 /compact await 执行、受 commandPendingRef 并发保护、失败回滚未改草稿并支持 strict 抛错', async () => {
  const api = stubApi()
  const origReset = conversationsApi.reset
  const origCompact = conversationsApi.compact
  const h = await mount({ conversation: conv(1), prefill: null })
  try {
    const resetGate = deferred<ConversationSummary>()
    conversationsApi.reset = (() => resetGate.promise) as typeof conversationsApi.reset

    act(() => h.api().setDraftState('/clear'))
    let clearPromise!: Promise<void>
    act(() => {
      clearPromise = h.api().send('steer', false)
    })
    await flushAct()
    assert.equal(h.api().text, '')
    act(() => h.api().setDraftState('并发发送'))
    await assert.rejects(() => h.api().send('steer', true), /composer operation is already in flight|正在进行中/)
    assert.equal(api.submits.length, 0)

    await act(async () => {
      resetGate.reject(new Error('reset refused'))
      await clearPromise
    })
    assert.equal(h.api().text, '并发发送')
    assert.equal(h.notices().at(-1)!.level, 'error')

    conversationsApi.compact = (async () => {
      throw new Error('compact unavailable')
    }) as typeof conversationsApi.compact
    act(() => h.api().setDraftState('/compact 保留结论'))
    await assert.rejects(() => h.api().send('steer', true), /compact unavailable/)
    assert.equal(h.api().text, '/compact 保留结论')
    assert.equal(h.notices().at(-1)!.level, 'error')

    act(() => h.api().setDraftState('后续消息'))
    await actSend(h)
    assert.equal(api.submits.length, 1)
    assert.equal(api.submits[0]!.payload.text, '后续消息')
  } finally {
    conversationsApi.reset = origReset
    conversationsApi.compact = origCompact
    api.restore()
    h.unmount()
  }
})
