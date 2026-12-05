/**
 * `TimelineRow` shared primitive tests (host Web rows and plugin `toolView` /
 * `timelineRenderer` cards all compose it):
 * - Four action shapes: display-only, disclosure-only, navigation-only, disclosure + navigation;
 * - Accessible name keeps title + summary + status / navigation context, and never nests buttons;
 * - Error state tints through a row-level attribute; no duplicate disclosure control when the host
 *   already owns the IO panel.
 */
import './helpers/register-happy-dom.js'
import { resetHappyDom } from './helpers/dom-harness.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { Badge, StatusLight, TimelineRow } = await import('../src/index.js')

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

async function mount(element: React.ReactElement): Promise<{ host: HTMLElement; unmount: () => Promise<void> }> {
  resetHappyDom()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  // 异步 act：等待 React 提交完成后再读 DOM。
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

test('TimelineRow: display-only row is a labelled non-interactive group with no button', { timeout: 60_000 }, () => {
  const html = renderToString(
    e(TimelineRow, {
      title: 'Done',
      icon: 'check',
      summary: '3 files',
      status: e(Badge, { tone: 'ok' }, 'ok'),
      trailing: '120ms',
    }),
  )
  assert.doesNotMatch(html, /<button/)
  assert.match(html, /class="helmx-timeline-row-body" aria-labelledby="[^"]*-title [^"]*-summary [^"]*-status [^"]*-trailing" role="group"/)
  assert.equal(html.includes('helmx-timeline-row-chevron'), false, 'no disclosure control without disclosure')
})

test('TimelineRow: disclosure-only row toggles through one real button and flips chevron + aria-expanded', { timeout: 60_000 }, async () => {
  let toggles = 0
  let open = false
  const ui = await mount(
    e(TimelineRow, {
      title: 'Thinking and execution (3 steps)',
      summary: 'first line',
      disclosure: {
        open: false,
        controls: 'panel-1',
        label: 'Expand details',
        onToggle: () => {
          toggles += 1
          open = !open
        },
      },
    }),
  )
  try {
    const body = ui.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
    assert.ok(body !== null)
    assert.equal(ui.host.querySelectorAll('button').length, 1, 'exactly one interactive control')
    assert.equal(body.getAttribute('aria-expanded'), 'false')
    assert.equal(body.getAttribute('aria-controls'), 'panel-1')
    assert.equal(body.getAttribute('aria-labelledby')?.split(' ').length, 2, 'name = title + summary')
    assert.ok(body.getAttribute('title') === 'Expand details', 'hover title carries the action; aria-describedby stays free for tooltips')
    assert.ok(body.getAttribute('aria-describedby') === null)
    assert.ok(body.querySelector('.lucide-chevron-right.helmx-timeline-row-chevron') !== null, 'collapsed chevron')
    assert.ok(ui.host.querySelector('.helmx-timeline-row-disclosure') === null, 'single-action rows do not render a split disclosure button')

    await act(async () => {
      body.click()
    })
    assert.equal(toggles, 1)
    assert.equal(open, true)
  } finally {
    await ui.unmount()
  }
})

test('TimelineRow: navigation-only row navigates without declaring disclosure semantics', { timeout: 60_000 }, async () => {
  let navigations = 0
  const ui = await mount(
    e(TimelineRow, {
      title: 'Dispatch member',
      summary: '@author',
      navigation: {
        label: 'Dispatch member — open @author',
        onClick: () => {
          navigations += 1
        },
      },
      status: e(StatusLight, { tone: 'done', label: 'Done' }),
    }),
  )
  try {
    const body = ui.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
    assert.ok(body !== null)
    assert.equal(body.getAttribute('aria-expanded'), null)
    assert.equal(body.getAttribute('aria-controls'), null)
    assert.equal(body.getAttribute('aria-labelledby')?.split(' ').length, 3, 'name = title + summary + status light')
    assert.ok(body.getAttribute('title') === null, 'navigation rows rely on the external-link affordance, no hover title')
    assert.ok(body.querySelector('.helmx-timeline-row-link.lucide-external-link') !== null, 'external-link affordance')
    assert.ok(ui.host.querySelector('.helmx-timeline-row-chevron') === null, 'no chevron without disclosure')
    await act(async () => {
      body.click()
    })
    assert.equal(navigations, 1)
  } finally {
    await ui.unmount()
  }
})

test('TimelineRow: disclosure + navigation renders two sibling buttons (never nested) with independent hit areas', { timeout: 60_000 }, async () => {
  const log: string[] = []
  const ui = await mount(
    e(TimelineRow, {
      title: 'Dispatch member',
      icon: 'bot',
      summary: '@author · Implement token refresh',
      error: true,
      disclosure: {
        open: false,
        controls: 'io-panel',
        label: 'Show input & output for swarm_dispatch_worker',
        onToggle: () => {
          log.push('disclosure')
        },
      },
      navigation: {
        label: 'Dispatch member — open @author',
        onClick: () => {
          log.push('navigation')
        },
      },
      status: e(StatusLight, { tone: 'failed', label: 'Failed' }),
      actions: e('button', { type: 'button', 'aria-label': 'Copy' }, 'copy'),
    }),
  )
  try {
    const root = ui.host.querySelector<HTMLElement>('.helmx-timeline-row')
    assert.ok(root !== null)
    assert.equal(root.hasAttribute('data-error'), true, 'error state on the row')
    const disclosure = ui.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')
    const body = ui.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
    const action = ui.host.querySelector<HTMLButtonElement>('.helmx-timeline-row-actions button')
    assert.ok(disclosure !== null && body !== null && action !== null)
    assert.equal(ui.host.querySelectorAll('button').length, 3)
    assert.equal(disclosure.contains(body) || body.contains(disclosure) || body.contains(action), false, 'buttons are siblings, never nested')
    assert.ok(disclosure.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING, 'disclosure button precedes the navigation body')
    assert.ok(disclosure.querySelector('.helmx-timeline-row-chevron') !== null, 'chevron lives in the disclosure button')
    assert.ok(disclosure.querySelector('.helmx-timeline-row-icon .lucide-bot') !== null, 'business icon stays inside the disclosure target so chevron and icon keep fixed geometry')
    assert.ok(body.querySelector('.helmx-timeline-row-chevron') === null, 'navigation body carries no chevron')
    assert.equal(disclosure.getAttribute('aria-expanded'), 'false')
    assert.equal(disclosure.getAttribute('aria-controls'), 'io-panel')
    assert.equal(disclosure.getAttribute('aria-labelledby'), body.getAttribute('aria-labelledby'), 'both buttons are named by the same visible content')
    assert.ok(disclosure.getAttribute('title') === 'Show input & output for swarm_dispatch_worker', 'hover title tells the disclosure action')
    assert.equal(body.getAttribute('aria-expanded'), null, 'navigation button does not claim disclosure semantics')
    assert.equal(body.getAttribute('aria-labelledby')?.split(' ').length, 3, 'navigation name = title + summary + status light')
    assert.equal(body.getAttribute('title'), null)

    await act(async () => {
      body.click()
    })
    await act(async () => {
      disclosure.click()
    })
    await act(async () => {
      action.click()
    })
    assert.deepEqual(log, ['navigation', 'disclosure'])
  } finally {
    await ui.unmount()
  }
})

test('TimelineRow: composed accessible name references real nodes (status light, badge, elapsed) and blank optionals leave no dangling ids', { timeout: 60_000 }, () => {
  const html = renderToString(
    e(TimelineRow, {
      title: 'Question',
      summary: 'Pick engine',
      status: e(StatusLight, { tone: 'done', label: 'Replied' }),
      trailing: '1.5s',
      disclosure: { open: false, label: 'Expand details', onToggle: () => {} },
    }),
  )
  const ids = /aria-labelledby="([^"]+)"/.exec(html)?.[1]?.split(' ') ?? []
  assert.equal(ids.length, 4, 'title, summary, status and elapsed are all referenced')
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), `referenced node ${id} exists`)
  assert.match(html, /title="Expand details"/, 'hover title carries the action verb')
  assert.doesNotMatch(html, /aria-describedby/, 'aria-describedby stays free for caller tooltips')
  const sparse = renderToString(e(TimelineRow, { title: 'Bash', disclosure: { open: true, label: 'Collapse', onToggle: () => {} } }))
  assert.match(sparse, /aria-labelledby="[^"]*-title"/)
  assert.doesNotMatch(sparse, /aria-labelledby="[^"]*(summary|status|trailing)/)
  assert.match(sparse, /aria-expanded="true"/)
})
