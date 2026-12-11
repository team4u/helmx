/**
 * @helmx/ui HelmxIcon icon registry and Fast Refresh contract tests:
 * - Verify that the added icons 'laptop' / 'server' / 'circle-slash' / 'file'
 *   really render the corresponding lucide SVGs;
 * - Verify that unknown names and prototype-chain keys (e.g. 'toString') safely
 *   fall back to Circle;
 * - Verify the HelmxIconName type export and the icons.tsx Fast Refresh rule
 *   (only components and types are exported).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { HelmxIcon, type HelmxIconName } from '../src/index.js'
import * as IconsModule from '../src/icons.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).React = React

test('HelmxIcon: supports laptop / server / circle-slash / file and the shared extra vector icons (SSR)', () => {
  const cases: ReadonlyArray<[HelmxIconName, RegExp]> = [
    ['laptop', /lucide-laptop/],
    ['server', /lucide-server/],
    ['circle-slash', /lucide-circle-slash/],
    ['file', /lucide-file(?!-)/],
    ['arrow-down', /lucide-arrow-down(?!-)/],
    ['arrow-down-to-line', /lucide-arrow-down-to-line/],
    ['git-pull-request', /lucide-git-pull-request/],
    ['list-filter', /lucide-list-filter/],
    ['more-horizontal', /lucide-ellipsis/],
    ['folder-open', /lucide-folder-open/],
    ['home', /lucide-home/],
    ['eye-off', /lucide-eye-off/],
    ['book-open', /lucide-book-open/],
    ['notebook-pen', /lucide-notebook-pen/],
    ['grip-vertical', /lucide-grip-vertical/],
    ['eraser', /lucide-eraser/],
    ['arrow-up-right', /lucide-arrow-up-right/],
    ['bookmark-plus', /lucide-bookmark-plus/],
    ['help-circle', /lucide-circle-question-mark/],
    ['history', /lucide-history/],
    ['link', /lucide-link(?!-)/],
    ['link-2', /lucide-link-2/],
    ['package', /lucide-package/],
    ['user', /lucide-user(?!s)/],
    ['users', /lucide-users/],
    ['panel-right', /lucide-panel-right(?!-)/],
    ['panel-right-close', /lucide-panel-right-close/],
    ['panel-right-open', /lucide-panel-right-open/],
  ]
  for (const [name, pattern] of cases) {
    const html = renderToString(e(HelmxIcon, { name, size: 16 }))
    assert.match(html, /<svg\b/, `${name} should render an SVG element`)
    assert.match(html, pattern, `${name} should render the matching lucide icon instead of the fallback circle`)
    assert.doesNotMatch(html, /\blucide-circle(?:\s|")/, `${name} must not degrade to the hollow Circle`)
  }

  // Case and whitespace normalization also hits the registry
  const trimmed = renderToString(e(HelmxIcon, { name: '  Laptop  ' }))
  assert.match(trimmed, /lucide-laptop/)
})

test('HelmxIcon: unknown icons and prototype-chain properties safely fall back to Circle', () => {
  for (const bad of [undefined, '', 'does-not-exist', 'toString', 'constructor']) {
    const html = renderToString(e(HelmxIcon, { name: bad }))
    assert.match(html, /<svg\b/)
    assert.match(html, /lucide-circle(?:\s|")/, `${String(bad)} should safely fall back to Circle`)
  }
})

test('icons.tsx exports only the HelmxIcon runtime component', () => {
  assert.deepEqual(Object.keys(IconsModule), ['HelmxIcon'])
  assert.equal(typeof IconsModule.HelmxIcon, 'function')
})
