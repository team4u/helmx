/**
 * `SplitButton` primitive tests:
 * UI_SHARED_EXPORTS parity, SSR variants/sizes/pill/icon-only/pending/disabled,
 * and DOM primary click, dropdown selection, preventFocusOnPress, and ref forwarding.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { actClick, actKey, actPointer, actRender, assertIncludesAll, mustQuery, resetHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'

const { DropdownMenuItem, SplitButton } = await import('../src/index.js')
afterEach(() => resetHappyDom())

test('触屏轻点结束才打开菜单，取消触摸不展开，选项需要独立点击', async () => {
  let selections = 0
  await withMountedRoot(
    <SplitButton label="Send" mainLabel="Send" triggerLabel="Options" onAction={() => {}}>
      <DropdownMenuItem onSelect={() => { selections++ }}>Queue</DropdownMenuItem>
    </SplitButton>,
    async ({ host }) => {
      const trigger = mustQuery<HTMLButtonElement>(host, '[aria-haspopup="menu"]')
      const touch = { pointerType: 'touch', button: 0 }
      await actPointer(trigger, 'pointerdown', touch)
      assert.ok(!document.querySelector('[role="menu"]'))
      await actPointer(trigger, 'pointercancel', touch)
      assert.ok(!document.querySelector('[role="menu"]'))
      await actPointer(trigger, 'pointerdown', touch)
      await actPointer(trigger, 'pointerup', touch)
      assert.ok(!document.querySelector('[role="menu"]'))
      await actClick(trigger)
      const item = mustQuery<HTMLElement>(document.body, '[role="menuitem"]')
      assert.equal(selections, 0)
      await actPointer(item, 'pointerdown', touch)
      await actPointer(item, 'pointerup', touch)
      await actClick(item)
      assert.equal(selections, 1)
      await waitForCondition(() => document.activeElement === trigger && trigger.getAttribute('aria-expanded') === 'false')
      await actKey(trigger, 'Enter')
      assert.ok(document.querySelector('[role="menu"]'))
    },
  )
})
test('SplitButton is registered in UI_SHARED_EXPORTS and SSR renders variants/sizes/states', () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('SplitButton'))
  const html = renderToString(<>
    <SplitButton variant="contrast" size="md" pill icon="corner-down-right" label={<span className="composer-action-label">Steer</span>} mainLabel="Steer" triggerLabel="Choose send strategy" onAction={() => {}}>
      <DropdownMenuItem onSelect={() => {}}>Queue</DropdownMenuItem>
    </SplitButton>
    <SplitButton variant="contrast" size="sm" icon="arrow-up" mainLabel="Send" triggerLabel="More send options" onAction={() => {}}>
      <DropdownMenuItem onSelect={() => {}}>Insert only</DropdownMenuItem>
    </SplitButton>
    <SplitButton variant="primary" size="md" icon="play" label="Run" mainLabel="Run" triggerLabel="Run options" pending onAction={() => {}}>
      <DropdownMenuItem onSelect={() => {}}>Dry run</DropdownMenuItem>
    </SplitButton>
    <SplitButton variant="secondary" size="sm" icon="save" label="Save" mainLabel="Save" triggerLabel="Save options" disabled onAction={() => {}}>
      <DropdownMenuItem onSelect={() => {}}>Save copy</DropdownMenuItem>
    </SplitButton>
  </>)
  assertIncludesAll(html, [
    'helmx-split-btn--contrast', 'helmx-split-btn--primary', 'helmx-split-btn--secondary',
    'helmx-split-btn--md', 'helmx-split-btn--sm', 'helmx-split-btn--pill', 'helmx-split-btn--icon-only',
    'aria-busy="true"', 'spin-slow', 'data-disabled=""',
  ])
})

test('SplitButton DOM: main action, dropdown menu, ref forwarding, and preventFocusOnPress', async () => {
  const rootRef = React.createRef<HTMLDivElement>()
  let mainClicks = 0, menuSelections = 0
  await withMountedRoot(
    <div>
      <input data-testid="adjacent-input" type="text" />
      <SplitButton ref={rootRef} variant="contrast" size="sm" icon="arrow-up" mainLabel="Send" triggerLabel="More send options"
        preventFocusOnPress testId="sb-root" mainTestId="sb-main" triggerTestId="sb-trigger" menuTestId="sb-menu" onAction={() => (mainClicks += 1)}>
        <DropdownMenuItem className="sb-item-insert" onSelect={() => (menuSelections += 1)}>Insert without Enter</DropdownMenuItem>
      </SplitButton>
    </div>,
    async ({ host }) => {
      const rootEl = mustQuery<HTMLDivElement>(host, '[data-testid="sb-root"]')
      const mainBtn = mustQuery<HTMLButtonElement>(host, '[data-testid="sb-main"]')
      const triggerBtn = mustQuery<HTMLButtonElement>(host, '[data-testid="sb-trigger"]')
      const adjacentInput = mustQuery<HTMLInputElement>(host, '[data-testid="adjacent-input"]')
      assert.ok(rootEl === rootRef.current && rootEl.classList.contains('helmx-split-btn--icon-only'))
      assert.equal(mainBtn.textContent?.trim(), '')

      await actRender(() => adjacentInput.focus())
      const pd = new PointerEvent('pointerdown', { bubbles: true, cancelable: true })
      mainBtn.dispatchEvent(pd)
      assert.equal(pd.defaultPrevented, true)

      await actClick(mainBtn)
      assert.equal(mainClicks, 1)

      await actPointer(triggerBtn, 'pointerdown', { button: 0 })
      const menu = mustQuery<HTMLElement>(document.body, '[data-testid="sb-menu"]')
      await actClick(menu.querySelector('.sb-item-insert'))
      assert.equal(menuSelections, 1)
    },
  )
})
