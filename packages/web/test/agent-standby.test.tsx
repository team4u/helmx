/**
 * Agent standby pane core lifecycle & first-send tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act } from 'react'
import { actClick, buttonByText, ensureHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { findVisibleComposerEditor, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import {
  MAIN_LABEL,
  clickButton,
  dropFiles,
  hasNotice,
  makeGate,
  mountStandbyApp,
  mountStandbyPane,
  pressEnter,
  readInputText,
  resetStandbyHarness,
  sendStandbySseEvent,
  settle,
  standbyState as state,
  summary,
  textarea,
  typeInto,
} from './helpers/standby-app-harness.js'

ensureHappyDom()

const MAIN_SEL = `textarea.composer-textarea[aria-label="${MAIN_LABEL}"]`

const navigateHash = (hash: string) => {
  window.history.pushState(null, '', hash)
  window.dispatchEvent(new Event('hashchange'))
}

const typeAndSend = async (input: HTMLTextAreaElement, text: string) => {
  act(() => {
    typeInto(input, text)
  })
  await act(async () => {
    pressEnter(input)
  })
}

async function openNewTopicMenuAndPick(label: string) {
  const trigger = document.querySelector<HTMLButtonElement>('.sidebar-new-topic-btn')
  assert.ok(trigger)
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  })
  await settle()
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
    el.textContent?.includes(label),
  )
  assert.ok(item)
  await actClick(item)
  await settle()
}

async function pickModelLevel(modelSubstr: string, level: string, tempTab = false) {
  clickButton('button.composer-model-button')
  const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
  assert.ok(popover)
  if (tempTab) {
    const tab = [...popover.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find(
      (b) => b.textContent?.trim() === 'Temp',
    )
    assert.ok(tab)
    await actClick(tab)
    await settle()
  }
  const row = [...popover.querySelectorAll<HTMLElement>('.composer-model-row')].find((r) =>
    r.querySelector('.composer-model-row-main')?.textContent?.includes(modelSubstr),
  )!
  assert.ok(row)
  const chip = [...row.querySelectorAll<HTMLButtonElement>('.composer-model-level-chip')].find(
    (b) => b.textContent?.trim() === level,
  )!
  assert.ok(chip)
  await actClick(chip)
  await settle()
}

describe('agent-standby', () => {
  afterEach(() => {
    resetStandbyHarness(false)
  })

  test('deep-linked standby pane: renders intro and input with zero POST create throughout', async () => {
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    assert.ok(document.querySelector('.agent-standby-pane'))
    assert.ok(document.body.textContent?.includes('Your first message creates the conversation'))
    assert.ok(document.body.textContent?.includes('打个招呼'))
    assert.ok(textarea(MAIN_LABEL))
    assert.equal(state.createCalls.length, 0)
  })

  test('sidebar new-topic entry: multi-profile dropdown enters standby without pre-creating', async () => {
    await mountStandbyApp('#/c/1')
    await openNewTopicMenuAndPick('个人助理')
    assert.equal(window.location.hash, '#/a/assistant')
    assert.ok(document.querySelector('.agent-standby-pane'))
    assert.ok(document.querySelector('.sidebar-new-topic-btn')?.className.includes('is-active'))
    assert.equal(state.createCalls.length, 0)

    await act(async () => {
      navigateHash('#/a/coder')
    })
    await waitForCondition(() => window.location.hash === '#/a/coder')
    assert.ok(document.querySelector('.agent-standby-pane'))
    assert.ok(document.querySelector('.sidebar-new-topic-btn')?.className.includes('is-active'))
    assert.equal(state.createCalls.length, 0)
  })

  test('first-send chain: Enter creates and submits, double-click dedupes, success replaces into conversation', async () => {
    const replaces: string[] = []
    const originalPush = history.pushState.bind(history)
    const originalReplace = history.replaceState.bind(history)
    history.pushState = ((data: unknown, unused: string, url?: string | URL | null) =>
      originalPush(data, unused, url)) as typeof history.pushState
    history.replaceState = ((data: unknown, unused: string, url?: string | URL | null) => {
      replaces.push(String(url))
      return originalReplace(data, unused, url)
    }) as typeof history.replaceState
    try {
      state.createGate = makeGate()
      await mountStandbyApp('#/a/assistant')
      const input = textarea(MAIN_LABEL)
      act(() => {
        typeInto(input, '你好，Start new topic')
      })
      await act(async () => {
        pressEnter(input)
        pressEnter(input)
      })
      assert.equal(state.createCalls.length, 1)
      assert.deepEqual(state.createCalls[0], { profileId: 'assistant' })
      await act(async () => {
        state.createGate!.resolve()
      })
      await waitForCondition(() => window.location.hash === '#/c/9' && document.body.textContent?.includes('会话 9') === true)
      assert.equal(state.submitCalls.length, 1)
      assert.equal(state.submitCalls[0]!.id, 9)
      assert.equal((state.submitCalls[0]!.body as { text?: string }).text, '你好，Start new topic')
      assert.equal((state.submitCalls[0]!.body as { origin?: string }).origin, 'human')
      assert.equal(window.location.hash, '#/c/9')
      assert.equal(replaces.at(-1), '#/c/9')
      assert.ok(document.body.textContent?.includes('会话 9'))
      assert.equal(findVisibleComposerEditor(document, MAIN_SEL), null)
    } finally {
      history.pushState = originalPush
      history.replaceState = originalReplace
    }
  })

  test('create failure: draft and attachments preserved, explicit error, retry succeeds', async () => {
    state.createFailures = 1
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    await typeAndSend(input, '第一条')
    await waitForCondition(() => document.querySelector('.agent-standby-error') !== null)
    assert.equal(state.createCalls.length, 1)
    assert.ok(document.querySelector('.agent-standby-error')?.textContent?.includes('create failed'))
    assert.equal(readInputText(input), '第一条')

    await act(async () => {
      pressEnter(input)
    })
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.equal(state.createCalls.length, 2)
    assert.equal(state.submitCalls.length, 1)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  })

  test('submit failure after create: keeps real conversation id; retry never re-creates', async () => {
    state.submitFailures = 1
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    await typeAndSend(input, '会创建但发送失败')
    await waitForCondition(() => document.querySelector('.agent-standby-error') !== null)
    assert.equal(state.createCalls.length, 1)
    assert.equal(state.submitCalls.length, 1)
    assert.equal(readInputText(input), '会创建但发送失败')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })

    await act(async () => {
      pressEnter(input)
    })
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.equal(state.createCalls.length, 1)
    assert.equal(state.submitCalls.length, 2)
    assert.equal(state.submitCalls[1]!.id, 9)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  })

  test('attachments: staged locally before send; first send follows create -> upload -> submit', async () => {
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const box = document.querySelector<HTMLElement>('.agent-standby-pane .composer-box')!
    await act(async () => {
      dropFiles(box, [new File(['hello'], 'note.txt', { type: 'text/plain' })])
    })
    await settle()
    assert.ok(document.body.textContent?.includes('note.txt'))
    assert.ok(document.body.textContent?.includes('Pending'))
    assert.equal(state.uploadCalls.length, 0)
    assert.equal(state.createCalls.length, 0)

    await typeAndSend(textarea(MAIN_LABEL), '带附件')
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.equal(state.createCalls.length, 1)
    assert.deepEqual(state.uploadCalls, [{ id: 9, name: 'note.txt' }])
    assert.deepEqual((state.submitCalls[0]!.body as { attachments?: string[] }).attachments, ['art-1'])
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  })

  test('starter: prefills an empty draft; never overwrites a non-empty one and notifies', async () => {
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const starterBtn = document.querySelector<HTMLButtonElement>('button.timeline-starter-btn')!
    await actClick(starterBtn)
    await settle()
    const input = textarea(MAIN_LABEL)
    assert.equal(readInputText(input), 'say hi')
    act(() => {
      typeInto(input, '我自己写的')
    })
    await actClick(starterBtn)
    await settle()
    assert.equal(readInputText(textarea(MAIN_LABEL)), '我自己写的')
    assert.ok(hasNotice(store, 'Handle the current draft'))
  })

  test('URL environment inheritance: standby target carries remote node and directory faithfully', async () => {
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' })
    const cwdInput = document.querySelector<HTMLInputElement>('input[aria-label="New conversation working directory"]')
    assert.equal(cwdInput?.value, '/remote/work')
    await typeAndSend(textarea(MAIN_LABEL), '继续远端工作')
    await waitForCondition(() => state.createCalls.length === 1)
    assert.deepEqual(state.createCalls[0], { profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' })
  })

  test('primary/split draft isolation: two standby drafts never cross-talk', async () => {
    await mountStandbyPane(
      { kind: 'agent', profileId: 'assistant' },
      { rightTarget: { kind: 'agent', profileId: 'coder' } },
    )
    assert.ok(textarea('Type the first message to 编码专员'))
    act(() => {
      typeInto(textarea(MAIN_LABEL), '主屏草稿')
    })
    await settle()
    assert.equal(readInputText(textarea(MAIN_LABEL)), '主屏草稿')
    assert.equal(readInputText(textarea('Type the first message to 编码专员')), '')
  })

  test('switching away mid-wait: success never hijacks navigation; announces via notice', async () => {
    state.createGate = makeGate()
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    await typeAndSend(textarea(MAIN_LABEL), '等待期切走')
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    })
    await settle()
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    await act(async () => {
      state.createGate!.resolve()
    })
    await waitForCondition(() => state.submitCalls.length === 1 && hasNotice(store, 'Sent and conversation created'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  })

  test('new-topic button: enters standby inheriting remote environment, pre-creating nothing', async () => {
    await mountStandbyApp('#/c/3')
    clickButton('button[title^="Start a new topic under the current agent"]')
    await settle()
    assert.equal(window.location.hash, `#/a/assistant?node=remote-1&cwd=${encodeURIComponent('/remote/work')}`)
    assert.equal(state.createCalls.length, 0)
    assert.equal(
      document.querySelector<HTMLInputElement>('input[aria-label="New conversation working directory"]')?.value,
      '/remote/work',
    )
  })

  test('unavailable states shown honestly: plugin-disabled profile', async () => {
    await mountStandbyPane({ kind: 'agent', profileId: 'managed' })
    assert.ok(document.body.textContent?.includes('This profile does not support manual new conversations'))
    assert.equal(document.querySelectorAll('textarea.composer-textarea[data-composer-draft-managed="true"]').length, 0)
    assert.equal(state.createCalls.length, 0)
  })

  test('assets not loaded never mis-judged as missing: explicit loading state', async () => {
    state.assetsGate = makeGate()
    const store = await mountStandbyPane(
      { kind: 'agent', profileId: 'assistant' },
      { profiles: [], profilesLoaded: false, assetsLoaded: false },
    )
    const refreshPromise = store.actions.refreshAssets()
    await waitForCondition(() => document.body.textContent?.includes('Loading profile info') === true)
    assert.ok(!document.body.textContent?.includes('does not exist or was deleted'))
    await act(async () => {
      state.assetsGate!.resolve()
      await refreshPromise
    })
    await waitForComposerEditor(document, MAIN_SEL)
    assert.ok(textarea(MAIN_LABEL))
  })

  test('model & thinking level: model rides with create; thinking level patches after creation', async () => {
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    await pickModelLevel('glm-4.6', 'high')
    assert.ok(document.body.querySelector('.composer-model-popover') === null)
    assert.ok(document.querySelector('button.composer-model-button')?.textContent?.includes('glm-4.6'))
    await typeAndSend(textarea(MAIN_LABEL), '带模型偏好')
    await waitForCondition(() => state.submitCalls.length === 1 && state.patchCalls.length === 1)
    assert.equal((state.createCalls[0] as { model?: string }).model, 'faux/glm-4.6')
    assert.deepEqual(state.patchCalls, [{ id: 9, body: { thinkingLevel: 'high' } }])
  })

  test('right-stage standby first send: primary untouched; new conversation lands on right stage only', async () => {
    await mountStandbyApp('#/c/1?right=a/assistant')
    assert.ok(document.body.textContent?.includes('会话 1'))
    await typeAndSend(textarea(MAIN_LABEL), '右屏首发')
    await waitForCondition(() => window.location.hash === '#/c/1?right=c%2F9')
    assert.equal(state.createCalls.length, 1)
    assert.equal(state.submitCalls.length, 1)
    assert.ok(document.body.textContent?.includes('会话 1'))
    assert.ok(document.querySelector('.helmx-right-pane')?.textContent?.includes('会话 9'))
  })

  test('model selection restores defaults: create carries no model after reset', async () => {
    state.modelsOverride = {
      models: [
        { provider: 'faux', modelId: 'glm-4.6', available: true },
        { provider: 'anthropic', modelId: 'claude-opus-4-6', available: true },
      ],
      thinkingLevels: {
        'faux/glm-4.6': ['off', 'low', 'high'],
        'anthropic/claude-opus-4-6': ['off', 'medium', 'max'],
      },
      defaultModel: 'faux/glm-4.6',
    }
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    clickButton('button.composer-model-button')
    const opusMain = [...document.body.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) =>
      b.textContent?.includes('claude-opus-4-6'),
    )!
    await actClick(opusMain)
    await settle()
    assert.ok(document.body.querySelector('.composer-model-popover') === null)
    assert.ok(document.querySelector('button.composer-model-button')?.textContent?.includes('claude-opus-4-6'))

    clickButton('button.composer-model-button')
    const resetBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button.composer-model-reset')].find((b) =>
      b.textContent?.includes('Follow profile default'),
    )!
    assert.equal(resetBtn.disabled, false)
    await actClick(resetBtn)
    await settle()
    assert.ok(document.querySelector('button.composer-model-button')?.textContent?.includes('glm-4.6'))
    await typeAndSend(textarea(MAIN_LABEL), 'Default model发送')
    await waitForCondition(() => state.createCalls.length === 1)
    assert.deepEqual(state.createCalls[0], { profileId: 'assistant' })
  })

  test('sidebar conversation row vs standby state: highlight tracks active target and survives SSE', async () => {
    state.conversations.push(summary(5, { profileId: 'coder' }))
    await mountStandbyApp('#/c/1')

    const activeRow = document.querySelector('.sidebar-overview-item.nav-item-active')
    assert.ok(activeRow?.textContent?.includes('会话 1'))
    assert.equal(activeRow?.querySelector('.sidebar-overview-open')?.getAttribute('aria-current'), 'page')
    assert.ok(!document.querySelector('.sidebar-new-topic-btn')?.className.includes('is-active'))

    await openNewTopicMenuAndPick('编码专员')
    assert.equal(window.location.hash, '#/a/coder')
    assert.equal(state.createCalls.length, 0)
    assert.ok(document.querySelector('.sidebar-new-topic-btn')?.className.includes('is-active'))
    assert.equal(document.querySelector('.sidebar-new-topic-btn')?.getAttribute('aria-current'), 'page')
    assert.ok(document.querySelector('.sidebar-overview-item.nav-item-active') === null)

    await act(async () => {
      sendStandbySseEvent({ type: 'conversation.upsert', conversation: { ...summary(1), updatedAt: 99 } })
    })
    await settle()
    assert.ok(document.querySelector('.sidebar-new-topic-btn')?.className.includes('is-active'))
  })

  test('profile asset load failure: explicit error and retry; never fakes success', async () => {
    state.profilesFail = true
    await mountStandbyPane(
      { kind: 'agent', profileId: 'assistant' },
      { profiles: [], profilesLoaded: true, assetsLoaded: true, loadErrors: { 'assets:profiles': 'profiles down' } },
    )
    assert.ok(document.body.textContent?.includes('Profile info failed to load'))
    assert.ok(document.body.textContent?.includes('profiles down'))
    assert.ok(!document.body.textContent?.includes('does not exist or was deleted'))
    assert.equal(document.querySelectorAll('textarea.composer-textarea[data-composer-draft-managed="true"]').length, 0)
    state.profilesFail = false
    await actClick(buttonByText(document, /^Retry$/))
    await waitForComposerEditor(document, MAIN_SEL)
    assert.ok(textarea(MAIN_LABEL))
  })

  test('zero available models on standby shows onboarding CTA opening Models Center in right split', async () => {
    state.modelsOverride = { models: [], thinkingLevels: {} }
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const ctaBtn = document.querySelector<HTMLButtonElement>('.agent-standby-pane .callout-warn button')
    assert.ok(ctaBtn !== null)
    assert.ok(document.querySelector('.agent-standby-pane .callout-warn')?.textContent?.includes('No available models configured yet'))
    await actClick(ctaBtn)
    await waitForCondition(() => store.getRightTarget()?.kind === 'models')
    assert.deepEqual(store.getRightTarget(), { kind: 'models' })
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
  })

  test('usable models without global default: shows CTA, blocks before create, and recovers immediately after picking a model', async () => {
    state.modelsOverride = {
      models: [{ provider: 'faux', modelId: 'glm-4.6', available: true }],
      thinkingLevels: { 'faux/glm-4.6': ['off', 'low', 'high'] },
    }
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const warn = document.querySelector('.agent-standby-pane .callout-warn')
    assert.ok(warn !== null && warn.textContent?.includes('No default model selected yet'))

    const input = textarea(MAIN_LABEL)
    await typeAndSend(input, '未选默认模型测试')
    await waitForCondition(() => document.querySelector('.agent-standby-error') !== null)
    assert.equal(state.createCalls.length, 0, 'preflight must block before creating a zombie empty conversation')
    assert.ok(document.querySelector('.agent-standby-anchored') === null)

    // Error banner can be dismissed directly
    const closeBtn = document.querySelector<HTMLButtonElement>('.agent-standby-error button[aria-label="Close"]')!
    assert.ok(closeBtn !== null)
    await actClick(closeBtn)
    await settle()
    assert.ok(document.querySelector('.agent-standby-error') === null)

    // Picking a model in the standby composer clears CTA and lets the draft send cleanly
    await pickModelLevel('glm-4.6', 'high')
    assert.ok(document.querySelector('.agent-standby-pane .callout-warn') === null)
    await act(async () => {
      pressEnter(input)
    })
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.equal(state.createCalls.length, 1)
    assert.equal((state.createCalls[0] as { model?: string }).model, 'faux/glm-4.6')
    assert.deepEqual(state.patchCalls, [{ id: 9, body: { thinkingLevel: 'high' } }])
    assert.equal(state.submitCalls.length, 1)
  })

  test('standby one-turn override: stages Temp model, supports clear, and sends override on first submit', async () => {
    state.modelsOverride = {
      models: [
        { provider: 'faux', modelId: 'glm-4.6', available: true },
        { provider: 'anthropic', modelId: 'claude-opus-4-6', available: true },
      ],
      thinkingLevels: {
        'faux/glm-4.6': ['off', 'low', 'high'],
        'anthropic/claude-opus-4-6': ['off', 'medium', 'max'],
      },
    }
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })

    await pickModelLevel('glm-4.6', 'low')
    await pickModelLevel('claude-opus-4-6', 'max', true)
    assert.ok(document.querySelector('.composer-picker-root.composer-model-has-next-turn') !== null)
    assert.equal(document.querySelector('.composer-model-temp-badge')?.textContent?.trim(), 'Temp')
    assert.equal(document.querySelector('.composer-model-label')?.textContent?.trim(), 'claude-opus-4-6')
    assert.equal(document.querySelector('.composer-model-level')?.textContent?.trim(), '· max')

    await actClick(document.querySelector<HTMLButtonElement>('button.composer-model-next-turn-clear'))
    await settle()
    assert.ok(document.querySelector('.composer-model-temp-badge') === null)
    assert.equal(document.querySelector('.composer-model-label')?.textContent?.trim(), 'glm-4.6')
    assert.equal(document.querySelector('.composer-model-level')?.textContent?.trim(), '· low')

    await pickModelLevel('claude-opus-4-6', 'max', true)
    await typeAndSend(textarea(MAIN_LABEL), '单轮模型首发')
    await waitForCondition(() => state.submitCalls.length === 1 && state.patchCalls.length === 1)
    assert.equal((state.createCalls[0] as { model?: string }).model, 'faux/glm-4.6')
    assert.deepEqual(state.patchCalls, [{ id: 9, body: { thinkingLevel: 'low' } }])
    assert.deepEqual(state.submitCalls[0]?.body, {
      text: '单轮模型首发',
      origin: 'human',
      model: 'anthropic/claude-opus-4-6',
      thinkingLevel: 'max',
    })
  })
})
