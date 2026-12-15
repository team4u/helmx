/**
 * DetailDrawer (right-side detail drawer shell) UI tests:
 * SSR slots, open=false, DOM close/Escape/onEscapeKeyDown, initialFocus="first-field",
 * Mod+Enter onSubmit, and IME Escape guard.
 */
import './helpers/register-happy-dom.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { actClick, actKey, assertExcludesAll, assertIncludesAll, mustQuery, withMountedRoot } from './helpers/dom-harness.js'

const { DetailDrawer } = await import('../src/index.js')
const e = React.createElement

test('DetailDrawer SSR: full frame, minimal opt-in slots, migration slots, and open=false', () => {
  const fullHtml = renderToString(e(DetailDrawer, {
    open: true, inline: true, onClose: () => {}, title: 'node-7f3a',
    titleExtra: e('span', { className: 'badge badge-ok' }, 'online'), meta: 'node-7f3a@example',
    'aria-label': 'Node detail: node-7f3a',
    footer: e('button', { type: 'button', className: 'btn btn-primary btn-sm' }, 'Save'),
    children: e('div', { className: 'kv-grid' }, 'body content'),
  }))
  assertIncludesAll(fullHtml, [
    'primary-drawer-backdrop', 'primary-drawer-content', 'primary-drawer-header', 'primary-drawer-title-row',
    'primary-drawer-title', 'badge badge-ok', 'primary-drawer-id', 'node-7f3a@example', 'primary-drawer-body',
    'body content', 'primary-drawer-footer', 'Node detail: node-7f3a',
  ])
  assert.ok(!fullHtml.includes('primary-drawer-icon-wrap'))

  const plainHtml = renderToString(e(DetailDrawer, {
    open: true, inline: true, onClose: () => {}, title: 'Plain', className: 'workflow-lib-drawer',
    bodyClassName: 'compact-body', closeButtonClassName: 'btn btn-ghost btn-sm', children: 'minimal body',
  }))
  assertExcludesAll(plainHtml, ['primary-drawer-icon-wrap', 'primary-drawer-id', 'primary-drawer-footer'])
  assertIncludesAll(plainHtml, ['primary-drawer-content workflow-lib-drawer', 'primary-drawer-body compact-body', 'btn btn-ghost btn-sm'])

  const migHtml = renderToString(e(DetailDrawer, {
    open: true, inline: true, onClose: () => {}, title: 'Drawer title', titleClassName: 'break-word',
    meta: 'node-1', metaClassName: 'text-subtle break-word',
    belowTitle: e('div', { className: 'text-subtle' }, 'machine shared'),
    overlayClassName: 'skill-drawer-backdrop', className: 'skill-drawer-content',
    closeButtonClassName: 'btn btn-ghost btn-sm', closeIcon: e('span', { 'aria-hidden': 'true' }, 'X'),
    aux: e('div', { className: 'nested-confirm' }, 'aux content'), children: 'body',
  }))
  assertIncludesAll(migHtml, [
    'primary-drawer-title break-word', 'primary-drawer-id mono text-subtle break-word', '>machine shared<',
    'skill-drawer-backdrop', 'primary-drawer-backdrop', 'primary-drawer-content skill-drawer-content', '>X<', 'nested-confirm',
  ])
  assert.equal(renderToString(e(DetailDrawer, { open: false, onClose: () => {}, title: 'Hidden', children: 'body' })), '')
})

test('DetailDrawer DOM interaction: close button, Escape, and onEscapeKeyDown preventDefault', async () => {
  let closeCalls = 0
  await withMountedRoot(e(DetailDrawer, { open: true, inline: true, onClose: () => (closeCalls += 1), title: 'Interactive', closeLabel: 'Close drawer', children: e('div', null, 'interactive body') }),
    async ({ host }) => {
      const content = mustQuery<HTMLElement>(host, '.primary-drawer-content')
      const closeBtn = mustQuery<HTMLButtonElement>(host, 'button[aria-label="Close drawer"]')
      assert.ok(document.activeElement === content && document.activeElement !== closeBtn)
      await actClick(closeBtn)
      assert.equal(closeCalls, 1)
    })

  closeCalls = 0
  await withMountedRoot(e(DetailDrawer, { open: true, inline: true, onClose: () => (closeCalls += 1), title: 'Escape me', children: 'body' }),
    async ({ host }) => {
      await actKey(mustQuery(host, '.primary-drawer-content'), 'Escape')
      assert.equal(closeCalls, 1)
    })

  closeCalls = 0
  let intercepted = 0, swallow = true
  await withMountedRoot(e(DetailDrawer, {
    open: true, inline: true, onClose: () => (closeCalls += 1), title: 'Layered escape',
    onEscapeKeyDown: (ev: KeyboardEvent) => { intercepted += 1; if (swallow) ev.preventDefault() },
    children: 'body',
  }), async ({ host }) => {
    const content = mustQuery<HTMLElement>(host, '.primary-drawer-content')
    await actKey(content, 'Escape'); assert.deepEqual([intercepted, closeCalls], [1, 0])
    swallow = false
    await actKey(content, 'Escape'); assert.deepEqual([intercepted, closeCalls], [2, 1])
  })
})

test('DetailDrawer initialFocus="first-field", Mod+Enter onSubmit, and IME Escape guard', async () => {
  await withMountedRoot(e(DetailDrawer, {
    open: true, inline: true, onClose: () => {}, title: 'New entity', initialFocus: 'first-field',
    children: e('div', null, e('div', null, e('span', null, 'read-only meta')), e('input', { type: 'hidden', name: 'ignore' }), e('input', { type: 'text', disabled: true, name: 'disabled-first' }), e('textarea', { name: 'prompt' })),
  }), async ({ host, rerender }) => {
    assert.ok(document.activeElement === host.querySelector('textarea[name="prompt"]'))
    await rerender(e(DetailDrawer, { open: true, inline: true, onClose: () => {}, title: 'Read only', initialFocus: 'first-field', children: e('p', null, 'no controls here') }))
    assert.ok(document.activeElement === host.querySelector('.primary-drawer-content'))
  })

  let submitCalls = 0, closeCalls = 0
  await withMountedRoot(e(DetailDrawer, {
    open: true, inline: true, onClose: () => (closeCalls += 1), onSubmit: () => (submitCalls += 1), title: 'Edit policy', initialFocus: 'first-field',
    children: e('div', null, e('input', { type: 'text', readOnly: true, name: 'ro' }), e('input', { type: 'text', hidden: true, name: 'hid' }), e('button', { type: 'button', role: 'switch', id: 'first-switch', 'aria-checked': false }, 'Enable')),
  }), async ({ host }) => {
    const content = mustQuery<HTMLElement>(host, '.primary-drawer-content')
    assert.ok(document.activeElement === document.getElementById('first-switch'))
    await actKey(content, 'Escape', { isComposing: true })
    await actKey(content, 'Escape', { keyCode: 229 })
    assert.equal(closeCalls, 0)
    await actKey(content, 'Enter', { ctrlKey: true, isComposing: true })
    assert.equal(submitCalls, 0)
    const modEnter = await actKey(content, 'Enter', { metaKey: true })
    assert.equal(modEnter.defaultPrevented, true)
    assert.equal(submitCalls, 1)
  })
})
