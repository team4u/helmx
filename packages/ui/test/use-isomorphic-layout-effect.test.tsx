/**
 * `useIsomorphicLayoutEffect` contract (single shared SSR-safe effect hook):
 * - exported from the `@helmx/ui` index so host and web consumers never re-roll
 *   per-file copies;
 * - in a DOM environment it IS `React.useLayoutEffect` (commit-phase, runs before
 *   passive effects and observes the already-committed DOM), never `useEffect`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as React from 'react'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { useIsomorphicLayoutEffect } = await import('../src/index.js')

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

test('useIsomorphicLayoutEffect is the shared commit-phase hook: layout effect sees committed DOM before passive effects', { timeout: 60_000 }, async () => {
  assert.equal(typeof useIsomorphicLayoutEffect, 'function')
  assert.ok(useIsomorphicLayoutEffect === React.useLayoutEffect, 'in a DOM environment it must be React.useLayoutEffect')
  assert.ok(useIsomorphicLayoutEffect !== React.useEffect)

  const order: string[] = []
  function Probe(): React.ReactNode {
    const ref = React.useRef<HTMLDivElement>(null)
    useIsomorphicLayoutEffect(() => {
      order.push(`layout:${ref.current?.textContent ?? 'null'}`)
    })
    React.useEffect(() => {
      order.push(`passive:${ref.current?.textContent ?? 'null'}`)
    })
    return React.createElement('div', { ref }, 'committed')
  }

  // SSR must not throw (the server renderer dispatches the hook) and emits markup only.
  const html = renderToString(React.createElement(Probe))
  assert.equal(html, '<div>committed</div>')
  assert.deepEqual(order, [])

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(React.createElement(Probe))
  })
  assert.deepEqual(order, ['layout:committed', 'passive:committed'])

  await act(async () => {
    root.unmount()
  })
  host.remove()
})
