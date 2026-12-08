import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { ResourceCenter } from '../src/ui/ResourceCenter.js'
import { createCategoryTabParser, matchesNormalizedQuery } from '../src/ui/resource-center-model.js'

describe('Generic <ResourceCenter> shell and category helpers', () => {
  test('createCategoryTabParser validates allowed keys and matchesNormalizedQuery performs case-insensitive multi-field search', () => {
    const parse = createCategoryTabParser(['all', 'online', 'offline'] as const)
    assert.equal(parse('online'), 'online')
    assert.equal(parse('bogus'), undefined)
    assert.equal(parse(123), undefined)

    assert.equal(matchesNormalizedQuery('', ['anything']), true)
    assert.equal(matchesNormalizedQuery('  gpu  ', ['Node Alpha', 'NVIDIA GPU']), true)
    assert.equal(matchesNormalizedQuery('arm64', ['x86_64', null, undefined]), false)
  })

  test('renders unified <Screen topbar>, <ScreenToolbar>, pills + TabCount, CardGrid, and prominent EmptyState with reset', () => {
    const htmlWithItems = renderToString(
      React.createElement(ResourceCenter<{ id: string; name: string }, 'all' | 'custom'>, {
        dataView: 'test-center',
        icon: 'cpu',
        title: 'Test Center',
        toolbarLabel: 'Filter items',
        searchValue: '',
        onSearchChange: () => {},
        searchPlaceholder: 'Search...',
        searchAriaLabel: 'Search items',
        clearSearchLabel: 'Clear',
        activeCategory: 'all',
        onCategoryChange: () => {},
        categories: [
          { key: 'all', label: 'All', count: 2 },
          { key: 'custom', label: 'Custom', count: 1 },
        ],
        items: [{ id: 'a', name: 'Alpha' }],
        getItemKey: (item) => item.id,
        renderItem: (item) => React.createElement('div', { 'data-item': item.id }, item.name),
        emptyTitle: 'Empty',
        emptyHint: 'No match',
      }),
    )
    assert.match(htmlWithItems, /data-view="test-center"/)
    assert.match(htmlWithItems, /data-item="a"/)
    assert.match(htmlWithItems, /Alpha/)
    assert.match(htmlWithItems, /role="tabpanel"/)

    const htmlNoCategories = renderToString(
      React.createElement(ResourceCenter<{ id: string }, 'all'>, {
        dataView: 'test-center-no-cats',
        icon: 'cpu',
        title: 'No Categories',
        toolbarLabel: 'Filter items',
        customBody: React.createElement('div', { 'data-custom': '1' }, 'Custom'),
      }),
    )
    assert.doesNotMatch(htmlNoCategories, /role="tabpanel"/)
    assert.match(htmlNoCategories, /data-custom="1"/)

    const htmlEmpty = renderToString(
      React.createElement(ResourceCenter<{ id: string }, 'all' | 'custom'>, {
        dataView: 'test-center',
        icon: 'cpu',
        title: 'Test Center',
        toolbarLabel: 'Filter items',
        searchValue: 'zzz',
        onSearchChange: () => {},
        searchPlaceholder: 'Search...',
        searchAriaLabel: 'Search items',
        clearSearchLabel: 'Clear',
        activeCategory: 'custom',
        onCategoryChange: () => {},
        categories: [
          { key: 'all', label: 'All', count: 1 },
          { key: 'custom', label: 'Custom', count: 0 },
        ],
        items: [],
        getItemKey: (item) => item.id,
        renderItem: () => null,
        emptyTitle: 'Nothing found',
        emptyHint: 'Try clearing filters',
        canResetFilters: true,
        resetFiltersLabel: 'Reset filters',
        onResetFilters: () => {},
      }),
    )
    assert.match(htmlEmpty, /Nothing found/)
    assert.match(htmlEmpty, /Reset filters/)
  })
})
