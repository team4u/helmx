/**
 * DOM regression for the Composer model badge and thinking-level control
 * selection state (real mount + Radix Popover interaction).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { formatModelShortName } from '@helmx/plugin-client'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'
import { resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { Composer } from '../src/conversation/Composer.js'

const e = React.createElement
afterEach(() => resetHappyDom())

type TestModelList = NonNullable<NonNullable<Parameters<typeof makeTestStore>[0]>['models']>

const conv = (partial: Partial<ConversationSummary>): ConversationSummary =>
  makeConversation({
    id: 1,
    title: '会话 1',
    profileId: 'assistant',
    cwd: '/tmp',
    model: 'faux-cap-b/model-b',
    thinkingLevel: 'high',
    ...partial,
  })

function withComposer(
  conversation: ConversationSummary,
  fn: (host: HTMLElement) => void | Promise<void>,
  extraModels: TestModelList = [],
): Promise<void> {
  const store = makeTestStore({
    conversations: [conversation],
    models: [
      {
        id: 'faux-cap-b/model-b',
        provider: 'faux-cap-b',
        modelId: 'model-b',
        available: true,
        thinkingLevels: ['minimal', 'low', 'medium', 'high'],
      },
      ...extraModels,
    ],
    primaryTarget: { kind: 'conversation', conversationId: conversation.id },
  })
  return withMountedRoot(
    e(HostStoreProviders, { value: store }, e(Composer, { conversation, prefill: null })),
    ({ host }) => fn(host),
  )
}

function openModelPopover(host: HTMLElement): HTMLElement {
  const btn = host.querySelector<HTMLButtonElement>('button.composer-model-button')
  assert.ok(btn, 'the model button must render')
  act(() => { btn.click() })
  const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')
  assert.ok(popover, 'the model popover must open on click (portaled to body)')
  return popover
}

const activeRowOf = (popover: HTMLElement): HTMLElement | null =>
  Array.from(popover.querySelectorAll<HTMLElement>('.composer-model-row')).find(
    (row) => row.querySelector('.composer-model-row-main')?.getAttribute('aria-current') === 'true',
  ) ?? null

const selectedLevel = (popover: HTMLElement): string =>
  activeRowOf(popover)?.querySelector('.composer-model-level-chip[aria-pressed="true"]')?.textContent?.trim() ?? ''

const badgeOf = (host: HTMLElement): string | null =>
  host.querySelector('.composer-model-level')?.textContent ?? null

test('DOM: B=high, override=max, effective=high -> badge and control selection both high', async () => {
  await withComposer(conv({ thinkingLevel: 'high', thinkingLevelOverride: 'max' }), (host) => {
    assert.equal(badgeOf(host), '· high')
    const popover = openModelPopover(host)
    assert.equal(selectedLevel(popover), 'high')
    const chips = Array.from(activeRowOf(popover)!.querySelectorAll('.composer-model-level-chip'))
    assert.equal(chips.length, 4)
    assert.equal(chips.filter((b) => b.getAttribute('aria-pressed') === 'true').length, 1)
  })
})

test('DOM: without an override the control highlights the effective high and the badge shows high', async () => {
  await withComposer(conv({ thinkingLevel: 'high' }), (host) => {
    assert.equal(badgeOf(host), '· high')
    assert.equal(selectedLevel(openModelPopover(host)), 'high')
  })
})

test('DOM: when the catalog rejects max, clamp to the nearest supported level like the kernel (high)', async () => {
  await withComposer(conv({ thinkingLevel: 'max' }), (host) => {
    assert.equal(badgeOf(host), '· high')
    assert.equal(selectedLevel(openModelPopover(host)), 'high')
  })
})

test('model picker display helper: formatModelShortName extracts short model name cleanly', () => {
  assert.equal(formatModelShortName('magpie/auto/deepseek-v4.1-flash'), 'deepseek-v4.1-flash')
  assert.equal(formatModelShortName('anthropic/claude-3-7-sonnet'), 'claude-3-7-sonnet')
  assert.equal(formatModelShortName('acp/claude/default'), 'claude/default')
  assert.equal(formatModelShortName(''), '')
  assert.equal(formatModelShortName(undefined), '')
})

test('DOM: popover rows display short model name consistent with trigger button and keep provider/route in source', async () => {
  await withComposer(
    conv({ model: 'magpie/auto/deepseek-v4.1-flash', thinkingLevel: 'high' }),
    (host) => {
      assert.equal(host.querySelector('.composer-model-label')?.textContent, 'deepseek-v4.1-flash')
      const popover = openModelPopover(host)
      const rows = Array.from(popover.querySelectorAll<HTMLElement>('.composer-model-row')).map((row) => ({
        name: row.querySelector('.composer-model-row-name')?.textContent ?? '',
        source: row.querySelector('.composer-model-row-source')?.textContent ?? '',
        title: row.querySelector<HTMLButtonElement>('.composer-model-row-main')?.title ?? '',
        isCurrent:
          row.querySelector<HTMLButtonElement>('.composer-model-row-main')?.getAttribute('aria-current') === 'true',
        hasCheck: row.querySelector('.composer-model-row-check') !== null,
        hasActiveBg: row.classList.contains('popover-item-active'),
      }))
      const deepseek = rows.find((r) => r.title.includes('magpie/auto/deepseek-v4.1-flash'))
      const gemini = rows.find((r) => r.title.includes('magpie/antigravity-bridge/gemini-4-neon'))
      assert.ok(deepseek)
      assert.equal(deepseek.name, 'deepseek-v4.1-flash')
      assert.equal(deepseek.source, 'magpie/auto')
      assert.equal(deepseek.isCurrent, true)
      assert.equal(deepseek.hasCheck, true)
      assert.equal(deepseek.hasActiveBg, false)
      assert.ok(gemini)
      assert.equal(gemini.name, 'gemini-4-neon')
      assert.equal(gemini.source, 'magpie/antigravity-bridge')
      assert.equal(gemini.isCurrent, false)
      assert.equal(gemini.hasCheck, false)
      assert.equal(gemini.hasActiveBg, false)
    },
    [
      {
        id: 'magpie/auto/deepseek-v4.1-flash',
        provider: 'magpie',
        modelId: 'auto/deepseek-v4.1-flash',
        available: true,
        thinkingLevels: ['off', 'low', 'high', 'max'],
      },
      {
        id: 'magpie/antigravity-bridge/gemini-4-neon',
        provider: 'magpie',
        modelId: 'antigravity-bridge/gemini-4-neon',
        available: true,
        thinkingLevels: ['xhigh'],
      },
    ],
  )
})

test('mobile picker keeps the full model and thinking level accessible without a keyboard hint', async () => {
  const { innerWidth: width, innerHeight: height } = window
  const { happyDOM } = window as Window & { happyDOM?: { setViewport(size: { width: number; height: number }): void } }
  assert.ok(happyDOM)
  happyDOM.setViewport({ width: 390, height: 844 })
  try {
    await withComposer(conv({ thinkingLevel: 'high' }), (host) => {
      const trigger = host.querySelector<HTMLButtonElement>('button.composer-model-button')!
      assert.ok(trigger.title.includes('faux-cap-b/model-b'))
      assert.ok(trigger.title.includes('high'))
      assert.ok(!trigger.title.includes('Ctrl+L'))
      assert.ok(trigger.getAttribute('aria-label')?.includes('model-b'))
      assert.equal(selectedLevel(openModelPopover(host)), 'high')
    })
  } finally {
    happyDOM.setViewport({ width, height })
  }
})
