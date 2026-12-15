import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { useStableCallback } from '../src/lib/use-stable-callback.js'
import { mountDomRoot } from './helpers/dom-harness.js'

interface ProbeCapture { stable: ((delta: number) => number) | null; layoutSeen: number | null; renderSeen: number | null }

function makeProbe() {
  const capture: ProbeCapture = { stable: null, layoutSeen: null, renderSeen: null }
  function Child({ stable }: { stable: (delta: number) => number }): null {
    React.useLayoutEffect(() => { capture.layoutSeen = stable(0) })
    return null
  }
  function Probe({ value }: { value: number }): React.ReactElement {
    const stable = useStableCallback((delta: number) => value + delta)
    capture.stable = stable
    capture.renderSeen = stable(0)
    return React.createElement(Child, { stable })
  }
  return { capture, Probe }
}

test('useStableCallback: 身份恒定、转发最新实现、layoutEffect/render 时序与实例隔离', async () => {
  const probeA = makeProbe()
  const mountedA = await mountDomRoot(React.createElement(probeA.Probe, { value: 1 }))
  let stableA!: (delta: number) => number
  try {
    stableA = probeA.capture.stable!
    assert.equal(stableA(10), 11)
    assert.deepEqual([probeA.capture.layoutSeen, probeA.capture.renderSeen], [1, 1])

    await mountedA.rerender(React.createElement(probeA.Probe, { value: 2 }))
    assert.ok(probeA.capture.stable === stableA)
    assert.deepEqual([stableA(100), probeA.capture.layoutSeen, probeA.capture.renderSeen], [102, 2, 1])

    await mountedA.rerender(React.createElement(probeA.Probe, { value: 3 }))
    assert.ok(probeA.capture.stable === stableA)
    assert.deepEqual([stableA(0), probeA.capture.layoutSeen, probeA.capture.renderSeen], [3, 3, 2])
  } finally { mountedA.unmount() }

  // Instance isolation after unmount
  const probeB = makeProbe()
  const mountedB = await mountDomRoot(React.createElement(probeB.Probe, { value: 99 }))
  try {
    const stableB = probeB.capture.stable!
    assert.ok(stableA !== stableB && stableA(0) === 3 && stableB(0) === 99 && probeB.capture.layoutSeen === 99)
  } finally { mountedB.unmount() }
})
