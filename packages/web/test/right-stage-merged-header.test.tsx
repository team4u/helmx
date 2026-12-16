/**
 * Right-stage header modes: the mobile overlay merges navigation into each frame's own topbar
 * (back button + tab-count switcher), while the desktop inline pane always keeps its TabStrip.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { actClick, mockMatchMedia, waitForCondition } from './helpers/dom-harness.js'
import {
  mount, originalMatchMedia, reset, rightWorkbenchFixture, settle,
} from './helpers/right-stage-nav-harness.js'

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel)
const qa = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)]

describe('right-stage-merged-header', () => {
  afterEach(() => { reset(); window.matchMedia = originalMatchMedia })

  test('desktop inline right pane keeps the horizontal TabStrip even when the split is narrow', async () => {
    const media = mockMatchMedia((query) => query.includes('min-width: 1024px') || query.includes('min-width: 860px'), { innerWidth: 1280 })
    try {
      await mount('#/c/1?right=c/11', rightWorkbenchFixture())
      await waitForCondition(() => q('.right-stage-shell.is-inline .right-stage-tab-bar [role="tab"]') !== null)
      assert.equal(q('.right-stage-tab-count-btn'), null)
      assert.equal(q('.right-stage-back-btn'), null)
      assert.equal(q('.workbench-host-topbar'), null)
      await actClick(q<HTMLButtonElement>('.right-stage-tab-bar [role="tab"][data-tab-key="c:11"]')!)
      await waitForCondition(() => q('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame') !== null)
      assert.ok(q('.right-stage-tab-bar [role="tab"][aria-selected="true"]') !== null)
    } finally {
      media.restore()
    }
  })

  test('narrow overlay merges conversation navigation into the frame topbar and opens the tab switcher', async () => {
    const media = mockMatchMedia((query) => query.includes('max-width: 680px') || query.includes('max-width: 860px'), { innerWidth: 390 })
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

  test('narrow overlay gives workbench frames a merged host topbar', async () => {
    const media = mockMatchMedia((query) => query.includes('max-width: 680px') || query.includes('max-width: 860px'), { innerWidth: 390 })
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
