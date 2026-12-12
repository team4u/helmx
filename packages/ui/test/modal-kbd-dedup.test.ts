/**
 * UI foundation primitives tests (SSR + happy-dom):
 * ModalDialog, Kbd, TabsList scrollable overflow masks, DropdownMenuItem structured slots,
 * SearchBox surface variants, MultiSelect subtle SearchBox, DataTable EmptyState compact.
 */
import './helpers/register-happy-dom.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import {
  actClick,
  actEvent,
  actKey,
  actRender,
  actType,
  withMountedRoot,
} from './helpers/dom-harness.js'

const {
  DataTable,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  Kbd,
  ModalDialog,
  MultiSelect,
  SearchBox,
  Tabs,
  TabsList,
  TabsTrigger,
} = await import('../src/index.js')

const e = React.createElement

test('ModalDialog SSR: open=false renders empty; open=true renders all composable slots and size tiers', () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('ModalDialog'))
  assert.equal(
    renderToString(e(ModalDialog, { open: false, onClose: () => {}, title: 'Hidden', children: 'Body' })),
    '',
  )

  const fullHtml = renderToString(
    e(ModalDialog, {
      open: true,
      inline: true,
      onClose: () => {},
      title: 'Keyboard Shortcuts',
      icon: 'terminal',
      titleExtra: e('span', { className: 'badge badge-neutral' }, 'v2'),
      description: 'Global and panel shortcuts.',
      size: 'lg',
      flushBody: true,
      headerActions: e('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'Copy'),
      footer: e('button', { type: 'button', className: 'btn btn-primary btn-sm' }, 'Done'),
      className: 'custom-modal',
      overlayClassName: 'custom-backdrop',
      bodyClassName: 'custom-body',
      children: e('div', null, 'Shortcut table'),
    }),
  )
  for (const snippet of [
    'helmx-modal-backdrop custom-backdrop',
    'helmx-modal helmx-modal-lg custom-modal',
    'helmx-modal-icon',
    'helmx-modal-title',
    'badge badge-neutral',
    'helmx-modal-desc',
    'Global and panel shortcuts.',
    'helmx-modal-header-actions',
    'helmx-modal-body helmx-modal-body-flush custom-body',
    'helmx-modal-footer',
  ]) {
    assert.ok(fullHtml.includes(snippet), `missing ${snippet}`)
  }

  const fullscreenHtml = renderToString(
    e(ModalDialog, {
      open: true,
      inline: true,
      onClose: () => {},
      title: 'Preview',
      size: 'fullscreen',
      children: 'Canvas',
    }),
  )
  assert.ok(fullscreenHtml.includes('helmx-modal-backdrop helmx-modal-backdrop-fullscreen'))
  assert.ok(fullscreenHtml.includes('helmx-modal helmx-modal-fullscreen'))
  assert.ok(!fullscreenHtml.includes('helmx-modal-desc') && !fullscreenHtml.includes('helmx-modal-footer'))
  assert.ok(!fullscreenHtml.includes('aria-describedby='))
})

test('ModalDialog DOM: container focus, close button/Escape, closeDisabled, custom onOpenAutoFocus', async () => {
  let closeCount = 0
  await withMountedRoot(
    e(ModalDialog, {
      open: true,
      inline: true,
      onClose: () => (closeCount += 1),
      title: 'Save preset',
      description: 'Store current tier mapping for reuse.',
      closeLabel: 'Close modal',
      children: e('input', { type: 'text', id: 'preset-name' }),
    }),
    async ({ host, rerender }) => {
      const content = host.querySelector<HTMLElement>('.helmx-modal')!
      const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close modal"]')!
      const descEl = host.querySelector<HTMLElement>('.helmx-modal-desc')!
      assert.ok(content && closeBtn && descEl)
      assert.equal(content.getAttribute('aria-describedby'), descEl.id)
      assert.ok(document.activeElement === content)

      await actClick(closeBtn)
      assert.equal(closeCount, 1)
      await actKey(content, 'Escape')
      assert.equal(closeCount, 2)

      await rerender(
        e(ModalDialog, {
          open: true,
          inline: true,
          closeDisabled: true,
          onClose: () => (closeCount += 1),
          title: 'Saving preset',
          closeLabel: 'Close modal',
          children: e('div', null, 'Saving...'),
        }),
      )
      const disabledCloseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close modal"]')!
      const lockedContent = host.querySelector<HTMLElement>('.helmx-modal')!
      assert.equal(lockedContent.getAttribute('aria-describedby'), null)
      assert.equal(disabledCloseBtn.disabled, true)
      await actClick(disabledCloseBtn)
      await actKey(lockedContent, 'Escape')
      assert.equal(closeCount, 2)

      await rerender(e('div'))
      const inputRef = React.createRef<HTMLInputElement>()
      await rerender(
        e(ModalDialog, {
          open: true,
          inline: true,
          onClose: () => {},
          title: 'Rename',
          onOpenAutoFocus: (event) => {
            event.preventDefault()
            inputRef.current?.focus()
          },
          children: e('input', { ref: inputRef, type: 'text' }),
        }),
      )
      assert.ok(document.activeElement === inputRef.current)
    },
  )
})

test('Kbd SSR + DOM: renders unified .helmx-kbd badge with size/desktopOnly modifiers and forwards ref', async () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('Kbd'))
  assert.equal(renderToString(e(Kbd, null, '⌘K')), '<kbd class="helmx-kbd">⌘K</kbd>')
  assert.equal(
    renderToString(e(Kbd, { size: 'sm', desktopOnly: true, className: 'extra-kbd' }, 'Esc')),
    '<kbd class="helmx-kbd helmx-kbd-sm helmx-kbd-desktop-only extra-kbd">Esc</kbd>',
  )

  const kbdRef = React.createRef<HTMLElement>()
  await withMountedRoot(e(Kbd, { ref: kbdRef, title: 'Shortcut' }, 'Enter'), () => {
    assert.ok(kbdRef.current !== null && kbdRef.current.tagName === 'KBD')
    assert.equal(kbdRef.current.textContent, 'Enter')
    assert.equal(kbdRef.current.getAttribute('title'), 'Shortcut')
  })
})

test('TabsList scrollable DOM: updates data-overflow-left/right on scroll and ResizeObserver', async () => {
  let resizeCallback: ResizeObserverCallback | null = null
  const OriginalResizeObserver = globalThis.ResizeObserver
  class MockResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      resizeCallback = cb
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

  try {
    await withMountedRoot(
      e(
        Tabs,
        { value: 't1', variant: 'underline', size: 'sm' },
        e(
          TabsList,
          { scrollable: true, 'aria-label': 'Workbench tabs' },
          e(TabsTrigger, { value: 't1' }, 'Artifacts'),
          e(TabsTrigger, { value: 't2' }, 'Changes'),
          e(TabsTrigger, { value: 't3' }, 'Plan'),
        ),
      ),
      async ({ host }) => {
        const listEl = host.querySelector<HTMLElement>('.tabs-bar.helmx-tabs-scrollable')!
        assert.ok(listEl !== null)
        let mockScrollLeft = 0
        let mockClientWidth = 120
        const mockScrollWidth = 300
        Object.defineProperty(listEl, 'scrollLeft', { configurable: true, get: () => mockScrollLeft })
        Object.defineProperty(listEl, 'clientWidth', { configurable: true, get: () => mockClientWidth })
        Object.defineProperty(listEl, 'scrollWidth', { configurable: true, get: () => mockScrollWidth })

        await actRender(() => resizeCallback?.([], {} as ResizeObserver))
        assert.equal(listEl.getAttribute('data-overflow-left'), null)
        assert.equal(listEl.getAttribute('data-overflow-right'), 'true')

        mockScrollLeft = 60
        await actEvent(listEl, new Event('scroll'))
        assert.equal(listEl.getAttribute('data-overflow-left'), 'true')
        assert.equal(listEl.getAttribute('data-overflow-right'), 'true')

        mockScrollLeft = 180
        await actEvent(listEl, new Event('scroll'))
        assert.equal(listEl.getAttribute('data-overflow-left'), 'true')
        assert.equal(listEl.getAttribute('data-overflow-right'), null)

        mockScrollLeft = 0
        mockClientWidth = 320
        await actRender(() => resizeCallback?.([], {} as ResizeObserver))
        assert.equal(listEl.getAttribute('data-overflow-left'), null)
        assert.equal(listEl.getAttribute('data-overflow-right'), null)
      },
    )
  } finally {
    globalThis.ResizeObserver = OriginalResizeObserver
  }
})

test('DropdownMenuItem SSR: supports structured slots and preserves plain children', () => {
  const html = renderToString(
    e(
      DropdownMenu,
      { open: true },
      e(
        DropdownMenuContent,
        null,
        e(DropdownMenuItem, null, 'Plain item'),
        e(
          DropdownMenuItem,
          {
            icon: 'list-tree',
            description: 'Read-only planning before edits',
            shortcut: e(Kbd, { size: 'sm' }, 'Ctrl+.'),
            trailing: e('span', { className: 'badge badge-accent' }, 'ON'),
            checked: true,
          },
          'Plan mode',
        ),
        e(
          DropdownMenuItem,
          { icon: e('span', { className: 'custom-icon' }, '*'), checked: false, danger: true },
          'Delete thread',
        ),
      ),
    ),
  )

  for (const snippet of [
    '>Plain item<',
    'helmx-dropdown-item-has-desc',
    'helmx-dropdown-item-icon',
    'helmx-dropdown-item-body',
    'helmx-dropdown-item-label">Plan mode<',
    'helmx-dropdown-item-desc">Read-only planning before edits<',
    'helmx-dropdown-item-trailing',
    'helmx-dropdown-item-shortcut',
    'helmx-kbd helmx-kbd-sm',
    'helmx-dropdown-item-check',
    'data-checked="true"',
    'data-checked="false"',
    'custom-icon',
    'helmx-dropdown-item-danger',
  ]) {
    assert.ok(html.includes(snippet), `missing ${snippet}`)
  }
})

test('SearchBox SSR: surface="default|subtle|frameless" maps cleanly and composes with size and className', () => {
  const defHtml = renderToString(
    e(SearchBox, { value: '', onChange: () => {}, surface: 'default', className: 'extra' }),
  )
  assert.ok(defHtml.includes('class="search-box extra"'))
  assert.ok(!defHtml.includes('search-box-subtle') && !defHtml.includes('search-box-frameless'))

  for (const [props, expected] of [
    [{ size: 'sm', surface: 'subtle' }, 'class="search-box search-box-subtle search-box-sm"'],
    [
      { surface: 'frameless', className: 'palette-search-box' },
      'class="search-box search-box-frameless palette-search-box"',
    ],
    [{ size: 'sm', className: 'flex-1' }, 'class="search-box flex-1 search-box-sm"'],
  ] as const) {
    const html = renderToString(e(SearchBox, { value: '', onChange: () => {}, ...props }))
    assert.ok(html.includes(expected), `expected ${expected}`)
  }
})

test('MultiSelect DOM: internal search uses SearchBox(size="sm", surface="subtle") and filters + clears', async () => {
  const options = [
    { value: 'a', label: 'Alpha' },
    { value: 'b', label: 'Beta' },
    { value: 'c', label: 'Charlie' },
    { value: 'd', label: 'Delta' },
    { value: 'e', label: 'Echo' },
  ]
  await withMountedRoot(
    e(MultiSelect, { open: true, inline: true, value: [], options, 'aria-label': 'Pick items' }),
    async ({ host }) => {
      const searchBox = host.querySelector<HTMLElement>(
        '.helmx-select-search .search-box.search-box-subtle.search-box-sm',
      )!
      assert.ok(searchBox !== null)
      const input = searchBox.querySelector<HTMLInputElement>('input[type="text"][role="combobox"]')!
      assert.ok(input !== null)

      await actType(input, 'char')
      assert.equal(host.querySelectorAll('[role="option"]').length, 1)

      await actClick(searchBox.querySelector('.search-box-clear'))
      assert.equal(host.querySelectorAll('[role="option"]').length, 5)
    },
  )
})

test('DataTable DOM: empty row renders <EmptyState compact title={emptyLabel} /> inside td.table-empty', async () => {
  await withMountedRoot(
    e(DataTable, { empty: true, columns: 3, emptyLabel: 'Nothing matched', children: null }),
    ({ host }) => {
      const td = host.querySelector<HTMLTableCellElement>('td.table-empty')!
      assert.ok(td !== null)
      assert.equal(td.colSpan, 3)
      const emptyState = td.querySelector<HTMLElement>('.empty-state.empty-state-compact')!
      assert.ok(emptyState !== null)
      assert.equal(emptyState.querySelector('.empty-state-title')?.textContent, 'Nothing matched')
    },
  )
})
