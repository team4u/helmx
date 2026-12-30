/**
 * End-to-end DOM tests for prompt template `autoSend` across `Composer` and `AgentStandbyPane`.
 */
import './helpers/register-happy-dom.js'
import { workspaceFileRef } from '@helmx/protocol/browser'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import { act, createElement as e } from 'react'
import { type ConversationSummary, type Profile, type PromptTemplate } from '@helmx/protocol'
import { actClick, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { actPointerDown, findByRole, queryByRole } from './helpers/dom-interactions.js'
import { withApiStubs } from './helpers/fetch-stub.js'
import { composerStore, pickerModels, withComposerEditor } from './helpers/composer-app.js'
import { makeConversation, makeConversationDetail } from './helpers/fixtures.js'
import { setComposerSelection, waitForComposerEditor } from './helpers/composer-editor-harness.js'

const { withStoreRoot } = await import('./helpers/host-store.js')
const { makeTestStore } = await import('./helpers/store.js')
const { coreRpc, conversationsApi } = await import('../src/lib/api.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { getStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } = await import('../src/conversation/agent-standby/standby-drafts.js')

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

function autoSendSpy(id: (index: number) => string) {
  let index = 0
  const result = () => ({ submissionId: id(++index), status: 'dispatched' })
  const submit = vi.fn<typeof conversationsApi.submitInput>(async () => result() as unknown as Awaited<ReturnType<typeof conversationsApi.submitInput>>)
  return { submit, submits: submit.mock.calls }
}

describe('prompt template autoSend', () => {
  afterEach(() => { vi.restoreAllMocks(); resetStandbyDrafts(); resetHappyDom() })

  test('opening the assistant shortcut keeps the active editor and never replays an auto-send starter', async () => {
    const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
    const { submit, submits } = autoSendSpy(i => `starter-${i}`)
    const conv = makeConv(42, { profileId: 'assistant' })
    const store = composerStore(conv, {
      models: pickerModels, profiles: [{ id: 'assistant', name: 'Assistant', starters: [{ label: 'Instant', prompt: 'Send once', autoSend: true }] }],
      conversationDetails: { 42: makeConversationDetail(conv) },
    })
    await withApiStubs(conversationsApi, { submitInput: submit }, async () => {
      await withStoreRoot(store, <ConversationPane conversationId={42} />, async ({ host }) => {
        const editor = await waitForComposerEditor(host)
        await actClick(await findByRole(host, 'button', { name: /Instant/ }))
        await waitForCondition(() => submits.length === 1)
        act(() => store.actions.openTarget('assistant'))
        assert.equal(submits.length, 1)
        assert.ok(editor === await waitForComposerEditor(host))
      })
    })
  })

  test('Composer + template picker (draft untouched until pick) & / slash menu autoSend with model preset, non-empty/working/ask fallbacks, prefill dedupe & failure rollback', async () => {
    const { submit, submits } = autoSendSpy(i => `sub-${i}`)
    const templates: PromptTemplate[] = [
      { id: 'quick-review', label: 'Quick Review', prompt: 'Run a quick review of recent changes.', autoSend: true, model: 'anthropic/claude-opus-4-6', thinkingLevel: 'max', modelScope: 'session' },
      { id: 'triage', label: 'Triage Now', prompt: 'Triage all open issues.', autoSend: true, model: 'anthropic/claude-opus-4-6', thinkingLevel: 'medium' },
      { id: 'plain-note', label: 'Plain Note', prompt: 'Draft note prefix: ' },
    ]
    const conv = makeConv(42)
    const store = composerStore(conv, {
      locale: 'en', profiles: [{ id: 'assistant', name: 'Assistant' }],
      templates, models: pickerModels,
    })

    const pickSlash = async (label: string, checkAutoSend = false) => {
      const opt = await findByRole(document.body, 'option', { name: label })
      if (checkAutoSend) assert.ok((opt.textContent ?? '').includes('Auto-send'))
      await actClick(opt)
    }

    await withApiStubs(conversationsApi, { submitInput: submit }, async () => {
      await withComposerEditor(store, conv, async ({ host, ta, text, type, show }) => {
        await openPlusAndClick(host, 'Quick Review', true)
        await waitForCondition(() => submits.length === 1)
        assert.deepEqual(submits[0], [42, { text: 'Run a quick review of recent changes.', model: 'anthropic/claude-opus-4-6', thinkingLevel: 'max', modelScope: 'session' }])
        assert.equal(text(), '')

        // Non-empty draft, working, pendingAsk -> fall back to filling editor without sending
        // A full selection is replaced by the pick only (auto-send never fires over replaced text)
        const review = 'Run a quick review of recent changes.'
        for (const [draft, expected, patch] of [
          ['Context first: ', `Context first: ${review}`],
          ['obsolete selection', review],
          ['', review, { status: 'working' }],
          ['', review, { status: 'idle', pendingAskCount: 1 }],
        ] as const) {
          await type(draft)
          if (draft === 'obsolete selection') setComposerSelection(ta(), 0, ta().value.length)
          if (patch) await show(makeConv(42, patch))
          await openPlusAndClick(host, 'Quick Review')
          assert.deepEqual([submits.length, text()], [1, expected])
        }

        // Prefill autoSend fires once per tick
        await type('')
        const idle = makeConv(42, { status: 'idle', pendingAskCount: 0 })
        const prefill = { text: 'Daily status check', tick: 7, onlyIfEmpty: true, activateTemplate: true, autoSend: true }
        await show(idle, prefill)
        await waitForCondition(() => submits.length === 2)
        assert.equal(submits[1]![1].text, 'Daily status check')
        await show(idle, { ...prefill })
        await Promise.resolve()
        assert.equal(submits.length, 2)

        // Slash menu autoSend, prefix fallback, and failure rollback
        await type('/triage')
        await pickSlash('Triage Now', true)
        await waitForCondition(() => submits.length === 3)
        assert.deepEqual(submits[2]![1], { text: 'Triage all open issues.', model: 'anthropic/claude-opus-4-6', thinkingLevel: 'medium', modelScope: 'nextTurn' })
        assert.equal(text(), '')

        await type('Prefix /triage')
        await pickSlash('Triage Now')
        assert.equal(submits.length, 3)
        assert.equal(text(), 'Prefix Triage all open issues.')

        submit.mockRejectedValue(new Error('network down'))
        await type('')
        await openPlusAndClick(host, 'Triage Now')
        await waitForCondition(() => submits.length === 4 && text() === 'Triage all open issues.')
      })
    })
  })

  test('AgentStandbyPane auto-sends pinned autoSend chip with references/model preset, and skips send when zero models available', async () => {
    const created = makeConv(901, { cwd: '/repo' })
    vi.spyOn(coreRpc, 'call').mockResolvedValue(created)
    const create = vi.fn<typeof conversationsApi.create>(async () => created)
    const { submit, submits } = autoSendSpy(() => 'sub-standby')
    const profile: Profile = {
      id: 'assistant', name: 'Assistant',
      starters: [
        { label: 'Instant Hello', prompt: 'Say hello right now.', autoSend: true, model: 'anthropic/claude-opus-4-6', thinkingLevel: 'high', modelScope: 'nextTurn' },
        { label: 'Fill Only', prompt: 'Just fill this text.' },
      ],
    }
    const draftKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })

    await withApiStubs(conversationsApi, { create, submitInput: submit }, async () => {
      updateStandbyDraft(draftKey, { references: [{ ...workspaceFileRef({ cwd: '/repo' }, 'README.md'), label: 'README.md' }] })
      for (const models of [pickerModels, []]) {
        if (!models.length) resetStandbyDrafts()
        const store = makeTestStore({ locale: 'en', profiles: [profile], models, primaryTarget: { kind: 'agent', profileId: 'assistant' } })
        await withStoreRoot(store, e(AgentStandbyPane, { profileId: 'assistant' }), async ({ host }) => {
          await waitForComposerEditor(host)
          await actClick(host.querySelector<HTMLButtonElement>('button.timeline-starter-btn[data-template-auto-send="true"]')!)
          if (models.length) {
            await waitForCondition(() => submits.length === 1)
            assert.match(submits[0]?.[2]?.requestId ?? '', /^[a-f0-9-]{36}$/)
            assert.notEqual(submits[0]?.[2]?.requestId, create.mock.calls[0]?.[1]?.requestId)
            assert.deepEqual(submits[0]?.slice(0, 2), [901, {
              text: 'Say hello right now.', model: 'anthropic/claude-opus-4-6', thinkingLevel: 'high',
              references: [{ ...workspaceFileRef({ cwd: '/repo' }, 'README.md'), label: 'README.md' }],
            }])
          } else {
            await Promise.resolve()
            assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' })).text, 'Say hello right now.')
          }
          assert.equal(create.mock.calls.length, 1)
        })
      }
    })
  })
})
