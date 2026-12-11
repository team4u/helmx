/**
 * `CopyButton` primitive tests:
 * - Single-text direct copy mode (SSR + DOM click + stopPropagation + data-copied + failure state);
 * - Single-item `options` collapses to direct copy (no menu attributes or chevron);
 * - Multi-item `options` renders integrated `[copy ▾]` trigger with Radix DropdownMenu,
 *   copies chosen option, stamps `data-copied="true"`, and honors `UiLocaleProvider` (`zh-CN`).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React from 'react'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { CopyButton, UiLocaleProvider } = await import('../src/index.js')

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function openCopyMenu(trigger: HTMLElement): Promise<void> {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  })
  await flushMicrotasks()
}

test('CopyButton single text & empty/missing text behavior (SSR + DOM + stopPropagation + failure)', async () => {
  // Missing text + missing options renders null cleanly
  const emptyHtml = renderToString(e(CopyButton, {}))
  assert.equal(emptyHtml, '')

  const singleHtml = renderToString(e(CopyButton, { text: 'hello' }))
  assert.match(singleHtml, /aria-label="Copy"/)
  assert.doesNotMatch(singleHtml, /aria-haspopup="menu"/)
  assert.doesNotMatch(singleHtml, /helmx-copy-menu-chevron/)

  const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  let written = ''
  let shouldReject = false
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (shouldReject) throw new Error('denied')
        written = text
      },
    },
  })

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  let parentClicks = 0

  try {
    await act(async () => {
      root.render(
        e(
          'div',
          { onClick: () => { parentClicks += 1 } },
          e(CopyButton, { text: 'copied snippet', className: 'btn btn-ghost btn-icon-xs' }),
        ),
      )
    })

    const btn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy"]')
    assert.ok(btn !== null)

    await act(async () => {
      btn.click()
      await Promise.resolve()
    })
    assert.equal(written, 'copied snippet')
    assert.equal(parentClicks, 0, 'click does not bubble to parent row')
    assert.equal(btn.getAttribute('data-copied'), 'true')
    assert.equal(btn.getAttribute('aria-label'), 'Copied')

    shouldReject = true
    const origExec = (document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand
    ;(document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand = () => false
    try {
      await act(async () => {
        btn.click()
        await Promise.resolve()
      })
      await flushMicrotasks()
      assert.equal(btn.getAttribute('data-copy-failed'), 'true')
      assert.equal(btn.getAttribute('aria-label'), 'Copy failed')
    } finally {
      if (origExec !== undefined) {
        ;(document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand = origExec
      } else {
        Reflect.deleteProperty(document, 'execCommand')
      }
    }
  } finally {
    act(() => root.unmount())
    host.remove()
    if (origClipboard !== undefined) {
      Object.defineProperty(navigator, 'clipboard', origClipboard)
    } else {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
  }
})

test('CopyButton collapses 1 option to direct copy and opens Radix menu for >= 2 options', async () => {
  const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const copiedValues: string[] = []
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copiedValues.push(text)
      },
    },
  })

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  try {
    // 1. Single-item `options` collapses to direct copy button (no chevron or menu)
    await act(async () => {
      root.render(
        e(CopyButton, {
          options: [{ id: 'only', label: 'Only option', text: 'single-opt-text' }],
          className: 'btn btn-ghost btn-icon-xs',
        }),
      )
    })
    const singleBtn = host.querySelector<HTMLButtonElement>('button')
    assert.ok(singleBtn !== null)
    assert.equal(singleBtn.getAttribute('aria-haspopup'), null)
    assert.ok(singleBtn.querySelector('.helmx-copy-menu-chevron') === null)
    await act(async () => {
      singleBtn.click()
      await Promise.resolve()
    })
    assert.deepEqual(copiedValues, ['single-opt-text'])

    // 2. Multi-item `options` opens DropdownMenu, selects either option, and honors zh-CN locale
    await act(async () => {
      root.render(
        e(
          UiLocaleProvider,
          { locale: 'zh-CN' },
          e(CopyButton, {
            className: 'btn btn-ghost btn-icon-xs',
            options: [
              { id: 'final', icon: 'message-square', label: '复制最终回复', description: '仅最后一段正文', text: 'final reply' },
              { id: 'all', icon: 'file-text', label: '复制完整回答', description: '包含全部 2 段正文', text: 'full answer' },
            ],
          }),
        ),
      )
    })

    const trigger = host.querySelector<HTMLButtonElement>('button.helmx-copy-menu-trigger')
    assert.ok(trigger !== null)
    assert.equal(trigger.getAttribute('aria-haspopup'), 'menu')
    assert.equal(trigger.getAttribute('title'), '复制选项')
    assert.equal(trigger.getAttribute('aria-label'), '复制')
    assert.ok(trigger.querySelector('.helmx-copy-menu-chevron') !== null)

    await openCopyMenu(trigger)
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    assert.equal(items.length, 2)
    assert.ok(items[0]?.textContent?.includes('复制最终回复'))
    assert.ok(items[0]?.textContent?.includes('仅最后一段正文'))
    assert.ok(items[1]?.textContent?.includes('复制完整回答'))
    assert.ok(items[1]?.textContent?.includes('包含全部 2 段正文'))

    await act(async () => {
      items[0]!.click()
    })
    await flushMicrotasks()
    assert.deepEqual(copiedValues, ['single-opt-text', 'final reply'])
    assert.equal(trigger.getAttribute('data-copied'), 'true')
    assert.equal(trigger.getAttribute('aria-label'), '已复制')

    // Reopen and pick second option
    await openCopyMenu(trigger)
    const secondItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    assert.equal(secondItems.length, 2)
    await act(async () => {
      secondItems[1]!.click()
    })
    await flushMicrotasks()
    assert.deepEqual(copiedValues, ['single-opt-text', 'final reply', 'full answer'])
  } finally {
    act(() => root.unmount())
    host.remove()
    document.body.innerHTML = ''
    if (origClipboard !== undefined) {
      Object.defineProperty(navigator, 'clipboard', origClipboard)
    } else {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
  }
})

test('CopyButton responsiveLabel wraps visible label in .pane-action-label in both direct and menu modes while staying opt-in by default', async () => {
  // Default (responsiveLabel omitted / false) preserves plain <span> for backward compatibility
  const defaultDirectHtml = renderToString(e(CopyButton, { text: 'abc', label: 'Copy' }))
  assert.match(defaultDirectHtml, /<span>Copy<\/span>/)
  assert.doesNotMatch(defaultDirectHtml, /pane-action-label/)

  // Opt-in responsiveLabel=true renders <span class="pane-action-label"> in direct mode
  const responsiveDirectHtml = renderToString(
    e(CopyButton, { text: 'abc', label: 'Copy', responsiveLabel: true, className: 'btn btn-secondary btn-sm' }),
  )
  assert.match(responsiveDirectHtml, /<span class="pane-action-label">Copy<\/span>/)

  // Opt-in responsiveLabel=true renders <span class="pane-action-label"> in menu mode too
  const responsiveMenuHtml = renderToString(
    e(CopyButton, {
      label: 'Copy',
      responsiveLabel: true,
      className: 'btn btn-secondary btn-sm',
      options: [
        { id: 'a', label: 'Raw', text: 'raw' },
        { id: 'b', label: 'Formatted', text: 'fmt' },
      ],
    }),
  )
  assert.match(responsiveMenuHtml, /helmx-copy-menu-trigger/)
  assert.match(responsiveMenuHtml, /<span class="pane-action-label">Copy<\/span>/)

  // DOM state transition keeps .pane-action-label on copied state
  const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async () => {},
    },
  })

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(CopyButton, {
          text: 'hello world',
          label: 'Copy',
          responsiveLabel: true,
          className: 'btn btn-secondary btn-sm',
        }),
      )
    })
    const btn = host.querySelector<HTMLButtonElement>('button')
    assert.ok(btn !== null)
    const span = btn.querySelector<HTMLSpanElement>(':scope > span.pane-action-label')
    assert.ok(span !== null)
    assert.equal(span.textContent, 'Copy')

    await act(async () => {
      btn.click()
      await Promise.resolve()
    })
    const copiedSpan = btn.querySelector<HTMLSpanElement>(':scope > span.pane-action-label')
    assert.ok(copiedSpan !== null)
    assert.equal(copiedSpan.textContent, 'Copied')
    assert.equal(btn.getAttribute('aria-label'), 'Copied')
  } finally {
    act(() => root.unmount())
    host.remove()
    if (origClipboard !== undefined) {
      Object.defineProperty(navigator, 'clipboard', origClipboard)
    } else {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
  }
})
