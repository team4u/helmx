/**
 * DOM regression for Composer model badge and thinking-level selection state.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { formatModelShortName } from '@helmx/plugin-client'
import { withStoreRoot } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'
import { resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { Composer } from '../src/conversation/Composer.js'

const e = React.createElement
afterEach(() => resetHappyDom())

type TestModelList = NonNullable<NonNullable<Parameters<typeof makeTestStore>[0]>['models']>
const conv = (partial: Partial<ConversationSummary>): ConversationSummary =>
  makeConversation({ id: 1, title: '会话 1', profileId: 'assistant', cwd: '/tmp', model: 'faux-cap-b/model-b', thinkingLevel: 'high', ...partial })

function withComposer(conversation: ConversationSummary, fn: (host: HTMLElement) => void | Promise<void>, extraModels: TestModelList = []) {
  const store = makeTestStore({
    conversations: [conversation],
    models: [{ id: 'faux-cap-b/model-b', provider: 'faux-cap-b', modelId: 'model-b', available: true, thinkingLevels: ['minimal', 'low', 'medium', 'high'] }, ...extraModels],
    primaryTarget: { kind: 'conversation', conversationId: conversation.id },
  })
  return withStoreRoot(store, e(Composer, { conversation, prefill: null }), ({ host }) => fn(host))
}

function openPopover(host: HTMLElement): HTMLElement {
  act(() => { host.querySelector<HTMLButtonElement>('button.composer-model-button')!.click() })
  return document.body.querySelector<HTMLElement>('.composer-model-popover')!
}
const activeRow = (pop: HTMLElement) => [...pop.querySelectorAll<HTMLElement>('.composer-model-row')].find((r) => r.querySelector('.composer-model-row-main')?.getAttribute('aria-current') === 'true')!
const selectedLevel = (pop: HTMLElement) => activeRow(pop).querySelector('.composer-model-level-chip[aria-pressed="true"]')?.textContent?.trim() ?? ''

test('thinking badge & catalog clamp: override=max, effective=high, and unsupported max clamp to high', async () => {
  for (const patch of [{ thinkingLevel: 'high', thinkingLevelOverride: 'max' }, { thinkingLevel: 'high' }, { thinkingLevel: 'max' }] as const) {
    await withComposer(conv(patch), (host) => {
      assert.equal(host.querySelector('.composer-model-level')?.textContent, '· high')
      const pop = openPopover(host)
      assert.equal(selectedLevel(pop), 'high')
      const chips = [...activeRow(pop).querySelectorAll('.composer-model-level-chip')]
      assert.equal(chips.length, 4)
      assert.equal(chips.filter((b) => b.getAttribute('aria-pressed') === 'true').length, 1)
    })
  }
})

test('formatModelShortName, popover short name + provider source, and mobile picker accessibility without keyboard hint', async () => {
  assert.deepEqual(
    ['magpie/auto/deepseek-v4.1-flash', 'anthropic/claude-3-7-sonnet', 'acp/claude/default', '', undefined].map(formatModelShortName),
    ['deepseek-v4.1-flash', 'claude-3-7-sonnet', 'claude/default', '', ''],
  )

  await withComposer(
    conv({ model: 'magpie/auto/deepseek-v4.1-flash', thinkingLevel: 'high' }),
    (host) => {
      assert.equal(host.querySelector('.composer-model-label')?.textContent, 'deepseek-v4.1-flash')
      const rows = [...openPopover(host).querySelectorAll<HTMLElement>('.composer-model-row')].map((r) => ({
        name: r.querySelector('.composer-model-row-name')?.textContent ?? '',
        source: r.querySelector('.composer-model-row-source')?.textContent ?? '',
        title: r.querySelector<HTMLButtonElement>('.composer-model-row-main')?.title ?? '',
        isCurrent: r.querySelector<HTMLButtonElement>('.composer-model-row-main')?.getAttribute('aria-current') === 'true',
        hasCheck: r.querySelector('.composer-model-row-check') !== null,
        hasActiveBg: r.classList.contains('popover-item-active'),
      }))
      assert.deepEqual(rows.find((r) => r.title.includes('magpie/auto/deepseek-v4.1-flash')), {
        name: 'deepseek-v4.1-flash', source: 'magpie/auto', title: rows.find((r) => r.title.includes('deepseek'))!.title,
        isCurrent: true, hasCheck: true, hasActiveBg: false,
      })
      assert.deepEqual(rows.find((r) => r.title.includes('magpie/antigravity-bridge/gemini-4-neon')), {
        name: 'gemini-4-neon', source: 'magpie/antigravity-bridge', title: rows.find((r) => r.title.includes('gemini'))!.title,
        isCurrent: false, hasCheck: false, hasActiveBg: false,
      })
    },
    [
      { id: 'magpie/auto/deepseek-v4.1-flash', provider: 'magpie', modelId: 'auto/deepseek-v4.1-flash', available: true, thinkingLevels: ['off', 'low', 'high', 'max'] },
      { id: 'magpie/antigravity-bridge/gemini-4-neon', provider: 'magpie', modelId: 'antigravity-bridge/gemini-4-neon', available: true, thinkingLevels: ['xhigh'] },
    ],
  )

  const { innerWidth: width, innerHeight: height } = window
  const { happyDOM } = window as Window & { happyDOM?: { setViewport(size: { width: number; height: number }): void } }
  assert.ok(happyDOM)
  happyDOM.setViewport({ width: 390, height: 844 })
  try {
    await withComposer(conv({ thinkingLevel: 'high' }), (host) => {
      const trigger = host.querySelector<HTMLButtonElement>('button.composer-model-button')!
      assert.ok(trigger.title.includes('faux-cap-b/model-b') && trigger.title.includes('high') && !trigger.title.includes('Ctrl+L'))
      assert.ok(trigger.getAttribute('aria-label')?.includes('model-b'))
      assert.equal(selectedLevel(openPopover(host)), 'high')
    })
  } finally { happyDOM.setViewport({ width, height }) }
})
