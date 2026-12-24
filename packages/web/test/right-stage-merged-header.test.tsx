/**
 * Right-stage header modes: the desktop inline pane and wide tablet overlays keep the horizontal
 * TabStrip (never folding into a dropdown), while only the compact overlay merges host navigation
 * into the active frame's own topbar (back button + tab-count switcher).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act } from 'react'
import { actClick, actKey, mockMatchMedia, waitForCondition } from './helpers/dom-harness.js'
import { RIGHT_STAGE_INLINE_MIN_WIDTH, RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH } from '../src/lib/types.js'
import {
  host, mount, originalMatchMedia, reset, rightWorkbenchFixture, settle,
} from './helpers/right-stage-nav-harness.js'

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel)
const qa = <T extends HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)]
const matches = (query: string, token: string): boolean => query.includes(token)
const inlineViewport = (query: string): boolean => matches(query, `min-width: ${RIGHT_STAGE_INLINE_MIN_WIDTH}px`)
const compactOverlayViewport = (query: string): boolean =>
  matches(query, `max-width: ${RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH}px`) || matches(query, 'max-width: 860px')

describe('right-stage-merged-header', () => {
  afterEach(() => { reset(); window.matchMedia = originalMatchMedia })

  test('desktop inline right pane keeps the horizontal TabStrip (collapse="never") even when the split is narrow', async () => {
    const media = mockMatchMedia((query) => inlineViewport(query) || matches(query, 'min-width: 860px'), { innerWidth: 1280 })
    try {
      await mount('#/c/1?right=c/11', rightWorkbenchFixture())
      await waitForCondition(() => q('.right-stage-shell.is-inline .right-stage-tab-bar [role="tab"]') !== null)
      const strip = q('.right-stage-tab-bar', host!)!
      assert.equal(strip.getAttribute('data-collapse'), 'never')
      assert.equal(qa('.helmx-tab-strip-end button[aria-haspopup="menu"]', strip).length, 1)
      // The shared strip owns the opt-out: no compact dropdown trigger is rendered for the host.
      assert.ok(strip.querySelector('.helmx-tab-strip-compact') === null)
      assert.equal(q('.right-stage-tab-count-btn'), null)
      assert.equal(q('.right-stage-back-btn'), null)
      assert.equal(q('.workbench-host-topbar'), null)
      assert.ok(strip.querySelector('.helmx-tab-strip-after-list .right-stage-wb-picker-btn'))
      for (const cls of ['helmx-tab-strip-menu-btn', 'right-stage-maximize-btn', 'right-stage-collapse-btn']) {
        assert.ok(q(`.${cls}`, strip) !== null, `missing ${cls}`)
      }
      await act(async () => { q<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-menu-btn')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })) })
      await waitForCondition(() => q('[role="menu"]', document.body) !== null)
      assert.ok(qa('[role="menuitem"]', document.body).some((el) => /Swap left and right/.test(el.textContent ?? '')))
      await actKey(q('[role="menu"]', document.body)!, 'Escape')
      await waitForCondition(() => q('[role="menu"]', document.body) === null)
      await actClick(q<HTMLButtonElement>('.right-stage-tab-bar [role="tab"][data-tab-key="c:11"]')!)
      await waitForCondition(() => q('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame') !== null)
      assert.ok(q('.right-stage-tab-bar [role="tab"][aria-selected="true"]') !== null)
    } finally {
      media.restore()
    }
  })

  test('narrow overlay merges conversation navigation into the frame topbar and opens the tab switcher', async () => {
    const media = mockMatchMedia((query) => compactOverlayViewport(query) || matches(query, 'max-width: 680px'), { innerWidth: 390 })
    try {
      await mount('#/c/1?right=c/11')
      await waitForCondition(() => q('.right-stage-overlay-dialog .right-stage-tab-count-btn') !== null)
      assert.ok(q('.right-stage-overlay-dialog') !== null && q('.right-stage-tab-bar') === null)
      const header = q('.right-stage-frame[data-right-frame-visible="true"] .conversation-topbar')!
      assert.ok(header !== null && header.querySelector('.right-stage-back-btn') !== null && header.querySelector('.right-stage-tab-count-btn') !== null)
      assert.ok(header.querySelector('.right-stage-conv-frame') === null)
      // Only one header row: no separate host tab strip remains.
      assert.equal(qa('.right-stage-frame[data-right-frame-visible="true"] .pane-topbar').length, 1)

      await actClick(header.querySelector('.right-stage-tab-count-btn')!)
      await waitForCondition(() => q('.helmx-tab-switcher') !== null)
      assert.ok(qa('.helmx-tab-switcher .helmx-tab-switcher-row').length >= 1)
      await actClick(header.querySelector('.right-stage-back-btn')!)
      await waitForCondition(() => q('.right-stage-overlay-dialog') === null)
      await settle()
    } finally {
      media.restore()
    }
  })

  test('wide tablet overlay (usable width > 680px) keeps horizontal tabs and the stage controls instead of merging', async () => {
    const media = mockMatchMedia((query) => matches(query, 'max-width: 860px') && !matches(query, `max-width: ${RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH}px`), { innerWidth: 800 })
    try {
      await mount('#/c/1?right=wb/artifacts', rightWorkbenchFixture())
      await waitForCondition(() => q('.right-stage-overlay-dialog .right-stage-tab-bar [role="tab"]') !== null)
      const dialog = q('.right-stage-overlay-dialog')!
      assert.ok(q('.right-stage-back-btn', dialog) === null && q('.right-stage-tab-count-btn', dialog) === null)
      assert.equal(dialog.querySelector('.right-stage-tab-bar')!.getAttribute('data-collapse'), 'never')
      // Overlay actions omit desktop-only layout controls.
      assert.ok(q('.right-stage-tab-bar .helmx-tab-strip-menu-btn', dialog) !== null && q('.right-stage-collapse-btn', dialog) !== null && q('.right-stage-wb-picker-btn', dialog) !== null)
      await act(async () => { q('.right-stage-tab-bar .helmx-tab-strip-menu-btn', dialog)!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })) })
      await waitForCondition(() => q('[role="menu"]', dialog) !== null)
      const entries = qa('[role="menuitem"]', dialog).map((item) => item.textContent)
      assert.ok(entries.some((text) => text?.includes('Lock right panel')))
      assert.ok(!entries.includes('Swap left and right'))
      await actKey(q('[role="menu"]', dialog)!, 'Escape')
      assert.equal(q('.right-stage-maximize-btn', dialog), null)
      assert.equal(q('.workbench-host-topbar'), null)

      await actClick(q<HTMLButtonElement>('.right-stage-collapse-btn', dialog)!)
      await waitForCondition(() => q('.right-stage-overlay-dialog') === null)
    } finally {
      media.restore()
    }
  })

  test('narrow overlay gives workbench frames a merged host topbar', async () => {
    const media = mockMatchMedia((query) => compactOverlayViewport(query) || matches(query, 'max-width: 680px'), { innerWidth: 390 })
    try {
      await mount('#/c/1?right=wb/artifacts', rightWorkbenchFixture())
      await waitForCondition(() => q('.workbench-host-topbar') !== null)
      assert.ok(q('.right-stage-tab-bar') === null)
      const header = q('.right-stage-frame[data-right-frame-visible="true"] .workbench-host-topbar')!
      assert.ok(header.querySelector('.right-stage-back-btn') !== null && header.querySelector('.right-stage-tab-count-btn') !== null)
      assert.ok((header.querySelector('.pane-title')?.textContent ?? '').trim() !== '')
    } finally {
      media.restore()
    }
  })
})
