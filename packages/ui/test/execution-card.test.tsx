/**
 * Shared `@helmx/ui` `<ModelBadge>` and `<ExecutionCard>` primitive unit tests:
 * - ModelBadge: renders short model name + non-off thinkingLevel, omits empty/'off' thinkingLevel, carries full tooltip;
 * - ExecutionCard: 4 interaction shapes (display-only, disclosure-only, navigation-only, split disclosure + navigation),
 *   strict sibling-button a11y (zero nested buttons), containerHeader / nested / tone attributes, Meta / Live / Children slots;
 * - ExecutionCard CSS: header right rhythm (light → ↗ → action icons edge-to-edge), ↗ shares the ghost
 *   action icon color, expanded chevron stays gray, real 22px / 32px hit areas never overlap, meta /
 *   live text lines start at the title's left edge and the meta model badge is plain metadata text.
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

test('ModelBadge renders short name with thinkingLevel, omits off/empty level, and returns null on empty model', () => {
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

test('ExecutionCard: display-only renders static group without buttons and applies tone/containerHeader/nested attributes', () => {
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

test('ExecutionCard: split disclosure + navigation renders two sibling buttons (zero nested buttons) and independent actions', async () => {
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
    const header = host.querySelector<HTMLElement>('.helmx-exec-card-header')!
    const headerClasses = [...header.children].map((el) => el.classList[0])
    assert.deepEqual(
      headerClasses,
      ['helmx-exec-card-disclosure', 'helmx-exec-card-main', 'helmx-exec-card-actions', 'helmx-exec-card-status'],
      'status light sits rightmost after actions so all card lights align on one vertical rail',
    )
    const trail = mainBtn.querySelector<HTMLElement>('.helmx-exec-card-trail')!
    assert.ok(trail !== null)
    const trailClasses = [...trail.children].map((el) => el.classList[0])
    assert.deepEqual(trailClasses, ['lucide'], 'external-link affordance stays inside main trail')

    const statusEl = host.querySelector<HTMLElement>('.helmx-exec-card-status')!
    await act(async () => {
      disclosureBtn.click()
      mainBtn.click()
      actionBtn.click()
      statusEl.click()
    })
    assert.equal(toggles, 1)
    assert.equal(opens, 2, 'clicking rightmost status light delegates to primary navigation without a dead zone')
    assert.equal(diffClicks, 1)
  } finally {
    await unmount()
  }
})

function cardCss(): string {
  return readFileSync(new URL('../src/primitives/ExecutionCard.css', import.meta.url), 'utf8')
}

/** Declarations of the first rule whose selector matches exactly (`selector → decls`, comments stripped). */
function ruleDecls(css: string, selector: string): Record<string, string> {
  const body = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const raw = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(body)?.[1] ?? ''
  const decls: Record<string, string> = {}
  for (const part of raw.split(';')) {
    const idx = part.indexOf(':')
    if (idx > 0) decls[part.slice(0, idx).trim()] = part.slice(idx + 1).trim()
  }
  return decls
}

test('ExecutionCard CSS: header right rhythm — light → ↗ → action icons edge-to-edge, ↗ shares the ghost icon color, expanded chevron stays gray', () => {
  const css = cardCss()
  const root = ruleDecls(css, '.helmx-exec-card')
  assert.equal(root['--exec-card-trailing-gap'], '8px', 'right rhythm token is 8px on desktop')
  assert.equal(
    root['--exec-card-action-pad'],
    'calc((var(--exec-card-action-target) - 12px) / 2)',
    'one-side icon padding derives from the action target (5px desktop / 10px touch)',
  )
  assert.equal(root['--exec-card-action-gap'], '2px', 'sibling action boxes keep 2px (icon edges 12px) on desktop')
  // The header drops its uniform gap; only the split disclosure keeps --exec-card-gap to the main trigger.
  assert.equal(ruleDecls(css, '.helmx-exec-card-header')['gap'], '0', 'header no longer spaces main and actions uniformly')
  assert.equal(
    ruleDecls(css, '.helmx-exec-card-disclosure + .helmx-exec-card-main')['margin-inline-start'],
    'var(--exec-card-gap)',
    'split disclosure keeps the 6px gap to the main trigger',
  )
  assert.equal(ruleDecls(css, '.helmx-exec-card-trail')['gap'], 'var(--exec-card-trailing-gap)', 'timing / light / ↗ share the right rhythm')
  assert.equal(ruleDecls(css, '.helmx-exec-card-status')['margin-inline-start'], 'var(--exec-card-trailing-gap)', 'rightmost light keeps the trailing gap from main')
  assert.equal(
    ruleDecls(css, ".helmx-exec-card-actions:has(button, a, [role='button']) + .helmx-exec-card-status")['margin-inline-start'],
    'calc(var(--exec-card-trailing-gap) - var(--exec-card-action-pad))',
    'light subtracts last action padding so icon-edge to dot-edge equals the trailing gap',
  )
  const actions = ruleDecls(css, '.helmx-exec-card-actions')
  assert.equal(
    actions['margin-inline-start'],
    'calc(var(--exec-card-trailing-gap) - var(--exec-card-action-pad))',
    'actions subtract the first button inner padding so icon edges sit at the trailing gap (3px desktop / 0px touch)',
  )
  assert.equal(actions['gap'], 'var(--exec-card-action-gap)', 'sibling action boxes are spaced by the action gap token')
  // ↗ is a non-interactive affordance inside main: same color as .btn-ghost icons, full opacity.
  const link = ruleDecls(css, '.helmx-exec-card-link')
  assert.ok(link['color'] === 'var(--fg-secondary)' && link['opacity'] === '1', 'open affordance shares the ghost action icon color')
  const hover = /@media \(hover: hover\) \{([\s\S]*?)\n\}/.exec(css)?.[1]
  assert.ok(hover !== undefined, 'hover media block exists')
  assert.match(hover, /button\.helmx-exec-card-main:hover \.helmx-exec-card-link \{\s*color: var\(--fg\);\s*\}/, 'hover lifts the ↗ color, not its opacity')
  assert.match(hover, /button\.helmx-exec-card-main:hover \.helmx-exec-card-chevron \{\s*opacity: 1;\s*\}/, 'hover still lifts the chevron opacity')
  // Expanded chevron: muted gray (slightly firmer than the 0.72 collapsed state), never accent.
  const expanded = ruleDecls(css, ".helmx-exec-card [aria-expanded='true'] .helmx-exec-card-chevron")
  assert.ok(expanded['color'] === 'var(--fg-muted)' && expanded['opacity'] === '1', 'expanded chevron keeps the muted gray')
  assert.doesNotMatch(expanded['color'] ?? '', /--accent/, 'expanded chevron never turns accent blue')
  // Touch: 10px rhythm, sibling 32px boxes touch (0 gap) while every target stays a real 32px box.
  assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*?--exec-card-action-target: var\(--control-h-md\);[\s\S]*?--exec-card-trailing-gap: 10px;[\s\S]*?--exec-card-action-gap: 0;/, 'touch uses 32px targets, a 10px rhythm and touching action boxes')
  // Hit areas never overlap: no negative inline margins and no pseudo-element hit areas.
  assert.doesNotMatch(css, /margin-inline(?:-start|-end)?:\s*-\d/, 'no negative inline margins between hit areas')
  assert.doesNotMatch(css, /::(?:before|after)/, 'no pseudo-element hit areas in the card stylesheet')
  // One left edge: meta / live text lines indent to where the title starts (past a 12px chevron in
  // main, or past the split disclosure target); both selectors share specificity, so the split rule
  // must come later to win. Expanded details and nested cards (not meta / live) stay untouched.
  const chevronIndent = '.helmx-exec-card-header:has(.helmx-exec-card-chevron) + .helmx-exec-card-body > :is(.helmx-exec-card-meta, .helmx-exec-card-live)'
  const splitIndent = '.helmx-exec-card-header:has(> .helmx-exec-card-disclosure) + .helmx-exec-card-body > :is(.helmx-exec-card-meta, .helmx-exec-card-live)'
  assert.equal(ruleDecls(css, chevronIndent)['padding-inline-start'], 'calc(12px + var(--exec-card-gap))', 'meta / live start at the title left edge when main carries a chevron')
  assert.equal(ruleDecls(css, splitIndent)['padding-inline-start'], 'calc(var(--exec-card-action-target) + var(--exec-card-gap))', 'meta / live start at the title left edge behind the split disclosure target')
  assert.ok(css.indexOf(chevronIndent) < css.indexOf(splitIndent), 'split indent rule follows the chevron rule (same specificity: the later one wins)')
  // ModelBadge promotes Badge's inner `<span>` to inline-flex so only the model name ellipsizes while
  // `· thinkingLevel` stays intact with the 3px gap.
  const modelBadgeInner = ruleDecls(css, '.helmx-model-badge > span')
  assert.ok(
    modelBadgeInner['display'] === 'inline-flex' && modelBadgeInner['gap'] === '3px' && modelBadgeInner['min-width'] === '0',
    'ModelBadge inner wrapper is inline-flex with 3px gap so thinking level never disappears',
  )
  // The model badge in the meta row is metadata text, not a button: the pill geometry is removed.
  const metaModelBadge = ruleDecls(css, '.helmx-exec-card-meta .helmx-model-badge')
  assert.ok(
    metaModelBadge['height'] === 'auto' && metaModelBadge['padding'] === '0' && metaModelBadge['border'] === '0' && metaModelBadge['background'] === 'none',
    'meta model badge loses the pill (no fixed height, padding, border or background)',
  )
  assert.equal(metaModelBadge['color'], 'var(--fg-muted)', 'meta model badge reads as muted metadata text')
  const metaItems = ruleDecls(css, '.helmx-exec-card-meta-items')
  assert.ok(
    metaItems['flex-wrap'] === 'wrap' && metaItems['flex'] === '1 1 0' && metaItems['min-width'] === '0',
    'left meta items wrap cleanly without squeezing ModelBadge against sibling worktree or badges',
  )
  assert.match(
    css,
    /\n\.helmx-exec-card-timing-mobile \{[\s\S]*?flex: none;[\s\S]*?align-self: flex-start;/,
    'mobile timing stays pinned at the top-right of line 1 and never shrinks or drops',
  )
  // Narrow pane: meta keeps a two-zone row (wrapping left items + top-right timing),
  // live becomes a 12px content line and the body items group a little tighter.
  const narrow = /@container \(max-width: 420px\) \{([\s\S]*?)\n\}/.exec(css)?.[1]
  assert.ok(narrow !== undefined, 'narrow-pane container block exists')
  assert.match(narrow, /\.helmx-exec-card-meta \{ flex-wrap: nowrap; align-items: flex-start; gap: 8px; \}/, 'narrow meta outer row keeps timing pinned beside wrapping items')
  assert.match(narrow, /\.helmx-exec-card-meta-items \{ gap: 4px 8px; \}/, 'narrow meta items space cleanly at 8px')
  assert.match(narrow, /\.helmx-exec-card-live \{ font-size: 12px; \}/, 'narrow live line matches the timeline summary size')
  assert.match(narrow, /\.helmx-exec-card-body \{ gap: 6px; \}/, 'narrow body items are grouped at 6px')
  assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*?\.helmx-exec-card-chevron \{ opacity: 1; \}/, 'touch keeps the chevron fully opaque (no hover lift on touch screens)')
})
