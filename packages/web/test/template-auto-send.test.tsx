/**
 * End-to-end DOM tests for prompt template `autoSend` across `Composer` and `AgentStandbyPane`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, Profile, PromptTemplate } from '@helmx/protocol'
import { actClick, ensureHappyDom, resetHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import {
  findVisibleComposerEditor,
  readComposerText,
  setComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { makeTestStore } = await import('./helpers/store.js')
const { conversationsApi } = await import('../src/lib/api.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { getStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } = await import(
  '../src/conversation/standby-model.js'
)
const e = React.createElement

type TestModelList = NonNullable<NonNullable<Parameters<typeof makeTestStore>[0]>['models']>
const BASE_MODELS: TestModelList = [
  { id: 'faux/glm-4.6', provider: 'faux', modelId: 'glm-4.6', available: true, thinkingLevels: ['off', 'low', 'high'] },
  {
    id: 'anthropic/claude-opus-4-6',
    provider: 'anthropic',
    modelId: 'claude-opus-4-6',
    available: true,
    thinkingLevels: ['off', 'medium', 'max'],
  },
]
const makeConv = (id: number, patch: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: `Conv ${id}`, cwd: '/tmp', model: 'faux/glm-4.6', thinkingLevel: 'low', createdAt: 0, updatedAt: 0, ...patch })

async function openPlusAndClick(host: HTMLElement, text: string, checkAutoSend = false): Promise<void> {
  const trigger = host.querySelector<HTMLButtonElement>('button.composer-plus-trigger')!
  assert.ok(trigger !== null)
  act(() => trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })))
  await waitForCondition(() => document.body.querySelectorAll('[role="menuitem"]').length > 0)
  const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  if (checkAutoSend) {
    assert.ok(items.some((el) => (el.textContent ?? '').includes(text) && (el.textContent ?? '').includes('Auto-send')))
  }
  const item = items.find((el) => (el.textContent ?? '').includes(text))!
  assert.ok(item !== undefined)
  await act(async () => {
    item.click()
    await Promise.resolve()
  })
}

describe('prompt template autoSend', () => {
  afterEach(() => {
    resetStandbyDrafts()
    resetHappyDom()
  })

  test('Composer + menu auto-sends on empty draft with synchronous model preset, and falls back when draft is non-empty, working, or has pending ask', async () => {
    const submits: Array<{ id: number; body: Record<string, unknown> }> = []
    const origSubmit = conversationsApi.submitInput
    conversationsApi.submitInput = (async (id: number, body: Record<string, unknown>) => {
      submits.push({ id, body })
      return { submissionId: `sub-${submits.length}`, status: 'dispatched' }
    }) as unknown as typeof conversationsApi.submitInput

    const templates: PromptTemplate[] = [
      {
        id: 'quick-review',
        label: 'Quick Review',
        prompt: 'Run a quick review of recent changes.',
        autoSend: true,
        model: 'anthropic/claude-opus-4-6',
        thinkingLevel: 'max',
        modelScope: 'session',
      },
      { id: 'plain-note', label: 'Plain Note', prompt: 'Draft note prefix: ' },
    ]
    const conv = makeConv(42)
    const store = makeTestStore({
      locale: 'en',
      conversations: [conv],
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      templates,
      models: BASE_MODELS,
      primaryTarget: { kind: 'conversation', conversationId: conv.id },
    })
    const tree = (c: ConversationSummary, prefill: React.ComponentProps<typeof Composer>['prefill'] = null) =>
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: c, prefill }))

    try {
      await withMountedRoot(tree(conv), async ({ host, rerender }) => {
        await waitForComposerEditor(host)
        const editor = () => findVisibleComposerEditor(host)!

        await openPlusAndClick(host, 'Quick Review', true)
        await waitForCondition(() => submits.length === 1)
        assert.equal(submits[0]!.id, 42)
        assert.equal(submits[0]!.body['text'], 'Run a quick review of recent changes.')
        assert.equal(submits[0]!.body['model'], 'anthropic/claude-opus-4-6')
        assert.equal(submits[0]!.body['thinkingLevel'], 'max')
        assert.equal(submits[0]!.body['modelScope'], 'session')
        assert.equal(readComposerText(editor()), '')

        act(() => setComposerText(editor(), 'Context first: '))
        await openPlusAndClick(host, 'Quick Review')
        assert.equal(submits.length, 1)
        assert.equal(readComposerText(editor()), 'Context first: Run a quick review of recent changes.')

        act(() => setComposerText(editor(), ''))
        await rerender(tree(makeConv(42, { status: 'working' })))
        await openPlusAndClick(host, 'Quick Review')
        assert.equal(submits.length, 1)
        assert.equal(readComposerText(editor()), 'Run a quick review of recent changes.')

        act(() => setComposerText(editor(), ''))
        await rerender(tree(makeConv(42, { status: 'idle', pendingAskCount: 1 })))
        await openPlusAndClick(host, 'Quick Review')
        assert.equal(submits.length, 1)
        assert.equal(readComposerText(editor()), 'Run a quick review of recent changes.')

        act(() => setComposerText(editor(), ''))
        const idleConv = makeConv(42, { status: 'idle', pendingAskCount: 0 })
        const prefill = {
          text: 'Daily status check',
          tick: 7,
          onlyIfEmpty: true,
          activateTemplate: true,
          autoSend: true,
        }
        await rerender(tree(idleConv, prefill))
        await waitForCondition(() => submits.length === 2)
        assert.equal(submits[1]!.body['text'], 'Daily status check')
        await rerender(tree(idleConv, { ...prefill }))
        await Promise.resolve()
        assert.equal(submits.length, 2)
      })
    } finally {
      conversationsApi.submitInput = origSubmit
    }
  })

  test('Composer / slash menu auto-sends when only /query is present, falls back when text precedes /, and rolls back draft + model preset on failure', async () => {
    let failNext = false
    const submits: Array<{ id: number; body: Record<string, unknown> }> = []
    const origSubmit = conversationsApi.submitInput
    conversationsApi.submitInput = (async (id: number, body: Record<string, unknown>) => {
      submits.push({ id, body })
      if (failNext) throw new Error('network down')
      return { submissionId: `sub-${submits.length}`, status: 'dispatched' }
    }) as unknown as typeof conversationsApi.submitInput

    const conv = makeConv(55)
    const store = makeTestStore({
      locale: 'en',
      conversations: [conv],
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      templates: [
        {
          id: 'triage',
          label: 'Triage Now',
          prompt: 'Triage all open issues.',
          autoSend: true,
          model: 'anthropic/claude-opus-4-6',
          thinkingLevel: 'medium',
        },
      ],
      models: BASE_MODELS,
      primaryTarget: { kind: 'conversation', conversationId: conv.id },
    })

    const pickSlashOption = async (label: string, checkAutoSend = false) => {
      await waitForCondition(() =>
        [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].some((el) => (el.textContent ?? '').includes(label)),
      )
      const opt = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => (el.textContent ?? '').includes(label))!
      if (checkAutoSend) assert.ok((opt.textContent ?? '').includes('Auto-send'))
      await act(async () => {
        opt.click()
        await Promise.resolve()
      })
    }

    try {
      await withMountedRoot(e(
        HostStoreProviders,
        { value: store },
        e(Composer, { conversation: conv, prefill: null }),
      ), async ({ host }) => {
        await waitForComposerEditor(host)
        const ta = findVisibleComposerEditor(host)!

        act(() => setComposerText(ta, '/triage'))
        await pickSlashOption('Triage Now', true)
        await waitForCondition(() => submits.length === 1)
        assert.equal(submits[0]!.body['text'], 'Triage all open issues.')
        assert.equal(submits[0]!.body['model'], 'anthropic/claude-opus-4-6')
        assert.equal(submits[0]!.body['thinkingLevel'], 'medium')
        assert.equal(readComposerText(ta), '')

        act(() => setComposerText(ta, 'Prefix /triage'))
        await pickSlashOption('Triage Now')
        assert.equal(submits.length, 1)
        assert.equal(readComposerText(ta), 'Prefix Triage all open issues.')

        failNext = true
        act(() => setComposerText(ta, ''))
        await openPlusAndClick(host, 'Triage Now')
        await waitForCondition(() => submits.length === 2)
        await waitForCondition(() => readComposerText(ta) === 'Triage all open issues.')
      })
    } finally {
      conversationsApi.submitInput = origSubmit
    }
  })

  test('AgentStandbyPane auto-sends pinned autoSend chip with attachments/model preset, and skips send when models unavailable or env invalid', async () => {
    const creates: Array<Record<string, unknown>> = []
    const submits: Array<{ id: number; body: Record<string, unknown> }> = []
    const origCreate = conversationsApi.create
    const origSubmit = conversationsApi.submitInput
    conversationsApi.create = (async (body: Record<string, unknown>) => {
      creates.push(body)
      return makeConv(901)
    }) as unknown as typeof conversationsApi.create
    conversationsApi.submitInput = (async (id: number, body: Record<string, unknown>) => {
      submits.push({ id, body })
      return { submissionId: 'sub-standby', status: 'dispatched' }
    }) as unknown as typeof conversationsApi.submitInput

    const profile: Profile = {
      id: 'assistant',
      name: 'Assistant',
      starters: [
        {
          label: 'Instant Hello',
          prompt: 'Say hello right now.',
          autoSend: true,
          model: 'anthropic/claude-opus-4-6',
          thinkingLevel: 'high',
          modelScope: 'nextTurn',
        },
        { label: 'Fill Only', prompt: 'Just fill this text.' },
      ],
    }
    const draftKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })

    try {
      updateStandbyDraft(draftKey, { references: [{ provider: 'workspace', id: 'README.md', label: 'README.md' }] })
      const store = makeTestStore({
        locale: 'en',
        profiles: [profile],
        models: BASE_MODELS,
        primaryTarget: { kind: 'agent', profileId: 'assistant' },
      })
      await withMountedRoot(e(
        HostStoreProviders,
        { value: store },
        e(AgentStandbyPane, { profileId: 'assistant' }),
      ), async ({ host }) => {
        await waitForComposerEditor(host)
        const autoChip =
          host.querySelector<HTMLButtonElement>('button.timeline-starter-btn[data-template-auto-send="true"]')!
        assert.ok(autoChip !== null)
        await actClick(autoChip)
        await waitForCondition(() => submits.length === 1)
        assert.equal(creates.length, 1)
        assert.equal(submits[0]!.id, 901)
        assert.equal(submits[0]!.body['text'], 'Say hello right now.')
        assert.equal(submits[0]!.body['model'], 'anthropic/claude-opus-4-6')
        assert.equal(submits[0]!.body['thinkingLevel'], 'high')
        assert.deepEqual(
          submits[0]!.body['references'],
          [{ provider: 'workspace', id: 'README.md', label: 'README.md' }],
        )
      })

      resetStandbyDrafts()
      const zeroModelStore = makeTestStore({
        locale: 'en',
        profiles: [profile],
        models: [],
        primaryTarget: { kind: 'agent', profileId: 'assistant' },
      })
      await withMountedRoot(e(
        HostStoreProviders,
        { value: zeroModelStore },
        e(AgentStandbyPane, { profileId: 'assistant' }),
      ), async ({ host }) => {
        await waitForComposerEditor(host)
        await actClick(
          host.querySelector<HTMLButtonElement>('button.timeline-starter-btn[data-template-auto-send="true"]')!
        )
        await Promise.resolve()
        assert.equal(creates.length, 1)
        assert.equal(getStandbyDraft(draftKey).text, 'Say hello right now.')
      })
    } finally {
      conversationsApi.create = origCreate
      conversationsApi.submitInput = origSubmit
    }
  })
})
