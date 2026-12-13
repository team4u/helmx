/**
 * `CopyButton` primitive tests:
 * direct copy mode (SSR/DOM/stopPropagation/failure), single-option collapse,
 * multi-option DropdownMenu + zh-CN locale, and opt-in responsiveLabel.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import React, { act } from 'react'
import { renderToString } from 'react-dom/server'
import { actClick, actEvent, flushMicrotasks, withMountedRoot } from './helpers/dom-harness.js'

const { CopyButton, UiLocaleProvider } = await import('../src/index.js')
const e = React.createElement

function stubClipboard(writeText: (text: string) => Promise<void>): () => void {
  const orig = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  return () => {
    if (orig !== undefined) Object.defineProperty(navigator, 'clipboard', orig)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
}

async function openCopyMenu(trigger: HTMLElement): Promise<void> {
  await actEvent(trigger, new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  await flushMicrotasks()
}

test('CopyButton single text & empty/missing text behavior (SSR + DOM + stopPropagation + failure)', async () => {
  assert.equal(renderToString(e(CopyButton, {})), '')
  const singleHtml = renderToString(e(CopyButton, { text: 'hello' }))
  assert.match(singleHtml, /aria-label="Copy"/)
  assert.doesNotMatch(singleHtml, /aria-haspopup="menu"/)
  assert.doesNotMatch(singleHtml, /helmx-copy-menu-chevron/)

  let written = ''
  let shouldReject = false
  const restoreClipboard = stubClipboard(async (text) => {
    if (shouldReject) throw new Error('denied')
    written = text
  })
  let parentClicks = 0

  try {
    await withMountedRoot(
      e(
        'div',
        { onClick: () => (parentClicks += 1) },
        e(CopyButton, { text: 'copied snippet', className: 'btn btn-ghost btn-icon-xs' }),
      ),
      async ({ host }) => {
        const btn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy"]')!
        assert.ok(btn !== null)
        await actClick(btn)
        await flushMicrotasks(1)
        assert.equal(written, 'copied snippet')
        assert.equal(parentClicks, 0)
        assert.equal(btn.getAttribute('data-copied'), 'true')
        assert.equal(btn.getAttribute('aria-label'), 'Copied')

        shouldReject = true
        const doc = document as unknown as { execCommand?: (cmd: string) => boolean }
        const origExec = doc.execCommand
        doc.execCommand = () => false
        try {
          await actClick(btn)
          await flushMicrotasks()
          assert.equal(btn.getAttribute('data-copy-failed'), 'true')
          assert.equal(btn.getAttribute('aria-label'), 'Copy failed')
        } finally {
          if (origExec !== undefined) doc.execCommand = origExec
          else Reflect.deleteProperty(document, 'execCommand')
        }
      },
    )
  } finally {
    restoreClipboard()
  }
})

test('CopyButton collapses 1 option to direct copy and opens Radix menu for >= 2 options', async () => {
  const copiedValues: string[] = []
  const restoreClipboard = stubClipboard(async (text) => void copiedValues.push(text))

  try {
    await withMountedRoot(
      e(CopyButton, {
        options: [{ id: 'only', label: 'Only option', text: 'single-opt-text' }],
        className: 'btn btn-ghost btn-icon-xs',
      }),
      async ({ host, rerender }) => {
        const singleBtn = host.querySelector<HTMLButtonElement>('button')!
        assert.equal(singleBtn.getAttribute('aria-haspopup'), null)
        assert.ok(singleBtn.querySelector('.helmx-copy-menu-chevron') === null)
        await actClick(singleBtn)
        await flushMicrotasks(1)
        assert.deepEqual(copiedValues, ['single-opt-text'])

        await rerender(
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

        const trigger = host.querySelector<HTMLButtonElement>('button.helmx-copy-menu-trigger')!
        assert.equal(trigger.getAttribute('aria-haspopup'), 'menu')
        assert.equal(trigger.getAttribute('title'), '复制选项')
        assert.equal(trigger.getAttribute('aria-label'), '复制')
        assert.ok(trigger.querySelector('.helmx-copy-menu-chevron') !== null)

        await openCopyMenu(trigger)
        const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        assert.equal(items.length, 2)
        assert.ok(items[0]?.textContent?.includes('复制最终回复') && items[0]?.textContent?.includes('仅最后一段正文'))
        assert.ok(items[1]?.textContent?.includes('复制完整回答') && items[1]?.textContent?.includes('包含全部 2 段正文'))

        await actClick(items[0])
        await flushMicrotasks()
        assert.deepEqual(copiedValues, ['single-opt-text', 'final reply'])
        assert.equal(trigger.getAttribute('data-copied'), 'true')
        assert.equal(trigger.getAttribute('aria-label'), '已复制')

        await openCopyMenu(trigger)
        const secondItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        assert.equal(secondItems.length, 2)
        await actClick(secondItems[1])
        await flushMicrotasks()
        assert.deepEqual(copiedValues, ['single-opt-text', 'final reply', 'full answer'])
      },
    )
  } finally {
    document.body.innerHTML = ''
    restoreClipboard()
  }
})

test('CopyButton responsiveLabel wraps visible label in .pane-action-label in direct and menu modes', async () => {
  const defaultHtml = renderToString(e(CopyButton, { text: 'abc', label: 'Copy' }))
  assert.match(defaultHtml, /<span>Copy<\/span>/)
  assert.doesNotMatch(defaultHtml, /pane-action-label/)

  const responsiveDirect = renderToString(
    e(CopyButton, { text: 'abc', label: 'Copy', responsiveLabel: true, className: 'btn btn-secondary btn-sm' }),
  )
  assert.match(responsiveDirect, /<span class="pane-action-label">Copy<\/span>/)

  const responsiveMenu = renderToString(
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
  assert.match(responsiveMenu, /helmx-copy-menu-trigger/)
  assert.match(responsiveMenu, /<span class="pane-action-label">Copy<\/span>/)

  const restoreClipboard = stubClipboard(async () => {})
  try {
    await withMountedRoot(
      e(CopyButton, {
        text: 'hello world',
        label: 'Copy',
        responsiveLabel: true,
        className: 'btn btn-secondary btn-sm',
      }),
      async ({ host }) => {
        const btn = host.querySelector<HTMLButtonElement>('button')!
        assert.equal(btn.querySelector(':scope > span.pane-action-label')?.textContent, 'Copy')
        await actClick(btn)
        await flushMicrotasks(1)
        assert.equal(btn.querySelector(':scope > span.pane-action-label')?.textContent, 'Copied')
        assert.equal(btn.getAttribute('aria-label'), 'Copied')
      },
    )
  } finally {
    restoreClipboard()
  }
})

test('CopyButton auto-resets copied (1500ms) and failed (2000ms) feedback states', async () => {
  vi.useFakeTimers()
  let shouldFail = false
  const restoreClipboard = stubClipboard(async () => {
    if (shouldFail) throw new Error('clipboard denied')
  })

  try {
    await withMountedRoot(
      e(CopyButton, { text: 'auto-reset', label: 'Copy', className: 'btn btn-secondary btn-sm' }),
      async ({ host }) => {
        const btn = host.querySelector<HTMLButtonElement>('button')!
        await actClick(btn)
        await flushMicrotasks(1)
        assert.equal(btn.getAttribute('data-copied'), 'true')
        assert.equal(btn.getAttribute('data-copy-failed'), null)

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1500)
        })
        await flushMicrotasks()
        assert.equal(btn.getAttribute('data-copied'), null)
        assert.equal(btn.getAttribute('aria-label'), 'Copy')

        shouldFail = true
        const doc = document as unknown as { execCommand?: (cmd: string) => boolean }
        const origExec = doc.execCommand
        doc.execCommand = () => false
        try {
          await actClick(btn)
          await flushMicrotasks(1)
          assert.equal(btn.getAttribute('data-copy-failed'), 'true')
          assert.equal(btn.getAttribute('aria-label'), 'Copy failed')

          await act(async () => {
            await vi.advanceTimersByTimeAsync(2000)
          })
          await flushMicrotasks()
          assert.equal(btn.getAttribute('data-copy-failed'), null)
          assert.equal(btn.getAttribute('aria-label'), 'Copy')
        } finally {
          if (origExec !== undefined) doc.execCommand = origExec
          else Reflect.deleteProperty(document, 'execCommand')
        }
      },
    )
  } finally {
    vi.useRealTimers()
    restoreClipboard()
  }
})
