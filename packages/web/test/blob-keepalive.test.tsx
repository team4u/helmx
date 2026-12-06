/**
 * Tier 1 + Tier 2 Blob keep-alive lifecycle tests under `@helmx/ui` `<KeepAliveBoundary>`:
 * - `useRefreshablePreviewBlobLoad`: preserves loaded preview ObjectURL across `hidden -> visible`
 *   without revoking, flashing `loading`, or re-fetching; aborts in-flight fetch on hide and
 *   reloads cleanly on wake; deterministically revokes on `resetKey` change or hidden boundary unmount;
 * - `useKeepAliveBlobUrl`: preserves inline media ObjectURLs across `hidden -> visible` without
 *   revoking or re-fetching; handles `rejectEmpty`, `cacheKey` change, in-flight abort on hide,
 *   and deterministic teardown on hidden boundary unmount;
 * - Real consumers (`AttachmentChips`, `MarkdownView` inline media) preserve `blob:` `<img>` URLs
 *   across `<KeepAliveBoundary>` hide -> show and revoke deterministically on hidden unmount;
 * - `useLocalFilePreviewUrls`: preserves draft attachment preview URLs across `hidden -> visible`,
 *   still revokes removed items immediately, and revokes all remaining URLs on hidden boundary unmount.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import * as React from 'react'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { KeepAliveBoundary } from '@helmx/ui'
import { ensureHappyDom, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'

const TIMEOUT = { timeout: 60_000 } as const

ensureHappyDom()
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const { useRefreshablePreviewBlobLoad } = await import(
  '../src/conversation/preview-modal/use-preview-blob-load.js'
)
const { useKeepAliveBlobUrl } = await import('../src/conversation/use-keep-alive-blob-url.js')
import type { ImagePreviewSourceItem } from '../src/conversation/use-image-preview-urls.js'
const { useLocalFilePreviewUrls } = await import(
  '../src/conversation/use-image-preview-urls.js'
)
const { AttachmentChips } = await import('../src/conversation/TimelineAttachmentChips.js')
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { WorkbenchSurfaceBody } = await import('../src/conversation/WorkbenchView.js')
const { makeTestStore } = await import('./helpers/store.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const originalFetch = globalThis.fetch
const mountedRoots: Array<{ root: Root; host: HTMLElement }> = []

function mount(element: React.ReactElement): { host: HTMLElement; root: Root; unmount: () => void } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(element)
  })
  const entry = { root, host }
  mountedRoots.push(entry)
  return {
    host,
    root,
    unmount: () => {
      const idx = mountedRoots.indexOf(entry)
      if (idx !== -1) mountedRoots.splice(idx, 1)
      act(() => {
        root.unmount()
      })
      host.remove()
    },
  }
}

async function flush(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function installObjectUrlSpy(): {
  created: string[]
  revoked: string[]
  active: () => string[]
  restore: () => void
} {
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  const created: string[] = []
  const revoked: string[] = []
  const live = new Set<string>()
  let seq = 0
  URL.createObjectURL = (() => {
    seq += 1
    const url = `blob:keepalive-test-${seq}`
    created.push(url)
    live.add(url)
    return url
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((url: string) => {
    revoked.push(url)
    live.delete(url)
  }) as typeof URL.revokeObjectURL
  return {
    created,
    revoked,
    active: () => [...live],
    restore: () => {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    },
  }
}

describe('blob keep-alive hooks & consumers', TIMEOUT, () => {
  let urlSpy: ReturnType<typeof installObjectUrlSpy>

  beforeEach(() => {
    ensureHappyDom()
    urlSpy = installObjectUrlSpy()
  }, TIMEOUT)

  afterEach(() => {
    while (mountedRoots.length > 0) {
      const entry = mountedRoots.pop()!
      act(() => {
        entry.root.unmount()
      })
      entry.host.remove()
    }
    urlSpy.restore()
    globalThis.fetch = originalFetch
    resetHappyDom()
  }, TIMEOUT)

  test('useRefreshablePreviewBlobLoad preserves loaded Blob URL across hide -> show without revoke or re-fetch, and revokes on resetKey change and hidden boundary unmount', TIMEOUT, async () => {
    const phases: string[] = []
    let fetchCount = 0
    let setActiveFn!: (active: boolean) => void
    let setResetKeyFn!: (key: string) => void
    let setMountedFn!: (mounted: boolean) => void

    function PreviewProbe({ resetKey }: { resetKey: string }) {
      const { state } = useRefreshablePreviewBlobLoad(resetKey, async () => {
        fetchCount += 1
        return new Blob([`payload:${resetKey}:${fetchCount}`], { type: 'text/plain' })
      })
      phases.push(`${resetKey}:${state.phase}`)
      return (
        <div
          data-testid="preview"
          data-phase={state.phase}
          data-url={state.phase === 'loaded' ? state.blobUrl : ''}
        />
      )
    }

    function Harness() {
      const [active, setActive] = useState(true)
      const [resetKey, setResetKey] = useState('file:a.md')
      const [mounted, setMounted] = useState(true)
      setActiveFn = setActive
      setResetKeyFn = setResetKey
      setMountedFn = setMounted
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <PreviewProbe resetKey={resetKey} />
        </KeepAliveBoundary>
      )
    }

    const { host } = mount(<Harness />)
    await flush()

    assert.equal(fetchCount, 1)
    assert.equal(urlSpy.created.length, 1)
    assert.deepEqual(urlSpy.revoked, [])
    const firstUrl = urlSpy.created[0]!
    assert.equal(host.querySelector('[data-testid="preview"]')?.getAttribute('data-url'), firstUrl)

    // Hide boundary -> loaded ObjectURL must NOT be revoked
    const phasesBeforeHide = phases.length
    act(() => {
      setActiveFn(false)
    })
    await flush()
    assert.deepEqual(urlSpy.revoked, [], 'hiding KeepAliveBoundary must not revoke loaded preview ObjectURL')
    assert.deepEqual(urlSpy.active(), [firstUrl])

    // Wake boundary -> zero re-fetch, zero loading flash, exact same ObjectURL preserved
    act(() => {
      setActiveFn(true)
    })
    await flush()
    assert.equal(fetchCount, 1, 'waking KeepAliveBoundary must not re-fetch loaded preview blob')
    assert.deepEqual(urlSpy.revoked, [], 'waking must not revoke ObjectURL')
    assert.deepEqual(urlSpy.active(), [firstUrl])
    assert.equal(
      phases.slice(phasesBeforeHide).some((entry) => entry.endsWith(':loading')),
      false,
      'waking must not flash loading phase',
    )
    assert.equal(host.querySelector('[data-testid="preview"]')?.getAttribute('data-url'), firstUrl)

    // Changing resetKey while visible revokes old URL immediately and loads new URL
    act(() => {
      setResetKeyFn('file:b.md')
    })
    await flush()
    assert.equal(fetchCount, 2)
    assert.equal(urlSpy.created.length, 2)
    const secondUrl = urlSpy.created[1]!
    assert.deepEqual(urlSpy.revoked, [firstUrl], 'resetKey change revokes prior ObjectURL')
    assert.deepEqual(urlSpy.active(), [secondUrl])
    assert.equal(host.querySelector('[data-testid="preview"]')?.getAttribute('data-url'), secondUrl)

    // Hide then unmount boundary while hidden -> second URL is revoked deterministically
    act(() => {
      setActiveFn(false)
    })
    await flush()
    assert.deepEqual(urlSpy.active(), [secondUrl])

    act(() => {
      setMountedFn(false)
    })
    await flush()
    assert.deepEqual(urlSpy.revoked, [firstUrl, secondUrl], 'hidden boundary unmount revokes remaining ObjectURL once')
    assert.deepEqual(urlSpy.active(), [])
  })

  test('useRefreshablePreviewBlobLoad aborts in-flight fetch on hide and reloads cleanly on wake', TIMEOUT, async () => {
    const firstDeferred = deferred<Blob>()
    const signals: AbortSignal[] = []
    let fetchCount = 0
    let setActiveFn!: (active: boolean) => void
    let setMountedFn!: (mounted: boolean) => void

    function PreviewProbe() {
      const { state } = useRefreshablePreviewBlobLoad('file:slow.png', (signal) => {
        fetchCount += 1
        signals.push(signal)
        if (fetchCount === 1) return firstDeferred.promise
        return Promise.resolve(new Blob(['png-bytes'], { type: 'image/png' }))
      })
      return (
        <div
          data-testid="slow-preview"
          data-phase={state.phase}
          data-url={state.phase === 'loaded' ? state.blobUrl : ''}
        />
      )
    }

    function Harness() {
      const [active, setActive] = useState(true)
      const [mounted, setMounted] = useState(true)
      setActiveFn = setActive
      setMountedFn = setMounted
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <PreviewProbe />
        </KeepAliveBoundary>
      )
    }

    const { host } = mount(<Harness />)
    assert.equal(fetchCount, 1)
    assert.equal(signals[0]!.aborted, false)

    // Hide while first load is still in-flight -> abort first request
    act(() => {
      setActiveFn(false)
    })
    assert.equal(signals[0]!.aborted, true, 'hiding while in-flight aborts pending fetch')

    // Late resolution of aborted fetch must not create/leak an ObjectURL
    firstDeferred.resolve(new Blob(['stale'], { type: 'image/png' }))
    await flush()
    assert.deepEqual(urlSpy.created, [], 'stale aborted load must not create ObjectURL')

    // Wake -> performs a clean load (attempt 2)
    act(() => {
      setActiveFn(true)
    })
    await flush()
    assert.equal(fetchCount, 2)
    assert.equal(urlSpy.created.length, 1)
    const loadedUrl = urlSpy.created[0]!
    assert.equal(host.querySelector('[data-testid="slow-preview"]')?.getAttribute('data-url'), loadedUrl)

    // Subsequent hide -> show preserves attempt 2 without a 3rd fetch
    act(() => {
      setActiveFn(false)
    })
    act(() => {
      setActiveFn(true)
    })
    await flush()
    assert.equal(fetchCount, 2)
    assert.deepEqual(urlSpy.active(), [loadedUrl])

    // Unmount while hidden cleans up deterministically
    act(() => {
      setActiveFn(false)
    })
    act(() => {
      setMountedFn(false)
    })
    assert.deepEqual(urlSpy.active(), [])
    assert.deepEqual(urlSpy.revoked, [loadedUrl])
  })

  test('useKeepAliveBlobUrl preserves loaded URL across hide -> show, handles rejectEmpty, cacheKey change, and hidden unmount', TIMEOUT, async () => {
    let fetchCount = 0
    let returnEmpty = false
    let setActiveFn!: (active: boolean) => void
    let setCacheKeyFn!: (key: string) => void
    let setMountedFn!: (mounted: boolean) => void

    function BlobProbe({ cacheKey }: { cacheKey: string }) {
      const { url, mime, loading } = useKeepAliveBlobUrl(
        cacheKey,
        async () => {
          fetchCount += 1
          return returnEmpty
            ? new Blob([], { type: 'image/png' })
            : new Blob([`img:${cacheKey}`], { type: 'image/PNG' })
        },
        { rejectEmpty: true },
      )
      return (
        <div
          data-testid="blob-probe"
          data-url={url ?? ''}
          data-mime={mime}
          data-loading={String(loading)}
        />
      )
    }

    function Harness() {
      const [active, setActive] = useState(true)
      const [cacheKey, setCacheKey] = useState('art-1')
      const [mounted, setMounted] = useState(true)
      setActiveFn = setActive
      setCacheKeyFn = setCacheKey
      setMountedFn = setMounted
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <BlobProbe cacheKey={cacheKey} />
        </KeepAliveBoundary>
      )
    }

    const { host } = mount(<Harness />)
    await flush()

    assert.equal(fetchCount, 1)
    assert.equal(urlSpy.created.length, 1)
    const url1 = urlSpy.created[0]!
    const probe = host.querySelector<HTMLElement>('[data-testid="blob-probe"]')!
    assert.equal(probe.getAttribute('data-url'), url1)
    assert.equal(probe.getAttribute('data-mime'), 'image/png')
    assert.equal(probe.getAttribute('data-loading'), 'false')

    // Hide -> show preserves url1 with zero revoke and zero re-fetch
    act(() => {
      setActiveFn(false)
    })
    await flush()
    assert.deepEqual(urlSpy.revoked, [])

    act(() => {
      setActiveFn(true)
    })
    await flush()
    assert.equal(fetchCount, 1)
    assert.deepEqual(urlSpy.revoked, [])
    assert.deepEqual(urlSpy.active(), [url1])
    assert.equal(probe.getAttribute('data-url'), url1)

    // Empty blob with rejectEmpty=true revokes url1 and creates no new URL
    returnEmpty = true
    act(() => {
      setCacheKeyFn('art-empty')
    })
    await flush()
    assert.equal(fetchCount, 2)
    assert.deepEqual(urlSpy.revoked, [url1])
    assert.deepEqual(urlSpy.active(), [])
    assert.equal(probe.getAttribute('data-url'), '')

    // Switch to art-2 -> loads url2, then hide & unmount boundary revokes url2
    returnEmpty = false
    act(() => {
      setCacheKeyFn('art-2')
    })
    await flush()
    assert.equal(fetchCount, 3)
    const url2 = urlSpy.created[1]!
    assert.deepEqual(urlSpy.active(), [url2])

    act(() => {
      setActiveFn(false)
    })
    act(() => {
      setMountedFn(false)
    })
    assert.deepEqual(urlSpy.revoked, [url1, url2])
    assert.deepEqual(urlSpy.active(), [])
  })

  test('AttachmentChips, MarkdownView inline media, and WorkbenchView ArtifactThumb keep blob URLs alive across KeepAliveBoundary hide -> show and revoke on hidden unmount', TIMEOUT, async () => {
    let artifactFetches = 0
    let workspaceFetches = 0
    const origIntersectionObserver = globalThis.IntersectionObserver
    // Trigger LazyMount immediately in happy-dom
    globalThis.IntersectionObserver = class ImmediateIntersectionObserver {
      private cb: IntersectionObserverCallback
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb
      }
      observe(target: Element): void {
        this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
      }
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return []
      }
      readonly root = null
      readonly rootMargin = ''
      readonly thresholds = [0]
    } as unknown as typeof IntersectionObserver

    const conv7Artifacts = [
      {
        id: 'art-wb-thumb-1',
        conversationId: 7,
        kind: 'registered' as const,
        name: 'chart.png',
        path: 'artifacts/7/chart.png',
        mimeType: 'image/png',
        size: 4,
        createdAt: 1767225600000,
      },
    ]

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/artifacts/')) {
        artifactFetches += 1
        return new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        })
      }
      if (url.includes('/files/content')) {
        workspaceFetches += 1
        return new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        })
      }
      if (url.includes('/artifacts')) {
        return new Response(JSON.stringify(conv7Artifacts), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const conv7 = {
      id: 7,
      title: 'Media Conv',
      profileId: 'assistant',
      nodeId: 'local',
      cwd: '/repo',
      tags: [],
      status: 'idle',
      completionSeq: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    } as never

    const store = makeTestStore({
      primaryTarget: { kind: 'conversation', conversationId: 7 },
      conversations: [conv7],
      conversationArtifacts: {
        7: conv7Artifacts,
      },
    })

    let setActiveFn!: (active: boolean) => void
    let setMountedFn!: (mounted: boolean) => void

    function Harness() {
      const [active, setActive] = useState(true)
      const [mounted, setMounted] = useState(true)
      setActiveFn = setActive
      setMountedFn = setMounted
      if (!mounted) return null
      return (
        <HostStoreProviders value={store}>
          <KeepAliveBoundary active={active}>
            <div className="timeline-scroll">
              <AttachmentChips
                conversationId={7}
                attachments={[
                  {
                    id: 'att-img-1',
                    name: 'photo.png',
                    mimeType: 'image/png',
                    size: 4,
                  },
                ]}
              />
              <MarkdownView
                conversationId={7}
                text={'![inline-art](artifact:art-inline-1)\n\n![ws-img](docs/diagram.png)'}
              />
              <WorkbenchSurfaceBody
                conversationId={7}
                conversation={conv7}
                activeTab="artifacts"
                tabs={[{ id: 'artifacts', label: 'Artifacts', order: 20, count: 1, tone: 'neutral' }]}
                showFooter={false}
              />
            </div>
          </KeepAliveBoundary>
        </HostStoreProviders>
      )
    }

    try {
      const { host } = mount(<Harness />)
      await waitForCondition(() => host.querySelectorAll('img[src^="blob:keepalive-test-"]').length === 4)
      const initialSrcs = [...host.querySelectorAll<HTMLImageElement>('img')].map((img) => img.getAttribute('src'))
      assert.equal(artifactFetches, 3)
      assert.equal(workspaceFetches, 1)
      assert.equal(urlSpy.active().length, 4)
      assert.deepEqual(urlSpy.revoked, [])

      // Hide -> show preserves all 4 blob URLs with zero revoke and zero re-fetch
      act(() => {
        setActiveFn(false)
      })
      await flush()
      assert.deepEqual(urlSpy.revoked, [], 'hiding conversation boundary must not revoke inline image blob URLs')

      act(() => {
        setActiveFn(true)
      })
      await flush()
      assert.equal(artifactFetches, 3, 'waking must not re-fetch artifact images')
      assert.equal(workspaceFetches, 1, 'waking must not re-fetch workspace images')
      const afterSrcs = [...host.querySelectorAll<HTMLImageElement>('img')].map((img) => img.getAttribute('src'))
      assert.deepEqual(afterSrcs, initialSrcs, 'exact same blob URLs remain bound to <img> elements')
      assert.deepEqual(urlSpy.revoked, [])

      // Hide then unmount boundary -> all 4 blob URLs revoked deterministically
      act(() => {
        setActiveFn(false)
      })
      act(() => {
        setMountedFn(false)
      })
      assert.equal(urlSpy.active().length, 0, 'unmounting hidden boundary revokes all 4 blob URLs')
      assert.equal(urlSpy.revoked.length, 4)
    } finally {
      globalThis.IntersectionObserver = origIntersectionObserver
    }
  })

  test('useLocalFilePreviewUrls preserves draft attachment URLs across hide -> show, revokes removed items immediately, and revokes remaining on hidden boundary unmount', TIMEOUT, async () => {
    const fileA = new File(['aaa'], 'a.png', { type: 'image/png' })
    const fileB = new File(['bbb'], 'b.png', { type: 'image/png' })
    let setActiveFn!: (active: boolean) => void
    let setItemsFn!: (items: ReadonlyArray<ImagePreviewSourceItem>) => void
    let setMountedFn!: (mounted: boolean) => void
    let latestMap: ReadonlyMap<string, string> = new Map()

    function DraftProbe({ items }: { items: ReadonlyArray<ImagePreviewSourceItem> }) {
      const urls = useLocalFilePreviewUrls(items)
      latestMap = urls
      return <div data-testid="draft-urls" data-count={urls.size} />
    }

    function Harness() {
      const [active, setActive] = useState(true)
      const [mounted, setMounted] = useState(true)
      const [items, setItems] = useState<ReadonlyArray<ImagePreviewSourceItem>>([
        { key: 'a', file: fileA, mimeType: 'image/png' },
        { key: 'b', file: fileB, mimeType: 'image/png' },
      ])
      setActiveFn = setActive
      setItemsFn = setItems
      setMountedFn = setMounted
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <DraftProbe items={items} />
        </KeepAliveBoundary>
      )
    }

    mount(<Harness />)
    await flush()

    const urlA = latestMap.get('a')!
    const urlB = latestMap.get('b')!
    assert.ok(urlA.startsWith('blob:keepalive-test-'))
    assert.ok(urlB.startsWith('blob:keepalive-test-'))
    assert.deepEqual(urlSpy.revoked, [])

    // Hide -> show preserves both draft URLs without revoking or recreating
    act(() => {
      setActiveFn(false)
    })
    await flush()
    assert.deepEqual(urlSpy.revoked, [], 'hiding conversation tab must not revoke draft attachment preview URLs')
    assert.deepEqual(urlSpy.active(), [urlA, urlB])

    act(() => {
      setActiveFn(true)
    })
    await flush()
    assert.equal(latestMap.get('a'), urlA)
    assert.equal(latestMap.get('b'), urlB)
    assert.equal(urlSpy.created.length, 2, 'waking must not recreate draft preview URLs')
    assert.deepEqual(urlSpy.revoked, [])

    // Removing item 'a' while visible revokes urlA immediately while keeping urlB alive
    act(() => {
      setItemsFn([{ key: 'b', file: fileB, mimeType: 'image/png' }])
    })
    await flush()
    assert.deepEqual(urlSpy.revoked, [urlA], 'removing individual draft attachment revokes its URL immediately')
    assert.deepEqual(urlSpy.active(), [urlB])
    assert.equal(latestMap.has('a'), false)
    assert.equal(latestMap.get('b'), urlB)

    // Hide then unmount boundary while hidden -> urlB revoked deterministically
    act(() => {
      setActiveFn(false)
    })
    await flush()
    assert.deepEqual(urlSpy.active(), [urlB])

    act(() => {
      setMountedFn(false)
    })
    await flush()
    assert.deepEqual(urlSpy.revoked, [urlA, urlB], 'closing/evicting hidden conversation frame revokes remaining draft URLs')
    assert.deepEqual(urlSpy.active(), [])
  })
})
