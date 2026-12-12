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
import { actRender, ensureHappyDom, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

ensureHappyDom()

afterEach(() => {
  resetHappyDom()
})

function CleanupNode({
  name,
  events,
  shouldThrow = false,
}: {
  name: string
  events: string[]
  shouldThrow?: boolean
}) {
  useKeepAliveCleanup(() => {
    events.push(`cleanup:${name}`)
    if (shouldThrow) throw new Error(`boom:${name}`)
  })
  return <span>{name}</span>
}

describe('KeepAliveBoundary & hooks', () => {
  test('registers KeepAliveBoundary hooks in UI_SHARED_EXPORTS and keeps context internal', () => {
    const shared = UI_SHARED_EXPORTS as readonly string[]
    for (const symbol of ['KeepAliveBoundary', 'useKeepAliveBoundary', 'useKeepAliveCleanup'] as const) {
      assert.ok(shared.includes(symbol))
      assert.equal(typeof (HelmxUi as Record<string, unknown>)[symbol], 'function')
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

    const htmlVisible = renderToString(
      <KeepAliveBoundary active>
        <Child />
      </KeepAliveBoundary>,
    )
    assert.ok(htmlVisible.includes('hidden:false'))

    const htmlHidden = renderToString(
      <KeepAliveBoundary active={false}>
        <Child />
      </KeepAliveBoundary>,
    )
    assert.equal(typeof htmlHidden, 'string')
    assert.equal(htmlHidden.includes('hidden:false'), false)
  })

  test('preserves imperative resources across hide -> show cycles and uses latest cleanup closure', async () => {
    const events: string[] = []
    const hiddenObservations: boolean[] = []

    function ResourceChild({ tag }: { tag: string }) {
      const boundary = useKeepAliveBoundary()
      useKeepAliveCleanup(() => events.push(`cleanup:${tag}`))
      React.useEffect(() => () => void hiddenObservations.push(boundary?.isHidden() ?? false), [boundary])
      return <div data-testid="child">{tag}</div>
    }

    const tree = (active: boolean, tag: string) => (
      <KeepAliveBoundary active={active}>
        <ResourceChild tag={tag} />
      </KeepAliveBoundary>
    )

    await withMountedRoot(tree(true, 'v1'), async ({ rerender, unmount }) => {
      assert.deepEqual(events, [])
      await rerender(tree(true, 'v2'))
      assert.deepEqual(events, [])

      await rerender(tree(false, 'v2'))
      assert.deepEqual(events, [])
      assert.deepEqual(hiddenObservations, [true])

      await rerender(tree(true, 'v2'))
      assert.deepEqual(events, [])

      await rerender(tree(true, 'v3'))
      await rerender(tree(false, 'v3'))
      assert.deepEqual(events, [])
      assert.deepEqual(hiddenObservations, [true, true])

      await rerender(tree(true, 'v3'))
      assert.deepEqual(events, [])

      await unmount()
      assert.deepEqual(events, ['cleanup:v3'])
    })
  })

  test('invokes cleanup immediately on visible child unmount without double-run on boundary unmount', async () => {
    const events: string[] = []
    const tree = (showChild: boolean) => (
      <KeepAliveBoundary active>
        <CleanupNode name="keeper" events={events} />
        {showChild ? <CleanupNode name="ephemeral" events={events} /> : null}
      </KeepAliveBoundary>
    )

    await withMountedRoot(tree(true), async ({ rerender, unmount }) => {
      assert.deepEqual(events, [])
      await rerender(tree(false))
      assert.deepEqual(events, ['cleanup:ephemeral'])
      await unmount()
      assert.deepEqual(events, ['cleanup:ephemeral', 'cleanup:keeper'])
    })
  })

  test('sweeps children unmounted while hidden on wake with per-cleanup error isolation', async () => {
    const events: string[] = []
    const tree = (active: boolean, showDead: boolean) => (
      <KeepAliveBoundary active={active}>
        <CleanupNode name="survivor" events={events} />
        {showDead ? (
          <>
            <CleanupNode name="throwing-dead" events={events} shouldThrow />
            <CleanupNode name="healthy-dead" events={events} />
          </>
        ) : null}
      </KeepAliveBoundary>
    )

    await withMountedRoot(tree(true, true), async ({ rerender, unmount }) => {
      assert.deepEqual(events, [])
      await rerender(tree(false, true))
      assert.deepEqual(events, [])
      await rerender(tree(false, false))
      assert.deepEqual(events, [])
      await rerender(tree(true, false))
      assert.deepEqual(events, ['cleanup:throwing-dead', 'cleanup:healthy-dead'])
      await unmount()
      assert.deepEqual(events, ['cleanup:throwing-dead', 'cleanup:healthy-dead', 'cleanup:survivor'])
    })
  })

  test('unmounting KeepAliveBoundary while hidden runs every cleanup with error isolation', async () => {
    const events: string[] = []
    const tree = (active: boolean, mounted: boolean) =>
      mounted ? (
        <KeepAliveBoundary active={active}>
          <CleanupNode name="first" events={events} shouldThrow />
          <CleanupNode name="second" events={events} />
          <CleanupNode name="third" events={events} />
        </KeepAliveBoundary>
      ) : null

    await withMountedRoot(tree(true, true)!, async ({ rerender }) => {
      await rerender(tree(false, true)!)
      assert.deepEqual(events, [])
      await rerender(<>{tree(false, false)}</>)
      assert.deepEqual(events, ['cleanup:first', 'cleanup:second', 'cleanup:third'])
    })
  })

  test('useKeepAliveCleanup works cleanly without an enclosing KeepAliveBoundary', async () => {
    const events: string[] = []
    let observedBoundary: ReturnType<typeof useKeepAliveBoundary> = undefined as never

    function StandaloneChild({ version }: { version: number }) {
      observedBoundary = useKeepAliveBoundary()
      useKeepAliveCleanup(() => events.push(`standalone:v${version}`))
      return <span>{version}</span>
    }

    await withMountedRoot(<StandaloneChild version={1} />, async ({ rerender }) => {
      assert.equal(observedBoundary, null)
      assert.deepEqual(events, [])
      await rerender(<StandaloneChild version={2} />)
      assert.deepEqual(events, [])
      await rerender(<></>)
      assert.deepEqual(events, ['standalone:v2'])
    })
  })

  test('handles React StrictMode double-invoke cleanly across mount, hide, and hidden unmount', async () => {
    let cleanupCalls = 0
    let setActiveFn!: (active: boolean) => void
    let setMountedFn!: (mounted: boolean) => void

    function StrictChild() {
      useKeepAliveCleanup(() => {
        cleanupCalls += 1
      })
      return <span>strict</span>
    }

    function Harness() {
      const [active, setActive] = React.useState(true)
      const [mounted, setMounted] = React.useState(true)
      setActiveFn = setActive
      setMountedFn = setMounted
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <StrictChild />
        </KeepAliveBoundary>
      )
    }

    await withMountedRoot(
      <React.StrictMode>
        <Harness />
      </React.StrictMode>,
      async () => {
        const baselineCleanups = cleanupCalls
        assert.equal(baselineCleanups, 1)
        await actRender(() => setActiveFn(false))
        assert.equal(cleanupCalls, baselineCleanups)
        await actRender(() => setMountedFn(false))
        assert.equal(cleanupCalls, baselineCleanups + 1)
      },
    )
  })

  test('composes nested KeepAliveBoundary instances cleanly when outer hides and unmounts while hidden', async () => {
    const events: string[] = []
    const tree = (outerActive: boolean, outerMounted: boolean) =>
      outerMounted ? (
        <KeepAliveBoundary active={outerActive}>
          <KeepAliveBoundary active>
            <CleanupNode name="deep" events={events} />
          </KeepAliveBoundary>
        </KeepAliveBoundary>
      ) : (
        <></>
      )

    await withMountedRoot(tree(true, true), async ({ rerender }) => {
      assert.deepEqual(events, [])
      await rerender(tree(false, true))
      assert.deepEqual(events, [])
      await rerender(tree(true, true))
      assert.deepEqual(events, [])
      await rerender(tree(false, true))
      assert.deepEqual(events, [])
      await rerender(tree(false, false))
      assert.deepEqual(events, ['cleanup:deep'])
    })
  })
})
