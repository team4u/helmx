import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { buildQuotaSection } from '../src/omnibox/ranker.js'
import type { OmniboxItem } from '../src/omnibox/types.js'

function makeItem(id: string): OmniboxItem {
  return {
    id,
    kind: 'page',
    scope: 'pages',
    group: 'pages',
    title: id,
    searchTerms: { primary: [id] },
    intent: { type: 'navigate', target: { kind: 'overview' } },
  }
}

describe('Omnibox buildQuotaSection shared quota & dedup pipeline', () => {
  test('deduplicates against seenIds, records totalCount before Top-K truncation, enforces quota cap, and omits empty sections', () => {
    const seen = new Set<string>(['already'])
    const section = buildQuotaSection({
      key: 'pages',
      zone: 'sync',
      items: [makeItem('already'), makeItem('p1'), makeItem('p2'), makeItem('p3')],
      quota: 2,
      seenIds: seen,
      viewAllScope: 'pages',
    })
    assert.ok(section !== null)
    assert.deepEqual(
      section.items.map((x) => x.id),
      ['p1', 'p2'],
    )
    assert.equal(section.totalCount, 3)
    assert.equal(section.viewAllScope, 'pages')
    assert.equal(seen.has('p1'), true)
    assert.equal(seen.has('p2'), true)
    assert.equal(seen.has('p3'), false)

    const empty = buildQuotaSection({
      key: 'commands',
      zone: 'sync',
      items: [makeItem('p1')],
      quota: 4,
      seenIds: seen,
    })
    assert.equal(empty, null)
  })
})
