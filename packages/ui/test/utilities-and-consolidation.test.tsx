import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import * as HelmxUi from '../src/index.js'
import { buildTabDisplayGroups, orderTabsByMru } from '../src/primitives/tab-group-model.js'

describe('@helmx/ui SP-5 Utilities.css expansion and primitive consolidation', () => {
  test('Utilities.css defines the SP-5 pure CSS layout/truncation utilities without adding React Row/Surface exports', () => {
    const css = readFileSync(new URL('../src/primitives/Utilities.css', import.meta.url), 'utf8')
    for (const cls of [
      '.flex-col',
      '.flex-row-sm',
      '.flex-row-md',
      '.flex-between',
      '.flex-wrap',
      '.shrink-0',
      '.min-w-0',
      '.truncate',
      '.line-clamp-2',
      '.surface-hairline',
    ]) {
      assert.ok(css.includes(cls), `Utilities.css must define ${cls}`)
    }
    assert.equal('Row' in HelmxUi, false, '@helmx/ui must not add redundant <Row> export')
    assert.equal('Surface' in HelmxUi, false, '@helmx/ui must not add redundant <Surface> export')
    for (const sym of UI_SHARED_EXPORTS) {
      assert.ok(sym in HelmxUi, `UI_SHARED_EXPORTS symbol ${sym} missing after consolidation`)
    }
  })

  test('tab-group-model orders tabs by MRU and groups cross-domain tabs when threshold is met', () => {
    const items = [
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B' },
      { key: 'c', label: 'C' },
      { key: 'd', label: 'D' },
    ]
    const ordered = orderTabsByMru(items, ['c', 'a'])
    assert.deepEqual(ordered.map((x) => x.key), ['c', 'a', 'b', 'd'])

    const grouped = buildTabDisplayGroups(
      items,
      [
        { id: 'g1', label: 'Chats', itemKeys: ['a', 'b'] },
        { id: 'g2', label: 'Screens', itemKeys: ['c', 'd'] },
      ],
      4,
    )
    assert.equal(grouped.length, 2)
    assert.deepEqual(grouped[0]!.items.map((x) => x.key), ['a', 'b'])
    assert.deepEqual(grouped[1]!.items.map((x) => x.key), ['c', 'd'])

    const belowThreshold = buildTabDisplayGroups(
      items.slice(0, 3),
      [
        { id: 'g1', label: 'Chats', itemKeys: ['a', 'b'] },
        { id: 'g2', label: 'Screens', itemKeys: ['c'] },
      ],
      4,
    )
    assert.equal(belowThreshold.length, 0)
  })

  test('consolidated InlineTags, FeedbackPrimitives, LayoutPrimitives, and ToggleControls render cleanly in SSR', () => {
    const html = renderToString(
      React.createElement(
        HelmxUi.Stack,
        { gap: 'sm' },
        React.createElement(HelmxUi.Badge, { tone: 'accent' }, 'ok'),
        React.createElement(HelmxUi.MonoId, { value: 'id-1' }),
        React.createElement(HelmxUi.Kbd, null, 'Esc'),
        React.createElement(HelmxUi.LoadingState, { label: 'Loading' }),
        React.createElement(HelmxUi.Switch, { checked: true, onChange: () => {}, 'aria-label': 'Flag' }),
      ),
    )
    assert.match(html, /helmx-stack/)
    assert.match(html, /badge badge-accent/)
    assert.match(html, /id-1/)
    assert.match(html, /Esc/)
  })
})
