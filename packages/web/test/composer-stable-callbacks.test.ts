/**
 * Composer stable-callback and await-snapshot discipline tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ArtifactMetadata, ConversationSummary } from '@helmx/protocol'
import { conversationsApi } from '../src/lib/api.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { actKey, actType, flushAct } from './helpers/dom-harness.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import { mountStoreRoot } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'
import { findVisibleComposerEditor, readComposerText, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'

const { Composer } = await import('../src/conversation/Composer.js')
const e = React.createElement

const conv = (id: number): ConversationSummary =>
  makeConversation(id, { title: `会话 ${id}`, profileId: 'coder', cwd: '/w', model: 'p/m', thinkingLevel: 'off', createdAt: 0, updatedAt: 0 })
const [convA, convB] = [conv(1), conv(2)]
type Prefill = NonNullable<React.ComponentProps<typeof Composer>['prefill']>

const makeStore = (detail = false) =>
  makeTestStore({
    conversations: [convA, convB],
    conversationDetails: detail ? { 1: { ...convA, entries: [] } } : {},
    conversationArtifacts: { 1: [], 2: [] },
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })

async function mountComposer(store: HelmxExternalStore, onSendingChange?: (sending: boolean) => void) {
  const el = (key: string, conversation: ConversationSummary, prefill: Prefill | null = null) =>
    e(Composer, { key, conversation, prefill, ...(onSendingChange ? { onSendingChange } : {}) })
  const m = await mountStoreRoot(store, el('composer-1', convA))
  await waitForComposerEditor(m.host)
  return {
    host: m.host,
    show: async (key: string, c: ConversationSummary, prefill: Prefill | null = null) => {
      await m.rerender(el(key, c, prefill))
      await waitForComposerEditor(m.host)
    },
    ta: () => findVisibleComposerEditor(m.host)!,
    chips: () => [...m.host.querySelectorAll<HTMLElement>('.attachment-chip')],
    slashPopover: () => m.host.querySelector<HTMLElement>('.composer-popover'),
    unmount: m.unmount,
  }
}

const type = (ta: HTMLElement, text: string) => act(async () => setComposerText(ta, text))
const enter = async (ta: HTMLElement) => { await actKey(ta, 'Enter'); await flushAct() }
const paste = (ta: HTMLElement, files: File[]) => act(async () => {
  const ev = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'clipboardData', { value: { files } })
  ta.dispatchEvent(ev)
})
const testFile = () => new File(['x'], '笔记.txt', { type: 'text/plain' })

function stubApi(opts?: { uploadGate?: Promise<void>; submitGate?: Promise<void> }) {
  const [origUpload, origSubmit] = [conversationsApi.uploadArtifact, conversationsApi.submitInput]
  const uploads: Array<{ id: number; name: string }> = []
  const submits: Array<{ id: number; payload: Record<string, unknown> }> = []
  conversationsApi.uploadArtifact = (async (id: number, file: File) => {
    uploads.push({ id, name: file.name })
    if (opts?.uploadGate) await opts.uploadGate
    return { id: `art-${id}`, conversationId: id, kind: 'upload', name: file.name, path: `artifacts/${id}/${file.name}`, mimeType: file.type || 'application/octet-stream', size: file.size, createdAt: 1 } satisfies ArtifactMetadata
  }) as typeof conversationsApi.uploadArtifact
  conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
    submits.push({ id, payload })
    if (opts?.submitGate) await opts.submitGate
    return { submissionId: 's1' }
  }) as unknown as typeof conversationsApi.submitInput
  return { uploads, submits, restore: () => { conversationsApi.uploadArtifact = origUpload; conversationsApi.submitInput = origSubmit } }
}

test('upload completion syncs live draft; A -> B mid-upload and mid-send isolate drafts and attachments', async () => {
  const g1 = deferred<void>()
  const api1 = stubApi({ uploadGate: g1.promise })
  const a1 = await mountComposer(makeStore())
  try {
    await type(a1.ta(), 'hello'); await paste(a1.ta(), [testFile()]); await type(a1.ta(), 'hello world')
    await act(async () => g1.resolve()); await flushAct()
    assert.deepEqual([a1.chips().length, readComposerText(a1.ta())], [1, 'hello world'])
    await enter(a1.ta())
    assert.deepEqual(api1.submits, [{ id: 1, payload: { text: 'hello world', origin: 'human', attachments: ['art-1'] } }])
  } finally { api1.restore(); a1.unmount() }

  const g2 = deferred<void>()
  const api2 = stubApi({ uploadGate: g2.promise })
  const a2 = await mountComposer(makeStore())
  try {
    await type(a2.ta(), 'a 草稿'); await paste(a2.ta(), [testFile()])
    await a2.show('composer-2', convB)
    assert.equal(readComposerText(a2.ta()), '')
    await act(async () => g2.resolve()); await flushAct()
    assert.deepEqual(api2.uploads, [{ id: 1, name: '笔记.txt' }])
    assert.deepEqual([a2.chips().length, readComposerText(a2.ta())], [0, ''])
    await type(a2.ta(), 'b 草稿'); await enter(a2.ta())
    assert.deepEqual(api2.submits, [{ id: 2, payload: { text: 'b 草稿', origin: 'human' } }])
  } finally { api2.restore(); a2.unmount() }

  const g3 = deferred<void>()
  const api3 = stubApi({ submitGate: g3.promise })
  const sending: boolean[] = []
  const a3 = await mountComposer(makeStore(), (s) => sending.push(s))
  try {
    await type(a3.ta(), 'msg-a'); await enter(a3.ta())
    assert.deepEqual(sending, [true])
    await a3.show('composer-2', convB)
    await act(async () => g3.resolve()); await flushAct()
    assert.deepEqual([api3.submits.length, api3.submits[0]!.id, api3.submits[0]!.payload.text, sending, readComposerText(a3.ta()), a3.chips().length], [1, 1, 'msg-a', [true, false], '', 0])
  } finally { api3.restore(); a3.unmount() }
})

test('A -> B prefill isolation, env-bar blocker stability, and slash popover listener stability', async () => {
  const api1 = stubApi()
  const s1 = makeStore()
  const a1 = await mountComposer(s1)
  try {
    await type(a1.ta(), 'a 草稿')
    await a1.show('composer-2', convB)
    assert.equal(readComposerText(a1.ta()), '')
    await a1.show('composer-2', convB, { text: 'B 引导词', tick: 1, onlyIfEmpty: true }); await flushAct()
    assert.equal(readComposerText(a1.ta()), 'B 引导词')
    await a1.show('composer-2', convB, { text: '另一个引导词', tick: 2, onlyIfEmpty: true }); await flushAct()
    assert.equal(readComposerText(a1.ta()), 'B 引导词')
    assert.equal(s1.getNotices().length, 1)
    assert.deepEqual(s1.getNotices()[0]!.target, { kind: 'conversation', conversationId: 2 })
    assert.match(String(s1.getNotices()[0]!.title), /Handle the current draft before picking a starter/)
    await a1.show('composer-1', convA)
    assert.deepEqual([readComposerText(a1.ta()), a1.chips().length], ['', 0])
  } finally { api1.restore(); a1.unmount() }

  // Env-bar blocker never loops on unrelated re-renders
  const api2 = stubApi()
  const a2 = await mountComposer(makeStore(true))
  try {
    const cwd = a2.host.querySelector<HTMLInputElement>('.composer-env-bar input[aria-label="Conversation working directory"]')!
    const sendBtn = () => a2.host.querySelector<HTMLButtonElement>('button.btn-send')!
    await actType(cwd, '/tmp/work'); await flushAct()
    assert.equal(sendBtn().disabled, true)
    await type(a2.ta(), 'hello'); await type(a2.ta(), 'hello world')
    assert.equal(sendBtn().disabled, true)
    await actKey(cwd, 'Escape'); await flushAct()
    assert.equal(sendBtn().disabled, false)
  } finally { api2.restore(); a2.unmount() }

  // Slash popover keydown listener not re-bound across unrelated re-renders
  const g = deferred<void>()
  const api3 = stubApi({ uploadGate: g.promise })
  const origAdd = window.addEventListener.bind(window)
  let keydownAdds = 0
  ;(window as unknown as Record<string, unknown>).addEventListener = function (t: string, l: EventListenerOrEventListenerObject, o?: boolean | AddEventListenerOptions) {
    if (t === 'keydown') keydownAdds += 1
    return origAdd(t, l, o)
  }
  const a3 = await mountComposer(makeStore())
  try {
    keydownAdds = 0
    await type(a3.ta(), '/')
    assert.ok(a3.slashPopover() !== null && keydownAdds === 1)
    await paste(a3.ta(), [testFile()]); await flushAct()
    assert.equal(keydownAdds, 1)
    await act(async () => g.resolve()); await flushAct()
  } finally {
    ;(window as unknown as Record<string, unknown>).addEventListener = origAdd
    api3.restore(); a3.unmount()
  }
})
