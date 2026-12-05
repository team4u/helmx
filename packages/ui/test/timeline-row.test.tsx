/**
 * `TimelineRow` shared primitive tests (host Web rows and plugin `toolView` /
 * `timelineRenderer` cards all compose it):
 * - Four-zone DOM order: leading → content (title / badges / secondary / summary)
 *   → result (status / trailing) → actions, shared by every row shape;
 * - Title and trailing are non-shrinking nodes; only the summary may shrink with an
 *   ellipsis (narrow container flattens content so the summary takes its own line);
 * - Four action shapes: display-only, disclosure-only, navigation-only, disclosure +
 *   navigation (sibling buttons, never nested);
 * - Actions container owns one size / focus language for every control inside,
 *   including slot-injected buttons.
 */
import './helpers/register-happy-dom.js'
import { resetHappyDom } from './helpers/dom-harness.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import React from 'react'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { Badge, IconButton, StatusLight, TimelineRow, TimelineRowAction } = await import('../src/index.js')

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

test('TimelineRow: display-only row is a labelled non-interactive group in four-zone order with no button', { timeout: 60_000 }, () => {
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
  assert.match(html, /helmx-timeline-row-leading"[^>]*><span class="helmx-timeline-row-icon">/, 'leading zone wraps the icon')
  assert.match(html, /helmx-timeline-row-title" id="[^"]*">Done<\/span>/, 'title text is complete and unwrapped')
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
    assert.ok(body.querySelector('.helmx-timeline-row-leading .lucide-chevron-right.helmx-timeline-row-chevron') !== null, 'collapsed chevron inside leading zone')
    assert.deepEqual(
      [...body.children].map((el) => el.classList[0]),
      ['helmx-timeline-row-leading', 'helmx-timeline-row-content'],
      'non-split rows keep leading inside the body before content',
    )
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
    assert.ok(body.getAttribute('title') === 'Dispatch member — open @author', 'navigation label becomes the hover title of the body button')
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
      actions: e(TimelineRowAction, null, e('button', { type: 'button', 'aria-label': 'Copy' }, 'copy')),
    }),
  )
  try {
    const root = ui.host.querySelector<HTMLElement>('.helmx-timeline-row')
    assert.ok(root !== null)
    assert.equal(root.hasAttribute('data-error'), true, 'error state on the row')
    assert.equal(root.hasAttribute('data-split'), true, 'split shape is observable')
    const disclosure = ui.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')
    const body = ui.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
    const action = ui.host.querySelector<HTMLButtonElement>('.helmx-timeline-row-actions button')
    assert.ok(disclosure !== null && body !== null && action !== null)
    assert.equal(ui.host.querySelectorAll('button').length, 3)
    assert.equal(disclosure.contains(body) || body.contains(disclosure) || body.contains(action), false, 'buttons are siblings, never nested')
    assert.ok(disclosure.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING, 'disclosure button precedes the navigation body')
    assert.ok(disclosure.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-chevron') !== null, 'chevron lives in the disclosure leading zone')
    assert.ok(disclosure.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-icon .lucide-bot') !== null, 'business icon stays inside the disclosure target so chevron and icon keep fixed geometry')
    assert.ok(body.querySelector('.helmx-timeline-row-leading') === null, 'navigation body carries no leading zone (no duplicated chevron / icon)')
    assert.equal(disclosure.getAttribute('aria-expanded'), 'false')
    assert.equal(disclosure.getAttribute('aria-controls'), 'io-panel')
    assert.equal(disclosure.getAttribute('aria-labelledby'), body.getAttribute('aria-labelledby'), 'both buttons are named by the same visible content')
    assert.ok(disclosure.getAttribute('title') === 'Show input & output for swarm_dispatch_worker', 'hover title tells the disclosure action')
    assert.equal(body.getAttribute('aria-expanded'), null, 'navigation button does not claim disclosure semantics')
    assert.equal(body.getAttribute('aria-labelledby')?.split(' ').length, 3, 'navigation name = title + summary + status light')
    assert.ok(body.getAttribute('title') === 'Dispatch member — open @author', 'sibling buttons each carry their own hover hint')
    assert.deepEqual(
      [...root.children].map((el) => el.classList[0]),
      ['helmx-timeline-row-disclosure', 'helmx-timeline-row-body', 'helmx-timeline-row-actions'],
      'root children order: disclosure, body, actions',
    )
    assert.deepEqual(
      [...body.children].map((el) => el.classList[0]),
      ['helmx-timeline-row-content', 'helmx-timeline-row-result', 'lucide'],
      'navigation body order: content, result, external-link (leading lives in the sibling disclosure button)',
    )
    assert.ok(action.parentElement?.classList.contains('helmx-timeline-row-action'), 'actions slot children are wrapped by the shared action container')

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

test('TimelineRow: actions container wraps slot-injected IconButtons in the shared action language', { timeout: 60_000 }, async () => {
  const ui = await mount(
    e(TimelineRow, {
      title: 'Subagent report',
      disclosure: { open: false, controls: 'p', label: 'Expand', onToggle: () => {} },
      actions: e(
        'span',
        { style: { display: 'contents' }, 'data-helmx-slot': 'builtin:changes/worktree-trace-inspect' },
        e(TimelineRowAction, null, e(IconButton, { variant: 'ghost', size: 'xs', icon: 'file-diff', label: 'View changes' })),
      ),
    }),
  )
  try {
    const slot = ui.host.querySelector<HTMLElement>('[data-helmx-slot]')
    assert.ok(slot?.parentElement?.classList.contains('helmx-timeline-row-actions'), 'PluginSlot stays inside the actions container')
    const btn = ui.host.querySelector<HTMLButtonElement>('.helmx-timeline-row-actions button')
    assert.ok(btn !== null && btn.closest('.helmx-timeline-row-action') !== null, 'injected button sits inside a shared action wrapper')
    assert.ok(btn.getAttribute('aria-label') === 'View changes', 'injected action keeps its own accessible name')
    assert.equal(ui.host.querySelectorAll('button').length, 2, 'disclosure + injected action, nothing else')
    assert.ok(btn.compareDocumentPosition(ui.host.querySelector('button.helmx-timeline-row-body')!) & Node.DOCUMENT_POSITION_PRECEDING, 'action never wraps the disclosure button')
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

// ---------------------------------------------------------------------------
// Geometry contract (computed styles): title / elapsed never shrink, only the summary
// yields with an ellipsis; narrow container moves the summary to its own line.
// ---------------------------------------------------------------------------

function rowCss(): string {
  return readFileSync(new URL('../src/primitives/TimelineRow.css', import.meta.url), 'utf8')
}

function mountRowWithStyles(): { host: HTMLElement; style: HTMLStyleElement } {
  resetHappyDom()
  const style = document.createElement('style')
  style.textContent = rowCss()
  document.head.appendChild(style)
  const host = document.createElement('div')
  document.body.appendChild(host)
  return { host, style }
}

test('TimelineRow CSS: title and elapsed are non-shrinking, summary is the only ellipsis zone (desktop single line)', { timeout: 60_000 }, async () => {
  const { host, style } = mountRowWithStyles()
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(TimelineRow, {
          title: 'bash',
          summary: 'cd /root/code/helm && rg -n "timeline-row" packages/web/src',
          trailing: '1.5s',
          status: e(Badge, { tone: 'ok' }, 'ok'),
          disclosure: { open: false, label: 'Expand', onToggle: () => {} },
        }),
      )
    })
    const title = host.querySelector<HTMLElement>('.helmx-timeline-row-title')!
    const summary = host.querySelector<HTMLElement>('.helmx-timeline-row-summary')!
    const trailing = host.querySelector<HTMLElement>('.helmx-timeline-row-trailing')!
    const status = host.querySelector<HTMLElement>('.helmx-timeline-row-status')!
    const titleStyle = getComputedStyle(title)
    assert.equal(titleStyle.flexShrink, '0', 'title never shrinks')
    assert.notEqual(titleStyle.textOverflow, 'ellipsis', 'title never uses ellipsis')
    assert.notEqual(titleStyle.whiteSpace, 'nowrap', 'title may wrap instead of clipping')
    assert.notEqual(titleStyle.overflow, 'hidden', 'title is not clipped')
    assert.equal(getComputedStyle(trailing).whiteSpace, 'nowrap', 'elapsed stays on one line')
    assert.equal(getComputedStyle(summary).flexShrink, '1', 'summary yields space')
    assert.equal(getComputedStyle(summary).textOverflow, 'ellipsis', 'summary is the ellipsis zone')
    assert.equal(getComputedStyle(trailing).flexShrink, '0', 'elapsed never shrinks')
    assert.ok(['', 'none'].includes(getComputedStyle(trailing).maxWidth), 'elapsed is not capped')
    assert.equal(getComputedStyle(status).flexShrink, '0', 'status never shrinks')
    assert.ok(['', 'none'].includes(getComputedStyle(status).maxWidth), 'status is not capped')
    assert.equal(getComputedStyle(host.querySelector('.helmx-timeline-row-content')!).display, 'flex', 'desktop keeps a content box')
    assert.doesNotMatch(rowCss(), /\.helmx-timeline-row-trailing\s*\{[^}]*display:\s*none/, 'no rule may hide the elapsed time')
    assert.doesNotMatch(rowCss(), /\.helmx-timeline-row-status\s*\{[^}]*max-inline-size/, 'no rule may cap the status badges')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    style.remove()
  }
})

/*
 * happy-dom does not evaluate `@container` queries, so the two-line narrow-pane
 * layout is asserted as a stylesheet contract here; the real geometry (320px /
 * iPhone 14) is verified in a browser. The contract: content flattens so the
 * summary can leave the first line, secondary metadata hides first, and title /
 * result / actions keep their order — elapsed and status are never hidden.
 */
test('TimelineRow CSS: narrow container contract moves only the summary to its own line', { timeout: 60_000 }, () => {
  const css = rowCss()
  const narrow = /@container \(max-width: 450px\) \{([\s\S]*?)\n\}\n\n\/\* Touch/.exec(css)?.[1]
  assert.ok(narrow !== undefined, 'narrow-pane container query block exists')
  assert.match(narrow, /\.helmx-timeline-row-body \{ flex-wrap: wrap;/, 'body wraps onto two lines')
  assert.match(narrow, /\.helmx-timeline-row-content \{ display: contents; \}/, 'content flattens so the summary can leave the first line')
  assert.match(narrow, /\.helmx-timeline-row-secondary \{ display: none; \}/, 'secondary metadata hides first')
  assert.match(narrow, /\.helmx-timeline-row-summary \{\s*order: 2;\s*flex: 1 0 100%;/, 'summary takes the full second line')
  assert.match(narrow, /\.helmx-timeline-row-result \{ order: 1; margin-inline-start: auto; \}/, 'result stays on the first line, right-aligned before actions')
  assert.doesNotMatch(narrow, /trailing[^}]*display:\s*none/, 'elapsed time is never hidden in narrow panes')
  assert.doesNotMatch(narrow, /title[^}]*ellipsis/, 'title is never ellipsized in narrow panes')
  assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*?--timeline-row-height: var\(--control-h-md\);[\s\S]*?--timeline-row-action-target: var\(--control-h-md\);/, 'touch uses 32px rows and 32px real action targets')
})
