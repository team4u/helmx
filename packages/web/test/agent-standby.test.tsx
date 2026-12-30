/**
 * Agent standby pane core lifecycle & first-send tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { DEFAULT_UI_STATE_MAX_SCOPES, UiStateStore } from '@helmx/ui'
import { COMPOSER_DRAFT_KEY, readSavedComposerDraft, standbyDraftScopeKey } from '../src/conversation/composer-persistence.js'
import { getStandbyDraft, standbyDraftKey } from '../src/conversation/agent-standby/standby-drafts.js'
import { startNewTopic } from '../src/shell/contextual-new-topic.js'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import { createMemoryUiStateStorage } from './helpers/store.js'
import { getLastCreatedProfileId, recordLastCreatedProfile } from '../src/profiles/last-created-profile.js'
import { act } from 'react'
import { actClick, actKey, buttonByText, waitForCondition } from './helpers/dom-harness.js'
import { getByLabel, getByText, openListboxAndClick, openMenuAndClick } from './helpers/dom-interactions.js'
import { findVisibleComposerEditor, setComposerText, readComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import {
  MAIN_SEL, clickButton, dropFiles, hasNotice, makeGate, mountStandbyApp, mountStandbyPane, typeAndSend,
  resetStandbyHarness, sendStandbySseEvent, settle, standbyState as state, summary, textarea, typeText,
} from './helpers/standby-app-harness.js'

const TWO_MODELS = {
  models: [{ provider: 'faux', modelId: 'glm-4.6', available: true }, { provider: 'anthropic', modelId: 'claude-opus-4-6', available: true }],
  thinkingLevels: { 'faux/glm-4.6': ['off', 'low', 'high'], 'anthropic/claude-opus-4-6': ['off', 'medium', 'max'] },
}
const q = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)

const openNewTopicAndPick = async (label: string) => { await openListboxAndClick(q('.new-topic-profile-trigger'), label); await settle() }

async function pickModelLevel(modelSubstr: string, level: string, tempTab = false) {
  clickButton('button.composer-model-button')
  const pop = document.body.querySelector<HTMLElement>('.composer-model-popover')!
  if (tempTab) { await actClick(getByText(pop, /^Temp$/, '[role="radio"], button')); await settle() }
  const row = getByText(pop, modelSubstr, '.composer-model-row')
  await actClick(getByText(row, new RegExp(`^${level}$`), '.composer-model-level-chip'))
  await settle()
}

const coder = { kind: 'agent' as const, profileId: 'coder' }
const modelSetup = {
  profiles: [{ id: 'coder', name: 'Coder', model: 'faux/main' }],
  models: ['main', 'alternate'].map(modelId => ({ id: `faux/${modelId}`, provider: 'faux', modelId, available: true,
    thinkingLevels: ['off', 'high'], defaultCwd: modelId === 'alternate' ? '/other' : undefined })),
  modelDefaults: { modelTiers: [{ id: 'review', model: 'faux/main', defaultCwd: '/other', available: true, thinkingLevels: ['off', 'high'] }] },
}
const coderInput = () => textarea('Type the first message to Coder')
const activeId = () => q('.agent-standby-pane')!.dataset.draftId!

describe('agent-standby', () => {
  afterEach(() => resetStandbyHarness(false))

  test('sidebar profile dropdown selects a role and keeps the main new-topic button active', async () => {
    state.conversations.push(summary(5, { profileId: 'coder' }))
    await mountStandbyApp('#/c/1')
    const activeRow = q('.sidebar-overview-item.nav-item-active')
    assert.ok(activeRow?.textContent?.includes('会话 1') && activeRow?.querySelector('.sidebar-overview-open')?.getAttribute('aria-current') === 'page' && !q('.sidebar-new-topic-btn')?.className.includes('is-active'))

    await openNewTopicAndPick('个人助理')
    assert.match(window.location.hash, /^#\/a\/assistant\?draft=[a-f0-9]{32}$/)
    assert.ok(q('.agent-standby-pane') && q('.sidebar-new-topic-btn')?.className.includes('is-active'))
    assert.equal(state.createCalls.length, 0)
    await openNewTopicAndPick('编码专员')
    assert.match(window.location.hash, /^#\/a\/coder\?draft=[a-f0-9]{32}$/)
    assert.ok(q('.sidebar-new-topic-btn')?.getAttribute('aria-current') === 'page' && q('.sidebar-overview-item.nav-item-active') === null)
    await act(async () => { sendStandbySseEvent({ type: 'conversation.upsert', conversation: { ...summary(1), updatedAt: 99 } }) })
    await settle()
    assert.ok(q('.sidebar-new-topic-btn')?.className.includes('is-active'))
  })

  test('deep-linked standby, first-send dedupe/replace, and right-stage/SSE highlight', async () => {
    await mountStandbyPane()
    assert.ok(q('.agent-standby-pane') && document.body.textContent?.includes('Your first message creates the conversation') && document.body.textContent?.includes('打个招呼') && textarea() && state.createCalls.length === 0)
    resetStandbyHarness(false)

    // First-send chain with double-click dedupe & history.replaceState
    const replaces: string[] = []
    const origReplace = history.replaceState.bind(history)
    history.replaceState = ((d: unknown, u: string, url?: string | URL | null) => { replaces.push(String(url)); return origReplace(d, u, url) }) as typeof history.replaceState
    try {
      state.createGate = makeGate()
      await mountStandbyApp('#/a/coder')
      const input = await waitForComposerEditor(document, '.agent-standby-pane .composer-textarea')
      typeText(input, '你好，Start new topic')
      await act(async () => {
        // Both presses must land before React can commit a disabled editor.
        for (let i = 0; i < 2; i++) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      assert.deepEqual(state.createCalls, [{ profileId: 'coder' }])
      await act(async () => { state.createGate!.resolve() })
      await waitForCondition(() => window.location.hash === '#/c/9' && document.body.textContent?.includes('会话 9') === true)
      assert.deepEqual(state.submitCalls, [{ id: 9, body: { text: '你好，Start new topic' } }])
      assert.deepEqual(state.requests.map(request => request.operation), ['create', 'submit'])
      assert.equal(new Set(state.requests.map(request => request.requestId)).size, 2)
      for (const request of state.requests) assert.match(String(request.requestId), /^[a-f0-9-]{36}$/)
      assert.ok(replaces.at(-1) === '#/c/9' && findVisibleComposerEditor(document, MAIN_SEL) === null)

      await actClick(q('[data-conversation-id="1"] .sidebar-overview-open'))
      await waitForCondition(() => window.location.hash === '#/c/1')
      const existingInput = await waitForComposerEditor(document, '[data-conversation-staged="true"] .composer-textarea')
      act(() => setComposerText(existingInput, '继续之前的会话'))
      await actKey(existingInput, 'Enter')
      assert.deepEqual(state.submitCalls.map((call) => call.id), [9, 1])
      await actClick(q('.workspace-tab-add-btn'))
      await waitForCondition(() => /^#\/a\/assistant\?draft=[a-f0-9]{32}$/.test(window.location.hash))
    } finally { history.replaceState = origReplace }
    resetStandbyHarness(false)

    // Right-stage standby first send leaves primary untouched
    await mountStandbyApp('#/c/1?right=a/assistant')
    await typeAndSend(textarea(), '右屏首发')
    await waitForCondition(() => window.location.hash === '#/c/1?right=c%2F9')
    assert.equal(state.createCalls.length, 1)
    assert.equal(state.submitCalls.length, 1)
    assert.ok(document.body.textContent?.includes('会话 1') && q('.helmx-right-pane')?.textContent?.includes('会话 9'))
  })

  test('after a lost response and reload, explicit retry checks the original message and leaves the new edit alone', async () => {
    const sessionStorage = createMemoryUiStateStorage()
    const uiState = () => new UiStateStore({ sessionStorage, localStorage: null })
    const store = await mountStandbyPane(undefined, { uiState: uiState() })
    const original = store.getPrimaryTarget()
    state.lostSubmission = true
    await typeAndSend(textarea(), 'first message')
    await waitForCondition(() => !!q('.agent-standby-error'))
    const requestId = state.requests.at(-1)?.requestId
    assert.ok(requestId)
    const created = state.conversations.find(c => c.id === 9)!
    resetStandbyHarness()
    state.conversations.push(created)
    const restored = await mountStandbyPane(original, { uiState: uiState() })
    assert.equal(textarea().value, 'first message')
    assert.match(q('.agent-standby-anchored')!.textContent!, /original message/)
    await typeAndSend(textarea(), '/new')
    assert.equal(state.requests.length, 0)
    await actClick(buttonByText(document, /^Retry$/))
    await waitForCondition(() => state.submitCalls.length === 1 && !q('.agent-standby-anchored'))
    assert.deepEqual(state.requests, [{ operation: 'submit', requestId }])
    assert.equal(state.submitCalls[0]?.body.text, 'first message')
    assert.equal(state.submitCalls[0]?.body.verifyOnly, true)
    assert.equal(textarea().value, '/new')
    assert.deepEqual(restored.getPrimaryTarget(), original)
  })

  test('onlyIfEmpty keeps failed content and retry until the empty editor accepts a suggestion', async () => {
    state.createFailures = 1
    const store = await mountStandbyPane()
    const port = createPluginClientHostPort(store)
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const input = textarea()
    await typeAndSend(input, 'original')
    await waitForCondition(() => !!q('.agent-standby-error'))
    const failed = getStandbyDraft(key)
    const suggest = () => act(() => port.openAgentStandby('assistant', { onlyIfEmpty: true, appendText: 'suggestion' }))
    suggest()
    assert.equal(getStandbyDraft(key), failed)
    assert.match(q('.agent-standby-error')!.textContent!, /create failed.*Retry/)
    typeText(input, '')
    act(() => port.openAgentStandby('assistant', { onlyIfEmpty: true, references: [{ provider: 'docs', kind: 'document', id: '', label: 'Invalid' }] }))
    assert.ok(q('.agent-standby-error'))
    suggest()
    assert.equal(readComposerText(input), 'suggestion')
    assert.ok(!q('.agent-standby-error'))
    assert.equal(getStandbyDraft(key).error, null)
    assert.equal(state.createCalls.length, 1)
  })

  test('onlyIfEmpty distinguishes a manually edited directory from the route environment', async () => {
    const target = { kind: 'agent' as const, profileId: 'assistant', nodeId: 'remote-1', cwd: '/base' }
    const store = await mountStandbyPane(target)
    const port = createPluginClientHostPort(store)
    const key = standbyDraftKey({ panel: 'primary', ...target })
    await actClick(q('.agent-standby-env-bar')!)
    const cwd = q<HTMLInputElement>('input.composer-env-cwd-input')!
    typeText(cwd, '/manual')
    const prior = getStandbyDraft(key)
    const suggest = () => act(() => port.openAgentStandby('assistant', {
      ...target, onlyIfEmpty: true, appendText: 'suggestion', references: [{ provider: 'docs', kind: 'document', id: '1', label: 'Guide' }],
    }))
    suggest()
    assert.deepEqual(store.getPrimaryTarget(), { ...target, draftId: key })
    assert.equal(getStandbyDraft(key), prior)
    assert.equal(cwd.value, '/manual')
    assert.ok(hasNotice(store, 'custom environment'))
    await actClick(buttonByText(document, /^Restore defaults$/))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant', draftId: key })
    suggest()
    assert.equal(textarea().value, 'suggestion')
    assert.equal(q('.agent-standby-directory')?.textContent, '/base')
  })

  test('a references-only suggestion follows a profile switch and persists when a reference is removed', async () => {
    const store = await mountStandbyPane()
    const port = createPluginClientHostPort(store)
    const draftId = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const scope = standbyDraftScopeKey(draftId)
    const references = [{ provider: 'docs', kind: 'document', id: '1', label: 'Guide' }, { provider: 'docs', kind: 'document', id: '2', label: 'Notes' }]
    act(() => port.openAgentStandby('assistant', { onlyIfEmpty: true, references }))
    assert.equal(readSavedComposerDraft(store.uiState, scope), null)
    await actClick(q('button.agent-standby-profile-trigger'))
    await actClick(q('.agent-standby-profile-item[data-profile-id="coder"]'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder', draftId })
    assert.equal(readSavedComposerDraft(store.uiState, scope), null)
    await actClick(getByLabel(document, 'Remove reference Guide'))
    assert.deepEqual(readSavedComposerDraft(store.uiState, scope)?.references, references.slice(1))
    assert.deepEqual(store.uiState.scopes({ owner: 'host', key: COMPOSER_DRAFT_KEY }, 'session'), [scope])
  })

  test('unmodified suggestions leave all session drafts intact across remounts until the first edit', async () => {
    const sessionStorage = createMemoryUiStateStorage()
    const freshStore = () => new UiStateStore({ sessionStorage, localStorage: null, autoBindUnload: false })
    const uiState = freshStore()
    const scopes = Array.from({ length: DEFAULT_UI_STATE_MAX_SCOPES }, (_, i) => `conv:${i + 1}`)
    for (const scopeKey of scopes) {
      uiState.set({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey }, { text: scopeKey, references: [], updatedAt: 1 }, { tier: 'session' })
    }
    const store = await mountStandbyPane(undefined, { uiState })
    const port = createPluginClientHostPort(store)
    const scope = standbyDraftScopeKey(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }))
    const references = [{ provider: 'docs', kind: 'document', id: '1', label: 'Guide' }]
    act(() => port.openAgentStandby('assistant', { onlyIfEmpty: true, appendText: 'suggestion', references }))
    act(() => store.actions.openTarget({ kind: 'agent', profileId: 'coder' }))
    act(() => store.actions.openTarget({ kind: 'agent', profileId: 'assistant' }))
    const input = await waitForComposerEditor(document, MAIN_SEL)
    assert.equal(readComposerText(input), 'suggestion')
    uiState.flushAll()
    const untouched = freshStore()
    assert.deepEqual(scopes.map(key => readSavedComposerDraft(untouched, key)?.text), scopes)
    assert.equal(readSavedComposerDraft(untouched, scope), null)
    untouched.dispose()
    typeText(input, 'edited suggestion')
    uiState.flushAll()
    const reloaded = freshStore()
    assert.equal(readSavedComposerDraft(reloaded, scopes[0]!), null)
    assert.deepEqual(scopes.slice(1).map(key => readSavedComposerDraft(reloaded, key)?.text), scopes.slice(1))
    assert.equal(readSavedComposerDraft(reloaded, scope)?.text, 'edited suggestion')
    assert.deepEqual(readSavedComposerDraft(reloaded, scope)?.references, references)
    reloaded.dispose()
  })

  test('create/submit failures preserve draft & retry cleanly; attachments & starter guard', async () => {
    state.createFailures = 1
    const s1 = await mountStandbyPane()
    act(() => recordLastCreatedProfile(s1.uiState, 'coder'))
    const in1 = textarea()
    await typeAndSend(in1, '第一条')
    await waitForCondition(() => q('.agent-standby-error') !== null)
    assert.ok(state.createCalls.length === 1 && q('.agent-standby-error')?.textContent?.includes('create failed') && readComposerText(in1) === '第一条')
    assert.equal(getLastCreatedProfileId(s1.uiState), 'coder')
    await actKey(in1, 'Enter')
    await waitForCondition(() => s1.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual([state.createCalls.length, state.submitCalls.length, s1.getPrimaryTarget()], [2, 1, { kind: 'conversation', conversationId: 9 }])
    resetStandbyHarness(false)

    state.submitFailures = 1
    const uiState = new UiStateStore({ autoBindUnload: false })
    const s2 = await mountStandbyPane(undefined, { uiState })
    const draftId = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const in2 = textarea()
    await typeAndSend(in2, '会创建但发送失败')
    await waitForCondition(() => q('.agent-standby-error') !== null)
    assert.deepEqual([state.createCalls.length, state.submitCalls.length, readComposerText(in2), s2.getPrimaryTarget()], [1, 1, '会创建但发送失败', { kind: 'agent', profileId: 'assistant', draftId }])
    const reopenedUiState = new UiStateStore({ autoBindUnload: false })
    assert.equal(getLastCreatedProfileId(reopenedUiState), 'assistant')
    reopenedUiState.dispose()
    act(() => recordLastCreatedProfile(s2.uiState, 'coder'))
    await actKey(in2, 'Enter')
    await waitForCondition(() => s2.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual([state.createCalls.length, state.submitCalls.length, state.submitCalls[1]!.id], [1, 2, 9])
    assert.equal(getLastCreatedProfileId(s2.uiState), 'coder')
    resetStandbyHarness(false)

    // Starter & attachments create -> upload -> submit
    const s3 = await mountStandbyPane()
    const starterBtn = q<HTMLButtonElement>('button.timeline-starter-btn')!
    await actClick(starterBtn); await settle()
    const in3 = textarea()
    assert.equal(readComposerText(in3), 'say hi')
    typeText(in3, '带附件')
    await actClick(starterBtn); await settle()
    assert.ok(readComposerText(in3) === '带附件' && hasNotice(s3, 'Handle the current draft'))

    await act(async () => { dropFiles(q('.agent-standby-pane .composer-box')!, [new File(['hello'], 'note.txt', { type: 'text/plain' })]) })
    await settle()
    assert.ok(document.body.textContent?.includes('note.txt') && document.body.textContent?.includes('Pending') && state.uploadCalls.length + state.createCalls.length === 0)
    await actKey(in3, 'Enter')
    await waitForCondition(() => s3.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual(state.uploadCalls, [{ id: 9, name: 'note.txt' }])
    assert.deepEqual((state.submitCalls[0]!.body as { attachments?: string[] }).attachments, ['art-1'])
  })

  test('a background first send replaces its draft tab without activating the new conversation', async () => {
    const gate = state.createGate = makeGate()
    const store = await mountStandbyPane()
    const sourceKey = store.getWorkspaceTabs().strip.activeKey
    await typeAndSend(textarea(), '等待期切走')
    await waitForCondition(() => state.createCalls.length === 1)
    await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 1 }) })
    await act(async () => gate.resolve())
    await waitForCondition(() => state.submitCalls.length === 1 && hasNotice(store, 'Sent and conversation created'))
    act(() => store.updateLive(live => ({ ...live, conversations: state.conversations })))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    const { tabs, activeKey } = store.getWorkspaceTabs().strip
    assert.equal(activeKey, 'c/1')
    assert.ok(tabs.some(tab => tab.key === 'c/9' && !tab.preview))
    assert.ok(!tabs.some(tab => tab.key === sourceKey))
  })

  test('URL env inheritance, primary/split isolation, new-topic button, and profile unavailable/loading/error states', async () => {
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' })
    assert.ok(!q('input.composer-env-cwd-input'))
    assert.equal(q('.agent-standby-env-bar')?.getAttribute('title'), 'remote-1 · /remote/work')
    await typeAndSend(textarea(), '继续远端工作')
    await waitForCondition(() => state.createCalls.length === 1)
    assert.deepEqual(state.createCalls[0], { profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' })
    resetStandbyHarness(false)

    await mountStandbyPane(undefined, { rightTarget: { kind: 'agent', profileId: 'coder' } })
    typeText(textarea(), '主屏草稿'); await settle()
    assert.deepEqual([textarea().value, textarea('Type the first message to 编码专员').value], ['主屏草稿', ''])
    resetStandbyHarness(false)

    await mountStandbyApp('#/c/3')
    // The conversation top bar never repeats "New topic" as a button: the tab bar `+` shares the
    // Mod+Shift+O resolver, which lends the human conversation's agent only — its node and working
    // directory stay with that conversation, so the topic opens on the agent's default environment.
    assert.ok(q('.conversation-topbar .conv-new-topic-btn') === null && q('.conversation-topbar button[aria-label="New topic"]') === null)
    clickButton('.workspace-tab-add-btn'); await settle()
    assert.match(window.location.hash, /^#\/a\/assistant\?draft=[a-f0-9]{32}$/)
    assert.ok(state.createCalls.length === 0 && q('input[aria-label="New conversation working directory"]') === null)
    resetStandbyHarness(false)

    // The top bar `···` menu keeps "New topic" as an entry with the same commit as `/new`: role only, default environment.
    await mountStandbyApp('#/c/3')
    await openMenuAndClick(getByLabel(document, 'More conversation actions'), 'New topic (/new)')
    await settle()
    assert.match(window.location.hash, /^#\/a\/assistant\?draft=[a-f0-9]{32}$/)
    assert.ok(state.resetCalls.length + state.createCalls.length === 0 && q('.agent-standby-pane') !== null)
    // The standby composer takes the focus ticket; the closed menu does not pull focus back.
    assert.ok(document.activeElement === q(MAIN_SEL))
    resetStandbyHarness(false)

    // Unavailable / loading / failed profiles
    await mountStandbyPane({ kind: 'agent', profileId: 'managed' })
    assert.ok(document.body.textContent?.includes('This profile does not support manual new conversations') && document.querySelectorAll('textarea.composer-textarea[data-composer-draft-managed="true"]').length === 0)
    resetStandbyHarness(false)

    state.assetsGate = makeGate()
    const sLoad = await mountStandbyPane(undefined, { profiles: [], profilesLoaded: false, assetsLoaded: false })
    const refresh = sLoad.actions.refreshAssets()
    await waitForCondition(() => document.body.textContent?.includes('Loading profile info') === true)
    assert.ok(!document.body.textContent?.includes('does not exist or was deleted'))
    await act(async () => { state.assetsGate!.resolve(); await refresh })
    await waitForComposerEditor(document, MAIN_SEL)
    resetStandbyHarness(false)

    state.profilesFail = true
    await mountStandbyPane(undefined, { profiles: [], profilesLoaded: true, assetsLoaded: true, loadErrors: { 'assets:profiles': 'profiles down' } })
    assert.ok(document.body.textContent?.includes('Profile info failed to load') && document.body.textContent?.includes('profiles down') && !document.body.textContent?.includes('does not exist or was deleted'))
    state.profilesFail = false
    await actClick(buttonByText(document, /^Retry$/))
    await waitForComposerEditor(document, MAIN_SEL)
  })

  test('a session preset keeps the system environment even when the selected model suggests a different directory', async () => {
    const starters = [{ model: 'faux/alternate', modelScope: 'session' as const, label: 'Run task', prompt: 'run', autoSend: true }]
    await mountStandbyPane(coder, { ...modelSetup, profiles: [{ ...modelSetup.profiles[0]!, starters }] })
    await actClick(buttonByText(document, 'Run task'))
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.deepEqual(state.createCalls, [{ profileId: 'coder', model: 'faux/alternate' }])
  })

  test('switching models, tiers and templates keeps the same draft and explicit environment', async () => {
    const starters = [{ model: 'faux/alternate', modelScope: 'session' as const, label: 'Fill task', prompt: 'run {{task}}' }]
    const store = await mountStandbyPane({ ...coder, cwd: '/work' }, { ...modelSetup, profiles: [{ ...modelSetup.profiles[0]!, starters }] })
    const id = activeId()
    await actClick(buttonByText(document, 'Fill task'))
    typeText(q<HTMLInputElement>('.template-slot-composer input')!, 'task details')
    await actClick(q('.template-slot-clear-btn'))
    assert.equal(getStandbyDraft(id).model, undefined)
    typeText(coderInput(), 'AAA')
    await pickModelLevel('alternate', 'high')
    act(() => store.patchCatalog({ models: modelSetup.models.map(m => ({ ...m, defaultCwd: '/changed' })) }))
    await act(async () => startNewTopic(store))
    assert.equal(activeId(), id)
    clickButton('button.composer-model-button')
    await actClick(getByText(document, 'review', '.composer-model-row-main'))
    assert.equal(q('.agent-standby-directory')?.textContent, '/work')
    assert.equal(coderInput().value, 'AAA')
    await actKey(coderInput(), 'Enter')
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.deepEqual(state.createCalls[0], { profileId: 'coder', model: 'tier/review', nodeId: 'local', cwd: '/work' })
  })

  test('new topic restores the profile model and drops one-turn overrides without changing the directory', async () => {
    const store = await mountStandbyPane({ ...coder, cwd: '/work' }, modelSetup)
    await pickModelLevel('alternate', 'high', true)
    assert.equal(getStandbyDraft(activeId()).nextTurnModel, 'faux/alternate')
    await act(async () => startNewTopic(store))
    assert.equal(q('.composer-model-label')?.textContent?.trim(), 'main')
    assert.equal(getStandbyDraft(activeId()).nextTurnThinkingLevel, undefined)
    assert.equal(q('.agent-standby-directory')?.textContent, '/work')
  })

  test('new topic resets model-only choices but preserves an unfinished message and its model', async () => {
    state.modelsOverride = { ...TWO_MODELS, defaultModel: 'faux/glm-4.6' }
    const store = await mountStandbyPane()
    await pickModelLevel('claude-opus-4-6', 'max')
    await act(async () => startNewTopic(store))
    assert.equal(q('.composer-model-label')?.textContent?.trim(), 'glm-4.6')
    assert.equal(getStandbyDraft(activeId()).thinkingLevel, undefined)
    typeText(textarea(), 'unfinished')
    await pickModelLevel('claude-opus-4-6', 'max')
    await act(async () => startNewTopic(store))
    assert.equal(textarea().value, 'unfinished')
    assert.equal(getStandbyDraft(activeId()).thinkingLevel, 'max')
    await actKey(textarea(), 'Enter')
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    await act(async () => startNewTopic(store, { source: { kind: 'agent', profileId: 'assistant' } }))
    assert.equal(q('.composer-model-label')?.textContent?.trim(), 'glm-4.6')
  })

  test('model selection, default reset, zero/no-default onboarding CTAs, preflight block, and one-turn Temp override', async () => {
    await mountStandbyPane()
    await pickModelLevel('glm-4.6', 'high')
    assert.ok(document.body.querySelector('.composer-model-popover') === null && q('button.composer-model-button')?.textContent?.includes('glm-4.6'))
    await typeAndSend(textarea(), '带模型偏好')
    await waitForCondition(() => state.submitCalls.length === 1 && state.patchCalls.length === 1)
    assert.equal((state.createCalls[0] as { model?: string }).model, 'faux/glm-4.6')
    assert.deepEqual(state.patchCalls, [{ id: 9, body: { thinkingLevel: 'high' } }])
    resetStandbyHarness(false)

    state.modelsOverride = { ...TWO_MODELS, defaultModel: 'faux/glm-4.6' }
    await mountStandbyPane()
    clickButton('button.composer-model-button')
    await actClick(buttonByText(document.body, 'claude-opus-4-6')); await settle()
    assert.ok(q('button.composer-model-button')?.textContent?.includes('claude-opus-4-6'))
    clickButton('button.composer-model-button')
    const resetBtn = buttonByText(document.body, 'Follow profile default')
    assert.equal(resetBtn.disabled, false); await actClick(resetBtn); await settle()
    assert.ok(q('button.composer-model-button')?.textContent?.includes('glm-4.6'))
    await typeAndSend(textarea(), 'Default model发送')
    await waitForCondition(() => state.createCalls.length === 1)
    assert.deepEqual(state.createCalls[0], { profileId: 'assistant' })
    resetStandbyHarness(false)

    state.modelsOverride = { models: [], thinkingLevels: {} }
    const emptyStore = await mountStandbyPane()
    const emptyId = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const ctaBtn = q<HTMLButtonElement>('.agent-standby-pane .callout-warn button')!
    assert.ok(q('.agent-standby-pane .callout-warn')?.textContent?.includes('No available models configured yet'))
    await actClick(ctaBtn); await waitForCondition(() => emptyStore.getRightTarget()?.kind === 'models')
    assert.deepEqual(emptyStore.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant', draftId: emptyId })
    resetStandbyHarness(false)

    state.modelsOverride = { models: [{ provider: 'faux', modelId: 'glm-4.6', available: true }], thinkingLevels: { 'faux/glm-4.6': ['off', 'low', 'high'] } }
    const noDefStore = await mountStandbyPane()
    assert.ok(q('.agent-standby-pane .callout-warn')?.textContent?.includes('No default model selected yet'))
    const noDefIn = textarea()
    await typeAndSend(noDefIn, '未选默认模型测试')
    await waitForCondition(() => q('.agent-standby-error') !== null)
    assert.ok(state.createCalls.length === 0 && q('.agent-standby-anchored') === null)
    await actClick(q<HTMLButtonElement>('.agent-standby-error button[aria-label="Close"]')!); await settle()
    assert.ok(q('.agent-standby-error') === null)
    await pickModelLevel('glm-4.6', 'high')
    assert.ok(q('.agent-standby-pane .callout-warn') === null)
    await actKey(noDefIn, 'Enter')
    await waitForCondition(() => noDefStore.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual([state.createCalls[0], state.patchCalls], [{ profileId: 'assistant', model: 'faux/glm-4.6' }, [{ id: 9, body: { thinkingLevel: 'high' } }]])
    resetStandbyHarness(false)

    state.modelsOverride = TWO_MODELS
    await mountStandbyPane()
    await pickModelLevel('glm-4.6', 'low'); await pickModelLevel('claude-opus-4-6', 'max', true)
    assert.ok(q('.composer-picker-root.composer-model-has-next-turn') !== null)
    assert.deepEqual([q('.composer-model-temp-badge')?.textContent?.trim(), q('.composer-model-label')?.textContent?.trim(), q('.composer-model-level')?.textContent?.trim()], ['Temp', 'claude-opus-4-6', '· max'])
    await actClick(q<HTMLButtonElement>('button.composer-model-next-turn-clear')); await settle()
    assert.deepEqual([q('.composer-model-temp-badge'), q('.composer-model-label')?.textContent?.trim(), q('.composer-model-level')?.textContent?.trim()], [null, 'glm-4.6', '· low'])
    await pickModelLevel('claude-opus-4-6', 'max', true)
    await typeAndSend(textarea(), '单轮模型首发')
    await waitForCondition(() => state.submitCalls.length === 1 && state.patchCalls.length === 1)
    assert.deepEqual([state.createCalls[0], state.patchCalls, state.submitCalls[0]?.body], [
      { profileId: 'assistant', model: 'faux/glm-4.6' },
      [{ id: 9, body: { thinkingLevel: 'low' } }],
      { text: '单轮模型首发', model: 'anthropic/claude-opus-4-6', thinkingLevel: 'max' },
    ])
  })
})
