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
import { actClick, assertExcludesAll, assertIncludesAll, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const { Badge, ToggleChip, ToggleChipGroup } = await import('../src/index.js')
const e = React.createElement
afterEach(() => resetHappyDom())

test('ToggleChip & ToggleChipGroup: UI_SHARED_EXPORTS and SSR sizes, mono, icon, Badge, no check/plus', () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  assert.ok(shared.includes('ToggleChip') && shared.includes('ToggleChipGroup'))
  const html = renderToString(e(ToggleChipGroup, { label: 'Model chips', gap: 'sm' },
    e(ToggleChip, { selected: true, mono: true }, 'Ctrl'),
    e(ToggleChip, { selected: true, icon: 'folder', mono: true }, '/workspace/helm'),
    e(ToggleChip, { role: 'checkbox', selected: true, size: 'xs' }, e('span', null, 'GPT-4o'), e(Badge, { tone: 'neutral' }, 'Multimodal')),
    e(ToggleChip, { selected: false, size: 'md' }, 'Medium')))
  assertIncludesAll(html, [
    'role="group"', 'aria-label="Model chips"', 'helmx-toggle-chip-group--gap-sm',
    'helmx-toggle-chip--sm', 'helmx-toggle-chip--xs', 'helmx-toggle-chip--md',
    'helmx-toggle-chip--mono', 'helmx-toggle-chip--selected', 'data-selected="true"', 'lucide-folder', 'Multimodal',
  ])
  assertExcludesAll(html, ['lucide-check', 'lucide-plus'])
})

test('ToggleChip DOM: role-aware ARIA attributes, semantic icon preservation, ref forwarding, and click', async () => {
  let chipNode: HTMLButtonElement | null = null, groupNode: HTMLDivElement | null = null, clicks = 0
  await withMountedRoot(e(ToggleChipGroup, { ref: (n: HTMLDivElement | null) => { groupNode = n }, label: 'Modifiers' },
    e(ToggleChip, { ref: (n: HTMLButtonElement | null) => { chipNode = n }, selected: true, icon: 'message-square', onClick: () => (clicks += 1) }, 'Quick Input'),
    e(ToggleChip, { role: 'checkbox', selected: true }, 'Model A'),
    e(ToggleChip, { role: 'checkbox', selected: false }, 'Model B'),
    e(ToggleChip, { role: 'radio', selected: true }, 'Primary'),
    e(ToggleChip, { selected: false, disabled: true }, 'Disabled')),
    async ({ host }) => {
      assert.ok(groupNode !== null && chipNode !== null)
      const [quick, checkOn, checkOff, radioOn, dis] = [...host.querySelectorAll<HTMLButtonElement>('button.helmx-toggle-chip')] as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
      assert.ok(quick === chipNode)
      assert.deepEqual([quick.getAttribute('role'), quick.getAttribute('aria-pressed'), quick.getAttribute('aria-checked'), quick.getAttribute('data-selected')], [null, 'true', null, 'true'])
      assert.ok(quick.querySelector('svg.lucide-message-square') !== null && quick.querySelector('svg.lucide-check, svg.lucide-plus') === null)
      await actClick(quick)
      assert.equal(clicks, 1)

      assert.deepEqual([checkOn.getAttribute('role'), checkOn.getAttribute('aria-checked'), checkOn.getAttribute('aria-pressed')], ['checkbox', 'true', null])
      assert.ok(checkOn.classList.contains('helmx-toggle-chip--selected') && checkOn.querySelector('svg') === null)
      assert.deepEqual([checkOff.getAttribute('role'), checkOff.getAttribute('aria-checked'), checkOff.getAttribute('aria-pressed'), checkOff.getAttribute('data-selected')], ['checkbox', 'false', null, null])
      assert.equal(checkOff.classList.contains('helmx-toggle-chip--selected'), false)
      assert.deepEqual([radioOn.getAttribute('role'), radioOn.getAttribute('aria-checked'), radioOn.getAttribute('aria-pressed')], ['radio', 'true', null])
      assert.deepEqual([dis.disabled, dis.getAttribute('aria-pressed')], [true, 'false'])
    })
})
