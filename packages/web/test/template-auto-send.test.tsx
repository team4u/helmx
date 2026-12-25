/**
 * End-to-end DOM tests for prompt template `autoSend` across `Composer` and `AgentStandbyPane`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import type { ConversationSummary, Profile, PromptTemplate } from '@helmx/protocol'
import { actClick, ensureHappyDom, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { actPointerDown, findByRole, queryByRole } from './helpers/dom-interactions.js'
import { makeConversation } from './helpers/fixtures.js'
import { findVisibleComposerEditor, readComposerText, setComposerSelection, typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'

ensureHappyDom()

const { withStoreRoot } = await import('./helpers/host-store.js')
const { makeTestStore } = await import('./helpers/store.js')
const { conversationsApi } = await import('../src/lib/api.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { getStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } = await import('../src/conversation/conversation-stores.js')
const e = React.createElement

const BASE_MODELS = [
  { id: 'faux/glm-4.6', provider: 'faux', modelId: 'glm-4.6', available: true, thinkingLevels: ['off', 'low', 'high'] },
  { id: 'anthropic/claude-opus-4-6', provider: 'anthropic', modelId: 'claude-opus-4-6', available: true, thinkingLevels: ['off', 'medium', 'max'] },
]
const makeConv = (id: number, patch: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: `Conv ${id}`, cwd: '/tmp', model: 'faux/glm-4.6', thinkingLevel: 'low', createdAt: 0, updatedAt: 0, ...patch })

/** `+` → "Prompt templates" opens the searchable picker over the template items; the `+` menu itself never lists templates. */
async function openPlusAndClick(host: HTMLElement, text: string, checkAutoSend = false): Promise<void> {
  await actPointerDown(host.querySelector('button.composer-plus-trigger'))
  const entry = await findByRole(document.body, 'menuitem', { selector: '.composer-plus-menu-templates-item' })
  assert.ok(queryByRole(document.body, 'menuitem', { name: text }) === null, 'plus menu must not list templates directly')
  await actClick(entry)
  const opt = await findByRole(document.body, 'option', { name: text, selector: '.composer-template-popover [role="option"]' })
  // Opening the picker never edits the draft; auto-send stays visible as a row hint
  assert.ok(document.body.querySelector('.composer-template-popover .helmx-completion-search input') !== null)
  if (checkAutoSend) assert.ok((opt.textContent ?? '').includes('Auto-send'))
  await actClick(opt)
}

describe('prompt template autoSend', () => {
  afterEach(() => { resetStandbyDrafts(); resetHappyDom() })

  test('Composer + template picker (draft untouched until pick) & / slash menu autoSend with model preset, non-empty/working/ask fallbacks, prefill dedupe & failure rollback', async () => {
    let failNext = false
    const submits: Array<{ id: number; body: Record<string, unknown> }> = []
    const origSubmit = conversationsApi.submitInput
    conversationsApi.submitInput = (async (id: number, body: Record<string, unknown>) => {
      submits.push({ id, body })
      if (failNext) throw new Error('network down')
      return { submissionId: `sub-${submits.length}`, status: 'dispatched' }
    }) as unknown as typeof conversationsApi.submitInput

    const templates: PromptTemplate[] = [
      { id: 'quick-review', label: 'Quick Review', prompt: 'Run a quick review of recent changes.', autoSend: true, model: 'anthropic/claude-opus-4-6', thinkingLevel: 'max', modelScope: 'session' },
      { id: 'triage', label: 'Triage Now', prompt: 'Triage all open issues.', autoSend: true, model: 'anthropic/claude-opus-4-6', thinkingLevel: 'medium' },
      { id: 'plain-note', label: 'Plain Note', prompt: 'Draft note prefix: ' },
    ]
    const conv = makeConv(42)
    const store = makeTestStore({
      locale: 'en', conversations: [conv], profiles: [{ id: 'assistant', name: 'Assistant' }],
      templates, models: BASE_MODELS, primaryTarget: { kind: 'conversation', conversationId: 42 },
    })

    const pickSlash = async (label: string, checkAutoSend = false) => {
      const opt = await findByRole(document.body, 'option', { name: label })
      if (checkAutoSend) assert.ok((opt.textContent ?? '').includes('Auto-send'))
      await actClick(opt)
    }

    try {
      await withStoreRoot(store, e(Composer, { conversation: conv, prefill: null }), async ({ host, rerender }) => {
        await waitForComposerEditor(host)
        const ed = () => findVisibleComposerEditor(host)!

        await openPlusAndClick(host, 'Quick Review', true)
        await waitForCondition(() => submits.length === 1)
        assert.deepEqual(submits[0], {
          id: 42, body: { text: 'Run a quick review of recent changes.', model: 'anthropic/claude-opus-4-6', thinkingLevel: 'max', modelScope: 'session' },
        })
        assert.equal(readComposerText(ed()), '')

        // Non-empty draft, working, pendingAsk -> fall back to filling editor without sending
        await typeComposerText(ed(), 'Context first: ')
        await openPlusAndClick(host, 'Quick Review')
        assert.equal(submits.length, 1)
        assert.equal(readComposerText(ed()), 'Context first: Run a quick review of recent changes.')
        // A full selection is replaced by the pick only (auto-send never fires over replaced text)
        await typeComposerText(ed(), 'obsolete selection')
        setComposerSelection(ed(), 0, ed().value.length)
        await openPlusAndClick(host, 'Quick Review')
        assert.equal(submits.length, 1)
        assert.equal(readComposerText(ed()), 'Run a quick review of recent changes.')

        for (const patch of [{ status: 'working' as const }, { status: 'idle' as const, pendingAskCount: 1 }]) {
          await typeComposerText(ed(), '')
          await rerender(e(Composer, { conversation: makeConv(42, patch), prefill: null }))
          await openPlusAndClick(host, 'Quick Review')
          assert.equal(submits.length, 1)
          assert.equal(readComposerText(ed()), 'Run a quick review of recent changes.')
        }

        // Prefill autoSend fires once per tick
        await typeComposerText(ed(), '')
        const idle = makeConv(42, { status: 'idle', pendingAskCount: 0 })
        const prefill = { text: 'Daily status check', tick: 7, onlyIfEmpty: true, activateTemplate: true, autoSend: true }
        await rerender(e(Composer, { conversation: idle, prefill }))
        await waitForCondition(() => submits.length === 2)
        assert.equal(submits[1]!.body['text'], 'Daily status check')
        await rerender(e(Composer, { conversation: idle, prefill: { ...prefill } }))
        await Promise.resolve()
        assert.equal(submits.length, 2)

        // Slash menu autoSend, prefix fallback, and failure rollback
        await typeComposerText(ed(), '/triage')
        await pickSlash('Triage Now', true)
        await waitForCondition(() => submits.length === 3)
        assert.deepEqual(submits[2]!.body, { text: 'Triage all open issues.', model: 'anthropic/claude-opus-4-6', thinkingLevel: 'medium', modelScope: 'nextTurn' })
        assert.equal(readComposerText(ed()), '')

        await typeComposerText(ed(), 'Prefix /triage')
        await pickSlash('Triage Now')
        assert.equal(submits.length, 3)
        assert.equal(readComposerText(ed()), 'Prefix Triage all open issues.')

        failNext = true
        await typeComposerText(ed(), '')
        await openPlusAndClick(host, 'Triage Now')
        await waitForCondition(() => submits.length === 4 && readComposerText(ed()) === 'Triage all open issues.')
      })
    } finally { conversationsApi.submitInput = origSubmit }
  })

  test('AgentStandbyPane auto-sends pinned autoSend chip with references/model preset, and skips send when zero models available', async () => {
    const creates: Array<Record<string, unknown>> = []
    const submits: Array<{ id: number; body: Record<string, unknown> }> = []
    const [origCreate, origSubmit] = [conversationsApi.create, conversationsApi.submitInput]
    conversationsApi.create = (async (body: Record<string, unknown>) => { creates.push(body); return makeConv(901) }) as unknown as typeof conversationsApi.create
    conversationsApi.submitInput = (async (id: number, body: Record<string, unknown>) => { submits.push({ id, body }); return { submissionId: 'sub-standby', status: 'dispatched' } }) as unknown as typeof conversationsApi.submitInput

    const profile: Profile = {
      id: 'assistant', name: 'Assistant',
      starters: [
        { label: 'Instant Hello', prompt: 'Say hello right now.', autoSend: true, model: 'anthropic/claude-opus-4-6', thinkingLevel: 'high', modelScope: 'nextTurn' },
        { label: 'Fill Only', prompt: 'Just fill this text.' },
      ],
    }
    const draftKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })

    try {
      updateStandbyDraft(draftKey, { references: [{ provider: 'core:workspace', id: 'README.md', label: 'README.md' }] })
      const s1 = makeTestStore({ locale: 'en', profiles: [profile], models: BASE_MODELS, primaryTarget: { kind: 'agent', profileId: 'assistant' } })
      await withStoreRoot(s1, e(AgentStandbyPane, { profileId: 'assistant' }), async ({ host }) => {
        await waitForComposerEditor(host)
        await actClick(host.querySelector<HTMLButtonElement>('button.timeline-starter-btn[data-template-auto-send="true"]')!)
        await waitForCondition(() => submits.length === 1)
        assert.equal(creates.length, 1)
        assert.deepEqual(submits[0], {
          id: 901,
          body: { text: 'Say hello right now.', model: 'anthropic/claude-opus-4-6', thinkingLevel: 'high', references: [{ provider: 'core:workspace', id: 'README.md', label: 'README.md' }] },
        })
      })

      resetStandbyDrafts()
      const s2 = makeTestStore({ locale: 'en', profiles: [profile], models: [], primaryTarget: { kind: 'agent', profileId: 'assistant' } })
      await withStoreRoot(s2, e(AgentStandbyPane, { profileId: 'assistant' }), async ({ host }) => {
        await waitForComposerEditor(host)
        await actClick(host.querySelector<HTMLButtonElement>('button.timeline-starter-btn[data-template-auto-send="true"]')!)
        await Promise.resolve()
        assert.equal(creates.length, 1)
        assert.equal(getStandbyDraft(draftKey).text, 'Say hello right now.')
      })
    } finally { conversationsApi.create = origCreate; conversationsApi.submitInput = origSubmit }
  })
})
