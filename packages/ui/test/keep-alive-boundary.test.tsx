/**
 * Unit & DOM lifecycle tests for `<KeepAliveBoundary>`, `useKeepAliveBoundary`, and `useKeepAliveCleanup`:
 * manifest parity, SSR, hide/show cycles, visible unmount, hidden unmount sweep + error isolation,
 * boundary unmount while hidden, zero-boundary fallback, StrictMode, and nested boundaries.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import * as HelmxUi from '../src/index.js'
import { KeepAliveBoundary, useKeepAliveBoundary, useKeepAliveCleanup } from '../src/index.js'
import { actRender, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

function CleanupNode({ name, events, shouldThrow = false }: { name: string; events: string[]; shouldThrow?: boolean }) {
  useKeepAliveCleanup(() => {
    events.push(`cleanup:${name}`)
    if (shouldThrow) throw new Error(`boom:${name}`)
  })
  return <span>{name}</span>
}

describe('KeepAliveBoundary & hooks', () => {
  test('registers KeepAliveBoundary hooks in UI_SHARED_EXPORTS and keeps context internal', () => {
    const shared = UI_SHARED_EXPORTS as readonly string[]
    for (const sym of ['KeepAliveBoundary', 'useKeepAliveBoundary', 'useKeepAliveCleanup'] as const) {
      assert.ok(shared.includes(sym) && typeof (HelmxUi as Record<string, unknown>)[sym] === 'function')
    }
    assert.equal(shared.includes('KeepAliveBoundaryContext'), false)
    assert.equal('KeepAliveBoundaryContext' in HelmxUi, false)
  })

  test('renders safely via SSR renderToString', () => {
    function Child() {
      const boundary = useKeepAliveBoundary()
      useKeepAliveCleanup(() => {})
      return <span>{boundary !== null ? `hidden:${String(boundary.isHidden())}` : 'none'}</span>
    }
    assert.ok(renderToString(<KeepAliveBoundary active><Child /></KeepAliveBoundary>).includes('hidden:false'))
    const hidden = renderToString(<KeepAliveBoundary active={false}><Child /></KeepAliveBoundary>)
    assert.ok(typeof hidden === 'string' && !hidden.includes('hidden:false'))
  })

  test('preserves imperative resources across hide -> show cycles and uses latest cleanup closure', async () => {
    const events: string[] = [], hiddenObs: boolean[] = []
    function ResourceChild({ tag }: { tag: string }) {
      const b = useKeepAliveBoundary()
      useKeepAliveCleanup(() => events.push(`cleanup:${tag}`))
      React.useEffect(() => () => void hiddenObs.push(b?.isHidden() ?? false), [b])
      return <div data-testid="child">{tag}</div>
    }
    const tree = (active: boolean, tag: string) => <KeepAliveBoundary active={active}><ResourceChild tag={tag} /></KeepAliveBoundary>
    await withMountedRoot(tree(true, 'v1'), async ({ rerender, unmount }) => {
      assert.deepEqual(events, [])
      await rerender(tree(true, 'v2')); assert.deepEqual(events, [])
      await rerender(tree(false, 'v2')); assert.deepEqual(events, []); assert.deepEqual(hiddenObs, [true])
      await rerender(tree(true, 'v2')); assert.deepEqual(events, [])
      await rerender(tree(true, 'v3')); await rerender(tree(false, 'v3'))
      assert.deepEqual(events, []); assert.deepEqual(hiddenObs, [true, true])
      await rerender(tree(true, 'v3')); assert.deepEqual(events, [])
      await unmount(); assert.deepEqual(events, ['cleanup:v3'])
    })
  })

  test('invokes cleanup immediately on visible child unmount without double-run on boundary unmount', async () => {
    const events: string[] = []
    const tree = (show: boolean) => (
      <KeepAliveBoundary active>
        <CleanupNode name="keeper" events={events} />
        {show ? <CleanupNode name="ephemeral" events={events} /> : null}
      </KeepAliveBoundary>
    )
    await withMountedRoot(tree(true), async ({ rerender, unmount }) => {
      assert.deepEqual(events, [])
      await rerender(tree(false)); assert.deepEqual(events, ['cleanup:ephemeral'])
      await unmount(); assert.deepEqual(events, ['cleanup:ephemeral', 'cleanup:keeper'])
    })
  })

  test('sweeps children unmounted while hidden on wake with per-cleanup error isolation', async () => {
    const events: string[] = []
    const tree = (active: boolean, showDead: boolean) => (
      <KeepAliveBoundary active={active}>
        <CleanupNode name="survivor" events={events} />
        {showDead ? (<><CleanupNode name="throwing-dead" events={events} shouldThrow /><CleanupNode name="healthy-dead" events={events} /></>) : null}
      </KeepAliveBoundary>
    )
    await withMountedRoot(tree(true, true), async ({ rerender, unmount }) => {
      await rerender(tree(false, true)); await rerender(tree(false, false)); assert.deepEqual(events, [])
      await rerender(tree(true, false)); assert.deepEqual(events, ['cleanup:throwing-dead', 'cleanup:healthy-dead'])
      await unmount(); assert.deepEqual(events, ['cleanup:throwing-dead', 'cleanup:healthy-dead', 'cleanup:survivor'])
    })
  })

  test('unmounting KeepAliveBoundary while hidden runs every cleanup with error isolation', async () => {
    const events: string[] = []
    const tree = (active: boolean, mounted: boolean) => mounted ? (
      <KeepAliveBoundary active={active}>
        <CleanupNode name="first" events={events} shouldThrow />
        <CleanupNode name="second" events={events} />
        <CleanupNode name="third" events={events} />
      </KeepAliveBoundary>
    ) : null
    await withMountedRoot(tree(true, true)!, async ({ rerender }) => {
      await rerender(tree(false, true)!); assert.deepEqual(events, [])
      await rerender(<>{tree(false, false)}</>)
      assert.deepEqual(events, ['cleanup:first', 'cleanup:second', 'cleanup:third'])
    })
  })

  test('useKeepAliveCleanup works cleanly without an enclosing KeepAliveBoundary', async () => {
    const events: string[] = []
    let obs: ReturnType<typeof useKeepAliveBoundary> = undefined as never
    function Standalone({ v }: { v: number }) {
      obs = useKeepAliveBoundary()
      useKeepAliveCleanup(() => events.push(`standalone:v${v}`))
      return <span>{v}</span>
    }
    await withMountedRoot(<Standalone v={1} />, async ({ rerender }) => {
      assert.equal(obs, null); assert.deepEqual(events, [])
      await rerender(<Standalone v={2} />); assert.deepEqual(events, [])
      await rerender(<></>); assert.deepEqual(events, ['standalone:v2'])
    })
  })

  test('handles React StrictMode double-invoke cleanly across mount, hide, and hidden unmount', async () => {
    let calls = 0, setActiveFn!: (a: boolean) => void, setMountedFn!: (m: boolean) => void
    function StrictChild() { useKeepAliveCleanup(() => { calls += 1 }); return <span>strict</span> }
    function Harness() {
      const [active, setActive] = React.useState(true)
      const [mounted, setMounted] = React.useState(true)
      setActiveFn = setActive; setMountedFn = setMounted
      return mounted ? <KeepAliveBoundary active={active}><StrictChild /></KeepAliveBoundary> : null
    }
    await withMountedRoot(<React.StrictMode><Harness /></React.StrictMode>, async () => {
      const base = calls
      assert.equal(base, 1)
      await actRender(() => setActiveFn(false)); assert.equal(calls, base)
      await actRender(() => setMountedFn(false)); assert.equal(calls, base + 1)
    })
  })

  test('composes nested KeepAliveBoundary instances cleanly when outer hides and unmounts while hidden', async () => {
    const events: string[] = []
    const tree = (outerActive: boolean, outerMounted: boolean) => outerMounted
      ? <KeepAliveBoundary active={outerActive}><KeepAliveBoundary active><CleanupNode name="deep" events={events} /></KeepAliveBoundary></KeepAliveBoundary>
      : <></>
    await withMountedRoot(tree(true, true), async ({ rerender }) => {
      for (const a of [false, true, false]) { await rerender(tree(a, true)); assert.deepEqual(events, []) }
      await rerender(tree(false, false)); assert.deepEqual(events, ['cleanup:deep'])
    })
  })
})

test('visible subscriptions release on Activity hide, pagehide and teardown, and reconcile once on wake', async () => {
  const signals: AbortSignal[] = []
  const subscribe = (signal: AbortSignal) => { signals.push(signal) }
  function Reader({ active }: { active: boolean }) {
    HelmxUi.useVisibleSubscription({ active, subscribe })
    return null
  }
  const tree = (visible: boolean, active = true) => <KeepAliveBoundary active={visible}><Reader active={active} /></KeepAliveBoundary>
  await withMountedRoot(tree(true), async ({ rerender, unmount }) => {
    assert.equal(signals.length, 1)
    window.dispatchEvent(new Event('pagehide'))
    assert.ok(signals[0]?.aborted)
    window.dispatchEvent(new Event('pageshow'))
    document.dispatchEvent(new Event('visibilitychange'))
    assert.equal(signals.length, 2)
    await rerender(tree(false))
    assert.ok(signals[1]?.aborted)
    window.dispatchEvent(new Event('pageshow'))
    await rerender(tree(true, false))
    assert.equal(signals.length, 2)
    await rerender(tree(true))
    assert.equal(signals.length, 3)
    await unmount()
    assert.ok(signals[2]?.aborted)
  })
})
