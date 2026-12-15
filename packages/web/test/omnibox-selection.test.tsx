/**
 * Direct hook tests for `useOmniboxSelection`: async pinning, First-Paint Anchor anti-race,
 * scope/query/contextOnly resets, in-place removal clamp, and arrow/PageUp/PageDown stepping.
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
  id, kind: isAsync ? 'message' : 'page', scope: isAsync ? 'conversations' : 'pages',
  group: isAsync ? 'messages' : 'pages', title: id, isAsync,
  searchTerms: { primary: [id] }, intent: { type: 'navigate', target: { kind: 'overview' } },
})

interface HarnessProps { rows: OmniboxItem[]; query?: string; scope?: OmniboxScope; contextOnly?: boolean; isSearchPending?: boolean }

describe('omnibox-selection', () => {
  let mounted: MountedDomRoot | undefined
  afterEach(() => { mounted?.unmount(); mounted = undefined; resetHappyDom() })

  async function renderSelection(initial: HarnessProps) {
    let current!: OmniboxSelection
    const Harness = ({ rows, query, scope, contextOnly, isSearchPending }: HarnessProps) => {
      const opts = query === undefined && scope === undefined && contextOnly === undefined && isSearchPending === undefined
        ? undefined : { query, scope, contextOnly, isSearchPending }
      const sel = (current = useOmniboxSelection(rows, opts))
      return (
        <div ref={sel.listRef}>
          {rows.map((r, i) => <div key={r.id} data-idx={i} data-selected={i === sel.selectedIdx ? 'true' : 'false'}>{r.title}</div>)}
        </div>
      )
    }
    mounted = await mountDomRoot(<Harness {...initial} />)
    return { latest: () => current, update: (next: HarnessProps) => mounted!.rerender(<Harness {...next} />) }
  }

  test('pins selectedId across async arrivals, wraps on arrows, guards stationary hover, and steps PageUp/PageDown with clamping', async () => {
    const syncRows = [makeRow('page:a'), makeRow('page:b')]
    const { latest, update } = await renderSelection({ rows: syncRows })
    assert.equal(latest().selectedIdx, 0)

    await act(async () => latest().moveSelection(1))
    assert.deepEqual([latest().selectedId, latest().selectedIdx], ['page:b', 1])

    await update({ rows: [...syncRows, makeRow('msg:1', true), makeRow('msg:2', true)] })
    assert.deepEqual([latest().selectedId, latest().selectedIdx], ['page:b', 1])

    await act(async () => latest().resetSelection())
    assert.equal(latest().selectedIdx, 0)
    await act(async () => latest().moveSelection(-1))
    assert.deepEqual([latest().selectedIdx, latest().selectedId], [3, 'msg:2'])

    await act(async () => latest().handleRowPointerHover('page:a', 100, 100, false))
    assert.equal(latest().selectedId, 'msg:2')
    await act(async () => latest().handleRowPointerHover('page:a', 100, 100, true))
    assert.equal(latest().selectedId, 'page:a')
    await act(async () => latest().moveSelection(1))
    await act(async () => latest().handleRowPointerHover('page:a', 100, 100, true))
    assert.equal(latest().selectedId, 'page:b')

    // PageDown/PageUp clamped stepping
    await update({ rows: Array.from({ length: 10 }, (_, i) => makeRow(`row:${i}`)) })
    await act(async () => latest().resetSelection())
    for (const [delta, exp] of [[6, 6], [6, 9], [-6, 3], [-6, 0]] as const) {
      await act(async () => latest().stepSelection(delta))
      assert.equal(latest().selectedIdx, exp)
    }
  })

  test('First-Paint Anchor anti-race, scope/empty/contextOnly/vanished-anchor transitions, and in-place row removal clamp', async () => {
    const syncRows = [makeRow('sync:first'), makeRow('sync:second')]
    const base = { query: 'deploy', scope: 'all' as OmniboxScope, contextOnly: false }
    const { latest, update } = await renderSelection({ rows: syncRows, ...base, isSearchPending: true })
    assert.deepEqual([latest().implicitAnchorId, latest().selectedIdx], ['sync:first', 0])

    const asyncPrepended = [makeRow('ctx:note-1', true), ...syncRows]
    await update({ rows: asyncPrepended, ...base, isSearchPending: false })
    assert.deepEqual([latest().implicitAnchorId, latest().selectedId, latest().selectedIdx], ['sync:first', 'sync:first', 1])

    await act(async () => latest().moveSelection(-1))
    assert.deepEqual([latest().selectedIdx, latest().selectedId], [0, 'ctx:note-1'])

    await update({ rows: asyncPrepended, ...base, scope: 'pages', isSearchPending: false })
    assert.deepEqual([latest().implicitAnchorId, latest().selectedIdx], [null, 0])

    // Empty sync / contextOnly / empty query -> implicitAnchorId stays null
    for (const [pRows, fRows, extra, expPendingIdx] of [
      [[], [makeRow('ctx:rare-1', true), makeRow('ctx:rare-2', true)], { query: 'rare-note', contextOnly: false }, -1],
      [[makeRow('sync:only')], [makeRow('ctx:top-async', true), makeRow('sync:only')], { query: 'deploy', contextOnly: true }, 0],
      [[makeRow('recent:1')], [makeRow('suggest:1', true), makeRow('recent:1')], { query: '', contextOnly: false }, 0],
    ] as const) {
      await update({ rows: [...pRows], scope: 'all', ...extra, isSearchPending: true })
      assert.deepEqual([latest().implicitAnchorId, latest().selectedIdx], [null, expPendingIdx])
      await update({ rows: [...fRows], scope: 'all', ...extra, isSearchPending: false })
      assert.deepEqual([latest().implicitAnchorId, latest().selectedIdx], [null, 0])
    }

    // Vanished anchor while pending re-captures visible sync row[0]
    await update({ rows: [makeRow('stale:alpha', true)], query: 'beta', scope: 'all', contextOnly: false, isSearchPending: true })
    assert.equal(latest().implicitAnchorId, 'stale:alpha')
    await update({ rows: [makeRow('sync:beta')], query: 'beta', scope: 'all', contextOnly: false, isSearchPending: true })
    assert.equal(latest().implicitAnchorId, 'sync:beta')
    await update({ rows: [makeRow('ctx:beta-async', true), makeRow('sync:beta')], query: 'beta', scope: 'all', contextOnly: false, isSearchPending: false })
    assert.deepEqual([latest().selectedId, latest().selectedIdx], ['sync:beta', 1])

    // In-place removal clamps to neighbor index
    await update({ rows: [makeRow('tab:1'), makeRow('tab:2'), makeRow('tab:3'), makeRow('tab:4')], query: '', scope: 'tabs' })
    await act(async () => latest().moveSelection(1))
    await act(async () => latest().moveSelection(1))
    assert.deepEqual([latest().selectedIdx, latest().selectedId], [2, 'tab:3'])
    await update({ rows: [makeRow('tab:1'), makeRow('tab:2'), makeRow('tab:4')], query: '', scope: 'tabs' })
    assert.deepEqual([latest().selectedIdx, latest().selectedId], [2, 'tab:4'])
    await update({ rows: [makeRow('tab:1'), makeRow('tab:2')], query: '', scope: 'tabs' })
    assert.deepEqual([latest().selectedIdx, latest().selectedId], [1, 'tab:2'])
  })
})
