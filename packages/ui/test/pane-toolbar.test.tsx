/**
 * `PaneToolbar` & compact responsive toolbar contract tests:
 * - `UI_SHARED_EXPORTS` registration parity;
 * - SSR & DOM rendering for slots (`start`, `meta`, `actions`), falsy slot omission,
 *   surface (`subtle`/`elevated`/`transparent`), border (`bottom`/`all`/`none`),
 *   density (`default`/`compact`), `label` vs `aria-label`, `data-*` passthrough, and ref forwarding;
 * - Zero-chrome integration inside `<ModalDialog toolbar={<PaneToolbar ... />} />`;
 * - Computed style & CSSOM contract checks for:
 *   1. `SegmentedControl` (`.helmx-tabs-segmented`) non-crush invariant (`flex-shrink: 0; max-width: 100%`);
 *   2. `<PaneToolbar>` pure CSS `@container (max-width: 680px)` two-row degradation (`start`+`actions`
 *      on Row 1, `meta` dropping to Row 2 only when `start` is present and non-empty);
 *   3. Unified `.pane-action-label` square collapse in `Button.css` with guards for `.badge`,
 *      multi-SVG dropdown triggers (`svg ~ svg`), and `.helmx-copy-menu-trigger`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'vitest'
import React from 'react'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const {
  Badge,
  Button,
  CopyButton,
  ModalDialog,
  PaneToolbar,
  SegmentedControl,
} = await import('../src/index.js')

const __dirname = dirname(fileURLToPath(import.meta.url))
const PRIMITIVES_DIR = join(__dirname, '../src/primitives')

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  resetHappyDom()
})

function collectStyleRules(cssText: string): {
  topLevel: Array<{ selector: string; body: string }>
  atBlocks: Array<{ header: string; rules: Array<{ selector: string; body: string }> }>
} {
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '')
  const topLevel: Array<{ selector: string; body: string }> = []
  const atBlocks: Array<{ header: string; rules: Array<{ selector: string; body: string }> }> = []

  const parseRules = (src: string): Array<{ selector: string; body: string }> => {
    const out: Array<{ selector: string; body: string }> = []
    let i = 0
    while (i < src.length) {
      const open = src.indexOf('{', i)
      if (open === -1) break
      const header = src.slice(i, open).trim()
      let depth = 1
      let j = open + 1
      while (j < src.length && depth > 0) {
        if (src[j] === '{') depth += 1
        else if (src[j] === '}') depth -= 1
        j += 1
      }
      const body = src.slice(open + 1, j - 1).trim()
      if (header !== '') out.push({ selector: header, body })
      i = j
    }
    return out
  }

  for (const block of parseRules(stripped)) {
    if (block.selector.startsWith('@')) {
      atBlocks.push({ header: block.selector, rules: parseRules(block.body) })
    } else {
      topLevel.push(block)
    }
  }
  return { topLevel, atBlocks }
}

test('PaneToolbar is registered in UI_SHARED_EXPORTS', () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  assert.ok(shared.includes('PaneToolbar'), 'UI_SHARED_EXPORTS must include PaneToolbar')
})

test('PaneToolbar SSR: emits slots, surface/border/density modifiers, accessible names, and omits falsy slots', () => {
  const fullHtml = renderToString(
    <PaneToolbar
      label="Preview toolbar"
      surface="elevated"
      border="all"
      density="compact"
      className="custom-toolbar"
      data-testid="full-toolbar"
      start={
        <SegmentedControl
          size="sm"
          value="rich"
          onValueChange={() => {}}
          aria-label="View mode"
          items={[
            { value: 'rich', label: 'Rich' },
            { value: 'source', label: 'Source' },
          ]}
        />
      }
      meta={
        <>
          <span className="helmx-pane-toolbar-title mono">docs/architecture/overview.md</span>
          <Badge tone="neutral" mono>14 KB</Badge>
        </>
      }
      actions={
        <>
          <CopyButton
            text="# Overview"
            label="Copy"
            responsiveLabel
            className="btn btn-secondary btn-sm"
          />
          <Button size="sm" icon="download" aria-label="Download">
            <span className="pane-action-label">Download</span>
          </Button>
        </>
      }
    />,
  )

  assert.match(fullHtml, /role="toolbar"/)
  assert.match(fullHtml, /aria-label="Preview toolbar"/)
  assert.match(fullHtml, /helmx-pane-toolbar--surface-elevated/)
  assert.match(fullHtml, /helmx-pane-toolbar--border-all/)
  assert.match(fullHtml, /helmx-pane-toolbar--density-compact/)
  assert.match(fullHtml, /custom-toolbar/)
  assert.match(fullHtml, /data-testid="full-toolbar"/)
  assert.match(fullHtml, /data-has-start="true"/)
  assert.match(fullHtml, /data-has-meta="true"/)
  assert.match(fullHtml, /data-has-actions="true"/)
  assert.match(fullHtml, /helmx-pane-toolbar-start/)
  assert.match(fullHtml, /helmx-pane-toolbar-meta/)
  assert.match(fullHtml, /helmx-pane-toolbar-actions/)
  assert.match(fullHtml, /helmx-pane-toolbar-title/)
  assert.match(fullHtml, /class="pane-action-label">Copy<\/span>/)
  assert.match(fullHtml, /class="pane-action-label">Download<\/span>/)

  // Meta-only + actions (no start -> no data-has-start, no start wrapper)
  const noStartHtml = renderToString(
    <PaneToolbar
      aria-label="Explicit aria"
      label="Fallback label"
      start={false}
      meta={<span className="helmx-pane-toolbar-title">src/index.ts</span>}
      actions={<Button size="sm">Raw</Button>}
    />,
  )
  assert.match(noStartHtml, /aria-label="Explicit aria"/)
  assert.doesNotMatch(noStartHtml, /data-has-start/)
  assert.doesNotMatch(noStartHtml, /helmx-pane-toolbar-start/)
  assert.match(noStartHtml, /data-has-meta="true"/)
  assert.match(noStartHtml, /data-has-actions="true"/)

  // Start + actions (no meta -> zero Row 2 markup)
  const noMetaHtml = renderToString(
    <PaneToolbar
      surface="transparent"
      border="none"
      start={<span>Mode</span>}
      meta={null}
      actions={<Button size="sm">Save</Button>}
    />,
  )
  assert.match(noMetaHtml, /helmx-pane-toolbar--surface-transparent/)
  assert.match(noMetaHtml, /helmx-pane-toolbar--border-none/)
  assert.match(noMetaHtml, /data-has-start="true"/)
  assert.doesNotMatch(noMetaHtml, /data-has-meta/)
  assert.doesNotMatch(noMetaHtml, /helmx-pane-toolbar-meta/)
})

test('PaneToolbar DOM: forwards ref, integrates cleanly inside ModalDialog toolbar slot, and switches SegmentedControl', async () => {
  ensureHappyDom()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const toolbarRef = React.createRef<HTMLDivElement>()
  let mode: 'rich' | 'source' = 'rich'

  try {
    await act(async () => {
      root.render(
        <ModalDialog
          open
          inline
          onClose={() => {}}
          title="README.md"
          toolbar={
            <PaneToolbar
              ref={toolbarRef}
              surface="transparent"
              border="none"
              label="Document actions"
              start={
                <SegmentedControl<'rich' | 'source'>
                  size="sm"
                  value={mode}
                  onValueChange={(next) => {
                    mode = next
                  }}
                  aria-label="Render mode"
                  items={[
                    { value: 'rich', label: 'Rich' },
                    { value: 'source', label: 'Source' },
                  ]}
                />
              }
              actions={
                <CopyButton
                  text="# README"
                  label="Copy"
                  responsiveLabel
                  className="btn btn-secondary btn-sm"
                />
              }
            />
          }
        >
          <p>Body</p>
        </ModalDialog>,
      )
    })

    const modalToolbar = container.querySelector<HTMLElement>('.helmx-modal-toolbar')
    assert.ok(modalToolbar !== null, 'ModalDialog renders .helmx-modal-toolbar')
    const paneToolbar = modalToolbar.querySelector<HTMLElement>(':scope > .helmx-pane-toolbar')
    assert.ok(paneToolbar !== null, 'PaneToolbar sits directly inside .helmx-modal-toolbar')
    assert.ok(toolbarRef.current === paneToolbar, 'forwardRef points to .helmx-pane-toolbar root')
    assert.equal(paneToolbar.getAttribute('role'), 'toolbar')
    assert.equal(paneToolbar.getAttribute('aria-label'), 'Document actions')
    assert.equal(paneToolbar.getAttribute('data-has-start'), 'true')
    assert.equal(paneToolbar.getAttribute('data-has-meta'), null)
    assert.equal(paneToolbar.getAttribute('data-has-actions'), 'true')

    const copyLabel = paneToolbar.querySelector<HTMLElement>('.helmx-pane-toolbar-actions .pane-action-label')
    assert.ok(copyLabel !== null)
    assert.equal(copyLabel.textContent, 'Copy')

    const sourceTab = paneToolbar.querySelector<HTMLButtonElement>('button[role="tab"]:nth-of-type(2)')
    assert.ok(sourceTab !== null)
    await act(async () => {
      sourceTab.click()
    })
    assert.equal(mode, 'source')
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})

test('CSS contracts: SegmentedControl non-crush invariant, PaneToolbar @container two-row layout, and Button.css guarded 28x28 collapse', () => {
  // 1. SegmentedControl non-shrink invariant in Tabs.css
  const tabsCss = collectStyleRules(readFileSync(join(PRIMITIVES_DIR, 'Tabs.css'), 'utf8'))
  const segmentedRule = tabsCss.topLevel.find((r) => r.selector === '.helmx-tabs-segmented')
  assert.ok(segmentedRule !== undefined, 'Tabs.css defines .helmx-tabs-segmented')
  assert.ok(segmentedRule.body.includes('flex-shrink: 0'), '.helmx-tabs-segmented must set flex-shrink: 0')
  assert.ok(segmentedRule.body.includes('max-width: 100%'), '.helmx-tabs-segmented must preserve max-width: 100%')

  // 2. PaneToolbar.css wide + @container (max-width: 680px) two-row & modal zero-chrome rules
  const toolbarCss = collectStyleRules(readFileSync(join(PRIMITIVES_DIR, 'PaneToolbar.css'), 'utf8'))
  const rootRule = toolbarCss.topLevel.find((r) => r.selector === '.helmx-pane-toolbar')
  assert.ok(rootRule !== undefined, 'PaneToolbar.css defines .helmx-pane-toolbar')
  assert.ok(rootRule.body.includes('container-type: inline-size'), '.helmx-pane-toolbar declares container-type: inline-size')
  assert.ok(rootRule.body.includes('flex-shrink: 0'), '.helmx-pane-toolbar declares flex-shrink: 0')

  const innerRule = toolbarCss.topLevel.find((r) => r.selector === '.helmx-pane-toolbar-inner')
  assert.ok(innerRule !== undefined && innerRule.body.includes('flex-wrap: nowrap'), 'wide inner stays single-row')

  const compactBlock = toolbarCss.atBlocks.find((b) => b.header === '@container (max-width: 680px)')
  assert.ok(compactBlock !== undefined, 'PaneToolbar.css defines @container (max-width: 680px)')
  const compactInner = compactBlock.rules.find((r) => r.selector === '.helmx-pane-toolbar-inner')
  assert.ok(compactInner !== undefined && compactInner.body.includes('flex-wrap: wrap'), 'compact inner enables wrap')
  const compactStart = compactBlock.rules.find((r) => r.selector === '.helmx-pane-toolbar-start')
  assert.ok(compactStart !== undefined && compactStart.body.includes('order: 1') && compactStart.body.includes('flex-shrink: 0'))
  const compactActions = compactBlock.rules.find((r) => r.selector === '.helmx-pane-toolbar-actions')
  assert.ok(compactActions !== undefined && compactActions.body.includes('order: 2') && compactActions.body.includes('margin-left: auto'))
  const compactRow2Meta = compactBlock.rules.find(
    (r) => r.selector.includes('[data-has-start=') && r.selector.endsWith('> .helmx-pane-toolbar-meta'),
  )
  assert.ok(compactRow2Meta !== undefined, 'compact block drops meta to Row 2 when start is present')
  assert.ok(compactRow2Meta.body.includes('order: 3') && compactRow2Meta.body.includes('flex: 1 0 100%'))

  const modalReset = toolbarCss.topLevel.find(
    (r) => r.selector === '.helmx-modal-toolbar > .helmx-pane-toolbar',
  )
  assert.ok(modalReset !== undefined && modalReset.body.includes('background: transparent') && modalReset.body.includes('border: none'))

  // 3. Button.css unified @container & @media (max-width: 680px) square collapse with guards
  const buttonCss = collectStyleRules(readFileSync(join(PRIMITIVES_DIR, 'Button.css'), 'utf8'))
  for (const queryHeader of ['@container (max-width: 680px)', '@media (max-width: 680px)']) {
    const block = buttonCss.atBlocks.find((b) => b.header === queryHeader)
    assert.ok(block !== undefined, `Button.css defines ${queryHeader}`)
    const labelRule = block.rules.find((r) => r.selector === '.pane-action-label')
    assert.ok(labelRule !== undefined && labelRule.body.includes('display: none'), `${queryHeader} hides .pane-action-label`)
    const squareRule = block.rules.find(
      (r) => r.selector.startsWith('.btn.btn-sm:has(> svg):has(> .pane-action-label)'),
    )
    assert.ok(squareRule !== undefined, `${queryHeader} defines square collapse for icon + .pane-action-label buttons`)
    assert.ok(squareRule.selector.includes(':not(:has(> .badge))'), `${queryHeader} guards sibling .badge buttons`)
    assert.ok(squareRule.selector.includes(':not(:has(> svg ~ svg))'), `${queryHeader} guards 2-SVG dropdown triggers`)
    assert.ok(squareRule.selector.includes(':not(.helmx-copy-menu-trigger)'), `${queryHeader} guards CopyButton menu triggers`)
    assert.ok(squareRule.body.includes('width: var(--control-h-sm)'))
    assert.ok(squareRule.body.includes('padding: 0'))
    assert.ok(squareRule.body.includes('gap: 0'))
  }
})
