/**
 * `TimelineRow` shared primitive tests (host Web rows and plugin `toolView` /
 * `timelineRenderer` cards all compose it):
 * - Four-zone DOM order: leading → content (title / badges / secondary / summary)
 *   → result (status / trailing) → actions, shared by every row shape;
 * - Title, secondary, trailing and status never shrink / clip / hide; only the summary may
 *   shrink with an ellipsis (narrow container flattens content so secondary and summary each
 *   take their own line);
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

/** Minimal block-level CSS parse (no CSS AST dependency in the repo): selector → declarations. */
function cssBlocks(rawCss: string): Array<{ selector: string; decls: Record<string, string> }> {
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')
  const blocks: Array<{ selector: string; decls: Record<string, string> }> = []
  let depth = 0
  let buffer = ''
  let selector = ''
  for (const ch of css) {
    if (ch === '{') {
      depth += 1
      if (depth === 1) {
        selector = buffer.trim()
        buffer = ''
      } else {
        buffer += ch
      }
      continue
    }
    if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        const decls: Record<string, string> = {}
        for (const part of buffer.split(';')) {
          const idx = part.indexOf(':')
          if (idx > 0) decls[part.slice(0, idx).trim()] = part.slice(idx + 1).trim()
        }
        if (selector !== '' && !selector.startsWith('@')) blocks.push({ selector, decls })
        buffer = ''
      } else {
        buffer += ch
      }
      continue
    }
    buffer += ch
  }
  return blocks
}

/** Top-level (non at-rule) selectors that declare `text-overflow: ellipsis`. */
function ellipsisOwners(css: string): string[] {
  return cssBlocks(css).filter((b) => b.decls['text-overflow'] === 'ellipsis').map((b) => b.selector)
}

function readUiCss(rel: string): string {
  return readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')
}

/** Row CSS plus real tokens / Button / Badge styles, so var()-driven tiers are verified against the real `.btn-sm` / `.badge` contract. */
function mountRowWithStyles(): { host: HTMLElement; style: HTMLStyleElement } {
  resetHappyDom()
  const style = document.createElement('style')
  style.textContent = [rowCss(), readUiCss('tokens.css'), readUiCss('primitives/Button.css'), readUiCss('primitives/Badge.css')].join('\n')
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

    // Container boundary is owned by the component wrapper, so the row switches on its own width
    // (Portal drawers, plugin rows, nested step groups) without a host `container-type` ancestor.
    const wrapper = host.querySelector<HTMLElement>('.helmx-timeline-row-container')!
    assert.ok(wrapper !== null && wrapper.contains(host.querySelector('.helmx-timeline-row')!), 'component emits the container wrapper around the row')
    assert.equal(getComputedStyle(wrapper).containerType, 'inline-size', 'wrapper is the container-query boundary')
    assert.equal(getComputedStyle(wrapper).width, '100%', 'wrapper fills its parent so the query width equals the available width')
    assert.notEqual(getComputedStyle(host.querySelector('.helmx-timeline-row')!).containerType, 'inline-size', 'the row itself is not its own container (a container is never its own descendant)')

    // Secondary metadata is complete (flex: none, no overflow, no cap) and the summary is the only ellipsis node.
    const secondaryBlock = cssBlocks(rowCss()).find((b) => b.selector === '.helmx-timeline-row-secondary')
    assert.ok(secondaryBlock !== undefined, 'secondary rule exists')
    assert.ok(secondaryBlock.decls['flex'] === 'none', 'secondary never shrinks')
    assert.ok(secondaryBlock.decls['overflow'] === undefined && secondaryBlock.decls['text-overflow'] === undefined, 'secondary never clips or truncates')
    assert.ok(secondaryBlock.decls['max-width'] === undefined, 'secondary is never capped by max-width')
    // max-inline-size: 100% only bounds the zone to its container so content wraps inside it instead
    // of overflowing; long tokens break anywhere and stay complete.
    assert.ok(secondaryBlock.decls['max-inline-size'] === '100%', 'secondary is bounded to its container width (wraps, never overflows)')
    assert.ok(secondaryBlock.decls['white-space'] === 'normal' && secondaryBlock.decls['overflow-wrap'] === 'anywhere', 'over-long IDs / branches wrap anywhere instead of being cut')
    // No ancestor of secondary / title / result clips: the summary's own ellipsis is the only clipping point.
    for (const sel of ['.helmx-timeline-row-body', '.helmx-timeline-row-content']) {
      const block = cssBlocks(rowCss()).find((b) => b.selector === sel)
      assert.ok(block !== undefined && block.decls['overflow'] === undefined, `${sel} must not clip its children`)
    }
    const summaryBlock = cssBlocks(rowCss()).find((b) => b.selector === '.helmx-timeline-row-summary')!
    assert.ok(summaryBlock.decls['overflow'] === 'hidden' && summaryBlock.decls['text-overflow'] === 'ellipsis', 'summary owns the only overflow clip + ellipsis')
    assert.deepEqual(ellipsisOwners(rowCss()), ['.helmx-timeline-row-summary'], 'exactly one selector owns text-overflow: ellipsis — the summary')

    // Status badges render complete: the global .badge max-width / inner-span ellipsis is lifted inside the row.
    const badge = status.querySelector<HTMLElement>('.badge')!
    assert.ok(badge !== null)
    // The generic .badge max-width: 100% is kept (it bounds the badge to its zone so a long token wraps
    // inside it) — never a smaller cap; the badge grows in height instead of clipping.
    assert.ok(getComputedStyle(badge).maxWidth === '100%', 'badge is bounded to its zone (not a smaller cap)')
    assert.equal(getComputedStyle(badge).height, 'auto', 'badge grows with wrapped content instead of a fixed height')
    assert.equal(getComputedStyle(badge).overflow, 'visible', 'badge does not clip its content inside the row')
    assert.equal(getComputedStyle(badge.querySelector('span')!).textOverflow, 'clip', 'badge label span is not ellipsized inside the row')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    style.remove()
  }
})

test('TimelineRow CSS: actions container re-sizes every control to one tier (overrides .btn-sm), icon-only square', { timeout: 60_000 }, async () => {
  const { host, style } = mountRowWithStyles()
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(TimelineRow, {
          title: 'Subagent report',
          disclosure: { open: false, label: 'Expand', onToggle: () => {} },
          actions: e(
            React.Fragment,
            null,
            // CopyButton renders `btn btn-ghost btn-sm` with a bare icon and no .btn-label (28px by default).
            e(TimelineRowAction, null, e('button', { type: 'button', className: 'btn btn-ghost btn-sm', 'aria-label': 'Copy' }, e('svg', { width: 12, height: 12 }))),
            // IconButton xs renders `btn btn-ghost btn-icon-xs` (22px square by default).
            e(TimelineRowAction, null, e(IconButton, { variant: 'ghost', size: 'xs', icon: 'file-diff', label: 'View changes' })),
            // A labelled Button xs keeps its text width (never forced square).
            e(TimelineRowAction, null, e('button', { type: 'button', className: 'btn btn-secondary btn-xs' }, e('span', { className: 'btn-label' }, 'Open'))),
            // Slot-injected control (`PluginSlot inline` uses display: contents, so it is a direct flex child).
            e('span', { style: { display: 'contents' }, 'data-helmx-slot': 'x/y' },
              e(TimelineRowAction, null, e('button', { type: 'button', className: 'btn btn-ghost btn-sm', 'aria-label': 'Inspect' }, e('svg', { width: 12, height: 12 })))),
          ),
        }),
      )
    })
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('.helmx-timeline-row-actions button')]
    assert.equal(buttons.length, 4)
    const [copy, iconBtn, labelled, injected] = buttons as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
    const box = (el: HTMLElement) => ({ h: getComputedStyle(el).height, w: getComputedStyle(el).width, pad: getComputedStyle(el).padding, fs: getComputedStyle(el).fontSize })
    // Desktop: every control is exactly the xs tier regardless of its own class tier.
    for (const [name, el] of [['CopyButton', copy], ['IconButton', iconBtn], ['labelled Button', labelled], ['slot-injected', injected]] as const) {
      const b = box(el)
      assert.ok(b.h === '22px', `${name} height is forced to the row tier (22px), got ${b.h}`)
      assert.ok(b.fs === '11px', `${name} font-size follows the xs tier, got ${b.fs}`)
      assert.ok(b.pad === '0px', `${name} padding is owned by the row (no .btn-sm 9px), got ${b.pad}`)
    }
    // Icon-only controls are square; labelled ones keep their intrinsic text width.
    assert.ok(box(copy).w === '22px' && box(iconBtn).w === '22px' && box(injected).w === '22px', 'icon-only controls are 22x22 square')
    // happy-dom performs no text layout, so "keeps its text width" is asserted as "not forced to the square tier".
    assert.ok(box(labelled).w !== '22px', 'labelled control is not forced square (its width stays content-driven)')
    assert.match(rowCss(), /:not\(:has\(> \.btn-label\)\) \{\s*width: var\(--timeline-row-action-target\);/, 'square rule explicitly skips labelled controls')
    // Focus ring comes from the row, not from each control's own variant.
    assert.match(rowCss(), /\.helmx-timeline-row-actions :is\(button, a\):focus-visible \{\s*outline: 1px solid var\(--accent\);/, 'actions share one focus ring')
    // Touch: the tier variable is the single knob (32px rows and 32px real targets).
    assert.match(rowCss(), /@media \(pointer: coarse\) \{[\s\S]*?--timeline-row-action-target: var\(--control-h-md\);/, 'touch bumps the action target to 32px')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    style.remove()
  }
})

test('TimelineRow CSS: an empty slot leaves no phantom action wrapper, gap or margin', { timeout: 60_000 }, async () => {
  const { host, style } = mountRowWithStyles()
  const root = createRoot(host)
  try {
    // PluginSlot renders null when its plugin is disabled; the action wrapper and the actions
    // container still mount, so the stylesheet must collapse both when no real control remains.
    await act(async () => {
      root.render(
        e(TimelineRow, {
          title: 'Subagent',
          disclosure: { open: false, label: 'Expand', onToggle: () => {} },
          actions: e(
            TimelineRowAction,
            null,
            e('span', { style: { display: 'contents' }, 'data-helmx-slot': 'builtin:changes/worktree-trace-inspect' }),
          ),
        }),
      )
    })
    const actions = host.querySelector<HTMLElement>('.helmx-timeline-row-actions')!
    const wrapper = host.querySelector<HTMLElement>('.helmx-timeline-row-action')!
    assert.ok(actions !== null && wrapper !== null, 'empty slot still mounts the wrappers (React cannot know)')
    assert.equal(getComputedStyle(actions).display, 'none', 'actions container without a real control collapses')
    assert.equal(getComputedStyle(wrapper).display, 'none', 'empty action wrapper collapses')
    assert.match(rowCss(), /\.helmx-timeline-row-actions:not\(:has\(button, a, \[role='button'\]\)\),\s*\.helmx-timeline-row-action:not\(:has\(button, a, \[role='button'\]\)\) \{\s*display: none;/, 'phantom-space rule is explicit')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    style.remove()
  }

  // A real control keeps the container visible (fresh mount: happy-dom caches per-element style matches).
  const filled = mountRowWithStyles()
  const filledRoot = createRoot(filled.host)
  try {
    await act(async () => {
      filledRoot.render(
        e(TimelineRow, {
          title: 'Subagent',
          disclosure: { open: false, label: 'Expand', onToggle: () => {} },
          actions: e(TimelineRowAction, null, e(IconButton, { variant: 'ghost', size: 'xs', icon: 'file-diff', label: 'View changes' })),
        }),
      )
    })
    assert.notEqual(getComputedStyle(filled.host.querySelector<HTMLElement>('.helmx-timeline-row-actions')!).display, 'none', 'actions container with a real control stays visible')
  } finally {
    await act(async () => {
      filledRoot.unmount()
    })
    filled.host.remove()
    filled.style.remove()
  }
})

test('TimelineRow CSS: badges in the result / secondary zones are complete inside the row (global .badge ellipsis lifted)', { timeout: 60_000 }, async () => {
  const { host, style } = mountRowWithStyles()
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(TimelineRow, {
          title: 'Subagent',
          summary: 'prompt',
          status: e(Badge, { tone: 'ok' }, 'completed-with-a-long-label'),
          secondary: e('span', { className: 'badge', title: 'branch' }, 'helmx/spawn-very-long-branch-name'),
          trailing: '1.5s',
          disclosure: { open: false, label: 'Expand', onToggle: () => {} },
        }),
      )
    })
    const statusBadge = host.querySelector<HTMLElement>('.helmx-timeline-row-status .badge')!
    const statusLabel = statusBadge.querySelector<HTMLElement>('span')!
    assert.equal(getComputedStyle(statusBadge).overflow, 'visible', 'status badge does not clip')
    assert.ok(getComputedStyle(statusBadge).maxWidth === '100%', 'status badge is bounded to its zone (not a smaller cap)')
    assert.equal(getComputedStyle(statusLabel).textOverflow, 'clip', 'status badge label never ellipsizes (global .badge > span rule lifted)')
    assert.equal(getComputedStyle(statusLabel).overflow, 'visible', 'status badge label is fully visible')
    const secondaryBadge = host.querySelector<HTMLElement>('.helmx-timeline-row-secondary .badge')!
    assert.ok(getComputedStyle(secondaryBadge).maxWidth === '100%', 'secondary badge is bounded to its zone (not a smaller cap)')
    const secondary = host.querySelector<HTMLElement>('.helmx-timeline-row-secondary')!
    assert.ok(['', 'visible'].includes(getComputedStyle(secondary).overflow), 'secondary zone does not clip (complete on desktop)')
    // Public row CSS never names plugin-private classes (ui must not depend on plugins): every
    // class selector in the shared stylesheet is a helmx-* design-system class.
    const classSelectors = [...rowCss().replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.([a-zA-Z_][\w-]*)/g)].map((m) => m[1]!)
    const foreign = classSelectors.filter((c) => !c.startsWith('helmx-') && !['badge', 'btn', 'btn-label', 'wf-wt-badge', 'wf-wt-branch'].includes(c))
    assert.deepEqual(foreign, [], 'only helmx-* classes (plus the shared .badge/.btn contracts) appear in the row stylesheet')
    assert.equal(classSelectors.includes('wf-wt-badge') || classSelectors.includes('wf-wt-branch'), false, 'no workflow-private .wf-* selectors in the shared row stylesheet')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    style.remove()
  }
})

test('TimelineRow DOM: an over-long secondary ID / branch stays complete — wraps anywhere, never clipped by an ancestor', { timeout: 60_000 }, async () => {
  const { host, style } = mountRowWithStyles()
  const root = createRoot(host)
  const longId = 'helmx/spawn-' + 'x'.repeat(140)
  try {
    await act(async () => {
      root.render(
        e(TimelineRow, {
          title: 'subagent',
          summary: 'prompt',
          secondary: e(React.Fragment, null, e('span', { className: 'tabular-nums' }, '#42'), e('span', { className: 'badge' }, e('span', null, longId))),
          trailing: '1.5s',
          disclosure: { open: false, label: 'Expand', onToggle: () => {} },
        }),
      )
    })
    const secondary = host.querySelector<HTMLElement>('.helmx-timeline-row-secondary')!
    const badge = secondary.querySelector<HTMLElement>('.badge')!
    const badgeLabel = secondary.querySelector<HTMLElement>('.badge > span')!
    // DOM carries the complete text; nothing is shortened by the component.
    assert.ok(secondary.textContent?.includes('#42') === true && badgeLabel.textContent === longId, 'complete secondary text is in the DOM')
    // The badge is bounded to its zone (never a smaller cap) and its label may break anywhere, so the
    // global `.badge { white-space: nowrap }` cannot force the badge past the row.
    assert.equal(getComputedStyle(badge).maxWidth, '100%', 'badge is bounded to its zone')
    assert.equal(getComputedStyle(badge).height, 'auto', 'badge grows with wrapped content')
    assert.equal(getComputedStyle(badge).whiteSpace, 'normal', 'badge allows wrapping inside the row')
    assert.equal(getComputedStyle(badgeLabel).whiteSpace, 'normal', 'badge label allows wrapping')
    assert.equal(getComputedStyle(badgeLabel).overflowWrap, 'anywhere', 'badge label breaks over-long tokens anywhere')
    assert.ok(['0', '0px'].includes(getComputedStyle(badgeLabel).minWidth), 'badge label may shrink so wrapping kicks in')
    // Style contract: the token may break anywhere, and no ancestor clips it.
    const cs = getComputedStyle
    assert.equal(cs(secondary).whiteSpace, 'normal', 'secondary allows wrapping')
    assert.equal(cs(secondary).overflowWrap, 'anywhere', 'over-long tokens break anywhere')
    assert.ok(['', 'visible'].includes(cs(secondary).overflow), 'secondary does not clip')
    assert.ok(['', 'visible'].includes(cs(badgeLabel).overflow) && cs(badgeLabel).textOverflow === 'clip', 'badge label span stays complete inside the row')
    assert.ok(['', 'visible'].includes(cs(host.querySelector('.helmx-timeline-row-content')!).overflow), 'content does not clip secondary')
    assert.ok(['', 'visible'].includes(cs(host.querySelector('.helmx-timeline-row-body')!).overflow), 'body does not clip secondary')
    // Narrow pane: secondary keeps its own complete line (never display:none); badges may wrap.
    const narrow = /@container \(max-width: 450px\) \{([\s\S]*?)\n\}\n\n\/\* Touch/.exec(rowCss())![1]!.replace(/\/\*[\s\S]*?\*\//g, '')
    assert.match(narrow, /\.helmx-timeline-row-secondary \{\s*order: 2;\s*flex: 1 0 100%;\s*max-inline-size: 100%;\s*\}/, 'narrow pane stacks secondary on its own line')
    assert.match(cssBlocks(rowCss()).find((b) => b.selector === '.helmx-timeline-row-secondary')!.decls['flex-wrap'] ?? '', /wrap/, 'secondary wraps its badges (desktop rule, inherited by narrow panes)')
    assert.doesNotMatch(narrow, /display:\s*none/, 'narrow pane never hides secondary')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    style.remove()
  }
})

/*
 * happy-dom does not evaluate `@container` queries, so the stacked narrow-pane layout is
 * asserted as a stylesheet contract here; the real geometry (320px / iPhone 14) is verified in
 * a browser. The contract: content flattens; secondary takes its own complete line, the summary
 * the next one and stays the only ellipsis zone; title / result / actions keep their order and
 * elapsed / status are never hidden. No timeline content is ever `display: none`.
 */
test('TimelineRow CSS: narrow container contract stacks secondary and summary as complete lines, never hides content', { timeout: 60_000 }, () => {
  const css = rowCss()
  const narrowRaw = /@container \(max-width: 450px\) \{([\s\S]*?)\n\}\n\n\/\* Touch/.exec(css)?.[1]
  assert.ok(narrowRaw !== undefined, 'narrow-pane container query block exists')
  const narrow = narrowRaw!.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(narrow, /\.helmx-timeline-row-body \{ flex-wrap: wrap;/, 'body wraps onto stacked lines')
  assert.match(narrow, /\.helmx-timeline-row-content \{ display: contents; \}/, 'content flattens so secondary / summary can leave the first line')
  assert.match(narrow, /\.helmx-timeline-row-secondary \{\s*order: 2;\s*flex: 1 0 100%;\s*max-inline-size: 100%;\s*\}/, 'secondary takes its own complete line (badge wrapping is owned by the desktop rule)')
  assert.match(narrow, /\.helmx-timeline-row-summary \{\s*order: 3;\s*flex: 1 0 100%;/, 'summary takes the next line and remains the ellipsis zone')
  assert.match(narrow, /\.helmx-timeline-row-result \{ order: 1; margin-inline-start: auto; \}/, 'result stays on the first line, right-aligned before actions')
  // Nothing in the narrow pane may hide or truncate timeline content.
  assert.doesNotMatch(narrow, /display:\s*none/, 'narrow pane never hides timeline content')
  assert.doesNotMatch(narrow, /text-overflow:\s*ellipsis(?!\s*;?\s*\})[\s\S]*?secondary/, 'secondary is not truncated in narrow panes')
  assert.deepEqual(ellipsisOwners(css), ['.helmx-timeline-row-summary'], 'exactly one selector owns text-overflow: ellipsis — the summary')
  // The only `display: none` in the stylesheet is the empty-action collapse (no content inside).
  const displayNoneOwners = cssBlocks(css).filter((b) => b.decls['display'] === 'none').map((b) => b.selector)
  assert.deepEqual(displayNoneOwners, [
    ".helmx-timeline-row-actions:not(:has(button, a, [role='button'])),\n.helmx-timeline-row-action:not(:has(button, a, [role='button']))",
  ], 'display:none is only allowed for empty action wrappers (no content)')
  // Hover affordances live inside @media (hover: hover) (hygiene) and restore the row hover highlight
  // plus the chevron / external-link opacity lift.
  const hover = /@media \(hover: hover\) \{([\s\S]*?)\n\}/.exec(css)?.[1]
  assert.ok(hover !== undefined, 'hover media block exists')
  assert.match(hover, /\.helmx-timeline-row :is\(button\.helmx-timeline-row-body, button\.helmx-timeline-row-disclosure\):hover \{\s*background: var\(--bg-hover\);/, 'row hover highlight restored')
  assert.match(hover, /\.helmx-timeline-row button:hover :is\(\.helmx-timeline-row-chevron, \.helmx-timeline-row-link\) \{ opacity: 1; \}/, 'chevron / link hover opacity restored')
  assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*?--timeline-row-height: var\(--control-h-md\);[\s\S]*?--timeline-row-action-target: var\(--control-h-md\);/, 'touch uses 32px rows and 32px real action targets')
})
