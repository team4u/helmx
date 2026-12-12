/**
 * `ToggleChip` & `ToggleChipGroup` tests:
 * UI_SHARED_EXPORTS registration, SSR sizes/mono/icon/Badge without check/plus icons,
 * role-aware ARIA attributes, ref forwarding, disabled behavior, and click interaction.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { actClick, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const { Badge, ToggleChip, ToggleChipGroup } = await import('../src/index.js')
const e = React.createElement

afterEach(() => {
  resetHappyDom()
})

test('ToggleChip & ToggleChipGroup: UI_SHARED_EXPORTS and SSR sizes, mono, icon, Badge, no check/plus', () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  assert.ok(shared.includes('ToggleChip') && shared.includes('ToggleChipGroup'))

  const html = renderToString(
    e(
      ToggleChipGroup,
      { label: 'Model chips', gap: 'sm' },
      e(ToggleChip, { selected: true, mono: true }, 'Ctrl'),
      e(ToggleChip, { selected: true, icon: 'folder', mono: true }, '/workspace/helm'),
      e(
        ToggleChip,
        { role: 'checkbox', selected: true, size: 'xs' },
        e('span', null, 'GPT-4o'),
        e(Badge, { tone: 'neutral' }, 'Multimodal'),
      ),
      e(ToggleChip, { selected: false, size: 'md' }, 'Medium'),
    ),
  )

  for (const re of [
    /role="group"/,
    /aria-label="Model chips"/,
    /helmx-toggle-chip-group--gap-sm/,
    /helmx-toggle-chip--sm/,
    /helmx-toggle-chip--xs/,
    /helmx-toggle-chip--md/,
    /helmx-toggle-chip--mono/,
    /helmx-toggle-chip--selected/,
    /data-selected="true"/,
    /lucide-folder/,
    /Multimodal/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, /lucide-check/)
  assert.doesNotMatch(html, /lucide-plus/)
})

test('ToggleChip DOM: role-aware ARIA attributes, semantic icon preservation, ref forwarding, and click', async () => {
  let chipNode: HTMLButtonElement | null = null
  let groupNode: HTMLDivElement | null = null
  let clicks = 0

  await withMountedRoot(
    e(
      ToggleChipGroup,
      {
        ref: (node: HTMLDivElement | null) => {
          groupNode = node
        },
        label: 'Modifiers',
      },
      e(
        ToggleChip,
        {
          ref: (node: HTMLButtonElement | null) => {
            chipNode = node
          },
          selected: true,
          icon: 'message-square',
          onClick: () => (clicks += 1),
        },
        'Quick Input',
      ),
      e(ToggleChip, { role: 'checkbox', selected: true }, 'Model A'),
      e(ToggleChip, { role: 'checkbox', selected: false }, 'Model B'),
      e(ToggleChip, { role: 'radio', selected: true }, 'Primary'),
      e(ToggleChip, { selected: false, disabled: true }, 'Disabled'),
    ),
    async ({ host }) => {
      assert.ok(groupNode !== null && chipNode !== null)
      const [quickBtn, checkOn, checkOff, radioOn, disabledBtn] = Array.from(
        host.querySelectorAll<HTMLButtonElement>('button.helmx-toggle-chip'),
      ) as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]

      assert.ok(quickBtn === chipNode)
      assert.equal(quickBtn.getAttribute('role'), null)
      assert.equal(quickBtn.getAttribute('aria-pressed'), 'true')
      assert.equal(quickBtn.getAttribute('aria-checked'), null)
      assert.equal(quickBtn.getAttribute('data-selected'), 'true')
      assert.ok(quickBtn.querySelector('svg.lucide-message-square') !== null)
      assert.ok(quickBtn.querySelector('svg.lucide-check') === null)
      assert.ok(quickBtn.querySelector('svg.lucide-plus') === null)
      await actClick(quickBtn)
      assert.equal(clicks, 1)

      assert.equal(checkOn.getAttribute('role'), 'checkbox')
      assert.equal(checkOn.getAttribute('aria-checked'), 'true')
      assert.equal(checkOn.getAttribute('aria-pressed'), null)
      assert.ok(checkOn.classList.contains('helmx-toggle-chip--selected') && checkOn.querySelector('svg') === null)

      assert.equal(checkOff.getAttribute('role'), 'checkbox')
      assert.equal(checkOff.getAttribute('aria-checked'), 'false')
      assert.equal(checkOff.getAttribute('aria-pressed'), null)
      assert.equal(checkOff.classList.contains('helmx-toggle-chip--selected'), false)
      assert.equal(checkOff.getAttribute('data-selected'), null)

      assert.equal(radioOn.getAttribute('role'), 'radio')
      assert.equal(radioOn.getAttribute('aria-checked'), 'true')
      assert.equal(radioOn.getAttribute('aria-pressed'), null)

      assert.equal(disabledBtn.disabled, true)
      assert.equal(disabledBtn.getAttribute('aria-pressed'), 'false')
    },
  )
})
