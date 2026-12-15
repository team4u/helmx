import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { ResourceCenter } from '../src/ui/ResourceCenter.js'
import { createCategoryTabParser, matchesNormalizedQuery } from '../src/ui/resource-center-model.js'

const e = React.createElement

describe('Generic <ResourceCenter> shell and category helpers', () => {
  test('createCategoryTabParser and matchesNormalizedQuery handle allowed keys and multi-field search', () => {
    const parse = createCategoryTabParser(['all', 'online', 'offline'] as const)
    assert.deepEqual([parse('online'), parse('bogus'), parse(123)], ['online', undefined, undefined])
    assert.deepEqual(
      [matchesNormalizedQuery('', ['anything']), matchesNormalizedQuery('  gpu  ', ['Node Alpha', 'NVIDIA GPU']), matchesNormalizedQuery('arm64', ['x86_64', null, undefined])],
      [true, true, false],
    )
  })

  test('renders unified <Screen>, <ScreenToolbar>, pills, CardGrid, customBody, and EmptyState with reset', () => {
    const shared = {
      dataView: 'test-center', icon: 'cpu' as const, title: 'Test Center', toolbarLabel: 'Filter items',
      onSearchChange: () => {}, searchPlaceholder: 'Search...', searchAriaLabel: 'Search items',
      clearSearchLabel: 'Clear', onCategoryChange: () => {}, getItemKey: (item: { id: string }) => item.id,
    }
    const htmlWithItems = renderToString(e(ResourceCenter<{ id: string; name: string }, 'all' | 'custom'>, {
      ...shared, searchValue: '', activeCategory: 'all',
      categories: [{ key: 'all', label: 'All', count: 2 }, { key: 'custom', label: 'Custom', count: 1 }],
      items: [{ id: 'a', name: 'Alpha' }], renderItem: (item) => e('div', { 'data-item': item.id }, item.name),
      emptyTitle: 'Empty', emptyHint: 'No match',
    }))
    for (const s of ['data-view="test-center"', 'data-item="a"', 'Alpha', 'role="tabpanel"']) assert.ok(htmlWithItems.includes(s), s)

    const htmlNoCats = renderToString(e(ResourceCenter<{ id: string }, 'all'>, {
      dataView: 'test-center-no-cats', icon: 'cpu', title: 'No Categories', toolbarLabel: 'Filter items',
      customBody: e('div', { 'data-custom': '1' }, 'Custom'),
    }))
    assert.ok(!htmlNoCats.includes('role="tabpanel"') && htmlNoCats.includes('data-custom="1"'))

    const htmlEmpty = renderToString(e(ResourceCenter<{ id: string; name: string }, 'all' | 'custom'>, {
      ...shared, searchValue: 'zzz', activeCategory: 'custom',
      categories: [{ key: 'all', label: 'All', count: 1 }, { key: 'custom', label: 'Custom', count: 0 }],
      items: [], renderItem: () => null, emptyTitle: 'Nothing found', emptyHint: 'Try clearing filters',
      canResetFilters: true, resetFiltersLabel: 'Reset filters', onResetFilters: () => {},
    }))
    assert.ok(htmlEmpty.includes('Nothing found') && htmlEmpty.includes('Reset filters'))
  })
})
