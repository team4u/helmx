import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { Badge, ExecutionCard, IconButton, ModelBadge, StatusLight } from '../src/index.js'
import { actRender, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('ModelBadge renders short name with thinkingLevel, omits off/empty level, and returns null on empty model', () => {
  assert.equal(renderToString(<ModelBadge />), '')
  assert.equal(renderToString(<ModelBadge model="   " />), '')

  const withLevel = renderToString(<ModelBadge model="anthropic/claude-sonnet-4-5" thinkingLevel="high" />)
  assert.match(withLevel, /claude-sonnet-4-5/)
  assert.match(withLevel, />high</)
  assert.match(withLevel, /title="anthropic\/claude-sonnet-4-5 · thinking: high"/)

  const offLevel = renderToString(<ModelBadge model="openai/gpt-5" thinkingLevel="off" />)
  assert.match(offLevel, /gpt-5/)
  assert.equal(offLevel.includes('helmx-model-badge-level'), false)
  assert.match(offLevel, /title="openai\/gpt-5"/)
})

test('ExecutionCard: display-only renders static group without buttons and applies tone/nested attrs', () => {
  const html = renderToString(
    <ExecutionCard
      tone="error"
      containerHeader
      nested
      status={<StatusLight tone="failed" label="Failed" />}
      title="Pipeline Audit"
      idTag="#42"
      badges={<Badge tone="neutral">1/3</Badge>}
      timing="4.2s"
      meta={<ModelBadge model="anthropic/claude-opus-4-5" thinkingLevel="max" />}
      live="Gate failed"
      liveError
    />,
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

test('ExecutionCard: split disclosure + navigation renders two sibling buttons and independent actions', async () => {
  let toggles = 0
  let opens = 0
  let diffClicks = 0
  await withMountedRoot(
    <ExecutionCard
      status={<StatusLight tone="working" label="Working" />}
      title="@writer"
      idTag="#18"
      disclosure={{
        open: false,
        controls: 'body-18',
        label: 'Expand details',
        onToggle: () => { toggles += 1 },
      }}
      navigation={{
        label: 'Open conversation #18',
        onClick: () => { opens += 1 },
      }}
      actions={
        <IconButton
          variant="ghost"
          size="xs"
          icon="file-diff"
          label="View changes"
          onClick={() => { diffClicks += 1 }}
        />
      }
    />,
    async ({ host }) => {
      const buttons = [...host.querySelectorAll('button')]
      assert.equal(buttons.length, 3)
      for (const btn of buttons) {
        assert.ok(btn.querySelector('button') === null, 'must never nest a button inside another button')
      }
      const disclosureBtn = host.querySelector<HTMLButtonElement>('.helmx-exec-card-disclosure')
      const mainBtn = host.querySelector<HTMLButtonElement>('button.helmx-exec-card-main')
      const actionBtn = host.querySelector<HTMLButtonElement>('.helmx-exec-card-actions button')
      assert.ok(disclosureBtn && mainBtn && actionBtn)
      assert.equal(disclosureBtn.getAttribute('aria-expanded'), 'false')
      assert.equal(disclosureBtn.getAttribute('aria-controls'), 'body-18')

      const header = host.querySelector<HTMLElement>('.helmx-exec-card-header')!
      assert.deepEqual(
        [...header.children].map((el) => el.classList[0]),
        ['helmx-exec-card-disclosure', 'helmx-exec-card-main', 'helmx-exec-card-actions', 'helmx-exec-card-status'],
      )
      const trail = mainBtn.querySelector<HTMLElement>('.helmx-exec-card-trail')!
      assert.ok(trail !== null)
      assert.deepEqual([...trail.children].map((el) => el.classList[0]), ['lucide'])

      const statusEl = host.querySelector<HTMLElement>('.helmx-exec-card-status')!
      await actRender(() => {
        disclosureBtn.click()
        mainBtn.click()
        actionBtn.click()
        statusEl.click()
      })
      assert.equal(toggles, 1)
      assert.equal(opens, 2)
      assert.equal(diffClicks, 1)
    },
  )
})
