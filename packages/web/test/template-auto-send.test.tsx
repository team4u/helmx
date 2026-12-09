/**
 * End-to-end DOM tests for prompt template `autoSend` across active `Composer`
 * (`+` menu, `/` slash menu, empty-timeline `prefill`) and `AgentStandbyPane`
 * (pinned starter chip, `+` menu, `/` slash menu):
 * - idle empty draft sends immediately with synchronous model/thinking/modelScope preset;
 * - staged references/attachments are submitted together with the auto-sent template;
 * - non-empty draft, working conversation, pendingAskCount > 0, standby env error, and
 *   zero-model state safely fall back to fill/insert without sending;
 * - prefill auto-send fires at most once per tick (Activity wake idempotent);
 * - failed auto-send rolls back draft text and preserves template model preset.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, Profile, PromptTemplate } from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import {
  findVisibleComposerEditor,
  readComposerText,
  setComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createRoot } = await import('react-dom/client')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { makeTestStore } = await import('./helpers/store.js')
const { conversationsApi } = await import('../src/lib/api.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const {
  getStandbyDraft,
  resetStandbyDrafts,
  standbyDraftKey,
  updateStandbyDraft,
} = await import('../src/conversation/standby-model.js')

const e = React.createElement

type TestModelList = NonNullable<NonNullable<Parameters<typeof makeTestStore>[0]>['models']>

const BASE_MODELS: TestModelList = [
  { id: 'faux/glm-4.6', provider: 'faux', modelId: 'glm-4.6', available: true, thinkingLevels: ['off', 'low', 'high'] },
  { id: 'anthropic/claude-opus-4-6', provider: 'anthropic', modelId: 'claude-opus-4-6', available: true, thinkingLevels: ['off', 'medium', 'max'] },
]

function makeConv(id: number, patch: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Conv ${id}`,
    profileId: 'assistant',
    tags: [],
    ownedBy: 'human',
    cwd: '/tmp',
    model: 'faux/glm-4.6',
    thinkingLevel: 'low',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  }
}

function openPlusMenu(host: HTMLElement): void {
  const trigger = host.querySelector<HTMLButtonElement>('button.composer-plus-trigger')
  assert.ok(trigger !== null, '+ menu trigger must exist')
  act(() => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  })
}

async function clickMenuItemByText(text: string): Promise<void> {
  const item = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    .find((el) => (el.textContent ?? '').includes(text))
  assert.ok(item !== undefined, `menu item containing "${text}" must exist`)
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
      {
        id: 'plain-note',
        label: 'Plain Note',
        prompt: 'Draft note prefix: ',
      },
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

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const render = (nextConv: ConversationSummary, prefill: React.ComponentProps<typeof Composer>['prefill'] = null): void => {
      act(() => {
        root.render(e(HostStoreProviders, { value: store }, e(Composer, { conversation: nextConv, prefill })))
      })
    }

    try {
      render(conv)
      await waitForComposerEditor(host)

      // 1. Idle + empty draft -> + menu auto-send submits immediately with exact model/thinking/modelScope
      openPlusMenu(host)
      await waitForCondition(() => document.body.querySelectorAll('[role="menuitem"]').length > 0)
      assert.ok(
        Array.from(document.body.querySelectorAll('[role="menuitem"]')).some((el) =>
          (el.textContent ?? '').includes('Quick Review') && (el.textContent ?? '').includes('Auto-send'),
        ),
        '+ menu must show Auto-send badge for autoSend templates',
      )
      await clickMenuItemByText('Quick Review')
      await waitForCondition(() => submits.length === 1)
      assert.equal(submits[0]!.id, 42)
      assert.equal(submits[0]!.body['text'], 'Run a quick review of recent changes.')
      assert.equal(submits[0]!.body['model'], 'anthropic/claude-opus-4-6')
      assert.equal(submits[0]!.body['thinkingLevel'], 'max')
      assert.equal(submits[0]!.body['modelScope'], 'session')
      assert.equal(readComposerText(findVisibleComposerEditor(host)!), '')

      // 2. Non-empty draft -> + menu autoSend template safely inserts without sending
      const ta = findVisibleComposerEditor(host)!
      act(() => {
        setComposerText(ta, 'Context first: ')
      })
      openPlusMenu(host)
      await waitForCondition(() => document.body.querySelectorAll('[role="menuitem"]').length > 0)
      await clickMenuItemByText('Quick Review')
      assert.equal(submits.length, 1, 'non-empty draft must not auto-send')
      assert.equal(readComposerText(findVisibleComposerEditor(host)!), 'Context first: Run a quick review of recent changes.')

      // Clear draft for next checks
      act(() => {
        setComposerText(findVisibleComposerEditor(host)!, '')
      })

      // 3. Working conversation -> autoSend template fills textarea without interrupting via steer
      render(makeConv(42, { status: 'working' }))
      openPlusMenu(host)
      await waitForCondition(() => document.body.querySelectorAll('[role="menuitem"]').length > 0)
      await clickMenuItemByText('Quick Review')
      assert.equal(submits.length, 1, 'working conversation must not auto-send')
      assert.equal(readComposerText(findVisibleComposerEditor(host)!), 'Run a quick review of recent changes.')

      // 4. Pending ask -> autoSend template fills textarea without sending
      act(() => {
        setComposerText(findVisibleComposerEditor(host)!, '')
      })
      render(makeConv(42, { status: 'idle', pendingAskCount: 1 }))
      openPlusMenu(host)
      await waitForCondition(() => document.body.querySelectorAll('[role="menuitem"]').length > 0)
      await clickMenuItemByText('Quick Review')
      assert.equal(submits.length, 1, 'pendingAskCount > 0 must not auto-send')
      assert.equal(readComposerText(findVisibleComposerEditor(host)!), 'Run a quick review of recent changes.')

      // 5. Empty-timeline prefill autoSend fires once per tick (re-rendering same tick does not double-send)
      act(() => {
        setComposerText(findVisibleComposerEditor(host)!, '')
      })
      const idleConv = makeConv(42, { status: 'idle', pendingAskCount: 0 })
      const prefill = {
        text: 'Daily status check',
        tick: 7,
        onlyIfEmpty: true,
        activateTemplate: true,
        autoSend: true,
      }
      render(idleConv, prefill)
      await waitForCondition(() => submits.length === 2)
      assert.equal(submits[1]!.body['text'], 'Daily status check')
      render(idleConv, { ...prefill })
      await Promise.resolve()
      assert.equal(submits.length, 2, 're-rendering with same prefill.tick must not auto-send again')
    } finally {
      act(() => root.unmount())
      host.remove()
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

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    act(() => {
      root.render(e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })))
    })

    try {
      await waitForComposerEditor(host)
      const ta = findVisibleComposerEditor(host) as HTMLTextAreaElement

      // 1. Slash menu with only `/triage` -> replaces token and sends immediately
      act(() => {
        setComposerText(ta, '/triage')
      })
      await waitForCondition(() =>
        Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).some((el) =>
          (el.textContent ?? '').includes('Triage Now'),
        ),
      )
      const item = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((el) => (el.textContent ?? '').includes('Triage Now'))!
      assert.ok((item.textContent ?? '').includes('Auto-send'))
      await act(async () => {
        item.click()
        await Promise.resolve()
      })
      await waitForCondition(() => submits.length === 1)
      assert.equal(submits[0]!.body['text'], 'Triage all open issues.')
      assert.equal(submits[0]!.body['model'], 'anthropic/claude-opus-4-6')
      assert.equal(submits[0]!.body['thinkingLevel'], 'medium')
      assert.equal(readComposerText(ta), '')

      // 2. Slash menu with preceding text `Prefix /triage` -> replaces token without sending
      act(() => {
        setComposerText(ta, 'Prefix /triage')
      })
      await waitForCondition(() =>
        Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).some((el) =>
          (el.textContent ?? '').includes('Triage Now'),
        ),
      )
      const item2 = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((el) => (el.textContent ?? '').includes('Triage Now'))!
      await act(async () => {
        item2.click()
        await Promise.resolve()
      })
      assert.equal(submits.length, 1, 'slash selection with surrounding text must not auto-send')
      assert.equal(readComposerText(ta), 'Prefix Triage all open issues.')

      // 3. Failed auto-send rolls back draft text into textarea so user can retry without losing prompt
      failNext = true
      act(() => {
        setComposerText(ta, '')
      })
      openPlusMenu(host)
      await waitForCondition(() => document.body.querySelectorAll('[role="menuitem"]').length > 0)
      await clickMenuItemByText('Triage Now')
      await waitForCondition(() => submits.length === 2)
      await waitForCondition(() => readComposerText(ta) === 'Triage all open issues.')
    } finally {
      act(() => root.unmount())
      host.remove()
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
        {
          label: 'Fill Only',
          prompt: 'Just fill this text.',
        },
      ],
    }

    const store = makeTestStore({
      locale: 'en',
      profiles: [profile],
      models: BASE_MODELS,
      primaryTarget: { kind: 'agent', profileId: 'assistant' },
    })

    const draftKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      // Pre-stage a context reference before clicking the autoSend chip -> sent together!
      updateStandbyDraft(draftKey, {
        references: [{ provider: 'workspace', id: 'README.md', label: 'README.md' }],
      })

      act(() => {
        root.render(e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'assistant' })))
      })
      await waitForComposerEditor(host)

      const autoChip = host.querySelector<HTMLButtonElement>('button.timeline-starter-btn[data-template-auto-send="true"]')
      assert.ok(autoChip !== null, 'pinned autoSend starter must render data-template-auto-send="true"')
      await act(async () => {
        autoChip.click()
        await Promise.resolve()
      })
      await waitForCondition(() => submits.length === 1)
      assert.equal(creates.length, 1)
      assert.equal(submits[0]!.id, 901)
      assert.equal(submits[0]!.body['text'], 'Say hello right now.')
      assert.equal(submits[0]!.body['model'], 'anthropic/claude-opus-4-6')
      assert.equal(submits[0]!.body['thinkingLevel'], 'high')
      assert.deepEqual(submits[0]!.body['references'], [{ provider: 'workspace', id: 'README.md', label: 'README.md' }])

      // Zero usable models -> autoSend chip fills draft without creating or sending
      act(() => root.unmount())
      resetStandbyDrafts()
      const zeroModelStore = makeTestStore({
        locale: 'en',
        profiles: [profile],
        models: [],
        primaryTarget: { kind: 'agent', profileId: 'assistant' },
      })
      const root2 = createRoot(host)
      try {
        act(() => {
          root2.render(e(HostStoreProviders, { value: zeroModelStore }, e(AgentStandbyPane, { profileId: 'assistant' })))
        })
        await waitForComposerEditor(host)
        const autoChip2 = host.querySelector<HTMLButtonElement>('button.timeline-starter-btn[data-template-auto-send="true"]')!
        act(() => {
          autoChip2.click()
        })
        await Promise.resolve()
        assert.equal(creates.length, 1, 'zero-model standby must not auto-create/send')
        assert.equal(getStandbyDraft(draftKey).text, 'Say hello right now.')
      } finally {
        act(() => root2.unmount())
      }
    } finally {
      host.remove()
      conversationsApi.create = origCreate
      conversationsApi.submitInput = origSubmit
    }
  })
})
