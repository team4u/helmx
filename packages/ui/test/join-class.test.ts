import assert from 'node:assert/strict'
import { test } from 'node:test'
import { joinClass } from '../src/join-class.js'

test('joinClass joins non-empty class names with a single space', { timeout: 60_000 }, () => {
  assert.equal(joinClass(), '')
  assert.equal(joinClass('helmx-btn'), 'helmx-btn')
  assert.equal(joinClass('btn', 'btn-primary', 'btn-sm'), 'btn btn-primary btn-sm')
  assert.equal(joinClass('badge badge-ok', 'mono', 'custom-class'), 'badge badge-ok mono custom-class')
})

test('joinClass drops false, null, undefined, empty, and whitespace-only parts', { timeout: 60_000 }, () => {
  assert.equal(joinClass(undefined, false, null, '', '   ', '\t\n'), '')
  assert.equal(
    joinClass('helmx-checkbox', false, null, undefined, '', '   ', 'is-checked'),
    'helmx-checkbox is-checked',
  )
})

test('joinClass trims surrounding whitespace on each fragment', { timeout: 60_000 }, () => {
  assert.equal(joinClass('  helmx-popover-content  ', '  extra-panel\t'), 'helmx-popover-content extra-panel')
  assert.equal(joinClass('\nhelmx-modal ', '   ', ' helmx-modal-sm\n'), 'helmx-modal helmx-modal-sm')
})

test('joinClass handles typical conditional component class expressions', { timeout: 60_000 }, () => {
  const disabled = true
  const checked = false
  const size: 'sm' | 'md' | undefined = 'sm'
  const extraClassName: string | undefined = undefined

  assert.equal(
    joinClass(
      'helmx-select',
      size ? `helmx-select-${size}` : undefined,
      disabled && 'is-disabled',
      checked && 'is-checked',
      extraClassName,
    ),
    'helmx-select helmx-select-sm is-disabled',
  )
})
