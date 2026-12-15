import { test } from 'vitest'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from '../src/primitives/Dialog.js'
import { ModalDialog } from '../src/primitives/ModalDialog.js'
import { Kbd } from '../src/primitives/InlineTags.js'
import { Tabs, TabsList, TabsTrigger } from '../src/primitives/Tabs.js'
import { SearchBox } from '../src/primitives/SearchBox.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from '../src/primitives/DropdownMenu.js'

const e = React.createElement
const hasAll = (html: string, xs: readonly string[]) => { for (const s of xs) assert.ok(html.includes(s), `missing ${s}`) }

test('Dialog SSR (renderToString): pure Node degrades DialogPortal to inline automatically', () => {
  assert.equal(typeof window, 'undefined')
  const html = renderToString(e(Dialog, { open: true }, e(DialogPortal, null, e(DialogOverlay, null,
    e(DialogContent, { className: 'helmx-modal helmx-modal-sm', 'aria-label': 'SSR dialog' },
      e('div', { className: 'helmx-modal-header' },
        e(DialogTitle, null, 'Title text'),
        e(DialogClose, { asChild: true }, e('button', { type: 'button', className: 'btn btn-ghost btn-sm', 'aria-label': 'Close' }, 'Close'))),
      e(DialogDescription, { className: 'helmx-modal-desc' }, 'This is a detailed dialog description text'),
      e('div', { className: 'helmx-modal-body' }, e('p', null, 'Body content')))))))
  hasAll(html, [
    'class="helmx-modal-backdrop"', 'class="helmx-modal helmx-modal-sm"', 'class="helmx-modal-title"',
    'role="dialog"', 'data-state="open"', 'Title text', 'This is a detailed dialog description text', 'Body content',
  ])
})

test('Dialog compound properties (Dialog.Portal, Dialog.Content, etc.) behave identically under SSR', () => {
  const html = renderToString(e(Dialog, { open: true }, e(Dialog.Portal, null,
    e(Dialog.Overlay, { className: 'helmx-modal-backdrop helmx-modal-backdrop-fullscreen' },
      e(Dialog.Content, { className: 'helmx-modal helmx-modal-lg' },
        e(Dialog.Title, { className: 'helmx-modal-title' }, 'Compound title'),
        e(Dialog.Description, null, 'Compound description'))))))
  hasAll(html, ['class="helmx-modal helmx-modal-lg"', 'class="helmx-modal-backdrop helmx-modal-backdrop-fullscreen"', 'role="dialog"', 'Compound title', 'Compound description'])
})

test('Pure-Node SSR: ModalDialog, Kbd, TabsList scrollable, SearchBox surface, DropdownMenuItem slots', () => {
  assert.equal(typeof window, 'undefined')
  hasAll(renderToString(e(ModalDialog, {
    open: true, onClose: () => {}, title: 'Save template', icon: 'bookmark', description: 'Reusable model tier preset.',
    size: 'sm', footer: e('button', { type: 'button', className: 'btn btn-primary btn-sm' }, 'Save'), children: e('div', null, 'Modal body'),
  })), ['helmx-modal-backdrop', 'helmx-modal helmx-modal-sm', 'Save template', 'Reusable model tier preset.', 'helmx-modal-footer'])

  assert.ok(renderToString(e(Kbd, { size: 'sm', desktopOnly: true }, 'Ctrl+.')).includes('<kbd class="helmx-kbd helmx-kbd-sm helmx-kbd-desktop-only">Ctrl+.</kbd>'))

  const tabsHtml = renderToString(e(Tabs, { value: 'a', variant: 'underline', size: 'sm' },
    e(TabsList, { scrollable: true, 'aria-label': 'Scrollable tabs' }, e(TabsTrigger, { value: 'a' }, 'Tab A'), e(TabsTrigger, { value: 'b' }, 'Tab B'))))
  assert.ok(tabsHtml.includes('tabs-bar helmx-tabs-scrollable') && !tabsHtml.includes('data-overflow-left='))
  assert.ok(renderToString(e(SearchBox, { value: '', onChange: () => {}, surface: 'frameless', placeholder: 'Jump...' })).includes('search-box search-box-frameless'))

  hasAll(renderToString(e(DropdownMenu, { open: true }, e(DropdownMenuContent, null,
    e(DropdownMenuItem, { icon: 'list-tree', description: 'Draft plan before editing', shortcut: 'Ctrl+.', checked: true }, 'Plan mode')))),
    ['helmx-dropdown-item-has-desc', 'data-checked="true"', 'helmx-dropdown-item-shortcut', 'helmx-dropdown-item-check'])
})
