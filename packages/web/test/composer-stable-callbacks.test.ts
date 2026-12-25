/**
 * Composer stable-callback and await-snapshot discipline tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ArtifactMetadata, ConversationSummary } from '@helmx/protocol'
import { conversationsApi, type SubmitInputPayload } from '../src/lib/api.js'
import { withApiStubs } from './helpers/fetch-stub.js'
import { actKey, actType, flushAct } from './helpers/dom-harness.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'
import { findVisibleComposerEditor, readComposerText, typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'

const { Composer } = await import('../src/conversation/Composer.js')
const e = React.createElement

const conv = (id: number): ConversationSummary =>
  makeConversation(id, { title: `会话 ${id}`, profileId: 'coder', cwd: '/w', model: 'p/m', thinkingLevel: 'off', createdAt: 0, updatedAt: 0 })
const [convA, convB] = [conv(1), conv(2)]
type Prefill = NonNullable<React.ComponentProps<typeof Composer>['prefill']>

async function withComposer(
  { uploadGate, submitGate, detail, onSendingChange }: {
    uploadGate?: Promise<void>; submitGate?: Promise<void>; detail?: boolean; onSendingChange?: (sending: boolean) => void
  },
  run: (app: {
    host: HTMLElement; store: ReturnType<typeof makeTestStore>
    uploads: { id: number; name: string }[]; submits: { id: number; payload: SubmitInputPayload }[]
    show: (conversation: ConversationSummary, prefill?: Prefill) => Promise<void>
    type: (text: string) => Promise<void>; text: () => string; chipCount: () => number
    paste: () => Promise<void>; enter: () => Promise<void>
  }) => Promise<void>,
) {
  const store = makeTestStore({
    conversations: [convA, convB], conversationArtifacts: { 1: [], 2: [] },
    conversationDetails: detail ? { 1: { ...convA, entries: [] } } : {},
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  const uploads: Array<{ id: number; name: string }> = []
  const submits: Array<{ id: number; payload: SubmitInputPayload }> = []
  const el = (conversation: ConversationSummary, prefill: Prefill | null = null) =>
    e(Composer, { key: `composer-${conversation.id}`, conversation, prefill, onSendingChange })
  await withApiStubs(conversationsApi, {
    async uploadArtifact(id, file) {
      uploads.push({ id, name: file.name })
      if (uploadGate) await uploadGate
      return { id: `art-${id}`, conversationId: id, kind: 'upload', name: file.name, path: `artifacts/${id}/${file.name}`, mimeType: file.type || 'application/octet-stream', size: file.size, createdAt: 1 } satisfies ArtifactMetadata
    },
    submitInput: (async (id, payload) => {
      submits.push({ id, payload })
      if (submitGate) await submitGate
      return { status: 'accepted', submissionId: 1 }
    }) as typeof conversationsApi.submitInput,
  }, () => withStoreRoot(store, el(convA), async ({ host, rerender }) => {
    await waitForComposerEditor(host)
    const ta = () => findVisibleComposerEditor(host)!
    await run({ host, store, uploads, submits,
      show: async (c, prefill) => { await rerender(el(c, prefill)); await waitForComposerEditor(host) },
      type: text => typeComposerText(ta(), text), text: () => readComposerText(ta()), chipCount: () => host.querySelectorAll('.attachment-chip').length,
      paste: () => paste(ta(), [testFile()]), enter: () => enter(ta()),
    })
  }))
}

const enter = async (ta: HTMLElement) => { await actKey(ta, 'Enter'); await flushAct() }
const paste = (ta: HTMLElement, files: File[]) => act(async () => {
  const ev = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'clipboardData', { value: { files } })
  ta.dispatchEvent(ev)
})
const testFile = () => new File(['x'], '笔记.txt', { type: 'text/plain' })

test('upload completion syncs live draft; A -> B mid-upload and mid-send isolate drafts and attachments', async () => {
  const g1 = deferred<void>()
  await withComposer({ uploadGate: g1.promise }, async app => {
    await app.type('hello'); await app.paste(); await app.type('hello world')
    await act(async () => g1.resolve()); await flushAct()
    assert.deepEqual([app.chipCount(), app.text()], [1, 'hello world'])
    await app.enter()
    assert.deepEqual(app.submits, [{ id: 1, payload: { text: 'hello world', attachments: ['art-1'] } }])
  })

  const g2 = deferred<void>()
  await withComposer({ uploadGate: g2.promise }, async app => {
    await app.type('a 草稿'); await app.paste()
    await app.show(convB)
    assert.equal(app.text(), '')
    await act(async () => g2.resolve()); await flushAct()
    assert.deepEqual(app.uploads, [{ id: 1, name: '笔记.txt' }])
    assert.deepEqual([app.chipCount(), app.text()], [0, ''])
    await app.type('b 草稿'); await app.enter()
    assert.deepEqual(app.submits, [{ id: 2, payload: { text: 'b 草稿' } }])
  })

  const g3 = deferred<void>()
  const sending: boolean[] = []
  await withComposer({ submitGate: g3.promise, onSendingChange: s => sending.push(s) }, async app => {
    await app.type('msg-a'); await app.enter()
    assert.deepEqual(sending, [true])
    await app.show(convB)
    await act(async () => g3.resolve()); await flushAct()
    assert.deepEqual([app.submits.length, app.submits[0]!.id, app.submits[0]!.payload.text, sending, app.text(), app.chipCount()], [1, 1, 'msg-a', [true, false], '', 0])
  })
})

test('A -> B prefill isolation, env-bar blocker stability, and slash popover listener stability', async () => {
  await withComposer({}, async app => {
    await app.type('a 草稿')
    await app.show(convB)
    assert.equal(app.text(), '')
    await app.show(convB, { text: 'B 引导词', tick: 1, onlyIfEmpty: true }); await flushAct()
    assert.equal(app.text(), 'B 引导词')
    await app.show(convB, { text: '另一个引导词', tick: 2, onlyIfEmpty: true }); await flushAct()
    assert.equal(app.text(), 'B 引导词')
    assert.equal(app.store.getNotices().length, 1)
    assert.deepEqual(app.store.getNotices()[0]!.target, { kind: 'conversation', conversationId: 2 })
    assert.match(String(app.store.getNotices()[0]!.title), /Handle the current draft before picking a starter/)
    await app.show(convA)
    assert.deepEqual([app.text(), app.chipCount()], ['', 0])
  })

  // Env-bar blocker never loops on unrelated re-renders
  await withComposer({ detail: true }, async app => {
    const cwd = app.host.querySelector<HTMLInputElement>('.composer-env-bar input[aria-label="Conversation working directory"]')!
    const sendBtn = () => app.host.querySelector<HTMLButtonElement>('button.btn-send')!
    await actType(cwd, '/tmp/work'); await flushAct()
    assert.equal(sendBtn().disabled, true)
    await app.type('hello'); await app.type('hello world')
    assert.equal(sendBtn().disabled, true)
    await actKey(cwd, 'Escape'); await flushAct()
    assert.equal(sendBtn().disabled, false)
  })

  // Slash popover keydown listener not re-bound across unrelated re-renders
  const g = deferred<void>()
  await withComposer({ uploadGate: g.promise }, async app => {
    const listener = vi.spyOn(window, 'addEventListener')
    const keydownAdds = () => listener.mock.calls.filter(([type]) => type === 'keydown').length
    try {
      await app.type('/')
      assert.ok(app.host.querySelector('.composer-popover') !== null && keydownAdds() === 1)
      await app.paste(); await flushAct()
      assert.equal(keydownAdds(), 1)
      await act(async () => g.resolve()); await flushAct()
    } finally { listener.mockRestore() }
  })
})
