/**
 * Shared `@helmx/ui` `<ModelBadge>` and `<ExecutionCard>` primitive unit tests:
 * - ModelBadge: renders short model name + non-off thinkingLevel, omits empty/'off' thinkingLevel, carries full tooltip;
 * - ExecutionCard: 4 interaction shapes (display-only, disclosure-only, navigation-only, split disclosure + navigation),
 *   strict sibling-button a11y (zero nested buttons), containerHeader / nested / tone attributes, Meta / Live / Children slots.
 */
import './helpers/register-happy-dom.js'
import { resetHappyDom } from './helpers/dom-harness.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { Badge, ExecutionCard, IconButton, ModelBadge, StatusLight } = await import('../src/index.js')

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

async function mount(element: React.ReactElement): Promise<{ host: HTMLElement; unmount: () => Promise<void> }> {
  resetHappyDom()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(element)
  })
  return {
    host,
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    },
  }
}

test('ModelBadge renders short name with thinkingLevel, omits off/empty level, and returns null on empty model', { timeout: 60_000 }, () => {
  assert.equal(renderToString(e(ModelBadge, {})), '')
  assert.equal(renderToString(e(ModelBadge, { model: '   ' })), '')

  const withLevel = renderToString(e(ModelBadge, { model: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'high' }))
  assert.match(withLevel, /claude-sonnet-4-5/)
  assert.match(withLevel, />high</)
  assert.match(withLevel, /title="anthropic\/claude-sonnet-4-5 · thinking: high"/)

  const offLevel = renderToString(e(ModelBadge, { model: 'openai/gpt-5', thinkingLevel: 'off' }))
  assert.match(offLevel, /gpt-5/)
  assert.equal(offLevel.includes('helmx-model-badge-level'), false)
  assert.match(offLevel, /title="openai\/gpt-5"/)
})

test('ExecutionCard: display-only renders static group without buttons and applies tone/containerHeader/nested attributes', { timeout: 60_000 }, () => {
  const html = renderToString(
    e(ExecutionCard, {
      tone: 'error',
      containerHeader: true,
      nested: true,
      status: e(StatusLight, { tone: 'failed', label: 'Failed' }),
      title: 'Pipeline Audit',
      idTag: '#42',
      badges: e(Badge, { tone: 'neutral' }, '1/3'),
      timing: '4.2s',
      meta: e(ModelBadge, { model: 'anthropic/claude-opus-4-5', thinkingLevel: 'max' }),
      live: 'Gate failed',
      liveError: true,
    }),
  )
  assert.doesNotMatch(html, /<button/)
  assert.match(html, /helmx-exec-card-container/)
  assert.match(html, /helmx-exec-card-nested/)
  assert.match(html, /data-tone="error"/)
  assert.match(html, /claude-opus-4-5/)
  assert.match(html, />max</)
  assert.match(html, /helmx-exec-card-live-error/)
  assert.ok(
    html.indexOf('helmx-exec-card-title') < html.indexOf('helmx-exec-card-timing-inline') &&
      html.indexOf('helmx-exec-card-timing-inline') < html.indexOf('helmx-exec-card-status'),
    'status sits on the right after title and timing',
  )
})

test('ExecutionCard: split disclosure + navigation renders two sibling buttons (zero nested buttons) and independent actions', { timeout: 60_000 }, async () => {
  let toggles = 0
  let opens = 0
  let diffClicks = 0
  const { host, unmount } = await mount(
    e(ExecutionCard, {
      status: e(StatusLight, { tone: 'working', label: 'Working' }),
      title: '@writer',
      idTag: '#18',
      disclosure: {
        open: false,
        controls: 'body-18',
        label: 'Expand details',
        onToggle: () => {
          toggles += 1
        },
      },
      navigation: {
        label: 'Open conversation #18',
        onClick: () => {
          opens += 1
        },
      },
      actions: e(IconButton, {
        variant: 'ghost',
        size: 'xs',
        icon: 'file-diff',
        label: 'View changes',
        onClick: () => {
          diffClicks += 1
        },
      }),
    }),
  )
  try {
    const buttons = [...host.querySelectorAll('button')]
    assert.equal(buttons.length, 3, 'disclosure + main navigation + trailing action are three sibling buttons')
    for (const btn of buttons) {
      assert.ok(btn.querySelector('button') === null, 'must never nest a button inside another button')
    }
    const disclosureBtn = host.querySelector<HTMLButtonElement>('.helmx-exec-card-disclosure')
    const mainBtn = host.querySelector<HTMLButtonElement>('button.helmx-exec-card-main')
    const actionBtn = host.querySelector<HTMLButtonElement>('.helmx-exec-card-actions button')
    assert.ok(disclosureBtn && mainBtn && actionBtn)
    assert.equal(disclosureBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(disclosureBtn.getAttribute('aria-controls'), 'body-18')
    const trail = mainBtn.querySelector<HTMLElement>('.helmx-exec-card-trail')!
    assert.ok(trail !== null)
    const trailClasses = [...trail.children].map((el) => el.classList[0])
    assert.deepEqual(trailClasses, ['helmx-exec-card-status', 'lucide'], 'status precedes external-link icon inside right trail')

    await act(async () => {
      disclosureBtn.click()
      mainBtn.click()
      actionBtn.click()
    })
    assert.equal(toggles, 1)
    assert.equal(opens, 1)
    assert.equal(diffClicks, 1)
  } finally {
    await unmount()
  }
})
