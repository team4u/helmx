/**
 * `CopyButton` primitive tests:
 * direct copy mode (SSR/DOM/stopPropagation/failure), single-option collapse,
 * multi-option DropdownMenu + zh-CN locale, opt-in responsiveLabel, and feedback auto-reset.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import React, { act } from 'react'
import { renderToString } from 'react-dom/server'
import { actClick, actPointer, flushMicrotasks, mustQuery, withMockClipboard, withMountedRoot } from './helpers/dom-harness.js'

const { CopyButton, UiLocaleProvider } = await import('../src/index.js')
const e = React.createElement

async function withClipboard<T>(writeText: (text: string) => Promise<void>, fn: () => Promise<T>): Promise<T> {
  return withMockClipboard(async (clip) => {
    clip.writeText = writeText
    return fn()
  })
}

async function withFailingExecCommand<T>(fn: () => Promise<T>): Promise<T> {
  const doc = document as unknown as { execCommand?: (cmd: string) => boolean }
  const orig = doc.execCommand
  doc.execCommand = () => false
  try { return await fn() } finally {
    if (orig !== undefined) doc.execCommand = orig
    else Reflect.deleteProperty(document, 'execCommand')
  }
}

const openCopyMenu = async (trigger: HTMLElement) => { await actPointer(trigger, 'pointerdown', { button: 0 }); await flushMicrotasks() }

test('CopyButton single text & empty/missing text behavior (SSR + DOM + stopPropagation + failure)', async () => {
  assert.equal(renderToString(e(CopyButton, {})), '')
  const html = renderToString(e(CopyButton, { text: 'hello' }))
  assert.match(html, /class="btn btn-ghost btn-icon-sm"/)
  assert.match(html, /aria-label="Copy"/)
  assert.doesNotMatch(html, /aria-haspopup="menu"|helmx-copy-menu-chevron/)
  assert.match(renderToString(e(CopyButton, { text: 'hello', label: 'Copy' })), /class="btn btn-ghost btn-sm"/)

  let written = '', shouldReject = false, parentClicks = 0
  await withClipboard(async (text) => { if (shouldReject) throw new Error('denied'); written = text }, () =>
    withMountedRoot(e('div', { onClick: () => (parentClicks += 1) }, e(CopyButton, { text: 'copied snippet', className: 'btn btn-ghost btn-icon-xs' })),
      async ({ host }) => {
        const btn = mustQuery<HTMLButtonElement>(host, 'button[aria-label="Copy"]')
        await actClick(btn); await flushMicrotasks(1)
        assert.deepEqual([written, parentClicks, btn.getAttribute('data-copied'), btn.getAttribute('aria-label')], ['copied snippet', 0, 'true', 'Copied'])

        shouldReject = true
        await withFailingExecCommand(async () => {
          await actClick(btn); await flushMicrotasks()
          assert.deepEqual([btn.getAttribute('data-copy-failed'), btn.getAttribute('aria-label')], ['true', 'Copy failed'])
        })
      }))
})

test('CopyButton ariaLabel names icon-only buttons while idle and still announces the copied state', async () => {
  assert.match(renderToString(e(CopyButton, { text: 'x', ariaLabel: 'Copy table source' })), /aria-label="Copy table source"/)
  assert.match(renderToString(e(CopyButton, { text: 'x', label: 'Copy', ariaLabel: 'Copy table source' })), /aria-label="Copy"/)
  await withClipboard(async () => {}, () =>
    withMountedRoot(e(CopyButton, { text: 'table', ariaLabel: 'Copy table source' }), async ({ host }) => {
      const btn = mustQuery<HTMLButtonElement>(host, 'button')
      await actClick(btn); await flushMicrotasks(1)
      assert.equal(btn.getAttribute('aria-label'), 'Copied')
    }))
})

test('CopyButton collapses 1 option to direct copy and opens Radix menu for >= 2 options', async () => {
  try {
    await withMockClipboard((clip) =>
      withMountedRoot(e(CopyButton, { options: [{ id: 'only', label: 'Only option', text: 'single-opt-text' }], className: 'btn btn-ghost btn-icon-xs' }),
        async ({ host, rerender }) => {
          const singleBtn = mustQuery<HTMLButtonElement>(host, 'button')
          assert.equal(singleBtn.getAttribute('aria-haspopup'), null)
          assert.ok(singleBtn.querySelector('.helmx-copy-menu-chevron') === null)
          await actClick(singleBtn); await flushMicrotasks(1)
          assert.deepEqual(clip.copied, ['single-opt-text'])

          await rerender(e(UiLocaleProvider, { locale: 'zh-CN' }, e(CopyButton, {
            className: 'btn btn-ghost btn-icon-xs',
            options: [
              { id: 'final', icon: 'message-square', label: '复制最终回复', description: '仅最后一段正文', text: 'final reply' },
              { id: 'all', icon: 'file-text', label: '复制完整回答', description: '包含全部 2 段正文', text: 'full answer' },
            ],
          })))
          const trigger = mustQuery<HTMLButtonElement>(host, 'button.helmx-copy-menu-trigger')
          assert.deepEqual([trigger.getAttribute('aria-haspopup'), trigger.getAttribute('title'), trigger.getAttribute('aria-label')], ['menu', '复制选项', '复制'])
          assert.ok(trigger.querySelector('.helmx-copy-menu-chevron') !== null)

          await openCopyMenu(trigger)
          const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
          assert.equal(items.length, 2)
          assert.ok(items[0]?.textContent?.includes('复制最终回复') && items[0]?.textContent?.includes('仅最后一段正文'))
          assert.ok(items[1]?.textContent?.includes('复制完整回答') && items[1]?.textContent?.includes('包含全部 2 段正文'))

          await actClick(items[0]); await flushMicrotasks()
          assert.deepEqual(clip.copied, ['single-opt-text', 'final reply'])
          assert.deepEqual([trigger.getAttribute('data-copied'), trigger.getAttribute('aria-label')], ['true', '已复制'])

          await openCopyMenu(trigger)
          const second = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
          assert.equal(second.length, 2)
          await actClick(second[1]); await flushMicrotasks()
          assert.deepEqual(clip.copied, ['single-opt-text', 'final reply', 'full answer'])
        }))
  } finally { document.body.innerHTML = '' }
})

test('CopyButton responsiveLabel wraps visible label in .pane-action-label in direct and menu modes', async () => {
  const def = renderToString(e(CopyButton, { text: 'abc', label: 'Copy' }))
  assert.match(def, /<span>Copy<\/span>/); assert.doesNotMatch(def, /pane-action-label/)
  assert.match(renderToString(e(CopyButton, { text: 'abc', label: 'Copy', responsiveLabel: true, className: 'btn btn-secondary btn-sm' })),
    /<span class="pane-action-label">Copy<\/span>/)
  const menu = renderToString(e(CopyButton, {
    label: 'Copy', responsiveLabel: true, className: 'btn btn-secondary btn-sm',
    options: [{ id: 'a', label: 'Raw', text: 'raw' }, { id: 'b', label: 'Formatted', text: 'fmt' }],
  }))
  assert.match(menu, /helmx-copy-menu-trigger/); assert.match(menu, /<span class="pane-action-label">Copy<\/span>/)

  await withMockClipboard(() =>
    withMountedRoot(e(CopyButton, { text: 'hello world', label: 'Copy', responsiveLabel: true, className: 'btn btn-secondary btn-sm' }),
      async ({ host }) => {
        const btn = mustQuery<HTMLButtonElement>(host, 'button')
        assert.equal(btn.querySelector(':scope > span.pane-action-label')?.textContent, 'Copy')
        await actClick(btn); await flushMicrotasks(1)
        assert.equal(btn.querySelector(':scope > span.pane-action-label')?.textContent, 'Copied')
        assert.equal(btn.getAttribute('aria-label'), 'Copied')
      }))
})

test('CopyButton auto-resets copied (1500ms) and failed (2000ms) feedback states', async () => {
  vi.useFakeTimers()
  let shouldFail = false
  try {
    await withClipboard(async () => { if (shouldFail) throw new Error('clipboard denied') }, () =>
      withMountedRoot(e(CopyButton, { text: 'auto-reset', label: 'Copy', className: 'btn btn-secondary btn-sm' }), async ({ host }) => {
        const btn = mustQuery<HTMLButtonElement>(host, 'button')
        await actClick(btn); await flushMicrotasks(1)
        assert.deepEqual([btn.getAttribute('data-copied'), btn.getAttribute('data-copy-failed')], ['true', null])
        await act(async () => { await vi.advanceTimersByTimeAsync(1500) }); await flushMicrotasks()
        assert.deepEqual([btn.getAttribute('data-copied'), btn.getAttribute('aria-label')], [null, 'Copy'])

        shouldFail = true
        await withFailingExecCommand(async () => {
          await actClick(btn); await flushMicrotasks(1)
          assert.deepEqual([btn.getAttribute('data-copy-failed'), btn.getAttribute('aria-label')], ['true', 'Copy failed'])
          await act(async () => { await vi.advanceTimersByTimeAsync(2000) }); await flushMicrotasks()
          assert.deepEqual([btn.getAttribute('data-copy-failed'), btn.getAttribute('aria-label')], [null, 'Copy'])
        })
      }))
  } finally { vi.useRealTimers() }
})
