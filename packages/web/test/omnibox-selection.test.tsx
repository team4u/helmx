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
import { afterEach, beforeEach, describe, test } from 'node:test'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import type { OmniboxItem, OmniboxScope } from '../src/omnibox/types.js'
import type { OmniboxSelection } from '../src/omnibox/use-omnibox-selection.js'

ensureHappyDom()

const { useOmniboxSelection } = await import('../src/omnibox/use-omnibox-selection.js')

function makeRow(id: string, isAsync = false): OmniboxItem {
  return {
    id,
    kind: isAsync ? 'message' : 'page',
    scope: isAsync ? 'conversations' : 'pages',
    group: isAsync ? 'messages' : 'pages',
    title: id,
    isAsync,
    searchTerms: { primary: [id] },
    intent: { type: 'navigate', target: { kind: 'overview' } },
  }
}

describe('omnibox-selection', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    resetHappyDom()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }, { timeout: 60_000 })

  test('pins selectedId across async arrivals, wraps on arrows, and guards hover until pointer moves', { timeout: 60_000 }, async () => {
    let latest: OmniboxSelection | undefined

    function Harness({ rows }: { rows: OmniboxItem[] }) {
      const sel = useOmniboxSelection(rows)
      latest = sel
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

    const syncRows = [makeRow('page:a'), makeRow('page:b')]
    await act(async () => {
      root.render(<Harness rows={syncRows} />)
    })
    assert.equal(latest?.selectedIdx, 0)

    // Move selection to `page:b`
    await act(async () => {
      latest?.moveSelection(1)
    })
    assert.equal(latest?.selectedId, 'page:b')
    assert.equal(latest?.selectedIdx, 1)

    // Async rows arrive below -> `page:b` stays pinned!
    const withAsync = [...syncRows, makeRow('msg:1', true), makeRow('msg:2', true)]
    await act(async () => {
      root.render(<Harness rows={withAsync} />)
    })
    assert.equal(latest?.selectedId, 'page:b')
    assert.equal(latest?.selectedIdx, 1)

    // Wrap backwards from index 0 to last item
    await act(async () => {
      latest?.resetSelection()
    })
    assert.equal(latest?.selectedIdx, 0)
    await act(async () => {
      latest?.moveSelection(-1)
    })
    assert.equal(latest?.selectedIdx, 3)
    assert.equal(latest?.selectedId, 'msg:2')

    // Stationary hover after keyboard move is ignored until pointer moves
    await act(async () => {
      latest?.handleRowPointerHover('page:a', 100, 100, false)
    })
    assert.equal(latest?.selectedId, 'msg:2')

    await act(async () => {
      latest?.handleRowPointerHover('page:a', 100, 100, true)
    })
    assert.equal(latest?.selectedId, 'page:a')

    // Duplicate mousemove at identical coords does not jump
    await act(async () => {
      latest?.moveSelection(1)
    })
    assert.equal(latest?.selectedId, 'page:b')
    await act(async () => {
      latest?.handleRowPointerHover('page:a', 100, 100, true)
    })
    assert.equal(latest?.selectedId, 'page:b')
  })

  test('First-Paint Anchor pins first sync row against async above-insertion, lets ArrowUp reach context hit, and skips anchoring for empty sync / empty query / contextOnly', { timeout: 60_000 }, async () => {
    let latest: OmniboxSelection | undefined

    interface Props {
      rows: OmniboxItem[]
      query: string
      scope: OmniboxScope
      contextOnly: boolean
      isSearchPending: boolean
    }

    function Harness({ rows, query, scope, contextOnly, isSearchPending }: Props) {
      const sel = useOmniboxSelection(rows, { query, scope, contextOnly, isSearchPending })
      latest = sel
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

    // 1) Active search with non-empty sync rows pins `implicitAnchorId = rows[0].id`
    const syncRows = [makeRow('sync:first'), makeRow('sync:second')]
    await act(async () => {
      root.render(
        <Harness rows={syncRows} query="deploy" scope="all" contextOnly={false} isSearchPending={true} />,
      )
    })
    assert.equal(latest?.implicitAnchorId, 'sync:first')
    assert.equal(latest?.selectedIdx, 0)

    // Late async `surface-context` row inserts ABOVE `sync:first` -> selection stays pinned on `sync:first` (index 1)!
    const asyncPrepended = [makeRow('ctx:note-1', true), ...syncRows]
    await act(async () => {
      root.render(
        <Harness rows={asyncPrepended} query="deploy" scope="all" contextOnly={false} isSearchPending={false} />,
      )
    })
    assert.equal(latest?.implicitAnchorId, 'sync:first')
    assert.equal(latest?.selectedId, 'sync:first')
    assert.equal(latest?.selectedIdx, 1, 'blind Enter must remain pinned on anchored sync row')

    // ArrowUp smoothly reaches the newly arrived context hit at index 0!
    await act(async () => {
      latest?.moveSelection(-1)
    })
    assert.equal(latest?.selectedIdx, 0)
    assert.equal(latest?.selectedId, 'ctx:note-1')

    // 2) Changing `scope` resets both `userSelectedId` and `implicitAnchorId`
    await act(async () => {
      root.render(
        <Harness rows={asyncPrepended} query="deploy" scope="pages" contextOnly={false} isSearchPending={false} />,
      )
    })
    assert.equal(latest?.implicitAnchorId, null)
    assert.equal(latest?.selectedIdx, 0)

    // 3) When sync rows were EMPTY while pending, `implicitAnchorId` stays null so focus lands on `rows[0]` when async arrives
    await act(async () => {
      root.render(
        <Harness rows={[]} query="rare-note" scope="all" contextOnly={false} isSearchPending={true} />,
      )
    })
    assert.equal(latest?.implicitAnchorId, null)
    assert.equal(latest?.selectedIdx, -1)

    await act(async () => {
      root.render(
        <Harness
          rows={[makeRow('ctx:rare-1', true), makeRow('ctx:rare-2', true)]}
          query="rare-note"
          scope="all"
          contextOnly={false}
          isSearchPending={false}
        />,
      )
    })
    assert.equal(latest?.implicitAnchorId, null)
    assert.equal(latest?.selectedIdx, 0)

    // 4) In `contextOnly === true`, `implicitAnchorId` stays null so async hits inserting above focus directly on `rows[0]`
    await act(async () => {
      root.render(
        <Harness rows={[makeRow('sync:only')]} query="deploy" scope="all" contextOnly={true} isSearchPending={true} />,
      )
    })
    assert.equal(latest?.implicitAnchorId, null)
    await act(async () => {
      root.render(
        <Harness
          rows={[makeRow('ctx:top-async', true), makeRow('sync:only')]}
          query="deploy"
          scope="all"
          contextOnly={true}
          isSearchPending={false}
        />,
      )
    })
    assert.equal(latest?.implicitAnchorId, null)
    assert.equal(latest?.selectedIdx, 0)

    // 5) In empty state (`query === ''`), `implicitAnchorId` stays null when suggest items arrive above
    await act(async () => {
      root.render(
        <Harness rows={[makeRow('recent:1')]} query="" scope="all" contextOnly={false} isSearchPending={true} />,
      )
    })
    assert.equal(latest?.implicitAnchorId, null)
    await act(async () => {
      root.render(
        <Harness
          rows={[makeRow('suggest:1', true), makeRow('recent:1')]}
          query=""
          scope="all"
          contextOnly={false}
          isSearchPending={false}
        />,
      )
    })
    assert.equal(latest?.implicitAnchorId, null)
    assert.equal(latest?.selectedIdx, 0)

    // 6) If an anchored row vanishes while STILL pending, anchor re-captures the visible sync `rows[0]`
    //    so late async above-insertion still cannot hijack blind Enter!
    await act(async () => {
      root.render(
        <Harness rows={[makeRow('stale:alpha', true)]} query="beta" scope="all" contextOnly={false} isSearchPending={true} />,
      )
    })
    assert.equal(latest?.implicitAnchorId, 'stale:alpha')
    await act(async () => {
      root.render(
        <Harness rows={[makeRow('sync:beta')]} query="beta" scope="all" contextOnly={false} isSearchPending={true} />,
      )
    })
    assert.equal(latest?.implicitAnchorId, 'sync:beta', 'missing anchor while pending must re-capture visible sync row')
    await act(async () => {
      root.render(
        <Harness
          rows={[makeRow('ctx:beta-async', true), makeRow('sync:beta')]}
          query="beta"
          scope="all"
          contextOnly={false}
          isSearchPending={false}
        />,
      )
    })
    assert.equal(latest?.selectedId, 'sync:beta')
    assert.equal(latest?.selectedIdx, 1)
  })

  test('in-place row removal clamps selection to neighbor index instead of jumping back to 0', { timeout: 60_000 }, async () => {
    let latest: OmniboxSelection | undefined

    function Harness({ rows }: { rows: OmniboxItem[] }) {
      const sel = useOmniboxSelection(rows, { query: '', scope: 'tabs' })
      latest = sel
      return (
        <div ref={sel.listRef}>
          {rows.map((row, idx) => (
            <div key={row.id} data-idx={idx}>
              {row.title}
            </div>
          ))}
        </div>
      )
    }

    const initial = [makeRow('tab:1'), makeRow('tab:2'), makeRow('tab:3'), makeRow('tab:4')]
    await act(async () => {
      root.render(<Harness rows={initial} />)
    })
    await act(async () => {
      latest?.moveSelection(1)
    })
    await act(async () => {
      latest?.moveSelection(1)
    })
    assert.equal(latest?.selectedIdx, 2)
    assert.equal(latest?.selectedId, 'tab:3')

    // Remove row 2 (`tab:3`) -> clamps to new row 2 (`tab:4`), not row 0!
    await act(async () => {
      root.render(<Harness rows={[makeRow('tab:1'), makeRow('tab:2'), makeRow('tab:4')]} />)
    })
    assert.equal(latest?.selectedIdx, 2)
    assert.equal(latest?.selectedId, 'tab:4')

    // Remove last row 2 (`tab:4`) -> clamps to new last row 1 (`tab:2`)!
    await act(async () => {
      root.render(<Harness rows={[makeRow('tab:1'), makeRow('tab:2')]} />)
    })
    assert.equal(latest?.selectedIdx, 1)
    assert.equal(latest?.selectedId, 'tab:2')
  })
})
