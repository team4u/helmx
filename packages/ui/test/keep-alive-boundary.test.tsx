/**
 * Unit & DOM lifecycle tests for `@helmx/ui` `<KeepAliveBoundary>`,
 * `useKeepAliveBoundary`, and `useKeepAliveCleanup`:
 * - `UI_SHARED_EXPORTS` manifest parity & internal context encapsulation;
 * - Hide -> show preservation across repeated cycles (`active: true -> false -> true`);
 * - Visible child unmount invokes cleanup immediately once and unregisters;
 * - Hidden child unmounted while `active={false}` is swept on next wake (`active={true}`)
 *   while surviving siblings remain intact (with per-cleanup error isolation);
 * - Boundary unmount while hidden AND while visible invokes every remaining cleanup
 *   exactly once (no double-invoke, with per-cleanup error isolation);
 * - Zero-boundary fallback (`useKeepAliveBoundary() === null`, normal unmount teardown,
 *   latest closure ref);
 * - React `<StrictMode>` double-invoke safety & re-render stability;
 * - Nested `<KeepAliveBoundary>` composition and SSR `renderToString`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import * as HelmxUi from '../src/index.js'
import {
  KeepAliveBoundary,
  useKeepAliveBoundary,
  useKeepAliveCleanup,
} from '../src/index.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

const TIMEOUT = { timeout: 60_000 } as const

ensureHappyDom()

const mountedRoots: Array<{ root: Root; host: HTMLElement }> = []

function mount(node: React.ReactNode): { host: HTMLElement; root: Root } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(node)
  })
  const entry = { root, host }
  mountedRoots.push(entry)
  return entry
}

afterEach(() => {
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!
    act(() => {
      entry.root.unmount()
    })
    entry.host.remove()
  }
  resetHappyDom()
}, TIMEOUT)

describe('KeepAliveBoundary & hooks', () => {
  test('registers KeepAliveBoundary, useKeepAliveBoundary, and useKeepAliveCleanup in UI_SHARED_EXPORTS and keeps context internal', TIMEOUT, () => {
    const shared = UI_SHARED_EXPORTS as readonly string[]
    for (const symbol of ['KeepAliveBoundary', 'useKeepAliveBoundary', 'useKeepAliveCleanup'] as const) {
      assert.ok(shared.includes(symbol), `UI_SHARED_EXPORTS must include ${symbol}`)
      assert.equal(typeof (HelmxUi as Record<string, unknown>)[symbol], 'function')
    }
    assert.equal(shared.includes('KeepAliveBoundaryContext'), false)
    assert.equal('KeepAliveBoundaryContext' in HelmxUi, false)
  })

  test('renders safely via SSR renderToString', TIMEOUT, () => {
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
    // React 19 `<Activity mode="hidden">` defers hidden subtrees during SSR rather than emitting their HTML.
    assert.equal(typeof htmlHidden, 'string')
    assert.equal(htmlHidden.includes('hidden:false'), false)
  })

  test('preserves imperative resources across repeated hide -> show cycles and uses latest cleanup closure on unmount', TIMEOUT, () => {
    const events: string[] = []
    const hiddenObservations: boolean[] = []

    function ResourceChild({ tag }: { tag: string }) {
      const boundary = useKeepAliveBoundary()
      useKeepAliveCleanup(() => {
        events.push(`cleanup:${tag}`)
      })
      React.useEffect(() => {
        return () => {
          hiddenObservations.push(boundary?.isHidden() ?? false)
        }
      }, [boundary])
      return <div data-testid="child">{tag}</div>
    }

    let setActiveFn!: (active: boolean) => void
    let setTagFn!: (tag: string) => void

    function Harness() {
      const [active, setActive] = React.useState(true)
      const [tag, setTag] = React.useState('v1')
      setActiveFn = setActive
      setTagFn = setTag
      return (
        <KeepAliveBoundary active={active}>
          <ResourceChild tag={tag} />
        </KeepAliveBoundary>
      )
    }

    const { root } = mount(<Harness />)
    assert.deepEqual(events, [])

    // Re-render while visible must not invoke cleanup.
    act(() => {
      setTagFn('v2')
    })
    assert.deepEqual(events, [])

    // Cycle 1: hide -> show.
    act(() => {
      setActiveFn(false)
    })
    assert.deepEqual(events, [])
    assert.deepEqual(hiddenObservations, [true])

    act(() => {
      setActiveFn(true)
    })
    assert.deepEqual(events, [])

    // Update closure after wake and run Cycle 2: hide -> show.
    act(() => {
      setTagFn('v3')
    })
    act(() => {
      setActiveFn(false)
    })
    assert.deepEqual(events, [])
    assert.deepEqual(hiddenObservations, [true, true])

    act(() => {
      setActiveFn(true)
    })
    assert.deepEqual(events, [])

    // Unmount boundary while visible -> invokes latest closure ('v3') exactly once.
    act(() => {
      root.unmount()
    })
    assert.deepEqual(events, ['cleanup:v3'])
  })

  test('invokes cleanup immediately when a child unmounts while visible and does not double-run on boundary unmount', TIMEOUT, () => {
    const events: string[] = []
    let setShowChildFn!: (show: boolean) => void

    function Child({ name }: { name: string }) {
      useKeepAliveCleanup(() => {
        events.push(`cleanup:${name}`)
      })
      return <span>{name}</span>
    }

    function Harness() {
      const [showChild, setShowChild] = React.useState(true)
      setShowChildFn = setShowChild
      return (
        <KeepAliveBoundary active>
          <Child name="keeper" />
          {showChild ? <Child name="ephemeral" /> : null}
        </KeepAliveBoundary>
      )
    }

    const { root } = mount(<Harness />)
    assert.deepEqual(events, [])

    act(() => {
      setShowChildFn(false)
    })
    assert.deepEqual(events, ['cleanup:ephemeral'])

    act(() => {
      root.unmount()
    })
    assert.deepEqual(events, ['cleanup:ephemeral', 'cleanup:keeper'])
  })

  test('sweeps children that unmounted while hidden on wake without disturbing surviving siblings (and isolates throwing cleanups)', TIMEOUT, () => {
    const events: string[] = []
    let setActiveFn!: (active: boolean) => void
    let setShowDeadFn!: (show: boolean) => void

    function Survivor() {
      useKeepAliveCleanup(() => {
        events.push('cleanup:survivor')
      })
      return <span>survivor</span>
    }

    function ThrowingDead() {
      useKeepAliveCleanup(() => {
        events.push('cleanup:throwing-dead')
        throw new Error('simulated teardown error')
      })
      return <span>throwing-dead</span>
    }

    function HealthyDead() {
      useKeepAliveCleanup(() => {
        events.push('cleanup:healthy-dead')
      })
      return <span>healthy-dead</span>
    }

    function Harness() {
      const [active, setActive] = React.useState(true)
      const [showDead, setShowDead] = React.useState(true)
      setActiveFn = setActive
      setShowDeadFn = setShowDead
      return (
        <KeepAliveBoundary active={active}>
          <Survivor />
          {showDead ? (
            <>
              <ThrowingDead />
              <HealthyDead />
            </>
          ) : null}
        </KeepAliveBoundary>
      )
    }

    const { root } = mount(<Harness />)
    assert.deepEqual(events, [])

    // Hide boundary -> nothing cleaned up yet.
    act(() => {
      setActiveFn(false)
    })
    assert.deepEqual(events, [])

    // Remove dead children while hidden.
    act(() => {
      setShowDeadFn(false)
    })
    assert.deepEqual(events, [])

    // Wake boundary -> surviving child touches its registration; both dead children are swept despite error in the first.
    act(() => {
      setActiveFn(true)
    })
    assert.deepEqual(events, ['cleanup:throwing-dead', 'cleanup:healthy-dead'])

    // Unmount boundary -> only surviving child cleans up now (dead children never double-run).
    act(() => {
      root.unmount()
    })
    assert.deepEqual(events, ['cleanup:throwing-dead', 'cleanup:healthy-dead', 'cleanup:survivor'])
  })

  test('unmounting KeepAliveBoundary while hidden runs every remaining cleanup deterministically with error isolation', TIMEOUT, () => {
    const events: string[] = []
    let setActiveFn!: (active: boolean) => void
    let setMountedFn!: (mounted: boolean) => void

    function Resource({ name, shouldThrow = false }: { name: string; shouldThrow?: boolean }) {
      useKeepAliveCleanup(() => {
        events.push(`cleanup:${name}`)
        if (shouldThrow) {
          throw new Error(`boom:${name}`)
        }
      })
      return <span>{name}</span>
    }

    function Harness() {
      const [active, setActive] = React.useState(true)
      const [mounted, setMounted] = React.useState(true)
      setActiveFn = setActive
      setMountedFn = setMounted
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <Resource name="first" shouldThrow />
          <Resource name="second" />
          <Resource name="third" />
        </KeepAliveBoundary>
      )
    }

    mount(<Harness />)
    act(() => {
      setActiveFn(false)
    })
    assert.deepEqual(events, [])

    // Evict / close the hidden boundary (tab close, LRU eviction, plugin disable).
    act(() => {
      setMountedFn(false)
    })
    assert.deepEqual(events, ['cleanup:first', 'cleanup:second', 'cleanup:third'])
  })

  test('useKeepAliveCleanup works cleanly without an enclosing KeepAliveBoundary', TIMEOUT, () => {
    const events: string[] = []
    let observedBoundary: ReturnType<typeof useKeepAliveBoundary> = undefined as never
    let setVersionFn!: (v: number) => void
    let setShownFn!: (shown: boolean) => void

    function StandaloneChild({ version }: { version: number }) {
      observedBoundary = useKeepAliveBoundary()
      useKeepAliveCleanup(() => {
        events.push(`standalone:v${version}`)
      })
      return <span>{version}</span>
    }

    function Harness() {
      const [version, setVersion] = React.useState(1)
      const [shown, setShown] = React.useState(true)
      setVersionFn = setVersion
      setShownFn = setShown
      return shown ? <StandaloneChild version={version} /> : null
    }

    mount(<Harness />)
    assert.equal(observedBoundary, null)
    assert.deepEqual(events, [])

    act(() => {
      setVersionFn(2)
    })
    assert.deepEqual(events, [])

    act(() => {
      setShownFn(false)
    })
    assert.deepEqual(events, ['standalone:v2'])
  })

  test('handles React StrictMode double-invoke cleanly across mount, hide -> show, and hidden unmount', TIMEOUT, () => {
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

    mount(
      <React.StrictMode>
        <Harness />
      </React.StrictMode>,
    )
    // StrictMode runs setup -> simulated cleanup -> setup once on initial mount.
    const baselineCleanups = cleanupCalls
    assert.equal(baselineCleanups, 1)

    // Hide while mounted -> must NOT invoke cleanup.
    act(() => {
      setActiveFn(false)
    })
    assert.equal(cleanupCalls, baselineCleanups)

    // Unmount while hidden -> invokes cleanup exactly once more.
    act(() => {
      setMountedFn(false)
    })
    assert.equal(cleanupCalls, baselineCleanups + 1)
  })

  test('composes nested KeepAliveBoundary instances cleanly when outer hides and unmounts while hidden', TIMEOUT, () => {
    const events: string[] = []
    let setOuterActiveFn!: (active: boolean) => void
    let setOuterMountedFn!: (mounted: boolean) => void

    function DeepChild() {
      useKeepAliveCleanup(() => {
        events.push('cleanup:deep')
      })
      return <span>deep</span>
    }

    function Harness() {
      const [outerActive, setOuterActive] = React.useState(true)
      const [outerMounted, setOuterMounted] = React.useState(true)
      setOuterActiveFn = setOuterActive
      setOuterMountedFn = setOuterMounted
      if (!outerMounted) return null
      return (
        <KeepAliveBoundary active={outerActive}>
          <KeepAliveBoundary active>
            <DeepChild />
          </KeepAliveBoundary>
        </KeepAliveBoundary>
      )
    }

    mount(<Harness />)
    assert.deepEqual(events, [])

    // Hiding the outer boundary preserves inner resources instead of flushing them.
    act(() => {
      setOuterActiveFn(false)
    })
    assert.deepEqual(events, [])

    // Waking the outer boundary preserves inner resources.
    act(() => {
      setOuterActiveFn(true)
    })
    assert.deepEqual(events, [])

    // Hiding outer then unmounting outer tears down inner resources deterministically.
    act(() => {
      setOuterActiveFn(false)
    })
    assert.deepEqual(events, [])

    act(() => {
      setOuterMountedFn(false)
    })
    assert.deepEqual(events, ['cleanup:deep'])
  })
})
