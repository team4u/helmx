/**
 * Agent standby pane core lifecycle & first-send tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { UiStateStore } from '@helmx/ui'
import { getLastCreatedProfileId, recordLastCreatedProfile } from '../src/profiles/last-created-profile.js'
import { act } from 'react'
import { actClick, actKey, buttonByText, ensureHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { findVisibleComposerEditor, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import {
  MAIN_LABEL, clickButton, dropFiles, hasNotice, makeGate, mountStandbyApp, mountStandbyPane, pressEnter,
  readInputText, resetStandbyHarness, sendStandbySseEvent, settle, standbyState as state, summary, textarea, typeInto,
} from './helpers/standby-app-harness.js'

ensureHappyDom()

const MAIN_SEL = `textarea.composer-textarea[aria-label="${MAIN_LABEL}"]`
const TWO_MODELS = {
  models: [{ provider: 'faux', modelId: 'glm-4.6', available: true }, { provider: 'anthropic', modelId: 'claude-opus-4-6', available: true }],
  thinkingLevels: { 'faux/glm-4.6': ['off', 'low', 'high'], 'anthropic/claude-opus-4-6': ['off', 'medium', 'max'] },
}
const q = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)
const typeAndSend = async (input: HTMLTextAreaElement, text: string) => { act(() => { typeInto(input, text) }); await act(async () => { pressEnter(input) }) }

async function openNewTopicAndPick(label: string) {
  await actClick(q<HTMLButtonElement>('.sidebar-new-topic-btn')!)
  await settle()
  await actClick([...document.querySelectorAll<HTMLElement>('.profile-picker-popover [role="option"]')].find((el) => el.textContent?.includes(label))!)
  await settle()
}

async function pickModelLevel(modelSubstr: string, level: string, tempTab = false) {
  clickButton('button.composer-model-button')
  const pop = document.body.querySelector<HTMLElement>('.composer-model-popover')!
  if (tempTab) {
    await actClick([...pop.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find((b) => b.textContent?.trim() === 'Temp')!)
    await settle()
  }
  const row = [...pop.querySelectorAll<HTMLElement>('.composer-model-row')].find((r) => r.querySelector('.composer-model-row-main')?.textContent?.includes(modelSubstr))!
  await actClick([...row.querySelectorAll<HTMLButtonElement>('.composer-model-level-chip')].find((b) => b.textContent?.trim() === level)!)
  await settle()
}

describe('agent-standby', () => {
  afterEach(() => resetStandbyHarness(false))

  test('deep-linked standby, sidebar new-topic entry, first-send dedupe/replace, and right-stage/SSE highlight', async () => {
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    assert.ok(q('.agent-standby-pane') && document.body.textContent?.includes('Your first message creates the conversation') && document.body.textContent?.includes('打个招呼') && textarea(MAIN_LABEL) && state.createCalls.length === 0)
    resetStandbyHarness(false)

    state.conversations.push(summary(5, { profileId: 'coder' }))
    await mountStandbyApp('#/c/1')
    const activeRow = q('.sidebar-overview-item.nav-item-active')
    assert.ok(activeRow?.textContent?.includes('会话 1') && activeRow?.querySelector('.sidebar-overview-open')?.getAttribute('aria-current') === 'page' && !q('.sidebar-new-topic-btn')?.className.includes('is-active'))

    await openNewTopicAndPick('个人助理')
    assert.equal(window.location.hash, '#/a/assistant')
    assert.ok(q('.agent-standby-pane') && q('.sidebar-new-topic-btn')?.className.includes('is-active'))
    assert.equal(state.createCalls.length, 0)
    await openNewTopicAndPick('编码专员')
    assert.equal(window.location.hash, '#/a/coder')
    assert.ok(q('.sidebar-new-topic-btn')?.getAttribute('aria-current') === 'page' && q('.sidebar-overview-item.nav-item-active') === null)
    await act(async () => { sendStandbySseEvent({ type: 'conversation.upsert', conversation: { ...summary(1), updatedAt: 99 } }) })
    await settle()
    assert.ok(q('.sidebar-new-topic-btn')?.className.includes('is-active'))
    resetStandbyHarness(false)

    // First-send chain with double-click dedupe & history.replaceState
    const replaces: string[] = []
    const origReplace = history.replaceState.bind(history)
    history.replaceState = ((d: unknown, u: string, url?: string | URL | null) => { replaces.push(String(url)); return origReplace(d, u, url) }) as typeof history.replaceState
    try {
      state.createGate = makeGate()
      await mountStandbyApp('#/a/coder')
      const input = await waitForComposerEditor(document, '.agent-standby-pane .composer-textarea')
      act(() => { typeInto(input, '你好，Start new topic') })
      await act(async () => { pressEnter(input); pressEnter(input) })
      assert.deepEqual(state.createCalls, [{ profileId: 'coder' }])
      await act(async () => { state.createGate!.resolve() })
      await waitForCondition(() => window.location.hash === '#/c/9' && document.body.textContent?.includes('会话 9') === true)
      assert.deepEqual(state.submitCalls, [{ id: 9, body: { text: '你好，Start new topic' } }])
      assert.ok(replaces.at(-1) === '#/c/9' && findVisibleComposerEditor(document, MAIN_SEL) === null)

      await actClick(q('[data-conversation-id="1"] .sidebar-overview-open'))
      await waitForCondition(() => window.location.hash === '#/c/1')
      const existingInput = await waitForComposerEditor(document, '[data-conversation-staged="true"] .composer-textarea')
      act(() => setComposerText(existingInput, '继续之前的会话'))
      await actKey(existingInput, 'Enter')
      assert.deepEqual(state.submitCalls.map((call) => call.id), [9, 1])
      await actClick(q('.workspace-tab-add-btn'))
      await waitForCondition(() => window.location.hash === '#/a/coder')
    } finally { history.replaceState = origReplace }
    resetStandbyHarness(false)

    // Right-stage standby first send leaves primary untouched
    await mountStandbyApp('#/c/1?right=a/assistant')
    await typeAndSend(textarea(MAIN_LABEL), '右屏首发')
    await waitForCondition(() => window.location.hash === '#/c/1?right=c%2F9')
    assert.equal(state.createCalls.length, 1)
    assert.equal(state.submitCalls.length, 1)
    assert.ok(document.body.textContent?.includes('会话 1') && q('.helmx-right-pane')?.textContent?.includes('会话 9'))
  })

  test('create/submit failures preserve draft & retry cleanly; attachments & starter guard', async () => {
    state.createFailures = 1
    const s1 = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    act(() => recordLastCreatedProfile(s1.uiState, 'coder'))
    const in1 = textarea(MAIN_LABEL)
    await typeAndSend(in1, '第一条')
    await waitForCondition(() => q('.agent-standby-error') !== null)
    assert.ok(state.createCalls.length === 1 && q('.agent-standby-error')?.textContent?.includes('create failed') && readInputText(in1) === '第一条')
    assert.equal(getLastCreatedProfileId(s1.uiState), 'coder')
    await act(async () => { pressEnter(in1) })
    await waitForCondition(() => s1.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual([state.createCalls.length, state.submitCalls.length, s1.getPrimaryTarget()], [2, 1, { kind: 'conversation', conversationId: 9 }])
    resetStandbyHarness(false)

    state.submitFailures = 1
    const uiState = new UiStateStore({ autoBindUnload: false })
    const s2 = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' }, { uiState })
    const in2 = textarea(MAIN_LABEL)
    await typeAndSend(in2, '会创建但发送失败')
    await waitForCondition(() => q('.agent-standby-error') !== null)
    assert.deepEqual([state.createCalls.length, state.submitCalls.length, readInputText(in2), s2.getPrimaryTarget()], [1, 1, '会创建但发送失败', { kind: 'agent', profileId: 'assistant' }])
    const reopenedUiState = new UiStateStore({ autoBindUnload: false })
    assert.equal(getLastCreatedProfileId(reopenedUiState), 'assistant')
    reopenedUiState.dispose()
    act(() => recordLastCreatedProfile(s2.uiState, 'coder'))
    await act(async () => { pressEnter(in2) })
    await waitForCondition(() => s2.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual([state.createCalls.length, state.submitCalls.length, state.submitCalls[1]!.id], [1, 2, 9])
    assert.equal(getLastCreatedProfileId(s2.uiState), 'coder')
    resetStandbyHarness(false)

    // Starter & attachments create -> upload -> submit
    const s3 = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const starterBtn = q<HTMLButtonElement>('button.timeline-starter-btn')!
    await actClick(starterBtn); await settle()
    const in3 = textarea(MAIN_LABEL)
    assert.equal(readInputText(in3), 'say hi')
    act(() => { typeInto(in3, '带附件') })
    await actClick(starterBtn); await settle()
    assert.ok(readInputText(in3) === '带附件' && hasNotice(s3, 'Handle the current draft'))

    await act(async () => { dropFiles(q('.agent-standby-pane .composer-box')!, [new File(['hello'], 'note.txt', { type: 'text/plain' })]) })
    await settle()
    assert.ok(document.body.textContent?.includes('note.txt') && document.body.textContent?.includes('Pending') && state.uploadCalls.length + state.createCalls.length === 0)
    await act(async () => { pressEnter(in3) })
    await waitForCondition(() => s3.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual(state.uploadCalls, [{ id: 9, name: 'note.txt' }])
    assert.deepEqual((state.submitCalls[0]!.body as { attachments?: string[] }).attachments, ['art-1'])
  })

  test('URL env inheritance, primary/split isolation, mid-wait navigation, new-topic button, and profile unavailable/loading/error states', async () => {
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' })
    assert.equal(q<HTMLInputElement>('input[aria-label="New conversation working directory"]')?.value, '/remote/work')
    await typeAndSend(textarea(MAIN_LABEL), '继续远端工作')
    await waitForCondition(() => state.createCalls.length === 1)
    assert.deepEqual(state.createCalls[0], { profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' })
    resetStandbyHarness(false)

    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' }, { rightTarget: { kind: 'agent', profileId: 'coder' } })
    act(() => { typeInto(textarea(MAIN_LABEL), '主屏草稿') }); await settle()
    assert.deepEqual([readInputText(textarea(MAIN_LABEL)), readInputText(textarea('Type the first message to 编码专员'))], ['主屏草稿', ''])
    resetStandbyHarness(false)

    state.createGate = makeGate()
    const s3 = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    await typeAndSend(textarea(MAIN_LABEL), '等待期切走')
    await act(async () => { s3.actions.openTarget({ kind: 'conversation', conversationId: 1 }) }); await settle()
    await act(async () => { state.createGate!.resolve() })
    await waitForCondition(() => state.submitCalls.length === 1 && hasNotice(s3, 'Sent and conversation created'))
    assert.deepEqual(s3.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    resetStandbyHarness(false)

    await mountStandbyApp('#/c/3')
    // The conversation top bar never repeats "New topic" as a button: the tab bar `+` shares the
    // Mod+Shift+O resolver, which lends the human conversation's agent only — its node and working
    // directory stay with that conversation, so the topic opens on the agent's default environment.
    assert.ok(q('.conversation-topbar .conv-new-topic-btn') === null && q('.conversation-topbar button[aria-label="New topic"]') === null)
    clickButton('.workspace-tab-add-btn'); await settle()
    assert.ok(window.location.hash === '#/a/assistant' && state.createCalls.length === 0 && q('input[aria-label="New conversation working directory"]') === null)
    resetStandbyHarness(false)

    // The top bar `···` menu keeps "New topic" as an entry with the same commit as `/new`: role only, default environment.
    await mountStandbyApp('#/c/3')
    assert.ok(q('.conversation-topbar button[aria-label="More conversation actions"]') !== null)
    await act(async () => { q<HTMLButtonElement>('.conversation-topbar button[aria-label="More conversation actions"]')!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
    await actClick([...document.body.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')].find((el) => el.textContent?.includes('New topic (/new)'))!)
    await settle()
    assert.ok(window.location.hash === '#/a/assistant' && state.resetCalls.length + state.createCalls.length === 0 && q('.agent-standby-pane') !== null)
    // The standby composer takes the focus ticket; the closed menu does not pull focus back.
    assert.ok(document.activeElement === q(MAIN_SEL))
    resetStandbyHarness(false)

    // Unavailable / loading / failed profiles
    await mountStandbyPane({ kind: 'agent', profileId: 'managed' })
    assert.ok(document.body.textContent?.includes('This profile does not support manual new conversations') && document.querySelectorAll('textarea.composer-textarea[data-composer-draft-managed="true"]').length === 0)
    resetStandbyHarness(false)

    state.assetsGate = makeGate()
    const sLoad = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' }, { profiles: [], profilesLoaded: false, assetsLoaded: false })
    const refresh = sLoad.actions.refreshAssets()
    await waitForCondition(() => document.body.textContent?.includes('Loading profile info') === true)
    assert.ok(!document.body.textContent?.includes('does not exist or was deleted'))
    await act(async () => { state.assetsGate!.resolve(); await refresh })
    await waitForComposerEditor(document, MAIN_SEL)
    resetStandbyHarness(false)

    state.profilesFail = true
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' }, { profiles: [], profilesLoaded: true, assetsLoaded: true, loadErrors: { 'assets:profiles': 'profiles down' } })
    assert.ok(document.body.textContent?.includes('Profile info failed to load') && document.body.textContent?.includes('profiles down') && !document.body.textContent?.includes('does not exist or was deleted'))
    state.profilesFail = false
    await actClick(buttonByText(document, /^Retry$/))
    await waitForComposerEditor(document, MAIN_SEL)
  })

  test('model selection, default reset, zero/no-default onboarding CTAs, preflight block, and one-turn Temp override', async () => {
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    await pickModelLevel('glm-4.6', 'high')
    assert.ok(document.body.querySelector('.composer-model-popover') === null && q('button.composer-model-button')?.textContent?.includes('glm-4.6'))
    await typeAndSend(textarea(MAIN_LABEL), '带模型偏好')
    await waitForCondition(() => state.submitCalls.length === 1 && state.patchCalls.length === 1)
    assert.equal((state.createCalls[0] as { model?: string }).model, 'faux/glm-4.6')
    assert.deepEqual(state.patchCalls, [{ id: 9, body: { thinkingLevel: 'high' } }])
    resetStandbyHarness(false)

    state.modelsOverride = { ...TWO_MODELS, defaultModel: 'faux/glm-4.6' }
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    clickButton('button.composer-model-button')
    await actClick([...document.body.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) => b.textContent?.includes('claude-opus-4-6'))!); await settle()
    assert.ok(q('button.composer-model-button')?.textContent?.includes('claude-opus-4-6'))
    clickButton('button.composer-model-button')
    const resetBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button.composer-model-reset')].find((b) => b.textContent?.includes('Follow profile default'))!
    assert.equal(resetBtn.disabled, false); await actClick(resetBtn); await settle()
    assert.ok(q('button.composer-model-button')?.textContent?.includes('glm-4.6'))
    await typeAndSend(textarea(MAIN_LABEL), 'Default model发送')
    await waitForCondition(() => state.createCalls.length === 1)
    assert.deepEqual(state.createCalls[0], { profileId: 'assistant' })
    resetStandbyHarness(false)

    state.modelsOverride = { models: [], thinkingLevels: {} }
    const emptyStore = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const ctaBtn = q<HTMLButtonElement>('.agent-standby-pane .callout-warn button')!
    assert.ok(q('.agent-standby-pane .callout-warn')?.textContent?.includes('No available models configured yet'))
    await actClick(ctaBtn); await waitForCondition(() => emptyStore.getRightTarget()?.kind === 'models')
    assert.deepEqual(emptyStore.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
    resetStandbyHarness(false)

    state.modelsOverride = { models: [{ provider: 'faux', modelId: 'glm-4.6', available: true }], thinkingLevels: { 'faux/glm-4.6': ['off', 'low', 'high'] } }
    const noDefStore = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    assert.ok(q('.agent-standby-pane .callout-warn')?.textContent?.includes('No default model selected yet'))
    const noDefIn = textarea(MAIN_LABEL)
    await typeAndSend(noDefIn, '未选默认模型测试')
    await waitForCondition(() => q('.agent-standby-error') !== null)
    assert.ok(state.createCalls.length === 0 && q('.agent-standby-anchored') === null)
    await actClick(q<HTMLButtonElement>('.agent-standby-error button[aria-label="Close"]')!); await settle()
    assert.ok(q('.agent-standby-error') === null)
    await pickModelLevel('glm-4.6', 'high')
    assert.ok(q('.agent-standby-pane .callout-warn') === null)
    await act(async () => { pressEnter(noDefIn) })
    await waitForCondition(() => noDefStore.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual([state.createCalls[0], state.patchCalls], [{ profileId: 'assistant', model: 'faux/glm-4.6' }, [{ id: 9, body: { thinkingLevel: 'high' } }]])
    resetStandbyHarness(false)

    state.modelsOverride = TWO_MODELS
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    await pickModelLevel('glm-4.6', 'low'); await pickModelLevel('claude-opus-4-6', 'max', true)
    assert.ok(q('.composer-picker-root.composer-model-has-next-turn') !== null)
    assert.deepEqual([q('.composer-model-temp-badge')?.textContent?.trim(), q('.composer-model-label')?.textContent?.trim(), q('.composer-model-level')?.textContent?.trim()], ['Temp', 'claude-opus-4-6', '· max'])
    await actClick(q<HTMLButtonElement>('button.composer-model-next-turn-clear')); await settle()
    assert.deepEqual([q('.composer-model-temp-badge'), q('.composer-model-label')?.textContent?.trim(), q('.composer-model-level')?.textContent?.trim()], [null, 'glm-4.6', '· low'])
    await pickModelLevel('claude-opus-4-6', 'max', true)
    await typeAndSend(textarea(MAIN_LABEL), '单轮模型首发')
    await waitForCondition(() => state.submitCalls.length === 1 && state.patchCalls.length === 1)
    assert.deepEqual([state.createCalls[0], state.patchCalls, state.submitCalls[0]?.body], [
      { profileId: 'assistant', model: 'faux/glm-4.6' },
      [{ id: 9, body: { thinkingLevel: 'low' } }],
      { text: '单轮模型首发', model: 'anthropic/claude-opus-4-6', thinkingLevel: 'max' },
    ])
  })
})
