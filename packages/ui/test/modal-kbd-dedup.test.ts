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
  actClick, actEvent, actKey, actRender, actType, assertExcludesAll, assertIncludesAll, mustQuery, stubResizeObserver, withMountedRoot,
} from './helpers/dom-harness.js'

const {
  DataTable, DropdownMenu, DropdownMenuContent, DropdownMenuItem, Kbd, ModalDialog, MultiSelect, SearchBox, Tabs, TabsList, TabsTrigger,
} = await import('../src/index.js')

const e = React.createElement

test('ModalDialog SSR: open=false empty; open=true renders composable slots and size tiers', () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('ModalDialog'))
  assert.equal(renderToString(e(ModalDialog, { open: false, onClose: () => {}, title: 'Hidden', children: 'Body' })), '')

  const fullHtml = renderToString(e(ModalDialog, {
    open: true, inline: true, onClose: () => {}, title: 'Keyboard Shortcuts', icon: 'terminal',
    titleExtra: e('span', { className: 'badge badge-neutral' }, 'v2'), description: 'Global and panel shortcuts.',
    size: 'lg', fullscreenOnMobile: true, flushBody: true,
    meta: 'profile:reviewer', headerDetails: e('div', null, 'Managed by the hub'),
    headerActions: e('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'Copy'),
    footer: e('button', { type: 'button', className: 'btn btn-primary btn-sm' }, 'Done'),
    className: 'custom-modal', overlayClassName: 'custom-backdrop', bodyClassName: 'custom-body',
    children: e('div', null, 'Shortcut table'),
  }))
  assertIncludesAll(fullHtml, [
    'helmx-modal-backdrop helmx-modal-backdrop-mobile-fullscreen custom-backdrop', 'helmx-modal helmx-modal-lg custom-modal', 'helmx-modal-icon',
    'helmx-modal-meta mono', 'profile:reviewer', 'Managed by the hub',
    'helmx-modal-title', 'badge badge-neutral', 'helmx-modal-desc', 'Global and panel shortcuts.',
    'helmx-modal-header-actions', 'helmx-modal-body helmx-modal-body-flush custom-body', 'helmx-modal-footer',
  ])

  const fsHtml = renderToString(e(ModalDialog, { open: true, inline: true, onClose: () => {}, title: 'Preview', size: 'fullscreen', children: 'Canvas' }))
  assertIncludesAll(fsHtml, ['helmx-modal-backdrop helmx-modal-backdrop-fullscreen', 'helmx-modal helmx-modal-fullscreen'])
  assertExcludesAll(fsHtml, ['helmx-modal-desc', 'helmx-modal-footer', 'aria-describedby='])
})

test('ModalDialog DOM: container focus, close button/Escape, closeDisabled, custom onOpenAutoFocus', async () => {
  let closeCount = 0
  await withMountedRoot(e(ModalDialog, {
    open: true, inline: true, onClose: () => (closeCount += 1), title: 'Save preset',
    description: 'Store current tier mapping for reuse.', closeLabel: 'Close modal',
    children: e('input', { type: 'text', id: 'preset-name' }),
  }), async ({ host, rerender }) => {
    const content = mustQuery<HTMLElement>(host, '.helmx-modal')
    const closeBtn = mustQuery<HTMLButtonElement>(host, 'button[aria-label="Close modal"]')
    const descEl = mustQuery<HTMLElement>(host, '.helmx-modal-desc')
    assert.equal(content.getAttribute('aria-describedby'), descEl.id)
    assert.ok(document.activeElement === content)
    await actClick(closeBtn)
    assert.equal(closeCount, 1)
    await actKey(content, 'Escape')
    assert.equal(closeCount, 2)

    await rerender(e(ModalDialog, {
      open: true, inline: true, closeDisabled: true, onClose: () => (closeCount += 1),
      title: 'Saving preset', closeLabel: 'Close modal', children: e('div', null, 'Saving...'),
    }))
    const disBtn = mustQuery<HTMLButtonElement>(host, 'button[aria-label="Close modal"]')
    const locked = mustQuery<HTMLElement>(host, '.helmx-modal')
    assert.equal(locked.getAttribute('aria-describedby'), null)
    assert.equal(disBtn.disabled, true)
    await actClick(disBtn)
    await actKey(locked, 'Escape')
    assert.equal(closeCount, 2)

    await rerender(e('div'))
    const inputRef = React.createRef<HTMLInputElement>()
    await rerender(e(ModalDialog, {
      open: true, inline: true, onClose: () => {}, title: 'Rename',
      onOpenAutoFocus: (ev) => { ev.preventDefault(); inputRef.current?.focus() },
      children: e('input', { ref: inputRef, type: 'text' }),
    }))
    assert.ok(document.activeElement === inputRef.current)
  })
})

test('ModalDialog forms focus the first available field and handle submit and dismiss shortcuts', async () => {
  let submits = 0
  let closes = 0
  let escapes = 0
  const props = {
    open: true, inline: true, initialFocus: 'first-field' as const, title: 'Edit policy',
    onClose: () => { closes += 1 }, onSubmit: () => { submits += 1 },
    onEscapeKeyDown: (event: KeyboardEvent) => {
      escapes += 1
      if (escapes === 1) event.preventDefault()
    },
    headerDetails: e('input', { 'aria-label': 'Header field' }),
  }
  await withMountedRoot(e(ModalDialog, {
    ...props,
    children: e(React.Fragment, null,
      e('input', { type: 'hidden' }),
      e('input', { readOnly: true }),
      e('input', { disabled: true }),
      e('div', { hidden: true }, e('input')),
      e('button', { type: 'button', role: 'switch', id: 'first-switch', 'aria-checked': false }, 'Enable'),
      e('textarea', { onKeyDown: (event: React.KeyboardEvent) => event.preventDefault() }),
    ),
  }), async ({ host, rerender }) => {
    const field = mustQuery(host, '#first-switch')
    assert.ok(document.activeElement === field)
    await actKey(field, 'Escape', { isComposing: true })
    await actKey(field, 'Escape', { keyCode: 229 })
    await actKey(field, 'Enter', { ctrlKey: true, isComposing: true })
    await actKey(field, 'Enter', { ctrlKey: true, shiftKey: true })
    await actKey(mustQuery(host, 'textarea'), 'Enter', { ctrlKey: true })
    assert.deepEqual([submits, escapes, closes], [0, 0, 0])
    assert.equal((await actKey(field, 'Enter', { metaKey: true })).defaultPrevented, true)
    assert.equal(submits, 1)
    await actKey(field, 'Escape')
    assert.deepEqual([escapes, closes], [1, 0])
    await actKey(field, 'Escape')
    assert.deepEqual([escapes, closes], [2, 1])

    await rerender(e(ModalDialog, { ...props, open: false, children: 'read-only body' }))
    await rerender(e(ModalDialog, { ...props, children: 'read-only body' }))
    assert.ok(document.activeElement === host.querySelector('.helmx-modal'))

    await rerender(e(ModalDialog, { ...props, children: e(ModalDialog, {
      open: true, inline: true, onClose: () => {}, title: 'Nested editor',
      children: e('input', { id: 'nested-field' }),
    }) }))
    await actKey(mustQuery(host, '#nested-field'), 'Enter', { ctrlKey: true })
    assert.equal(submits, 1)
  })
})

test('Kbd SSR + DOM: renders unified .helmx-kbd badge with size/desktopOnly modifiers and forwards ref', async () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('Kbd'))
  assert.equal(renderToString(e(Kbd, null, '⌘K')), '<kbd class="helmx-kbd">⌘K</kbd>')
  assert.equal(renderToString(e(Kbd, { size: 'sm', desktopOnly: true, className: 'extra-kbd' }, 'Esc')),
    '<kbd class="helmx-kbd helmx-kbd-sm helmx-kbd-desktop-only extra-kbd">Esc</kbd>')
  const kbdRef = React.createRef<HTMLElement>()
  await withMountedRoot(e(Kbd, { ref: kbdRef, title: 'Shortcut' }, 'Enter'), () => {
    assert.ok(kbdRef.current?.tagName === 'KBD')
    assert.equal(kbdRef.current.textContent, 'Enter')
    assert.equal(kbdRef.current.getAttribute('title'), 'Shortcut')
  })
})

test('TabsList scrollable DOM: updates data-overflow-left/right on scroll and ResizeObserver', async () => {
  const ro = stubResizeObserver()
  try {
    await withMountedRoot(e(Tabs, { value: 't1', variant: 'underline', size: 'sm' },
      e(TabsList, { scrollable: true, 'aria-label': 'Workbench tabs' },
        e(TabsTrigger, { value: 't1' }, 'Artifacts'), e(TabsTrigger, { value: 't2' }, 'Changes'), e(TabsTrigger, { value: 't3' }, 'Plan'))),
      async ({ host }) => {
        const listEl = mustQuery<HTMLElement>(host, '.tabs-bar.helmx-tabs-scrollable')
        let scrollLeft = 0, clientWidth = 120
        Object.defineProperty(listEl, 'scrollLeft', { configurable: true, get: () => scrollLeft })
        Object.defineProperty(listEl, 'clientWidth', { configurable: true, get: () => clientWidth })
        Object.defineProperty(listEl, 'scrollWidth', { configurable: true, get: () => 300 })

        await actRender(() => ro.trigger(120, 32))
        assert.deepEqual([listEl.getAttribute('data-overflow-left'), listEl.getAttribute('data-overflow-right')], [null, 'true'])
        for (const [left, exp] of [[60, ['true', 'true']], [180, ['true', null]]] as const) {
          scrollLeft = left
          await actEvent(listEl, new Event('scroll'))
          assert.deepEqual([listEl.getAttribute('data-overflow-left'), listEl.getAttribute('data-overflow-right')], [...exp])
        }
        scrollLeft = 0; clientWidth = 320
        await actRender(() => ro.trigger(320, 32))
        assert.deepEqual([listEl.getAttribute('data-overflow-left'), listEl.getAttribute('data-overflow-right')], [null, null])
      })
  } finally { ro.restore() }
})

test('DropdownMenuItem SSR: supports structured slots and preserves plain children', () => {
  const html = renderToString(e(DropdownMenu, { open: true }, e(DropdownMenuContent, null,
    e(DropdownMenuItem, null, 'Plain item'),
    e(DropdownMenuItem, {
      icon: 'list-tree', description: 'Read-only planning before edits', shortcut: e(Kbd, { size: 'sm' }, 'Ctrl+.'),
      trailing: e('span', { className: 'badge badge-accent' }, 'ON'), checked: true,
    }, 'Plan mode'),
    e(DropdownMenuItem, { icon: e('span', { className: 'custom-icon' }, '*'), checked: false, danger: true }, 'Delete thread'),
  )))
  assertIncludesAll(html, [
    '>Plain item<', 'helmx-dropdown-item-has-desc', 'helmx-dropdown-item-icon', 'helmx-dropdown-item-body',
    'helmx-dropdown-item-label">Plan mode<', 'helmx-dropdown-item-desc">Read-only planning before edits<',
    'helmx-dropdown-item-trailing', 'helmx-dropdown-item-shortcut', 'helmx-kbd helmx-kbd-sm',
    'helmx-dropdown-item-check', 'data-checked="true"', 'data-checked="false"', 'custom-icon', 'helmx-dropdown-item-danger',
  ])
})

test('SearchBox SSR: surface="default|subtle|frameless" maps cleanly and composes with size and className', () => {
  const defHtml = renderToString(e(SearchBox, { value: '', onChange: () => {}, surface: 'default', className: 'extra' }))
  assert.ok(defHtml.includes('class="search-box extra"'))
  assertExcludesAll(defHtml, ['search-box-subtle', 'search-box-frameless'])
  for (const [props, expected] of [
    [{ size: 'sm', surface: 'subtle' }, 'class="search-box search-box-subtle search-box-sm"'],
    [{ surface: 'frameless', className: 'palette-search-box' }, 'class="search-box search-box-frameless palette-search-box"'],
    [{ size: 'sm', className: 'flex-1' }, 'class="search-box flex-1 search-box-sm"'],
  ] as const) {
    assert.ok(renderToString(e(SearchBox, { value: '', onChange: () => {}, ...props })).includes(expected), `expected ${expected}`)
  }
})

test('MultiSelect DOM: internal search uses SearchBox(size="sm", surface="subtle") and filters + clears', async () => {
  const options = ['Alpha', 'Beta', 'Charlie', 'Delta', 'Echo'].map((label, i) => ({ value: String.fromCharCode(97 + i), label }))
  await withMountedRoot(e(MultiSelect, { open: true, inline: true, value: [], options, 'aria-label': 'Pick items' }), async ({ host }) => {
    const searchBox = mustQuery<HTMLElement>(host, '.helmx-select-search .search-box.search-box-subtle.search-box-sm')
    const input = mustQuery<HTMLInputElement>(searchBox, 'input[type="text"][role="combobox"]')
    await actType(input, 'char')
    assert.equal(host.querySelectorAll('[role="option"]').length, 1)
    await actClick(searchBox.querySelector('.search-box-clear'))
    assert.equal(host.querySelectorAll('[role="option"]').length, 5)
  })
})

test('DataTable DOM: empty row renders <EmptyState compact title={emptyLabel} /> inside td.table-empty', async () => {
  await withMountedRoot(e(DataTable, { empty: true, columns: 3, emptyLabel: 'Nothing matched', children: null }), ({ host }) => {
    const td = mustQuery<HTMLTableCellElement>(host, 'td.table-empty')
    assert.equal(td.colSpan, 3)
    const empty = mustQuery<HTMLElement>(td, '.empty-state.empty-state-compact')
    assert.equal(empty.querySelector('.empty-state-title')?.textContent, 'Nothing matched')
  })
})
