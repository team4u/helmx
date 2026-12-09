/**
 * `SplitButton` primitive tests:
 * - `UI_SHARED_EXPORTS` registration parity;
 * - SSR `renderToString` output across `variant` (`secondary`/`primary`/`contrast`),
 *   `size` (`sm`/`md`), `pill`, labeled vs compact `icon-only`, `pending`, and `disabled`;
 * - DOM interaction: primary action click, dropdown trigger open & `DropdownMenuItem`
 *   selection, `preventFocusOnPress` keeping adjacent input focus, and ref forwarding.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import React from 'react'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { DropdownMenuItem, SplitButton } = await import('../src/index.js')

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  resetHappyDom()
})

test('SplitButton is registered in UI_SHARED_EXPORTS', () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  assert.ok(shared.includes('SplitButton'), 'UI_SHARED_EXPORTS must include SplitButton')
})

test('SplitButton SSR: supports variants, sizes, pill, icon-only, pending, and disabled states', () => {
  const html = renderToString(
    <>
      <SplitButton
        variant="contrast"
        size="md"
        pill
        icon="corner-down-right"
        label={<span className="composer-action-label">Steer</span>}
        mainLabel="Steer"
        triggerLabel="Choose send strategy"
        onAction={() => {}}
      >
        <DropdownMenuItem onSelect={() => {}}>Queue</DropdownMenuItem>
      </SplitButton>
      <SplitButton
        variant="contrast"
        size="sm"
        icon="arrow-up"
        mainLabel="Send"
        triggerLabel="More send options"
        onAction={() => {}}
      >
        <DropdownMenuItem onSelect={() => {}}>Insert only</DropdownMenuItem>
      </SplitButton>
      <SplitButton
        variant="primary"
        size="md"
        icon="play"
        label="Run"
        mainLabel="Run"
        triggerLabel="Run options"
        pending
        onAction={() => {}}
      >
        <DropdownMenuItem onSelect={() => {}}>Dry run</DropdownMenuItem>
      </SplitButton>
      <SplitButton
        variant="secondary"
        size="sm"
        icon="save"
        label="Save"
        mainLabel="Save"
        triggerLabel="Save options"
        disabled
        onAction={() => {}}
      >
        <DropdownMenuItem onSelect={() => {}}>Save copy</DropdownMenuItem>
      </SplitButton>
    </>,
  )

  assert.match(html, /helmx-split-btn--contrast/)
  assert.match(html, /helmx-split-btn--primary/)
  assert.match(html, /helmx-split-btn--secondary/)
  assert.match(html, /helmx-split-btn--md/)
  assert.match(html, /helmx-split-btn--sm/)
  assert.match(html, /helmx-split-btn--pill/)
  assert.match(html, /helmx-split-btn--icon-only/)
  assert.match(html, /aria-busy="true"/)
  assert.match(html, /spin-slow/)
  assert.match(html, /data-disabled=""/)
})

test('SplitButton DOM: invokes main action, opens dropdown menu, forwards ref, and honors preventFocusOnPress', async () => {
  ensureHappyDom()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const rootRef = React.createRef<HTMLDivElement>()
  let mainClicks = 0
  let menuSelections = 0

  try {
    await act(async () => {
      root.render(
        <div>
          <input data-testid="adjacent-input" type="text" />
          <SplitButton
            ref={rootRef}
            variant="contrast"
            size="sm"
            icon="arrow-up"
            mainLabel="Send"
            triggerLabel="More send options"
            preventFocusOnPress
            testId="sb-root"
            mainTestId="sb-main"
            triggerTestId="sb-trigger"
            menuTestId="sb-menu"
            onAction={() => {
              mainClicks += 1
            }}
          >
            <DropdownMenuItem
              className="sb-item-insert"
              onSelect={() => {
                menuSelections += 1
              }}
            >
              Insert without Enter
            </DropdownMenuItem>
          </SplitButton>
        </div>,
      )
    })

    const rootEl = container.querySelector<HTMLDivElement>('[data-testid="sb-root"]')
    const mainBtn = container.querySelector<HTMLButtonElement>('[data-testid="sb-main"]')
    const triggerBtn = container.querySelector<HTMLButtonElement>('[data-testid="sb-trigger"]')
    const adjacentInput = container.querySelector<HTMLInputElement>('[data-testid="adjacent-input"]')
    assert.ok(rootEl !== null && rootEl === rootRef.current)
    assert.ok(mainBtn !== null && triggerBtn !== null && adjacentInput !== null)
    assert.ok(rootEl.classList.contains('helmx-split-btn--icon-only'))
    assert.equal(mainBtn.textContent?.trim(), '')

    // preventFocusOnPress cancels pointerdown/mousedown default on main button
    adjacentInput.focus()
    const pdEvent = new PointerEvent('pointerdown', { bubbles: true, cancelable: true })
    mainBtn.dispatchEvent(pdEvent)
    assert.equal(pdEvent.defaultPrevented, true)

    await act(async () => {
      mainBtn.click()
    })
    assert.equal(mainClicks, 1)

    // Open dropdown via trigger and select secondary item
    await act(async () => {
      triggerBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const menu = document.body.querySelector<HTMLElement>('[data-testid="sb-menu"]')
    assert.ok(menu !== null, 'dropdown menu opens from SplitButton trigger')
    const insertItem = menu.querySelector<HTMLElement>('.sb-item-insert')
    assert.ok(insertItem !== null)
    await act(async () => {
      insertItem.click()
    })
    assert.equal(menuSelections, 1)
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})
