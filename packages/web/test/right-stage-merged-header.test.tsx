/**
 * Narrow right stage merged-header integration: the host tab bar collapses into a
 * per-frame back button + tab-count switcher injected into each frame's own topbar.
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
