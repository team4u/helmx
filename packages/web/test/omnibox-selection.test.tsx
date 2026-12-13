/**
 * Direct hook tests for `useOmniboxSelection`:
 * - Selection ID pinning across async arrivals
 * - First-Paint Anchor anti-race when late async `surface-context` rows insert ABOVE sync rows
 * - Clean non-anchoring when sync rows were empty, in empty state, or in `contextOnly` mode
 * - Reset on `query` / `scope` / `contextOnly` transitions
 * - Keyboard wrap-around (`ArrowDown` / `ArrowUp`) & stationary pointer hover guard
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import React, { act } from 'react'
import { ensureHappyDom, mountDomRoot, resetHappyDom, type MountedDomRoot } from './helpers/dom-harness.js'
import type { OmniboxItem, OmniboxScope } from '../src/omnibox/types.js'
import type { OmniboxSelection } from '../src/omnibox/use-omnibox-selection.js'

ensureHappyDom()

const { useOmniboxSelection } = await import('../src/omnibox/use-omnibox-selection.js')

const makeRow = (id: string, isAsync = false): OmniboxItem => ({
  id,
  kind: isAsync ? 'message' : 'page',
  scope: isAsync ? 'conversations' : 'pages',
  group: isAsync ? 'messages' : 'pages',
  title: id,
  isAsync,
  searchTerms: { primary: [id] },
  intent: { type: 'navigate', target: { kind: 'overview' } },
})

interface HarnessProps {
  rows: OmniboxItem[]
  query?: string
  scope?: OmniboxScope
  contextOnly?: boolean
  isSearchPending?: boolean
}

describe('omnibox-selection', () => {
  let mounted: MountedDomRoot | undefined

  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
    resetHappyDom()
  })

  async function renderSelection(initial: HarnessProps): Promise<{
    latest: () => OmniboxSelection
    update: (next: HarnessProps) => Promise<void>
  }> {
    let current!: OmniboxSelection
    function Harness({ rows, query, scope, contextOnly, isSearchPending }: HarnessProps) {
      const opts =
        query === undefined && scope === undefined && contextOnly === undefined && isSearchPending === undefined
          ? undefined
          : { query, scope, contextOnly, isSearchPending }
      const sel = useOmniboxSelection(rows, opts)
      current = sel
      return (
        <div ref={sel.listRef}>
          {rows.map((row, idx) => (
            <div key={row.id} data-idx={idx} data-selected={idx === sel.selectedIdx ? 'true' : 'false'}>
              {row.title}
            </div>
          ))}
        </div>
      )
    }
    mounted = await mountDomRoot(<Harness {...initial} />)
    return {
      latest: () => current,
      update: (next) => mounted!.rerender(<Harness {...next} />),
    }
  }

  test('pins selectedId across async arrivals, wraps on arrows, and guards hover until pointer moves', async () => {
    const syncRows = [makeRow('page:a'), makeRow('page:b')]
    const { latest, update } = await renderSelection({ rows: syncRows })
    assert.equal(latest().selectedIdx, 0)

    await act(async () => latest().moveSelection(1))
    assert.equal(latest().selectedId, 'page:b')
    assert.equal(latest().selectedIdx, 1)

    await update({ rows: [...syncRows, makeRow('msg:1', true), makeRow('msg:2', true)] })
    assert.equal(latest().selectedId, 'page:b')
    assert.equal(latest().selectedIdx, 1)

    await act(async () => latest().resetSelection())
    assert.equal(latest().selectedIdx, 0)
    await act(async () => latest().moveSelection(-1))
    assert.equal(latest().selectedIdx, 3)
    assert.equal(latest().selectedId, 'msg:2')

    // Stationary hover after keyboard move is ignored until pointer moves
    await act(async () => latest().handleRowPointerHover('page:a', 100, 100, false))
    assert.equal(latest().selectedId, 'msg:2')

    await act(async () => latest().handleRowPointerHover('page:a', 100, 100, true))
    assert.equal(latest().selectedId, 'page:a')

    // Duplicate mousemove at identical coords does not jump
    await act(async () => latest().moveSelection(1))
    assert.equal(latest().selectedId, 'page:b')
    await act(async () => latest().handleRowPointerHover('page:a', 100, 100, true))
    assert.equal(latest().selectedId, 'page:b')
  })

  test('First-Paint Anchor pins first sync row against async above-insertion, lets ArrowUp reach context hit, and skips anchoring for empty sync / empty query / contextOnly', async () => {
    const syncRows = [makeRow('sync:first'), makeRow('sync:second')]
    const base = { query: 'deploy', scope: 'all' as OmniboxScope, contextOnly: false }
    const { latest, update } = await renderSelection({ rows: syncRows, ...base, isSearchPending: true })
    assert.equal(latest().implicitAnchorId, 'sync:first')
    assert.equal(latest().selectedIdx, 0)

    const asyncPrepended = [makeRow('ctx:note-1', true), ...syncRows]
    await update({ rows: asyncPrepended, ...base, isSearchPending: false })
    assert.equal(latest().implicitAnchorId, 'sync:first')
    assert.equal(latest().selectedId, 'sync:first')
    assert.equal(latest().selectedIdx, 1)

    await act(async () => latest().moveSelection(-1))
    assert.equal(latest().selectedIdx, 0)
    assert.equal(latest().selectedId, 'ctx:note-1')

    // Changing scope resets userSelectedId and implicitAnchorId
    await update({ rows: asyncPrepended, ...base, scope: 'pages', isSearchPending: false })
    assert.equal(latest().implicitAnchorId, null)
    assert.equal(latest().selectedIdx, 0)

    // Empty sync while pending -> implicitAnchorId stays null
    await update({ rows: [], query: 'rare-note', scope: 'all', contextOnly: false, isSearchPending: true })
    assert.equal(latest().implicitAnchorId, null)
    assert.equal(latest().selectedIdx, -1)
    await update({
      rows: [makeRow('ctx:rare-1', true), makeRow('ctx:rare-2', true)],
      query: 'rare-note',
      scope: 'all',
      contextOnly: false,
      isSearchPending: false,
    })
    assert.equal(latest().implicitAnchorId, null)
    assert.equal(latest().selectedIdx, 0)

    // contextOnly -> implicitAnchorId stays null
    await update({ rows: [makeRow('sync:only')], ...base, contextOnly: true, isSearchPending: true })
    assert.equal(latest().implicitAnchorId, null)
    await update({
      rows: [makeRow('ctx:top-async', true), makeRow('sync:only')],
      ...base,
      contextOnly: true,
      isSearchPending: false,
    })
    assert.equal(latest().implicitAnchorId, null)
    assert.equal(latest().selectedIdx, 0)

    // Empty query -> implicitAnchorId stays null
    await update({ rows: [makeRow('recent:1')], query: '', scope: 'all', contextOnly: false, isSearchPending: true })
    assert.equal(latest().implicitAnchorId, null)
    await update({
      rows: [makeRow('suggest:1', true), makeRow('recent:1')],
      query: '',
      scope: 'all',
      contextOnly: false,
      isSearchPending: false,
    })
    assert.equal(latest().implicitAnchorId, null)
    assert.equal(latest().selectedIdx, 0)

    // Vanished anchor while still pending re-captures visible sync rows[0]
    await update({ rows: [makeRow('stale:alpha', true)], query: 'beta', scope: 'all', contextOnly: false,
      isSearchPending: true })
    assert.equal(latest().implicitAnchorId, 'stale:alpha')
    await update({ rows: [makeRow('sync:beta')], query: 'beta', scope: 'all', contextOnly: false,
      isSearchPending: true })
    assert.equal(latest().implicitAnchorId, 'sync:beta')
    await update({
      rows: [makeRow('ctx:beta-async', true), makeRow('sync:beta')],
      query: 'beta',
      scope: 'all',
      contextOnly: false,
      isSearchPending: false,
    })
    assert.equal(latest().selectedId, 'sync:beta')
    assert.equal(latest().selectedIdx, 1)
  })

  test('in-place row removal clamps selection to neighbor index instead of jumping back to 0', async () => {
    const rows = [makeRow('tab:1'), makeRow('tab:2'), makeRow('tab:3'), makeRow('tab:4')]
    const { latest, update } = await renderSelection({ rows, query: '', scope: 'tabs' })
    await act(async () => latest().moveSelection(1))
    await act(async () => latest().moveSelection(1))
    assert.equal(latest().selectedIdx, 2)
    assert.equal(latest().selectedId, 'tab:3')

    await update({ rows: [makeRow('tab:1'), makeRow('tab:2'), makeRow('tab:4')], query: '', scope: 'tabs' })
    assert.equal(latest().selectedIdx, 2)
    assert.equal(latest().selectedId, 'tab:4')

    await update({ rows: [makeRow('tab:1'), makeRow('tab:2')], query: '', scope: 'tabs' })
    assert.equal(latest().selectedIdx, 1)
    assert.equal(latest().selectedId, 'tab:2')
  })

  test('stepSelection supports PageDown/PageUp clamped stepping without wrap', async () => {
    const rows = Array.from({ length: 10 }, (_, idx) => makeRow(`row:${idx}`))
    const { latest } = await renderSelection({ rows })
    assert.equal(latest().selectedIdx, 0)

    await act(async () => latest().stepSelection(6))
    assert.equal(latest().selectedIdx, 6)

    await act(async () => latest().stepSelection(6))
    assert.equal(latest().selectedIdx, 9, 'PageDown clamps to last row')

    await act(async () => latest().stepSelection(-6))
    assert.equal(latest().selectedIdx, 3)

    await act(async () => latest().stepSelection(-6))
    assert.equal(latest().selectedIdx, 0, 'PageUp clamps to first row')
  })
})
