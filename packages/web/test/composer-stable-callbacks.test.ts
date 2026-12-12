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
import { actKey, actType, flushAct, mountDomRoot } from './helpers/dom-harness.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'
import {
  findVisibleComposerEditor,
  readComposerText,
  setComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { Composer } = await import('../src/conversation/Composer.js')
const e = React.createElement

const conv = (id: number): ConversationSummary =>
  makeConversation(id, { title: `会话 ${id}`, profileId: 'coder', cwd: '/w', model: 'p/m', thinkingLevel: 'off', createdAt: 0, updatedAt: 0 })
const convA = conv(1)
const convB = conv(2)
type Prefill = NonNullable<React.ComponentProps<typeof Composer>['prefill']>

function makeStore(opts?: { detail?: boolean }) {
  const store = makeTestStore({
    conversations: [convA, convB],
    conversationDetails: opts?.detail === true ? { 1: { ...convA, entries: [] } } : {},
    conversationArtifacts: { 1: [], 2: [] },
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  return { store, notices: () => store.getNotices() }
}

async function mountComposer(store: HelmxExternalStore, onSendingChange?: (sending: boolean) => void) {
  const tree = (key: string, conversation: ConversationSummary, prefill: Prefill | null = null) =>
    e(
      HostStoreProviders,
      { value: store },
      e(Composer, { key, conversation, prefill, ...(onSendingChange ? { onSendingChange } : {}) }),
    )
  const m = await mountDomRoot(tree('composer-1', convA))
  await waitForComposerEditor(m.host)
  return {
    host: m.host,
    show: async (key: string, conversation: ConversationSummary, prefill: Prefill | null = null) => {
      await m.rerender(tree(key, conversation, prefill))
      await waitForComposerEditor(m.host)
    },
    ta: () => findVisibleComposerEditor(m.host)!,
    chips: () => [...m.host.querySelectorAll<HTMLElement>('.attachment-chip')],
    slashPopover: () => m.host.querySelector<HTMLElement>('.composer-popover'),
    unmount: m.unmount,
  }
}

const type = async (ta: HTMLElement, text: string) => act(async () => setComposerText(ta, text))
const enter = async (ta: HTMLElement) => {
  await actKey(ta, 'Enter')
  await flushAct()
}
const paste = async (ta: HTMLElement, files: File[]) =>
  act(async () => {
    const ev = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(ev, 'clipboardData', { value: { files } })
    ta.dispatchEvent(ev)
  })
const testFile = (): File => new File(['x'], '笔记.txt', { type: 'text/plain' })

function stubApi(opts?: { uploadGate?: Promise<void>; submitGate?: Promise<void> }) {
  const origUpload = conversationsApi.uploadArtifact
  const origSubmit = conversationsApi.submitInput
  const uploads: Array<{ id: number; name: string }> = []
  const submits: Array<{ id: number; payload: Record<string, unknown> }> = []
  conversationsApi.uploadArtifact = (async (id: number, file: File) => {
    uploads.push({ id, name: file.name })
    if (opts?.uploadGate) await opts.uploadGate
    return {
      id: `art-${id}`,
      conversationId: id,
      kind: 'upload',
      name: file.name,
      path: `artifacts/${id}/${file.name}`,
      mimeType: file.type || 'application/octet-stream',
      size: file.size,
      createdAt: 1,
    } satisfies ArtifactMetadata
  }) as typeof conversationsApi.uploadArtifact
  conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
    submits.push({ id, payload })
    if (opts?.submitGate) await opts.submitGate
    return { submissionId: 's1' }
  }) as unknown as typeof conversationsApi.submitInput
  return {
    uploads,
    submits,
    restore: () => {
      conversationsApi.uploadArtifact = origUpload
      conversationsApi.submitInput = origSubmit
    },
  }
}

test('upload completion syncs the live draft: stale snapshot text never flows back after the await; the next send carries full text and attachments', async () => {
  const gate = deferred<void>()
  const api = stubApi({ uploadGate: gate.promise })
  const app = await mountComposer(makeStore().store)
  try {
    await type(app.ta(), 'hello')
    await paste(app.ta(), [testFile()])
    await type(app.ta(), 'hello world')
    await act(async () => gate.resolve())
    await flushAct()
    assert.equal(app.chips().length, 1)
    assert.equal(readComposerText(app.ta()), 'hello world')
    await enter(app.ta())
    assert.equal(api.submits.length, 1)
    assert.equal(api.submits[0]!.id, 1)
    assert.deepEqual(
      {
        text: api.submits[0]!.payload.text,
        origin: api.submits[0]!.payload.origin,
        attachments: api.submits[0]!.payload.attachments,
      },
      { text: 'hello world', origin: 'human', attachments: ['art-1'] },
    )
  } finally {
    api.restore()
    app.unmount()
  }
})

test('switching A -> B mid-upload: the upload stays bound to A and never leaks attachments into B', async () => {
  const gate = deferred<void>()
  const api = stubApi({ uploadGate: gate.promise })
  const app = await mountComposer(makeStore().store)
  try {
    await type(app.ta(), 'a 草稿')
    await paste(app.ta(), [testFile()])
    await app.show('composer-2', convB)
    assert.equal(readComposerText(app.ta()), '')
    await act(async () => gate.resolve())
    await flushAct()
    assert.deepEqual(api.uploads, [{ id: 1, name: '笔记.txt' }])
    assert.equal(app.chips().length, 0)
    assert.equal(readComposerText(app.ta()), '')
    await type(app.ta(), 'b 草稿')
    await enter(app.ta())
    assert.equal(api.submits.length, 1)
    assert.equal(api.submits[0]!.id, 2)
    assert.equal(api.submits[0]!.payload.text, 'b 草稿')
    assert.equal(api.submits[0]!.payload.attachments, undefined)
  } finally {
    api.restore()
    app.unmount()
  }
})

test('switching A -> B mid-send: the submit lands on A only; B draft stays unpolluted by A write-backs', async () => {
  const gate = deferred<void>()
  const api = stubApi({ submitGate: gate.promise })
  const sending: boolean[] = []
  const app = await mountComposer(makeStore().store, (s) => sending.push(s))
  try {
    await type(app.ta(), 'msg-a')
    await enter(app.ta())
    assert.deepEqual(sending, [true])
    await app.show('composer-2', convB)
    await act(async () => gate.resolve())
    await flushAct()
    assert.equal(api.submits.length, 1)
    assert.equal(api.submits[0]!.id, 1)
    assert.equal(api.submits[0]!.payload.text, 'msg-a')
    assert.deepEqual(sending, [true, false])
    assert.equal(readComposerText(app.ta()), '')
    assert.equal(app.chips().length, 0)
  } finally {
    api.restore()
    app.unmount()
  }
})

test('after switching A -> B the B draft is fresh: prefill lands normally; onlyIfEmpty refusals never leak A residue', async () => {
  const api = stubApi()
  const { store, notices: readNotices } = makeStore()
  const app = await mountComposer(store)
  try {
    await type(app.ta(), 'a 草稿')
    await app.show('composer-2', convB)
    assert.equal(readComposerText(app.ta()), '')
    await app.show('composer-2', convB, { text: 'B 引导词', tick: 1, onlyIfEmpty: true })
    await flushAct()
    assert.equal(readComposerText(app.ta()), 'B 引导词')
    await app.show('composer-2', convB, { text: '另一个引导词', tick: 2, onlyIfEmpty: true })
    await flushAct()
    assert.equal(readComposerText(app.ta()), 'B 引导词')
    const notices = readNotices()
    assert.equal(notices.length, 1)
    assert.deepEqual(notices[0]!.target, { kind: 'conversation', conversationId: 2 })
    assert.match(String(notices[0]!.title), /Handle the current draft before picking a starter/)
    await app.show('composer-1', convA)
    assert.equal(readComposerText(app.ta()), '')
    assert.equal(app.chips().length, 0)
  } finally {
    api.restore()
    app.unmount()
  }
})

test('the env-bar block state never loops on unrelated re-renders: the blocker callback outlet keeps a stable identity', async () => {
  const api = stubApi()
  const app = await mountComposer(makeStore({ detail: true }).store)
  try {
    const envBar = app.host.querySelector('.composer-env-bar')!
    assert.notEqual(envBar, null)
    const cwdInput = envBar.querySelector<HTMLInputElement>('input[aria-label="Conversation working directory"]')!
    await actType(cwdInput, '/tmp/work')
    await flushAct()
    assert.equal(app.host.querySelector<HTMLButtonElement>('button.btn-send')!.disabled, true)
    await type(app.ta(), 'hello')
    await type(app.ta(), 'hello world')
    assert.equal(app.host.querySelector<HTMLButtonElement>('button.btn-send')!.disabled, true)
    await actKey(cwdInput, 'Escape')
    await flushAct()
    assert.equal(app.host.querySelector<HTMLButtonElement>('button.btn-send')!.disabled, false)
  } finally {
    api.restore()
    app.unmount()
  }
})

test('unrelated re-renders while the slash popover is open never re-bind its global keyboard listeners (boundary callback identities stay stable)', async () => {
  const gate = deferred<void>()
  const api = stubApi({ uploadGate: gate.promise })
  const originalAdd = window.addEventListener.bind(window)
  let keydownAdds = 0
  ;(window as unknown as Record<string, unknown>).addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (type === 'keydown') keydownAdds += 1
    return originalAdd(type, listener, options)
  } as unknown as typeof window.addEventListener
  const app = await mountComposer(makeStore().store)
  try {
    keydownAdds = 0
    await type(app.ta(), '/')
    assert.notEqual(app.slashPopover(), null)
    assert.equal(keydownAdds, 1)
    await paste(app.ta(), [testFile()])
    await flushAct()
    assert.equal(keydownAdds, 1)
    await act(async () => gate.resolve())
    await flushAct()
  } finally {
    ;(window as unknown as Record<string, unknown>).addEventListener = originalAdd as unknown as typeof window.addEventListener
    api.restore()
    app.unmount()
  }
})
