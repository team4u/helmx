/**
 * DetailDrawer (right-side detail drawer shell) UI tests:
 * - real React renderToString SSR: renders full markup without a DOM using the
 *   .primary-drawer-* vocabulary with a minimal icon-free header;
 * - composable slots: titleExtra badges / meta / belowTitle / footer / aux;
 * - DOM interaction contract: header close button and Radix Escape chain funnel
 *   into onClose (single close channel); onEscapeKeyDown preventDefault keeps open;
 * - open=false renders nothing.
 */
import './helpers/register-happy-dom.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import React from 'react'

const { act } = await import('react')
const { renderToString } = await import('react-dom/server')
const { createRoot } = await import('react-dom/client')
const { DetailDrawer } = await import('../src/index.js')

const e = React.createElement

test('DetailDrawer SSR: renders the full .primary-drawer-* frame with composable slots (renderToString, no DOM)', () => {
  const html = renderToString(
    e(
      DetailDrawer,
      {
        open: true,
        inline: true,
        onClose: () => {},
        title: 'node-7f3a',
        titleExtra: e('span', { className: 'badge badge-ok' }, 'online'),
        meta: 'node-7f3a@example',
        'aria-label': 'Node detail: node-7f3a',
        footer: e('button', { type: 'button', className: 'btn btn-primary btn-sm' }, 'Save'),
        children: e('div', { className: 'kv-grid' }, 'body content'),
      },
    ),
  )

  assert.ok(html.length > 0, 'SSR must render real markup, never an empty string')
  assert.ok(html.includes('primary-drawer-backdrop'), 'frame binds the shared backdrop class')
  assert.ok(html.includes('primary-drawer-content'), 'frame binds the shared content class')
  assert.ok(html.includes('primary-drawer-header'), 'header structure uses the shared class')
  assert.ok(!html.includes('primary-drawer-icon-wrap'), 'DetailDrawer header stays minimal and icon-free')
  assert.ok(html.includes('primary-drawer-title-row'), 'title row uses the shared class')
  assert.ok(html.includes('primary-drawer-title'), 'title binds the shared class')
  assert.ok(html.includes('badge badge-ok'), 'titleExtra badges render inline in the title row')
  assert.ok(html.includes('primary-drawer-id'), 'meta renders as the secondary mono line')
  assert.ok(html.includes('node-7f3a@example'), 'meta content passes through')
  assert.ok(html.includes('primary-drawer-body'), 'body uses the shared scrollable class')
  assert.ok(html.includes('body content'), 'body children pass through untouched')
  assert.ok(html.includes('primary-drawer-footer'), 'footer renders when provided')
  assert.ok(html.includes('Node detail: node-7f3a'), 'aria-label lands on the dialog content')
})

test('DetailDrawer SSR: no meta / footer slots render nothing extra; className extensions are appended', () => {
  const html = renderToString(
    e(
      DetailDrawer,
      {
        open: true,
        inline: true,
        onClose: () => {},
        title: 'Plain',
        className: 'workflow-lib-drawer',
        bodyClassName: 'compact-body',
        closeButtonClassName: 'btn btn-ghost btn-sm',
        children: 'minimal body',
      },
    ),
  )
  assert.ok(!html.includes('primary-drawer-icon-wrap'), 'retired icon wrap never renders')
  assert.ok(!html.includes('primary-drawer-id'), 'meta line is opt-in')
  assert.ok(!html.includes('primary-drawer-footer'), 'footer is opt-in')
  assert.ok(html.includes('primary-drawer-content workflow-lib-drawer'), 'content class extension is appended')
  assert.ok(html.includes('primary-drawer-body compact-body'), 'body class extension is appended')
  assert.ok(html.includes('btn btn-ghost btn-sm'), 'close button class is overridable')
})

test('DetailDrawer SSR: migration slots (titleClassName/metaClassName/belowTitle/overlayClassName/aux/closeIcon) compose verbatim', () => {
  const html = renderToString(
    e(
      DetailDrawer,
      {
        open: true,
        inline: true,
        onClose: () => {},
        title: 'Drawer title',
        titleClassName: 'break-word',
        meta: 'node-1',
        metaClassName: 'text-subtle break-word',
        belowTitle: e('div', { className: 'text-subtle' }, 'machine shared'),
        overlayClassName: 'skill-drawer-backdrop',
        className: 'skill-drawer-content',
        closeButtonClassName: 'btn btn-ghost btn-sm',
        closeIcon: e('span', { 'aria-hidden': 'true' }, 'X'),
        aux: e('div', { className: 'nested-confirm' }, 'aux content'),
        children: 'body',
      },
    ),
  )
  assert.ok(html.includes('primary-drawer-title break-word'), 'title extension classes append')
  assert.ok(html.includes('primary-drawer-id mono text-subtle break-word'), 'meta keeps base + extensions')
  assert.ok(html.includes('>machine shared<'), 'belowTitle renders consumer lines verbatim')
  assert.ok(html.includes('skill-drawer-backdrop') && html.includes('primary-drawer-backdrop'), 'backdrop extension appends')
  assert.ok(html.includes('primary-drawer-content skill-drawer-content'), 'content extension appends')
  assert.ok(html.includes('>X<'), 'closeIcon override renders')
  assert.ok(html.includes('nested-confirm'), 'aux renders inside the dialog root (after the portal)')
})

test('DetailDrawer SSR: open=false renders nothing', () => {
  const html = renderToString(e(DetailDrawer, { open: false, onClose: () => {}, title: 'Hidden', children: 'body' }))
  assert.ok(html === '', 'closed drawer renders no markup')
})

test('DetailDrawer DOM interaction: header close button funnels into onClose exactly once', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)

  let closeCalls = 0
  function TestApp() {
    return e(
      DetailDrawer,
      { open: true, inline: true, onClose: () => { closeCalls += 1 }, title: 'Interactive', closeLabel: 'Close drawer', children: e('div', null, 'interactive body') },
    )
  }

  await act(async () => {
    root.render(e(TestApp))
  })

  const content = container.querySelector<HTMLElement>('.primary-drawer-content')
  const closeButton = container.querySelector<HTMLButtonElement>('button[aria-label="Close drawer"]')
  assert.ok(content !== null, 'dialog content renders')
  assert.ok(closeButton !== null, 'the header close button renders with the accessible name')
  assert.ok(document.activeElement === content, 'opening DetailDrawer focuses dialog container, not close button')
  assert.ok(document.activeElement !== closeButton, 'close button is not auto-focused on open')
  await act(async () => {
    closeButton.click()
  })
  assert.ok(closeCalls === 1, `one close request through the single close channel (got ${closeCalls})`)

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('DetailDrawer DOM interaction: Escape on the dialog content funnels into onClose (Radix chain)', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)

  let closeCalls = 0
  function TestApp() {
    return e(
      DetailDrawer,
      { open: true, inline: true, onClose: () => { closeCalls += 1 }, title: 'Escape me', children: 'body' },
    )
  }

  await act(async () => {
    root.render(e(TestApp))
  })

  const content = container.querySelector<HTMLElement>('.primary-drawer-content')
  assert.ok(content !== null, 'dialog content renders inline for interaction testing')
  await act(async () => {
    content.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
  })
  assert.ok(closeCalls === 1, `Escape triggers exactly one close request (got ${closeCalls})`)

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('DetailDrawer DOM interaction: onEscapeKeyDown is passed through verbatim; preventDefault keeps the drawer open', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)

  let closeCount = 0
  let interceptedCount = 0
  const closeCalls = () => closeCount
  const intercepted = () => interceptedCount
  let swallow = true
  function TestApp() {
    return e(
      DetailDrawer,
      {
        open: true,
        inline: true,
        onClose: () => { closeCount += 1 },
        title: 'Layered escape',
        onEscapeKeyDown: (event: KeyboardEvent) => {
          interceptedCount += 1
          if (swallow) event.preventDefault()
        },
        children: 'body',
      },
    )
  }

  await act(async () => {
    root.render(e(TestApp))
  })

  const content = container.querySelector<HTMLElement>('.primary-drawer-content')
  assert.ok(content !== null, 'dialog content renders inline for interaction testing')
  await act(async () => {
    content.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
  })
  assert.ok(intercepted() === 1, `the hook receives the Escape keydown once (got ${intercepted()})`)
  assert.ok(closeCalls() === 0, `preventDefault in onEscapeKeyDown suppresses the close request (got ${closeCalls()})`)

  swallow = false
  await act(async () => {
    content.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
  })
  assert.ok(intercepted() === 2, `the hook is invoked for every Escape (got ${intercepted()})`)
  assert.ok(closeCalls() === 1, `an unprevented Escape funnels into onClose exactly once (got ${closeCalls()})`)

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('DetailDrawer initialFocus="first-field": create drawers start on the first form control (falling back to the container)', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const body = e(
    'div',
    null,
    e('div', null, e('span', null, 'read-only meta')),
    e('input', { type: 'hidden', name: 'ignore' }),
    e('input', { type: 'text', disabled: true, name: 'disabled-first' }),
    e('textarea', { name: 'prompt' }),
  )
  try {
    await act(async () => {
      root.render(
        e(DetailDrawer, {
          open: true,
          inline: true,
          onClose: () => {},
          title: 'New entity',
          initialFocus: 'first-field',
          children: body,
        }),
      )
    })
    const content = container.querySelector<HTMLElement>('.primary-drawer-content')
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[name="prompt"]')
    assert.ok(content !== null && textarea !== null)
    assert.ok(document.activeElement === textarea, 'first enabled form control in the body receives focus (hidden input and disabled field skipped)')

    await act(async () => {
      root.render(
        e(DetailDrawer, {
          open: true,
          inline: true,
          onClose: () => {},
          title: 'Read only',
          initialFocus: 'first-field',
          children: e('p', null, 'no controls here'),
        }),
      )
    })
    const reopened = container.querySelector<HTMLElement>('.primary-drawer-content')
    assert.ok(reopened !== null)
    assert.ok(document.activeElement === reopened, 'without form controls the container keeps the focus')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('DetailDrawer: expanded FIRST_FIELD_SELECTOR skips readonly/hidden and picks switch/contenteditable; Mod+Enter onSubmit & IME Escape guard', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let submitCalls = 0
  let closeCalls = 0

  try {
    await act(async () => {
      root.render(
        e(DetailDrawer, {
          open: true,
          inline: true,
          onClose: () => {
            closeCalls += 1
          },
          onSubmit: () => {
            submitCalls += 1
          },
          title: 'Edit policy',
          initialFocus: 'first-field',
          children: e(
            'div',
            null,
            e('input', { type: 'text', readOnly: true, name: 'ro' }),
            e('input', { type: 'text', hidden: true, name: 'hid' }),
            e('button', { type: 'button', role: 'switch', id: 'first-switch', 'aria-checked': false }, 'Enable'),
          ),
        }),
      )
    })

    const switchEl = document.getElementById('first-switch')!
    const content = container.querySelector<HTMLElement>('.primary-drawer-content')!
    assert.ok(document.activeElement === switchEl, 'initialFocus="first-field" skips readonly/hidden inputs and focuses [role="switch"]')

    // IME Escape does not close drawer
    await act(async () => {
      content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
      content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }))
    })
    assert.equal(closeCalls, 0, 'IME Escape must not close DetailDrawer')

    // Mod+Enter submits when not composing; IME Mod+Enter is ignored
    await act(async () => {
      content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }))
    })
    assert.equal(submitCalls, 0, 'IME Mod+Enter must not submit')

    const modEnter = new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })
    await act(async () => {
      content.dispatchEvent(modEnter)
    })
    assert.equal(modEnter.defaultPrevented, true)
    assert.equal(submitCalls, 1, 'Mod+Enter triggers DetailDrawer onSubmit')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})
