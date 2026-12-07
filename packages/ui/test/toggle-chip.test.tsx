/**
 * `ToggleChip` & `ToggleChipGroup` tests:
 * - `UI_SHARED_EXPORTS` registration;
 * - SSR `renderToString` output for sizes (`xs`/`sm`/`md`), `mono`, semantic `icon`, nested `<Badge>`;
 * - Pure highlight selection without redundant checkmark or plus icons (and semantic icon preserved);
 * - WAI-ARIA role-aware state (`aria-pressed` by default; `aria-checked` without `aria-pressed` for `checkbox`/`radio`/`switch`);
 * - `React.forwardRef` DOM forwarding, disabled behavior, and click interaction.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import React from 'react'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { Badge, ToggleChip, ToggleChipGroup } = await import('../src/index.js')

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

afterEach(
  () => {
    resetHappyDom()
  },
  { timeout: 60_000 },
)

test('ToggleChip and ToggleChipGroup are registered in UI_SHARED_EXPORTS', { timeout: 60_000 }, () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  assert.ok(shared.includes('ToggleChip'), 'UI_SHARED_EXPORTS must include ToggleChip')
  assert.ok(shared.includes('ToggleChipGroup'), 'UI_SHARED_EXPORTS must include ToggleChipGroup')
})

test('ToggleChip SSR: supports xs/sm/md sizes, mono, semantic icon, nested Badge, and never injects check/plus icons', { timeout: 60_000 }, () => {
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

  assert.match(html, /role="group"/)
  assert.match(html, /aria-label="Model chips"/)
  assert.match(html, /helmx-toggle-chip-group--gap-sm/)
  assert.match(html, /helmx-toggle-chip--sm/)
  assert.match(html, /helmx-toggle-chip--xs/)
  assert.match(html, /helmx-toggle-chip--md/)
  assert.match(html, /helmx-toggle-chip--mono/)
  assert.match(html, /helmx-toggle-chip--selected/)
  assert.match(html, /data-selected="true"/)
  assert.match(html, /lucide-folder/)
  assert.match(html, /Multimodal/)
  assert.doesNotMatch(html, /lucide-check/, 'selected ToggleChip must never render a checkmark icon')
  assert.doesNotMatch(html, /lucide-plus/, 'ToggleChip must never render a plus icon')
})

test('ToggleChip DOM: role-aware ARIA attributes, semantic icon preservation, ref forwarding, and click toggle', { timeout: 60_000 }, async () => {
  ensureHappyDom()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let chipNode: HTMLButtonElement | null = null
  let groupNode: HTMLDivElement | null = null
  let clicks = 0

  try {
    await act(async () => {
      root.render(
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
              onClick: () => {
                clicks += 1
              },
            },
            'Quick Input',
          ),
          e(ToggleChip, { role: 'checkbox', selected: true }, 'Model A'),
          e(ToggleChip, { role: 'checkbox', selected: false }, 'Model B'),
          e(ToggleChip, { role: 'radio', selected: true }, 'Primary'),
          e(ToggleChip, { selected: false, disabled: true }, 'Disabled'),
        ),
      )
    })

    assert.ok(groupNode !== null)
    assert.ok(chipNode !== null)
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button.helmx-toggle-chip'))
    assert.equal(buttons.length, 5)

    // 1. Default button role -> aria-pressed, semantic icon preserved, zero checkmark
    const quickBtn = buttons[0]!
    assert.ok(quickBtn === chipNode)
    assert.equal(quickBtn.getAttribute('role'), null)
    assert.equal(quickBtn.getAttribute('aria-pressed'), 'true')
    assert.equal(quickBtn.getAttribute('aria-checked'), null)
    assert.equal(quickBtn.getAttribute('data-selected'), 'true')
    assert.ok(quickBtn.querySelector('svg.lucide-message-square') !== null)
    assert.ok(quickBtn.querySelector('svg.lucide-check') === null)
    assert.ok(quickBtn.querySelector('svg.lucide-plus') === null)

    await act(async () => {
      quickBtn.click()
    })
    assert.equal(clicks, 1)

    // 2. role="checkbox" -> binds aria-checked and omits conflicting aria-pressed
    const checkOn = buttons[1]!
    assert.equal(checkOn.getAttribute('role'), 'checkbox')
    assert.equal(checkOn.getAttribute('aria-checked'), 'true')
    assert.equal(checkOn.getAttribute('aria-pressed'), null)
    assert.ok(checkOn.classList.contains('helmx-toggle-chip--selected'))
    assert.ok(checkOn.querySelector('svg') === null)

    const checkOff = buttons[2]!
    assert.equal(checkOff.getAttribute('role'), 'checkbox')
    assert.equal(checkOff.getAttribute('aria-checked'), 'false')
    assert.equal(checkOff.getAttribute('aria-pressed'), null)
    assert.equal(checkOff.classList.contains('helmx-toggle-chip--selected'), false)
    assert.equal(checkOff.getAttribute('data-selected'), null)

    // 3. role="radio" -> binds aria-checked and omits aria-pressed
    const radioOn = buttons[3]!
    assert.equal(radioOn.getAttribute('role'), 'radio')
    assert.equal(radioOn.getAttribute('aria-checked'), 'true')
    assert.equal(radioOn.getAttribute('aria-pressed'), null)

    // 4. Disabled button
    const disabledBtn = buttons[4]!
    assert.equal(disabledBtn.disabled, true)
    assert.equal(disabledBtn.getAttribute('aria-pressed'), 'false')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})
