import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { Badge, ExecutionCard, IconButton, ModelBadge, StatusLight } from '../src/index.js'
import { actRender, assertIncludesAll, mustQuery, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('ModelBadge renders short name with thinkingLevel, omits off/empty level, and returns null on empty model', () => {
  assert.equal(renderToString(<ModelBadge />), '')
  assert.equal(renderToString(<ModelBadge model="   " />), '')
  assertIncludesAll(renderToString(<ModelBadge model="anthropic/claude-sonnet-4-5" thinkingLevel="high" />), [
    'claude-sonnet-4-5', '>high<', 'title="anthropic/claude-sonnet-4-5 · thinking: high"',
  ])
  const off = renderToString(<ModelBadge model="openai/gpt-5" thinkingLevel="off" />)
  assertIncludesAll(off, ['gpt-5', 'title="openai/gpt-5"'])
  assert.equal(off.includes('helmx-model-badge-level'), false)
})

test('ExecutionCard: display-only renders static group without buttons and applies tone/nested attrs', () => {
  const html = renderToString(
    <ExecutionCard tone="error" containerHeader nested status={<StatusLight tone="failed" label="Failed" />}
      title="Pipeline Audit" idTag="#42" badges={<Badge tone="neutral">1/3</Badge>} timing="4.2s"
      meta={<ModelBadge model="anthropic/claude-opus-4-5" thinkingLevel="max" />} live="Gate failed" liveError />,
  )
  assert.doesNotMatch(html, /<button/)
  assertIncludesAll(html, ['helmx-exec-card-container', 'helmx-exec-card-nested', 'data-tone="error"', 'claude-opus-4-5', '>max<', 'helmx-exec-card-live-error'])
  assert.ok(html.indexOf('helmx-exec-card-title') < html.indexOf('helmx-exec-card-timing-inline') &&
    html.indexOf('helmx-exec-card-timing-inline') < html.indexOf('helmx-exec-card-status'))
})

test('ExecutionCard: split disclosure + navigation renders two sibling buttons and independent actions', async () => {
  let toggles = 0, opens = 0, diffClicks = 0
  await withMountedRoot(
    <ExecutionCard status={<StatusLight tone="working" label="Working" />} title="@writer" idTag="#18"
      disclosure={{ open: false, controls: 'body-18', label: 'Expand details', onToggle: () => { toggles += 1 } }}
      navigation={{ label: 'Open conversation #18', onClick: () => { opens += 1 } }}
      actions={<IconButton variant="ghost" size="xs" icon="file-diff" label="View changes" onClick={() => { diffClicks += 1 }} />} />,
    async ({ host }) => {
      const buttons = [...host.querySelectorAll('button')]
      assert.equal(buttons.length, 3)
      for (const btn of buttons) assert.ok(btn.querySelector('button') === null)
      const disclosureBtn = mustQuery<HTMLButtonElement>(host, '.helmx-exec-card-disclosure')
      const mainBtn = mustQuery<HTMLButtonElement>(host, 'button.helmx-exec-card-main')
      const actionBtn = mustQuery<HTMLButtonElement>(host, '.helmx-exec-card-actions button')
      assert.deepEqual([disclosureBtn.getAttribute('aria-expanded'), disclosureBtn.getAttribute('aria-controls')], ['false', 'body-18'])
      assert.deepEqual([...mustQuery(host, '.helmx-exec-card-header').children].map((el) => el.classList[0]),
        ['helmx-exec-card-disclosure', 'helmx-exec-card-main', 'helmx-exec-card-actions', 'helmx-exec-card-status'])
      assert.deepEqual([...mustQuery(mainBtn, '.helmx-exec-card-trail').children].map((el) => el.classList[0]), ['lucide'])
      const statusEl = mustQuery<HTMLElement>(host, '.helmx-exec-card-status')
      await actRender(() => { disclosureBtn.click(); mainBtn.click(); actionBtn.click(); statusEl.click() })
      assert.deepEqual([toggles, opens, diffClicks], [1, 2, 1])
    },
  )
})
