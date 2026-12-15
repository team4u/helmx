/**
 * Agent standby pane commands, coordinate drafts, locking, logout epoch release,
 * file-input boundary, slash popovers and composer completer tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { COMPOSER_TOOLBAR_SLOT, type ComposerToolbarSlotProps } from '@helmx/protocol'
import { patchCompletionQueryDebounceMs } from '../src/conversation/composer-completion-model.js'
import { getStandbyDraft, standbyDraftKey } from '../src/conversation/standby-model.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import {
  actClick,
  actKey,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  flushMicrotasks,
  waitForCondition,
} from './helpers/dom-harness.js'
import { makePlugin as baseMakePlugin } from './helpers/fixtures.js'
const makePlugin = (overrides: Parameters<typeof baseMakePlugin>[0]) =>
  baseMakePlugin(overrides) as unknown as Record<string, unknown>
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import {
  MAIN_LABEL,
  dropFiles,
  hasNotice,
  makeGate,
  mountStandbyApp,
  mountStandbyPane,
  pressEnter,
  readInputText,
  resetStandbyHarness,
  settle,
  standbyState as state,
  textarea,
  typeInto,
} from './helpers/standby-app-harness.js'

ensureHappyDom()
const { useComposerCommand } = await import('@helmx/plugin-client')

const e = React.createElement
const MAIN_SEL = `textarea.composer-textarea[aria-label="${MAIN_LABEL}"]`

const typeText = (el: HTMLTextAreaElement, text: string) => {
  act(() => {
    typeInto(el, text)
  })
}

const sendEnter = async (el: HTMLTextAreaElement, count = 1) => {
  for (let i = 0; i < count; i += 1) {
    await act(async () => {
      pressEnter(el)
    })
  }
}

async function openStandbyTarget(
  store: Awaited<ReturnType<typeof mountStandbyPane>>,
  target: Parameters<typeof store.actions.openTarget>[0],
  selector = MAIN_SEL,
) {
  await act(async () => {
    store.actions.openTarget(target)
  })
  await settle()
  return waitForComposerEditor(document, selector)
}

async function dispatchFileInput(files: unknown[]) {
  const fileInput = document.querySelector<HTMLInputElement>('.agent-standby-pane input[type=file]')
  assert.ok(fileInput, 'the hidden file input exists')
  await act(async () => {
    Object.defineProperty(fileInput, 'files', { configurable: true, get: () => files })
    fileInput.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await settle()
}

describe('agent-standby-commands', () => {
  afterEach(() => {
    resetStandbyHarness(true)
  })

  test('real-conversation Composer /new: enters standby inheriting environment, no reset, no create', async () => {
    await mountStandbyApp('#/c/1')
    const input = await waitForComposerEditor(document, 'textarea.composer-textarea[aria-label="Type a message"]')
    assert.ok(input)
    typeText(input, '/new')
    await sendEnter(input)
    await flushMacrotask(0)
    await sendEnter(input)
    await waitForCondition(() => window.location.hash.startsWith('#/a/assistant'))
    assert.equal(window.location.hash, `#/a/assistant?cwd=${encodeURIComponent('/tmp')}`)
    assert.equal(state.resetCalls.length, 0)
    assert.equal(state.createCalls.length, 0)
  })

  test('standby management commands: /new clears draft; /clear notices conversation required', async () => {
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    typeText(input, '/new')
    await sendEnter(input, 2)
    await settle()
    assert.equal(state.createCalls.length, 0)
    assert.equal(state.submitCalls.length, 0)
    assert.equal(readInputText(input), '')

    typeText(input, '/clear')
    await sendEnter(input, 2)
    await settle()
    assert.equal(state.createCalls.length, 0)
    assert.equal(state.submitCalls.length, 0)
    assert.equal(readInputText(input), '/clear')
    assert.ok(hasNotice(store, 'requires an existing conversation'))
  })

  test('same Profile at different remote coordinates: drafts isolate per coordinate and old draft preserved', async () => {
    const store = await mountStandbyPane({
      kind: 'agent',
      profileId: 'assistant',
      nodeId: 'remote-1',
      cwd: '/remote/work',
    })
    typeText(textarea(MAIN_LABEL), 'r1 草稿')
    const r2 = await openStandbyTarget(
      store,
      { kind: 'agent', profileId: 'assistant', nodeId: 'remote-2', cwd: '/remote/work2' },
    )
    assert.equal(readInputText(r2), '')
    typeText(r2, 'r2 草稿')
    await sendEnter(r2)
    await waitForCondition(() => state.createCalls.length === 1)
    assert.deepEqual(state.createCalls[0], { profileId: 'assistant', nodeId: 'remote-2', cwd: '/remote/work2' })

    await openStandbyTarget(store, { kind: 'agent', profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' })
    assert.equal(readInputText(textarea(MAIN_LABEL)), 'r1 草稿')
  })

  test('switching environment mid-send: no navigation hijack, no draft cross-talk, background notice', async () => {
    state.createGate = makeGate()
    const store = await mountStandbyPane({
      kind: 'agent',
      profileId: 'assistant',
      nodeId: 'remote-1',
      cwd: '/remote/work',
    })
    const r1 = textarea(MAIN_LABEL)
    typeText(r1, 'r1 在途')
    await sendEnter(r1)
    const r2 = await openStandbyTarget(
      store,
      { kind: 'agent', profileId: 'assistant', nodeId: 'remote-2', cwd: '/remote/work2' },
    )
    assert.equal(readInputText(r2), '')
    await act(async () => {
      state.createGate!.resolve()
    })
    await waitForCondition(() => state.submitCalls.length === 1 && hasNotice(store, 'Sent and conversation created'))
    assert.equal(state.submitCalls.length, 1)
    assert.equal((state.createCalls[0] as { nodeId?: string }).nodeId, 'remote-1')
    assert.deepEqual(
      store.getPrimaryTarget(),
      { kind: 'agent', profileId: 'assistant', nodeId: 'remote-2', cwd: '/remote/work2' },
    )
    assert.ok(hasNotice(store, 'Sent and conversation created'))
  })

  test('restore defaults (no conflict): text moves to default environment and URL params removed', async () => {
    const store = await mountStandbyPane({
      kind: 'agent',
      profileId: 'assistant',
      nodeId: 'remote-1',
      cwd: '/remote/work',
    })
    typeText(textarea(MAIN_LABEL), '跟随正文')
    await actClick(buttonByText(document, /^Restore defaults$/))
    await settle()
    await waitForComposerEditor(document, MAIN_SEL)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
    assert.equal(readInputText(textarea(MAIN_LABEL)), '跟随正文')
    assert.ok(document.body.textContent?.includes('Default environment'))
  })

  test('restore defaults (target holds draft): never overwrites and preserves source draft', async () => {
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    typeText(textarea(MAIN_LABEL), '默认坐标已有草稿')
    await openStandbyTarget(store, { kind: 'agent', profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' })
    assert.equal(readInputText(textarea(MAIN_LABEL)), '')
    typeText(textarea(MAIN_LABEL), 'r1 正文')

    await actClick(buttonByText(document, /^Restore defaults$/))
    await settle()
    await waitForComposerEditor(document, MAIN_SEL)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
    assert.ok(hasNotice(store, 'The default environment already has another draft'))
    assert.equal(readInputText(textarea(MAIN_LABEL)), '默认坐标已有草稿')

    await openStandbyTarget(store, { kind: 'agent', profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' })
    assert.equal(readInputText(textarea(MAIN_LABEL)), 'r1 正文')
  })

  test('anchored configuration: starting env stays locked, model remains patchable in place, empty retry is disabled, and Start over / SSE progress release the anchor', async () => {
    state.modelsOverride = {
      models: [
        { provider: 'faux', modelId: 'glm-4.6', available: true },
        { provider: 'anthropic', modelId: 'claude-opus-4-6', available: true },
      ],
      thinkingLevels: {
        'faux/glm-4.6': ['off', 'low', 'high'],
        'anthropic/claude-opus-4-6': ['off', 'high'],
      },
      defaultModel: 'faux/glm-4.6',
    }
    state.submitFailures = 1
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    typeText(input, '首发锚定')
    await sendEnter(input)
    await waitForCondition(() => document.body.textContent?.includes('Conversation #9 created') === true)
    assert.ok(document.body.textContent?.includes('Conversation #9 created'))
    assert.equal(buttonByText(document, /^Custom$/).disabled, true, 'starting env stays locked once created')
    const modelBtn = document.querySelector<HTMLButtonElement>('button.composer-model-button')!
    assert.equal(modelBtn.disabled, false, 'model picker stays enabled so user can fix model errors without deadlock')

    // Clearing text disables Retry button (no silent invalid no-op)
    typeText(input, '')
    await settle()
    const retryBtn = document.querySelector<HTMLButtonElement>('.agent-standby-error button:not([aria-label="Close"])')!
    assert.ok(retryBtn !== null)
    assert.equal(retryBtn.disabled, true, 'Retry disables when draft has no content')

    // Changing model while anchored patches conversation #9 immediately and clears stale error
    await actClick(modelBtn)
    await settle()
    const opusMain = [...document.body.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) =>
      b.textContent?.includes('claude-opus-4-6'),
    )!
    assert.ok(opusMain !== undefined)
    await actClick(opusMain)
    await waitForCondition(() => state.patchCalls.length === 1)
    assert.deepEqual(state.patchCalls[0], { id: 9, body: { model: 'anthropic/claude-opus-4-6' } })
    assert.ok(document.querySelector('.agent-standby-error') === null, 'switching model clears stale send error')

    typeText(input, '（已修正）')
    await sendEnter(input)
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.equal(state.createCalls.length, 1)
    assert.equal(state.submitCalls.length, 2)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  })

  test('anchored standby escape hatches: Start over, /new, and SSE progressed/deleted conversation detach the stale anchor', async () => {
    state.submitFailures = 2
    await mountStandbyApp('#/a/assistant')
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    typeText(input, '锚定后重新开始')
    await sendEnter(input)
    await waitForCondition(() => document.querySelector('.agent-standby-anchored') !== null)
    assert.equal(getStandbyDraft(key).conversationId, 9)

    // 1. Start over releases anchor while preserving authored text
    await actClick(buttonByText(document, /^Start over$/))
    await settle()
    assert.equal(getStandbyDraft(key).conversationId, undefined)
    assert.ok(document.querySelector('.agent-standby-anchored') === null)
    assert.equal(readInputText(input), '锚定后重新开始')

    // 2. Re-anchor (#10), then /new clears both text and conversationId
    await sendEnter(input)
    await waitForCondition(() => getStandbyDraft(key).conversationId === 10)
    typeText(input, '/new')
    await sendEnter(input, 2)
    await settle()
    assert.equal(getStandbyDraft(key).conversationId, undefined)
    assert.equal(getStandbyDraft(key).text, '')
    assert.ok(document.querySelector('.agent-standby-anchored') === null)

    // 3. Re-anchor (#11), then SSE reports #11 progressed elsewhere -> auto-detaches stale anchor
    state.submitFailures = 1
    typeText(input, '别处已回复')
    await sendEnter(input)
    await waitForCondition(() => getStandbyDraft(key).conversationId === 11)
    typeText(input, '')
    await settle()
    const created11 = state.conversations.find((c) => c.id === 11)!
    assert.ok(created11 !== undefined)
    await act(async () => {
      const { sendStandbySseEvent } = await import('./helpers/standby-app-harness.js')
      sendStandbySseEvent({
        type: 'conversation.upsert',
        conversation: { ...created11, completionSeq: 1, title: '认识Helmx个人助理' },
      })
    })
    await waitForCondition(() => document.querySelector('.agent-standby-anchored') === null)
    assert.equal(getStandbyDraft(key).conversationId, undefined)
    assert.ok(document.querySelector('.agent-standby-error') === null)
  })

  test('logout during create wait: releases draft and voids in-flight response', async () => {
    state.createGate = makeGate()
    await mountStandbyApp('#/a/assistant')
    typeText(textarea(MAIN_LABEL), '将被释放')
    await sendEnter(textarea(MAIN_LABEL))
    await act(async () => {
      window.dispatchEvent(new Event('helmx:unauthorized'))
    })
    await settle()
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    assert.equal(getStandbyDraft(key).text, '')
    await act(async () => {
      state.createGate!.resolve()
    })
    await flushMicrotasks()
    await flushMacrotask(0)
    assert.equal(state.createCalls.length, 1)
    assert.equal(state.submitCalls.length, 0)
    assert.equal(getStandbyDraft(key).conversationId, undefined)
    assert.equal(getStandbyDraft(key).text, '')
    assert.ok(!document.body.textContent?.includes('Sent and conversation created'))
  })

  test('logout during upload wait: no submit or attachment revival after re-login', async () => {
    state.uploadGate = makeGate()
    await mountStandbyApp('#/a/assistant')
    const box = document.querySelector<HTMLElement>('.agent-standby-pane .composer-box')!
    await act(async () => {
      dropFiles(box, [new File(['hi'], 'wait.txt', { type: 'text/plain' })])
    })
    await settle()
    typeText(textarea(MAIN_LABEL), '上传中释放')
    await sendEnter(textarea(MAIN_LABEL))
    await waitForCondition(() => state.uploadStarted)
    await act(async () => {
      window.dispatchEvent(new Event('helmx:unauthorized'))
    })
    await settle()
    await act(async () => {
      state.uploadGate!.resolve()
    })
    await flushMicrotasks()
    await flushMacrotask(0)
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    assert.equal(state.submitCalls.length, 0)
    assert.equal(getStandbyDraft(key).uploaded.length, 0)
    assert.equal(getStandbyDraft(key).text, '')
  })

  test('fake-File injection rejected at boundary; subsequent send still completes', async () => {
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    await dispatchFileInput([{ name: 'fake-attach.txt', size: 20, type: 'text/plain' }])
    assert.ok(hasNotice(store, 'Unsupported attachment source'))
    assert.equal(document.querySelectorAll('.attachment-chip').length, 0)

    const input = textarea(MAIN_LABEL)
    typeText(input, '伪附件被拒后的正常首发')
    await sendEnter(input)
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.equal(state.createCalls.length, 1)
    assert.equal(state.uploadCalls.length, 0)
    assert.equal(state.submitCalls.length, 1)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  })

  test('real File through input change path: create -> upload -> submit -> navigate', async () => {
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    await dispatchFileInput([new File(['real input content'], 'real-input.txt', { type: 'text/plain' })])
    assert.ok(document.body.textContent?.includes('real-input.txt'))
    assert.equal(state.uploadCalls.length, 0)

    const input = textarea(MAIN_LABEL)
    typeText(input, '真实文件首发')
    await sendEnter(input)
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual(state.uploadCalls, [{ id: 9, name: 'real-input.txt' }])
    assert.deepEqual((state.submitCalls[0]!.body as { attachments?: string[] }).attachments, ['art-1'])
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  })

  test('draft-state /: pops builtin commands, Profile-filtered skills and global plugin commands', async () => {
    state.profiles = [
      { id: 'assistant', name: '个人助理', skills: ['review', 'herdr-tool'] },
      { id: 'coder', name: '编码专员', skills: [] },
    ]
    state.skills = [
      { id: 'review', name: '代码审查', references: [] },
      { id: 'tally', name: '记账汇总', references: [] },
      { id: 'herdr-tool', name: '终端工具', managedByPlugin: 'builtin:herdr', references: [] },
    ]
    state.plugins = [
      makePlugin({ id: 'builtin:mentions', name: 'mentions', enabled: true }),
      makePlugin({ id: 'builtin:herdr', name: 'herdr', enabled: false }),
      makePlugin({ id: 'p1', name: 'p1', enabled: true, actions: ['ping'] }),
    ]
    state.ui = [
      {
        pluginId: 'p1',
        surface: 'commandPalette',
        spec: { id: 'ping', title: '全局诊断', slash: 'ping', description: '全局斜杠命令', actionId: 'ping' },
      },
      {
        pluginId: 'p1',
        surface: 'commandPalette',
        spec: { id: 'scoped', title: '仅工作流会话', slash: 'wf-only', actionId: 'ping', scope: { tags: ['worker'] } },
      },
    ]

    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    typeText(input, '/')
    await settle()

    const popover = document.querySelector<HTMLElement>('.agent-standby-pane .composer-popover')
    assert.ok(popover)
    const text = popover.textContent ?? ''
    for (const re of [/\/new/, /\/clear/, /\/compact/, /\/skill:review/, /\/ping/]) assert.match(text, re)
    for (const re of [/\/skill:tally/, /\/skill:herdr-tool/, /\/wf-only/]) assert.doesNotMatch(text, re)

    await actKey(input, 'Escape')
    assert.ok(document.querySelector('.agent-standby-pane .composer-popover') === null)
    assert.equal(state.createCalls.length, 0)

    const coderInput = await openStandbyTarget(
      store,
      { kind: 'agent', profileId: 'coder' },
      'textarea.composer-textarea[aria-label="Type the first message to 编码专员"]',
    )
    typeText(coderInput, '/')
    await settle()
    const coderPopover = document.querySelector<HTMLElement>('.agent-standby-pane .composer-popover')
    assert.ok(coderPopover)
    assert.doesNotMatch(coderPopover.textContent ?? '', /skill:/)
  })

  test('draft-state / filter and skill write-back: IME safe, replaces only trigger token', async () => {
    state.skills = [
      { id: 'review', name: '代码审查', references: [] },
      { id: 'tally', name: '记账汇总', references: [] },
    ]
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)

    typeText(input, 'src/index')
    await settle()
    assert.ok(document.querySelector('.agent-standby-pane .composer-popover') === null)

    typeText(input, '请执行 /rev')
    await settle()
    const popover = document.querySelector<HTMLElement>('.agent-standby-pane .composer-popover')
    assert.ok(popover)
    assert.match(popover.textContent ?? '', /\/skill:review/)
    assert.doesNotMatch(popover.textContent ?? '', /\/skill:tally/)

    await act(async () => {
      input.dispatchEvent(new Event('compositionstart', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }))
      input.dispatchEvent(new Event('compositionend', { bubbles: true }))
    })
    assert.equal(readInputText(input), '请执行 /rev')
    assert.ok(document.querySelector('.agent-standby-pane .composer-popover'))

    await sendEnter(input)
    await settle()
    assert.equal(readInputText(input), '请执行 /skill:review ')
    assert.ok(document.querySelector('.agent-standby-pane .composer-popover') === null)
    assert.equal(state.createCalls.length, 0)

    typeText(input, '请执行 /skill:review 检查变更')
    await sendEnter(input)
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.equal(state.createCalls.length, 1)
    assert.equal(state.submitCalls[0]!.body.text, '请执行 /skill:review 检查变更')
  })

  test('draft-state plugin slash commands: execute without creating conv; failures keep draft', async () => {
    state.plugins = [makePlugin({ id: 'p1', name: 'p1', enabled: true, actions: ['ping'] })]
    state.ui = [
      {
        pluginId: 'p1',
        surface: 'commandPalette',
        spec: { id: 'ping', title: '诊断探针', slash: 'ping', actionId: 'ping', input: { source: 'standby' } },
      },
    ]

    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    typeText(input, '草稿前缀 /pi')
    await settle()
    assert.ok(document.querySelector('.agent-standby-pane .composer-popover'))

    await sendEnter(input)
    await waitForCondition(() => state.actionCalls.length === 1)
    assert.equal(state.actionCalls[0]!.pluginId, 'p1')
    assert.equal(state.actionCalls[0]!.actionId, 'ping')
    assert.deepEqual(state.actionCalls[0]!.body, { input: { source: 'standby' } })
    assert.ok(document.querySelector('.agent-standby-pane .composer-popover') === null)
    assert.equal(readInputText(input), '草稿前缀 ')
    assert.equal(state.createCalls.length, 0)

    state.actionError = 'plugin offline'
    typeText(input, '/ping')
    await settle()
    await actKey(input, 'Escape')
    await sendEnter(input)
    await waitForCondition(() => state.actionCalls.length === 2)
    assert.equal(readInputText(input), '/ping')
    assert.ok(hasNotice(store, 'Command failed: /ping'))
    assert.equal(state.createCalls.length, 0)
  })

  test('draft-state plugin slash commands: optimistic clear, banner + spinner, rollback on failure', async () => {
    state.plugins = [makePlugin({ id: 'p1', name: 'p1', enabled: true, actions: ['ping'] })]
    state.ui = [
      {
        pluginId: 'p1',
        surface: 'commandPalette',
        spec: { id: 'ping', title: '诊断探针', slash: 'ping', actionId: 'ping' },
      },
    ]
    const gate = makeGate()
    state.actionGate = gate

    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    typeText(input, '草稿前缀 /pi')
    await settle()
    assert.ok(document.querySelector('.agent-standby-pane .composer-popover') !== null)

    await sendEnter(input)
    await waitForCondition(() => state.actionCalls.length === 1)
    assert.equal(readInputText(input), '草稿前缀 ')
    const banner = document.querySelector('.agent-standby-pane .composer-command-banner')
    assert.ok(banner !== null)
    assert.match(banner.textContent ?? '', /\/ping/)
    const sendBtn = document.querySelector<HTMLButtonElement>('.agent-standby-pane button.btn-send')
    assert.ok(sendBtn !== null)
    assert.equal(sendBtn.disabled, true)
    assert.ok(sendBtn.querySelector('.spin-slow') !== null)

    gate.resolve()
    await waitForCondition(() => document.querySelector('.agent-standby-pane .composer-command-banner') === null)

    const failGate = makeGate()
    state.actionGate = failGate
    state.actionError = 'plugin offline'
    typeText(input, '保留前文 /pi')
    await settle()
    await sendEnter(input)
    await waitForCondition(() => state.actionCalls.length === 2)
    assert.equal(readInputText(input), '保留前文 ')
    assert.ok(document.querySelector('.agent-standby-pane .composer-command-banner') !== null)

    failGate.resolve()
    await waitForCondition(() => document.querySelector('.agent-standby-pane .composer-command-banner') === null)
    assert.equal(readInputText(input), '保留前文 /pi')
  })

  test('draft-state @: pops mentionable profiles, carries profileId, stages ContextReference capsule on pick', async () => {
    patchCompletionQueryDebounceMs(5)
    state.plugins = [makePlugin({ id: 'builtin:mentions', name: '提及与引用', enabled: true, actions: ['list_mentionable'] })]
    state.ui = [
      {
        pluginId: 'builtin:mentions',
        surface: 'composer.completer',
        spec: {
          id: 'role-mentions',
          label: '点名角色',
          trigger: '@',
          priority: 100,
          source: { kind: 'action', actionId: 'list_mentionable' },
        },
      },
    ]
    state.actions = [
      {
        pluginId: 'builtin:mentions',
        id: 'list_mentionable',
        description: '列出可点名角色',
        idempotent: true,
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' }, conversationId: { type: 'number' }, profileId: { type: 'string' } },
          additionalProperties: false,
        },
        outputSchema: { type: 'object' },
      },
    ]
    state.actionResponse = (_pluginId, _actionId, body) => {
      const input = (body.input ?? {}) as { query?: string; profileId?: string }
      const q = (input.query ?? '').toLowerCase()
      return {
        items: [
          {
            id: 'coder',
            label: '@coder · 编码专员',
            insertText: '',
            hint: '编码协作',
            icon: 'bot',
            reference: {
              provider: 'builtin:mentions',
              id: 'profile:coder',
              label: '@coder · 编码专员',
              hint: '编码协作',
              icon: 'bot',
              target: 'agent:coder',
            },
          },
          {
            id: 'reviewer',
            label: '@reviewer · 代码评审',
            insertText: '',
            hint: '评审协作',
            icon: 'bot',
            reference: {
              provider: 'builtin:mentions',
              id: 'profile:reviewer',
              label: '@reviewer · 代码评审',
              hint: '评审协作',
              icon: 'bot',
              target: 'agent:reviewer',
            },
          },
        ].filter((c) => c.id !== input.profileId && (q === '' || c.label.toLowerCase().includes(q))),
      }
    }

    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)

    typeText(input, 'user@example.com')
    await flushMacrotask(0)
    assert.ok(document.querySelector('.composer-completion-popover') === null)
    assert.equal(state.actionCalls.length, 0)

    typeText(input, '请帮我看下代码 @co')
    await waitForCondition(() => state.actionCalls.length === 1 && document.querySelector('.composer-completion-popover') !== null)
    assert.deepEqual(state.actionCalls[0]!.body, { input: { query: 'co', profileId: 'assistant' } })

    const popover = document.querySelector<HTMLElement>('.composer-completion-popover')!
    assert.match(popover.textContent ?? '', /@coder · 编码专员/)
    assert.doesNotMatch(popover.textContent ?? '', /@reviewer/)

    await sendEnter(input)
    await settle()
    assert.equal(readInputText(input), '请帮我看下代码 ')
    assert.match(document.querySelector('.composer-file-ref-chip')?.textContent ?? '', /@coder · 编码专员/)
    assert.ok(document.querySelector('.composer-completion-popover') === null)
    assert.equal(state.createCalls.length, 0)
    assert.equal(state.submitCalls.length, 0)

    await sendEnter(input)
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.equal(state.createCalls.length, 1)
    assert.equal(state.submitCalls[0]!.body.text, '请帮我看下代码')
    assert.deepEqual(state.submitCalls[0]!.body.references, [
      {
        provider: 'builtin:mentions',
        id: 'profile:coder',
        label: '@coder · 编码专员',
        hint: '编码协作',
        icon: 'bot',
        target: 'agent:coder',
      },
    ])
  })

  test('draft-state # / :: doc source replaces cleanly; sessionDoc explicitly requires conversation', async () => {
    patchCompletionQueryDebounceMs(5)
    state.plugins = [makePlugin({ id: 'p1', name: 'p1', enabled: true })]
    state.ui = [
      {
        pluginId: 'p1',
        surface: 'composer.completer',
        spec: { id: 'tags', label: '标签', trigger: '#', source: { kind: 'doc', name: 'tags', itemsField: 'items' } },
      },
      {
        pluginId: 'p1',
        surface: 'composer.completer',
        spec: {
          id: 'sess',
          label: '会话项',
          trigger: ':',
          source: { kind: 'sessionDoc', name: 'items', itemsField: 'items' },
        },
      },
    ]
    state.docs = { 'p1/tags': { items: [{ id: 'bug', label: '#缺陷', insertText: '#缺陷 ' }] } }

    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    typeText(input, '#')
    await waitForCondition(() => (document.querySelector('.composer-completion-popover')?.textContent ?? '').includes('#缺陷'))
    assert.match(document.querySelector('.composer-completion-popover')?.textContent ?? '', /#缺陷/)
    await sendEnter(input)
    await settle()
    assert.equal(readInputText(input), '#缺陷 ')
    assert.ok(document.querySelector('.composer-completion-popover') === null)
    assert.equal(state.createCalls.length, 0)

    typeText(input, ':')
    await settle()
    assert.match(
      document.querySelector('.composer-completion-popover')?.textContent ?? '',
      /requires an existing conversation/,
    )
    await actKey(input, 'Escape')
    assert.ok(document.querySelector('.composer-completion-popover') === null)
  })

  test('draft-state /plan with useComposerCommand: toggles draftMeta, hides /title, preserves /plan <task>', async () => {
    function StandbyPlanToolbarProbe(props: ComposerToolbarSlotProps) {
      const armed =
        typeof props.draftMeta?.['builtin:plan'] === 'object' &&
        props.draftMeta['builtin:plan'] !== null &&
        (props.draftMeta['builtin:plan'] as { mode?: unknown }).mode === 'planning'
      useComposerCommand('toggle-plan', () => {
        if (!props.disabled) props.setDraftMeta?.('builtin:plan', armed ? undefined : { mode: 'planning' })
      })
      return armed ? e('span', { className: 'plan-standby-armed-probe', 'data-armed': 'true' }, 'Plan') : null
    }

    seedPluginClientModule('builtin:plan', 'index.tsx', { PlanToolbarProbe: StandbyPlanToolbarProbe })
    state.plugins = [
      makePlugin({
        id: 'builtin:plan',
        name: 'Plan Mode',
        enabled: true,
        actions: ['toggle'],
        clientHashes: { 'index.tsx': 'seeded' },
      }),
      makePlugin({ id: 'builtin:title', name: 'Title', enabled: true, actions: ['generate'] }),
    ]
    state.ui = [
      {
        pluginId: 'builtin:plan',
        surface: 'plugin.slot',
        spec: {
          id: 'plan-toolbar',
          target: COMPOSER_TOOLBAR_SLOT,
          order: 20,
          client: { module: 'index.tsx', export: 'PlanToolbarProbe' },
        },
      },
      {
        pluginId: 'builtin:plan',
        surface: 'commandPalette',
        spec: {
          id: 'toggle-plan',
          title: { en: 'Toggle Plan mode', 'zh-CN': '切换计划模式' },
          description: { en: 'Toggle read-only plan mode', 'zh-CN': '切换只读计划模式' },
          icon: 'list-tree',
          slash: 'plan',
          actionId: 'toggle',
          input: {},
          scope: { topLevelOnly: true, ownedBy: 'human' },
        },
      },
      {
        pluginId: 'builtin:title',
        surface: 'commandPalette',
        spec: {
          id: 'generate-title',
          title: 'Generate conversation title',
          slash: 'title',
          actionId: 'generate',
          input: {},
          scope: {},
        },
      },
    ]

    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)

    typeText(input, '/')
    await settle()
    const popover = document.querySelector<HTMLElement>('.agent-standby-pane .composer-popover')
    assert.ok(popover)
    const optionLabels = [...popover.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? '')
    assert.ok(optionLabels.some((label) => label.includes('/plan')))
    assert.equal(optionLabels.some((label) => label.includes('/title')), false)

    await actKey(input, 'Escape')
    assert.ok(document.querySelector('.agent-standby-pane .composer-popover') === null)

    typeText(input, '草稿前缀 /pl')
    await settle()
    await sendEnter(input)
    await settle()

    const draftKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    assert.equal(readInputText(input), '草稿前缀 ')
    assert.deepEqual(getStandbyDraft(draftKey).inputMeta, { 'builtin:plan': { mode: 'planning' } })
    assert.ok(document.querySelector('.plan-standby-armed-probe') !== null)
    assert.equal(state.actionCalls.length, 0)
    assert.equal(state.createCalls.length, 0)
    assert.ok(document.querySelector('.agent-standby-pane .composer-command-banner') === null)
    assert.equal(hasNotice(store, 'Command executed'), false)

    typeText(input, '/plan')
    await settle()
    await actKey(input, 'Escape')
    await sendEnter(input)
    await settle()
    assert.equal(readInputText(input), '')
    assert.equal(getStandbyDraft(draftKey).inputMeta, undefined)
    assert.ok(document.querySelector('.plan-standby-armed-probe') === null)
    assert.equal(state.actionCalls.length, 0)
    assert.equal(state.createCalls.length, 0)

    typeText(input, '/plan 帮我设计方案')
    await sendEnter(input)
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.equal(state.createCalls.length, 1)
    assert.equal(state.submitCalls[0]!.body.text, '/plan 帮我设计方案')
  })
})
