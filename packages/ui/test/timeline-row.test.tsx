/**
 * `TimelineRow` shared primitive tests (host Web rows and plugin `toolView` /
 * `timelineRenderer` cards all compose it):
 * - Four-zone DOM order: leading → content (title / badges / secondary / summary)
 *   → result (status / trailing) → actions, shared by every row shape;
 * - Single-line Quiet Surface geometry across desktop and narrow containers:
 *   body carries `--timeline-row-gap` so leading icon and title never touch, icon stays
 *   muted (red on error), title / status / trailing stay complete, summary ellipsizes on
 *   the same line, and narrow panes hide secondary metadata rather than stacking two lines;
 *   info-dense rows opt in with `stacked` and stack title → `secondary` → summary lines in
 *   narrow panes, with every first-line element (title / status light / action icons) sharing the
 *   row's mid-height axis; title / secondary / summary share one left edge (the content zone is the
 *   only wrapping container, the body keeps the status light / ↗ on the first line) and secondary
 *   badges are plain metadata text; the `status` zone spaces several items (badge + light) with the
 *   row gap; touch pointers firm up the chevron / icon opacity without overriding the error state;
 * - Four action shapes: display-only, disclosure-only, navigation-only, disclosure +
 *   navigation (sibling buttons, never nested);
 * - Right rhythm: light → ↗ → action icons spaced edge-to-edge (`--timeline-row-trailing-gap`),
 *   the ↗ affordance shares the ghost action icon color, and the expanded chevron stays gray;
 * - Actions container owns one size / focus language for every control inside,
 *   including slot-injected buttons.
 */
import './helpers/register-happy-dom.js'
import { resetHappyDom } from './helpers/dom-harness.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'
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

test('TimelineRow: display-only row is a labelled non-interactive group in four-zone order with no button', () => {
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

test('TimelineRow: disclosure-only row toggles through one real button and flips chevron + aria-expanded', async () => {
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

test('TimelineRow: navigation-only row navigates without declaring disclosure semantics', async () => {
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

test('TimelineRow: disclosure + navigation renders two sibling buttons (never nested) with independent hit areas', async () => {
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

test('TimelineRow: actions container wraps slot-injected IconButtons in the shared action language', async () => {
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

test('TimelineRow: composed accessible name references real nodes (status light, badge, elapsed) and blank optionals leave no dangling ids', () => {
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

/** Bodies of every `@container (max-width: 450px) {…}` block in document order (the lazy match
 * stops at the first column-0 `\n}`, i.e. the block's own closing brace, never an inner rule's). */
function narrowPaneBlocks(css: string): string[] {
  return [...css.matchAll(/@container \(max-width: 450px\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]!)
}

const STACKED_ROOT = '.helmx-timeline-row[data-stacked]'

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

test('TimelineRow CSS: single-line layout with leading-to-title gap, muted icon, non-shrinking title/elapsed and ellipsis summary', async () => {
  const { host, style } = mountRowWithStyles()
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(TimelineRow, {
          title: 'bash',
          icon: 'loader',
          spinning: true,
          summary: 'cd /root/code/helm && rg -n "timeline-row" packages/web/src',
          trailing: '1.5s',
          status: e(Badge, { tone: 'ok' }, 'ok'),
          disclosure: { open: false, label: 'Expand', onToggle: () => {} },
        }),
      )
    })
    const body = host.querySelector<HTMLElement>('.helmx-timeline-row-body')!
    const icon = host.querySelector<HTMLElement>('.helmx-timeline-row-icon')!
    const title = host.querySelector<HTMLElement>('.helmx-timeline-row-title')!
    const summary = host.querySelector<HTMLElement>('.helmx-timeline-row-summary')!
    const trailing = host.querySelector<HTMLElement>('.helmx-timeline-row-trailing')!
    const status = host.querySelector<HTMLElement>('.helmx-timeline-row-status')!
    const bodyBlock = cssBlocks(rowCss()).find((b) => b.selector === '.helmx-timeline-row-body')!
    assert.equal(bodyBlock.decls['gap'], 'var(--timeline-row-gap)', 'body separates leading icon, content and result with row gap')
    assert.equal(bodyBlock.decls['flex-wrap'], 'nowrap', 'body stays single-line (no wrapping)')
    const iconBlock = cssBlocks(rowCss()).find((b) => b.selector === '.helmx-timeline-row-icon')!
    assert.equal(iconBlock.decls['color'], 'var(--fg-muted)', 'leading icon stays softly muted by default')
    assert.ok(Number(iconBlock.decls['opacity']) < 1, 'leading icon uses soft muted opacity')
    assert.equal(getComputedStyle(body).flexWrap, 'nowrap', 'computed body never wraps to two lines')
    assert.equal(getComputedStyle(icon).opacity, '0.65', 'computed icon opacity is soft muted')
    const titleStyle = getComputedStyle(title)
    assert.equal(titleStyle.flexShrink, '0', 'title never shrinks')
    assert.notEqual(titleStyle.textOverflow, 'ellipsis', 'title never uses ellipsis')
    assert.equal(titleStyle.whiteSpace, 'nowrap', 'title stays on a single line')
    assert.equal(getComputedStyle(trailing).whiteSpace, 'nowrap', 'elapsed stays on one line')
    assert.equal(getComputedStyle(summary).flexShrink, '1', 'summary yields space')
    assert.equal(getComputedStyle(summary).textOverflow, 'ellipsis', 'summary is the ellipsis zone')
    assert.equal(getComputedStyle(trailing).flexShrink, '0', 'elapsed never shrinks')
    assert.ok(['', 'none'].includes(getComputedStyle(trailing).maxWidth), 'elapsed is not capped')
    assert.equal(getComputedStyle(status).flexShrink, '0', 'status never shrinks')
    assert.ok(['', 'none'].includes(getComputedStyle(status).maxWidth), 'status is not capped')
    assert.equal(getComputedStyle(host.querySelector('.helmx-timeline-row-content')!).display, 'flex', 'desktop keeps a single-line content box')
    assert.equal(getComputedStyle(host.querySelector('.helmx-timeline-row-content')!).flexWrap, 'nowrap', 'content stays on one line')
    assert.doesNotMatch(rowCss(), /\.helmx-timeline-row-trailing\s*\{[^}]*display:\s*none/, 'no rule may hide the elapsed time')
    assert.doesNotMatch(rowCss(), /\.helmx-timeline-row-status\s*\{[^}]*max-inline-size/, 'no rule may cap the status badges')

    // Container boundary is owned by the component wrapper, so the row responds to its own width
    // (Portal drawers, plugin rows, nested step groups) without a host `container-type` ancestor.
    const wrapper = host.querySelector<HTMLElement>('.helmx-timeline-row-container')!
    assert.ok(wrapper !== null && wrapper.contains(host.querySelector('.helmx-timeline-row')!), 'component emits the container wrapper around the row')
    assert.equal(getComputedStyle(wrapper).containerType, 'inline-size', 'wrapper is the container-query boundary')
    assert.equal(getComputedStyle(wrapper).width, '100%', 'wrapper fills its parent so the query width equals the available width')
    assert.notEqual(getComputedStyle(host.querySelector('.helmx-timeline-row')!).containerType, 'inline-size', 'the row itself is not its own container (a container is never its own descendant)')

    const summaryBlock = cssBlocks(rowCss()).find((b) => b.selector === '.helmx-timeline-row-summary')!
    assert.ok(summaryBlock.decls['overflow'] === 'hidden' && summaryBlock.decls['text-overflow'] === 'ellipsis', 'summary owns the only overflow clip + ellipsis')
    assert.deepEqual(ellipsisOwners(rowCss()), ['.helmx-timeline-row-summary'], 'exactly one selector owns text-overflow: ellipsis — the summary')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    style.remove()
  }
})

test('TimelineRow CSS: actions container re-sizes every control to one tier (overrides .btn-sm), icon-only square', async () => {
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

test('TimelineRow CSS: an empty slot leaves no phantom action wrapper, gap or margin', async () => {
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

test('TimelineRow CSS: row badges stay compact 18px single-line and stylesheet uses only helmx-* classes', async () => {
  const { host, style } = mountRowWithStyles()
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(TimelineRow, {
          title: 'Subagent',
          summary: 'prompt',
          status: e(Badge, { tone: 'ok' }, 'ok'),
          secondary: e('span', { className: 'badge', title: 'branch' }, 'feat/oauth-flow'),
          trailing: '1.5s',
          disclosure: { open: false, label: 'Expand', onToggle: () => {} },
        }),
      )
    })
    const statusBadge = host.querySelector<HTMLElement>('.helmx-timeline-row-status .badge')!
    assert.equal(getComputedStyle(statusBadge).height, '18px', 'row badges stay compact 18px on one line')
    assert.equal(getComputedStyle(statusBadge).flexShrink, '0', 'row badges never shrink')
    // Public row CSS never names plugin-private classes (ui must not depend on plugins): every
    // class selector in the shared stylesheet is a helmx-* design-system class.
    const classSelectors = [...rowCss().replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.([a-zA-Z_][\w-]*)/g)].map((m) => m[1]!)
    const foreign = classSelectors.filter((c) => !c.startsWith('helmx-') && !['badge', 'btn', 'btn-label'].includes(c))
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

test('TimelineRow CSS: narrow container stays single-line for default rows, hides secondary, preserves elapsed/status and hover/touch contracts', () => {
  const css = rowCss()
  const narrowPanes = narrowPaneBlocks(css)
  assert.equal(narrowPanes.length, 2, 'exactly two narrow-pane container blocks: the default single-line block and the opt-in stacked block')
  const narrowRaw = narrowPanes[0]
  assert.ok(narrowRaw !== undefined, 'narrow-pane container query block exists')
  const narrow = narrowRaw!.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(narrow, /flex-wrap:\s*wrap/, 'narrow pane stays single-line (no two-line stacking)')
  assert.doesNotMatch(narrow, /display:\s*contents/, 'narrow pane keeps content container intact')
  assert.doesNotMatch(narrow, /flex:\s*1 0 100%/, 'narrow pane never forces summary onto a second line')
  assert.doesNotMatch(narrow, /data-stacked/, 'the default narrow block is not scoped to stacked rows (it applies to every row)')
  assert.match(narrow, /\.helmx-timeline-row-secondary \{\s*display: none;\s*\}/, 'narrow pane hides secondary metadata to keep title + summary + elapsed on one line')
  assert.doesNotMatch(narrow, /\.helmx-timeline-row-trailing/, 'narrow pane never hides elapsed time')
  assert.doesNotMatch(narrow, /\.helmx-timeline-row-status/, 'narrow pane never hides status')
  assert.deepEqual(ellipsisOwners(css), ['.helmx-timeline-row-summary'], 'exactly one selector owns text-overflow: ellipsis — the summary')
  assert.match(css, /\.helmx-timeline-row\[data-error\] \.helmx-timeline-row-icon \{ color: var\(--err\); opacity: 1; \}/, 'error icon restores full-opacity err color')
  // Hover affordances live inside @media (hover: hover) (hygiene) and restore the row hover highlight,
  // lift the chevron opacity and the ↗ color (never its opacity).
  const hover = /@media \(hover: hover\) \{([\s\S]*?)\n\}/.exec(css)?.[1]
  assert.ok(hover !== undefined, 'hover media block exists')
  assert.match(hover, /\.helmx-timeline-row :is\(button\.helmx-timeline-row-body, button\.helmx-timeline-row-disclosure\):hover \{\s*background: var\(--bg-hover\);/, 'row hover highlight restored')
  assert.match(hover, /\.helmx-timeline-row button:hover \.helmx-timeline-row-chevron \{ opacity: 1; \}/, 'chevron hover opacity restored')
  assert.match(hover, /\.helmx-timeline-row button:hover \.helmx-timeline-row-link \{ color: var\(--fg\); \}/, 'link hover lifts the color, not the opacity')
  assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*?--timeline-row-height: var\(--control-h-md\);[\s\S]*?--timeline-row-action-target: var\(--control-h-md\);/, 'touch uses 32px rows and 32px real action targets')
  // Touch has no hover lift: the chevron and the muted business icon firm up by default, while the
  // error icon keeps its full-opacity err color (the icon rule excludes [data-error]).
  const touch = /@media \(pointer: coarse\) \{([\s\S]*?)\n\}/.exec(css)?.[1]
  assert.ok(touch !== undefined, 'touch media block exists')
  assert.match(touch, /\.helmx-timeline-row \.helmx-timeline-row-chevron \{ opacity: 0\.9; \}/, 'touch lifts the chevron opacity (no hover on touch screens)')
  assert.match(touch, /\.helmx-timeline-row:not\(\[data-error\]\) \.helmx-timeline-row-icon \{ opacity: 0\.9; \}/, 'touch lifts the muted business icon but never overrides the error state')
})

test('TimelineRow CSS: right rhythm — light → ↗ → action icons edge-to-edge, ↗ shares the ghost icon color, expanded chevron stays gray', () => {
  const css = rowCss()
  const blocks = cssBlocks(css)
  const root = blocks.find((b) => b.selector === '.helmx-timeline-row')!
  assert.equal(root.decls['--timeline-row-trailing-gap'], '8px', 'right rhythm token is 8px on desktop')
  assert.equal(
    root.decls['--timeline-row-action-pad'],
    'calc((var(--timeline-row-action-target) - 12px) / 2)',
    'one-side icon padding derives from the action target (5px desktop / 10px touch)',
  )
  const result = blocks.find((b) => b.selector === '.helmx-timeline-row-result' && b.decls['gap'] !== undefined)!
  assert.equal(result.decls['gap'], 'var(--timeline-row-trailing-gap)', 'elapsed → light uses the right rhythm')
  assert.equal(result.decls['padding-inline-end'], undefined, 'result carries no extra inline padding: light → ↗ edge-to-edge equals the trailing gap')
  const link = blocks.find((b) => b.selector === '.helmx-timeline-row-link')!
  assert.ok(link.decls['color'] === 'var(--fg-secondary)' && link.decls['opacity'] === '1', 'open affordance shares the ghost action icon color at full opacity')
  assert.doesNotMatch(link.decls['transition'] ?? '', /opacity/, 'link no longer transitions opacity')
  const actions = blocks.find((b) => b.selector === '.helmx-timeline-row-actions' && b.decls['margin-inline-start'] !== undefined)!
  assert.equal(
    actions.decls['margin-inline-start'],
    'calc(var(--timeline-row-trailing-gap) - var(--timeline-row-action-pad))',
    'actions subtract the first button inner padding (3px desktop / 0px touch) so icon edges sit at the trailing gap',
  )
  assert.equal(actions.decls['gap'], '0', 'sibling action boxes touch (icon edges 10px desktop / 20px touch)')
  const expanded = blocks.find((b) => b.selector === ".helmx-timeline-row [aria-expanded='true'] .helmx-timeline-row-chevron")!
  assert.ok(expanded.decls['color'] === 'var(--fg-muted)' && expanded.decls['opacity'] === '1', 'expanded chevron stays muted gray')
  assert.doesNotMatch(expanded.decls['color'] ?? '', /--accent/, 'expanded chevron never turns accent blue')
  // Stacked rules live inside the second `@container (max-width: 450px)` block: parse that block's body.
  const stackedLink = cssBlocks(narrowPaneBlocks(css)[1]!).find((b) => b.selector === `${STACKED_ROOT} .helmx-timeline-row-link`)!
  assert.equal(stackedLink.decls['margin-inline-start'], 'var(--timeline-row-trailing-gap)', 'stacked narrow pane keeps the same light → ↗ rhythm')
  assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*?--timeline-row-trailing-gap: 10px;/, 'touch widens the right rhythm to 10px')
  // Hit areas never overlap: no negative inline margins and no pseudo-element hit areas.
  assert.doesNotMatch(css, /margin-inline(?:-start|-end)?:\s*-\d/, 'no negative inline margins between hit areas')
  assert.doesNotMatch(css, /::(?:before|after)/, 'no pseudo-element hit areas in the row stylesheet')
})

test('TimelineRow CSS: narrow container stacks only opt-in `stacked` rows — title line, then secondary line, then summary line', () => {
  const css = rowCss()
  const stackedRaw = narrowPaneBlocks(css)[1]
  assert.ok(stackedRaw !== undefined, 'the stacked narrow-pane container block follows the default single-line block')
  const blocks = cssBlocks(stackedRaw!)
  assert.ok(blocks.length >= 8, `stacked block parses into its rules (got ${blocks.length})`)
  // Every selector is scoped to [data-stacked]: the stacking layout never leaks into default rows
  // (`:is()` groups are flattened first so their inner commas are not mistaken for selector lists).
  for (const block of blocks) {
    for (const selector of block.selector.replace(/:is\([^)]*\)/g, ':is()').split(',')) {
      assert.ok(selector.trim().startsWith(`${STACKED_ROOT} `) || selector.trim() === STACKED_ROOT, `stacked rule is scoped to [data-stacked]: ${selector}`)
    }
  }
  const rule = (suffix: string) => {
    const found = blocks.find((b) => b.selector === `${STACKED_ROOT} ${suffix}`)
    assert.ok(found !== undefined, `stacked rule for ${suffix} exists`)
    return found!.decls
  }
  assert.equal(rule('.helmx-timeline-row-body')['flex-wrap'], 'nowrap', 'stacked body never wraps itself: the status light and ↗ stay on the first line')
  assert.equal(rule('.helmx-timeline-row-body')['align-items'], 'flex-start', 'stacked body pins its zones to the top so the wrapped content owns the extra lines')
  const content = rule('.helmx-timeline-row-content')
  assert.ok(content['display'] === 'flex' && content['flex-wrap'] === 'wrap', 'stacked content is a real wrapping flex container: title / secondary / summary share one left edge')
  assert.equal(content['row-gap'], '2px', 'stacked line spacing lives in the content zone (moved off the body)')
  const firstLine = blocks.find((b) => b.selector.split(',').map((s) => s.trim()).join(', ') === `${STACKED_ROOT} .helmx-timeline-row-leading, ${STACKED_ROOT} .helmx-timeline-row-result`)
  assert.ok(firstLine?.decls['height'] === '1.4em' && firstLine.decls['align-items'] === 'center', 'stacked leading / result are one text line tall and centre their light on that line')
  const link = rule('.helmx-timeline-row-link')
  assert.ok(link['order'] === '1' && link['margin-inline-start'] === 'var(--timeline-row-trailing-gap)', 'stacked ↗ keeps the right rhythm and stays on the first line')
  assert.equal(link['margin-block-start'], 'calc((1.4em - 11px) / 2)', 'stacked ↗ drops by half of (one text line − 11px icon) onto the first-line axis')
  const secondary = rule('.helmx-timeline-row-secondary')
  assert.ok(secondary['display'] === 'flex' && secondary['flex'] === '1 0 100%', 'stacked secondary stays visible and takes a full-width line')
  assert.equal(secondary['gap'], '7px', 'stacked secondary spaces its metadata items a little wider than the row gap')
  // Identity / model / branch are metadata text, not buttons: the stacked secondary badge drops the pill.
  const secondaryBadge = rule('.helmx-timeline-row-secondary .badge')
  assert.ok(
    secondaryBadge['height'] === 'auto' && secondaryBadge['padding'] === '0' && secondaryBadge['border'] === '0' && secondaryBadge['background'] === 'none',
    'stacked secondary badges lose the pill geometry (no fixed height, padding, border or background)',
  )
  assert.ok(secondaryBadge['color'] === 'var(--fg-muted)' && secondaryBadge['font-size'] === '11px', 'stacked secondary badges read as 11px muted metadata text')
  const summary = rule('.helmx-timeline-row-summary')
  assert.ok(summary['order'] === '3' && summary['flex'] === '1 0 100%', 'stacked summary follows secondary on its own full-width line')
  assert.ok(summary['font-size'] === '12px' && summary['color'] === 'var(--fg-secondary)', 'stacked summary is a content line: 12px and closer to body text than metadata')
  assert.equal(rule('.helmx-timeline-row-title')['white-space'], 'normal', 'stacked title may wrap instead of clipping')
  assert.equal(rule('.helmx-timeline-row-title')['text-wrap'], 'balance', 'a wrapping stacked title balances its two lines')
  // First-line axis: the stacked body lifts its first text line (one 1.4em line) to the row's
  // mid-height, the single-line disclosure / actions zones stay top-pinned, and the action box
  // (shorter than the row on desktop, equal on touch) drops by half the height difference so its
  // icon sits on that same axis without shrinking or overlapping hit areas.
  assert.equal(
    rule('.helmx-timeline-row-body')['padding-block'],
    'calc((var(--timeline-row-height) - 1.4em) / 2) 4px',
    'stacked body top padding centres the first text line on --timeline-row-height / 2 (bottom padding stays 4px)',
  )
  const topPinned = blocks.find((b) => b.selector.split(',').map((s) => s.trim()).join(', ') === `${STACKED_ROOT} .helmx-timeline-row-disclosure, ${STACKED_ROOT} .helmx-timeline-row-actions, ${STACKED_ROOT} .helmx-timeline-row-light`)
  assert.equal(topPinned?.decls['align-self'], 'flex-start', 'stacked disclosure, actions, and statusLight stay top-pinned so the wrapped body owns the row height')
  assert.equal(
    rule('.helmx-timeline-row-actions')['margin-block-start'],
    'calc((var(--timeline-row-height) - var(--timeline-row-action-target)) / 2)',
    'stacked actions drop by half of (row height − action target): icon centre lands on the first-line axis (2px desktop / 0 touch)',
  )
  assert.equal(blocks.filter((b) => b.decls['text-overflow'] === 'ellipsis').length, 0, 'the stacked block adds no second ellipsis zone')
  assert.deepEqual(ellipsisOwners(css), ['.helmx-timeline-row-summary'], 'exactly one selector owns text-overflow: ellipsis — the summary')
})

test('TimelineRow: `stacked` is an explicit opt-in attribute on the row root and leaves the other row attributes untouched', async () => {
  const ui = await mount(
    e(TimelineRow, {
      title: 'Subagent',
      icon: 'bot',
      stacked: true,
      secondary: '#12',
      summary: 'prompt',
      error: true,
      disclosure: { open: false, controls: 'panel-stacked', label: 'Expand', onToggle: () => {} },
      navigation: { label: 'Open subagent conversation #12', onClick: () => {} },
    }),
  )
  try {
    const root = ui.host.querySelector<HTMLElement>('.helmx-timeline-row')!
    assert.ok(root.hasAttribute('data-stacked'), 'stacked row carries data-stacked')
    assert.ok(root.getAttribute('data-stacked') === '', 'data-stacked is a boolean attribute (empty value), same shape as data-split / data-error')
    assert.ok(root.hasAttribute('data-split') && root.hasAttribute('data-error'), 'stacked does not disturb data-split / data-error')
    assert.ok(root.querySelector('.helmx-timeline-row-secondary')?.textContent === '#12', 'stacked still renders secondary (visibility per container width belongs to CSS)')
    assert.ok(root.querySelectorAll('button').length === 2, 'stacked changes layout only: disclosure + navigation stay sibling buttons')
  } finally {
    await ui.unmount()
  }
  const plain = renderToString(e(TimelineRow, { title: 'bash', summary: 'ls', stacked: false }))
  assert.doesNotMatch(plain, /data-stacked/, 'stacked: false carries no data-stacked attribute')
  const unset = renderToString(e(TimelineRow, { title: 'bash', summary: 'ls' }))
  assert.doesNotMatch(unset, /data-stacked/, 'default rows carry no data-stacked attribute')
})

test('TimelineRow CSS: status zone is a flex group so a badge and a status light never touch', async () => {
  const { host, style } = mountRowWithStyles()
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(TimelineRow, {
          title: 'Update steps',
          summary: '2 of 3 done',
          status: e(React.Fragment, null, e(Badge, { tone: 'accent', mono: true }, '0/6'), e(StatusLight, { tone: 'working', label: 'Running' })),
          trailing: '1.5s',
          disclosure: { open: false, label: 'Expand', onToggle: () => {} },
        }),
      )
    })
    const status = host.querySelector<HTMLElement>('.helmx-timeline-row-status')!
    const result = host.querySelector<HTMLElement>('.helmx-timeline-row-result')!
    assert.deepEqual(
      [...result.children].map((el) => el.classList[0]),
      ['helmx-timeline-row-trailing', 'helmx-timeline-row-status'],
      'result zone renders trailing (elapsed) before status so StatusLight stays aligned at the right edge',
    )
    assert.deepEqual(
      [...status.children].map((el) => el.classList[0]),
      ['badge', 'helmx-status-light'],
      'status zone holds the badge and the light as direct siblings',
    )
    const statusBlock = cssBlocks(rowCss()).find((b) => b.selector.split(',').map((s) => s.trim()).includes('.helmx-timeline-row-status') && b.decls['display'] === 'flex')
    assert.ok(statusBlock !== undefined, 'status zone belongs to the row flex-group selector list')
    assert.ok(statusBlock!.decls['gap'] === 'var(--timeline-row-gap)', 'status zone spaces its items with the row gap')
    assert.ok(statusBlock!.decls['align-items'] === 'center', 'status items are vertically centered like the other zones')
    assert.equal(getComputedStyle(status).display, 'flex', 'computed status zone is a flex container')
    assert.equal(getComputedStyle(status).whiteSpace, 'nowrap', 'status items stay on one line')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    style.remove()
  }
})

test('TimelineRow: `statusLight` pins rightmost after `actions`, wires aria-labelledby, and delegates clicks to primary action', async () => {
  let navClicks = 0
  let actionClicks = 0
  const ui = await mount(
    e(TimelineRow, {
      title: 'Fix auth',
      icon: 'bot',
      summary: 'editing...',
      trailing: '2m04s',
      status: e(Badge, { tone: 'neutral', mono: true }, '2/3'),
      navigation: {
        label: 'Open Fix auth',
        onClick: () => {
          navClicks += 1
        },
      },
      actions: e(
        TimelineRowAction,
        null,
        e(IconButton, {
          variant: 'ghost',
          size: 'xs',
          icon: 'file-diff',
          label: 'View diff',
          onClick: () => {
            actionClicks += 1
          },
        }),
      ),
      statusLight: e(StatusLight, { tone: 'working', label: 'Running' }),
    }),
  )
  try {
    const root = ui.host.querySelector<HTMLElement>('.helmx-timeline-row')!
    assert.deepEqual(
      [...root.children].map((el) => el.classList[0]),
      ['helmx-timeline-row-body', 'helmx-timeline-row-actions', 'helmx-timeline-row-light'],
      'statusLight renders rightmost after actions',
    )
    const body = root.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    const light = root.querySelector<HTMLElement>('.helmx-timeline-row-light')!
    const actionBtn = root.querySelector<HTMLButtonElement>('.helmx-timeline-row-actions button')!
    assert.ok(body.getAttribute('aria-labelledby')?.includes(light.id), 'aria-labelledby includes statusLight id')
    assert.ok(body.querySelector('.helmx-timeline-row-status .badge')?.textContent === '2/3', 'result badges stay inside body before navigation')

    await act(async () => {
      light.click()
      actionBtn.click()
    })
    assert.equal(navClicks, 1, 'clicking rightmost statusLight delegates to navigation')
    assert.equal(actionClicks, 1, 'clicking action button stays isolated and does not trigger row navigation')
  } finally {
    await ui.unmount()
  }
})
