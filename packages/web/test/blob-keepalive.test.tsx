/**
 * Blob keep-alive & `useBlobResource` lifecycle tests under `@helmx/ui` `<KeepAliveBoundary>`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import { KeepAliveBoundary } from '@helmx/ui'
import { flushMacrotask, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import type { ImagePreviewSourceItem } from '../src/conversation/use-image-preview-urls.js'
import type { BlobResourceState } from '../src/conversation/preview-modal/use-blob-resource.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })

const { useRefreshablePreviewBlobLoad } = await import('../src/conversation/preview-modal/use-preview-blob-load.js')
const { useBlobResource } = await import('../src/conversation/preview-modal/use-blob-resource.js')
const { useKeepAliveBlobUrl } = await import('../src/conversation/use-keep-alive-blob-url.js')
const { useLocalFilePreviewUrls } = await import('../src/conversation/use-image-preview-urls.js')
const { AttachmentChips } = await import('../src/conversation/TimelineAttachmentChips.js')
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { WorkbenchSurfaceBody } = await import('../src/conversation/WorkbenchView.js')
const { makeTestStore } = await import('./helpers/store.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const flush = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await flushMacrotask(0)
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
    const url = `blob:keepalive-test-${++seq}`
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

describe('blob keep-alive hooks & consumers', () => {
  let urlSpy: ReturnType<typeof installObjectUrlSpy>

  beforeEach(() => {
    urlSpy = installObjectUrlSpy()
  })

  afterEach(() => {
    urlSpy.restore()
  })

  test('useRefreshablePreviewBlobLoad preserves loaded Blob URL across hide -> show without revoke or re-fetch, and revokes on resetKey change and hidden boundary unmount', async () => {
    const phases: string[] = []
    let fetchCount = 0
    let setActive!: (v: boolean) => void
    let setResetKey!: (v: string) => void
    let setMounted!: (v: boolean) => void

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
      const [active, setA] = useState(true)
      const [resetKey, setK] = useState('file:a.md')
      const [mounted, setM] = useState(true)
      setActive = setA
      setResetKey = setK
      setMounted = setM
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <PreviewProbe resetKey={resetKey} />
        </KeepAliveBoundary>
      )
    }

    await withMountedRoot(<Harness />, async ({ host }) => {
      await flush()

      assert.equal(fetchCount, 1)
      assert.equal(urlSpy.created.length, 1)
      assert.deepEqual(urlSpy.revoked, [])
      const firstUrl = urlSpy.created[0]!
      const urlOf = () => host.querySelector('[data-testid="preview"]')?.getAttribute('data-url')
      assert.equal(urlOf(), firstUrl)

      const phasesBeforeHide = phases.length
      act(() => setActive(false))
      await flush()
      assert.deepEqual(urlSpy.revoked, [])
      assert.deepEqual(urlSpy.active(), [firstUrl])

      act(() => setActive(true))
      await flush()
      assert.equal(fetchCount, 1)
      assert.deepEqual(urlSpy.revoked, [])
      assert.deepEqual(urlSpy.active(), [firstUrl])
      assert.equal(
        phases.slice(phasesBeforeHide).some((entry) => entry.endsWith(':loading')),
        false,
      )
      assert.equal(urlOf(), firstUrl)

      act(() => setResetKey('file:b.md'))
      await flush()
      assert.equal(fetchCount, 2)
      const secondUrl = urlSpy.created[1]!
      assert.deepEqual(urlSpy.revoked, [firstUrl])
      assert.deepEqual(urlSpy.active(), [secondUrl])
      assert.equal(urlOf(), secondUrl)

      act(() => setActive(false))
      await flush()
      assert.deepEqual(urlSpy.active(), [secondUrl])

      act(() => setMounted(false))
      await flush()
      assert.deepEqual(urlSpy.revoked, [firstUrl, secondUrl])
      assert.deepEqual(urlSpy.active(), [])
    })
  })

  test('useRefreshablePreviewBlobLoad aborts in-flight fetch on hide and reloads cleanly on wake', async () => {
    const firstDeferred = deferred<Blob>()
    const signals: AbortSignal[] = []
    let fetchCount = 0
    let setActive!: (v: boolean) => void
    let setMounted!: (v: boolean) => void

    function PreviewProbe() {
      const { state } = useRefreshablePreviewBlobLoad('file:slow.png', (signal) => {
        fetchCount += 1
        signals.push(signal)
        return fetchCount === 1
          ? firstDeferred.promise
          : Promise.resolve(new Blob(['png-bytes'], { type: 'image/png' }))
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
      const [active, setA] = useState(true)
      const [mounted, setM] = useState(true)
      setActive = setA
      setMounted = setM
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <PreviewProbe />
        </KeepAliveBoundary>
      )
    }

    await withMountedRoot(<Harness />, async ({ host }) => {
      assert.equal(fetchCount, 1)
      assert.equal(signals[0]!.aborted, false)

      act(() => setActive(false))
      assert.equal(signals[0]!.aborted, true)

      firstDeferred.resolve(new Blob(['stale'], { type: 'image/png' }))
      await flush()
      assert.deepEqual(urlSpy.created, [])

      act(() => setActive(true))
      await flush()
      assert.equal(fetchCount, 2)
      const loadedUrl = urlSpy.created[0]!
      assert.equal(host.querySelector('[data-testid="slow-preview"]')?.getAttribute('data-url'), loadedUrl)

      act(() => setActive(false))
      act(() => setActive(true))
      await flush()
      assert.equal(fetchCount, 2)
      assert.deepEqual(urlSpy.active(), [loadedUrl])

      act(() => setActive(false))
      act(() => setMounted(false))
      assert.deepEqual(urlSpy.active(), [])
      assert.deepEqual(urlSpy.revoked, [loadedUrl])
    })
  })

  test('useKeepAliveBlobUrl preserves loaded URL across hide -> show, handles rejectEmpty, cacheKey change, and hidden unmount', async () => {
    let fetchCount = 0
    let returnEmpty = false
    let setActive!: (v: boolean) => void
    let setCacheKey!: (v: string) => void
    let setMounted!: (v: boolean) => void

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
      const [active, setA] = useState(true)
      const [cacheKey, setK] = useState('art-1')
      const [mounted, setM] = useState(true)
      setActive = setA
      setCacheKey = setK
      setMounted = setM
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <BlobProbe cacheKey={cacheKey} />
        </KeepAliveBoundary>
      )
    }

    await withMountedRoot(<Harness />, async ({ host }) => {
      await flush()

      assert.equal(fetchCount, 1)
      const url1 = urlSpy.created[0]!
      const probe = host.querySelector<HTMLElement>('[data-testid="blob-probe"]')!
      assert.equal(probe.getAttribute('data-url'), url1)
      assert.equal(probe.getAttribute('data-mime'), 'image/png')
      assert.equal(probe.getAttribute('data-loading'), 'false')

      act(() => setActive(false))
      await flush()
      assert.deepEqual(urlSpy.revoked, [])

      act(() => setActive(true))
      await flush()
      assert.equal(fetchCount, 1)
      assert.deepEqual(urlSpy.revoked, [])
      assert.deepEqual(urlSpy.active(), [url1])
      assert.equal(probe.getAttribute('data-url'), url1)

      returnEmpty = true
      act(() => setCacheKey('art-empty'))
      await flush()
      assert.equal(fetchCount, 2)
      assert.deepEqual(urlSpy.revoked, [url1])
      assert.deepEqual(urlSpy.active(), [])
      assert.equal(probe.getAttribute('data-url'), '')

      returnEmpty = false
      act(() => setCacheKey('art-2'))
      await flush()
      assert.equal(fetchCount, 3)
      const url2 = urlSpy.created[1]!
      assert.deepEqual(urlSpy.active(), [url2])

      act(() => setActive(false))
      act(() => setMounted(false))
      assert.deepEqual(urlSpy.revoked, [url1, url2])
      assert.deepEqual(urlSpy.active(), [])
    })
  })

  test('AttachmentChips, MarkdownView inline media, and WorkbenchView ArtifactThumb keep blob URLs alive across KeepAliveBoundary hide -> show and revoke on hidden unmount', async () => {
    let artifactFetches = 0
    let workspaceFetches = 0
    const origIO = globalThis.IntersectionObserver
    globalThis.IntersectionObserver = class ImmediateIO {
      readonly root = null
      readonly rootMargin = ''
      readonly thresholds = [0]
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe(target: Element): void {
        this.cb(
          [{ isIntersecting: true, target } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        )
      }
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return []
      }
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
    const pngResp = () =>
      new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      })
    const conv7 = makeConversation(7, { title: 'Media Conv', cwd: '/repo', completionSeq: 0 })
    const store = makeTestStore({
      primaryTarget: { kind: 'conversation', conversationId: 7 },
      conversations: [conv7],
      conversationArtifacts: { 7: conv7Artifacts },
    })

    let setActive!: (v: boolean) => void
    let setMounted!: (v: boolean) => void
    function Harness() {
      const [active, setA] = useState(true)
      const [mounted, setM] = useState(true)
      setActive = setA
      setMounted = setM
      if (!mounted) return null
      return (
        <HostStoreProviders value={store}>
          <KeepAliveBoundary active={active}>
            <div className="timeline-scroll">
              <AttachmentChips
                conversationId={7}
                attachments={[{ id: 'att-img-1', name: 'photo.png', mimeType: 'image/png', size: 4 }]}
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
      await withFetchStub(
        async (input) => {
          const url = String(input)
          if (url.includes('/api/artifacts/')) {
            artifactFetches += 1
            return pngResp()
          }
          if (url.includes('/files/content')) {
            workspaceFetches += 1
            return pngResp()
          }
          if (url.includes('/artifacts')) return new Response(JSON.stringify(conv7Artifacts), { status: 200 })
          return new Response('{}', { status: 200 })
        },
        async () => {
          await withMountedRoot(<Harness />, async ({ host }) => {
            await waitForCondition(() => host.querySelectorAll('img[src^="blob:keepalive-test-"]').length === 4)
            const srcs = () => [...host.querySelectorAll<HTMLImageElement>('img')].map((img) => img.getAttribute('src'))
            const initialSrcs = srcs()
            assert.equal(artifactFetches, 3)
            assert.equal(workspaceFetches, 1)
            assert.equal(urlSpy.active().length, 4)
            assert.deepEqual(urlSpy.revoked, [])

            act(() => setActive(false))
            await flush()
            assert.deepEqual(urlSpy.revoked, [])

            act(() => setActive(true))
            await flush()
            assert.equal(artifactFetches, 3)
            assert.equal(workspaceFetches, 1)
            assert.deepEqual(srcs(), initialSrcs)
            assert.deepEqual(urlSpy.revoked, [])

            act(() => setActive(false))
            act(() => setMounted(false))
            assert.equal(urlSpy.active().length, 0)
            assert.equal(urlSpy.revoked.length, 4)
          })
        },
      )
    } finally {
      globalThis.IntersectionObserver = origIO
    }
  })

  test('useLocalFilePreviewUrls preserves draft attachment URLs across hide -> show, revokes removed items immediately, and revokes remaining on hidden boundary unmount', async () => {
    const fileA = new File(['aaa'], 'a.png', { type: 'image/png' })
    const fileB = new File(['bbb'], 'b.png', { type: 'image/png' })
    let setActive!: (v: boolean) => void
    let setItems!: (v: ReadonlyArray<ImagePreviewSourceItem>) => void
    let setMounted!: (v: boolean) => void
    let latestMap: ReadonlyMap<string, string> = new Map()

    function DraftProbe({ items }: { items: ReadonlyArray<ImagePreviewSourceItem> }) {
      latestMap = useLocalFilePreviewUrls(items)
      return <div data-testid="draft-urls" data-count={latestMap.size} />
    }

    function Harness() {
      const [active, setA] = useState(true)
      const [mounted, setM] = useState(true)
      const [items, setI] = useState<ReadonlyArray<ImagePreviewSourceItem>>([
        { key: 'a', file: fileA, mimeType: 'image/png' },
        { key: 'b', file: fileB, mimeType: 'image/png' },
      ])
      setActive = setA
      setItems = setI
      setMounted = setM
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <DraftProbe items={items} />
        </KeepAliveBoundary>
      )
    }

    await withMountedRoot(<Harness />, async () => {
      await flush()

      const urlA = latestMap.get('a')!
      const urlB = latestMap.get('b')!
      assert.ok(urlA.startsWith('blob:keepalive-test-'))
      assert.ok(urlB.startsWith('blob:keepalive-test-'))
      assert.deepEqual(urlSpy.revoked, [])

      act(() => setActive(false))
      await flush()
      assert.deepEqual(urlSpy.revoked, [])
      assert.deepEqual(urlSpy.active(), [urlA, urlB])

      act(() => setActive(true))
      await flush()
      assert.equal(latestMap.get('a'), urlA)
      assert.equal(latestMap.get('b'), urlB)
      assert.equal(urlSpy.created.length, 2)
      assert.deepEqual(urlSpy.revoked, [])

      act(() => setItems([{ key: 'b', file: fileB, mimeType: 'image/png' }]))
      await flush()
      assert.deepEqual(urlSpy.revoked, [urlA])
      assert.deepEqual(urlSpy.active(), [urlB])
      assert.equal(latestMap.has('a'), false)
      assert.equal(latestMap.get('b'), urlB)

      act(() => setActive(false))
      await flush()
      assert.deepEqual(urlSpy.active(), [urlB])

      act(() => setMounted(false))
      await flush()
      assert.deepEqual(urlSpy.revoked, [urlA, urlB])
      assert.deepEqual(urlSpy.active(), [])
    })
  })

  test('useBlobResource loads blob, creates object URL, aborts in-flight requests on key change, and revokes URL on unmount', async () => {
    const signals: AbortSignal[] = []
    const latest: { current: BlobResourceState } = { current: { status: 'idle' } }

    function Probe({ enabled, resourceKey }: { enabled: boolean; resourceKey: string }) {
      latest.current = useBlobResource(enabled, resourceKey, async (signal) => {
        signals.push(signal)
        return new Blob([resourceKey], { type: 'text/plain' })
      })
      return <span>{latest.current.status}</span>
    }

    await withMountedRoot(<Probe enabled resourceKey="a.txt" />, async ({ rerender }) => {
      assert.equal(latest.current.status, 'ready')
      if (latest.current.status === 'ready') assert.equal(latest.current.objectUrl, 'blob:keepalive-test-1')

      await rerender(<Probe enabled resourceKey="b.txt" />)
      assert.equal(signals[0]?.aborted, true)
      assert.deepEqual(urlSpy.revoked, ['blob:keepalive-test-1'])
    })
    assert.deepEqual(urlSpy.revoked, ['blob:keepalive-test-1', 'blob:keepalive-test-2'])
  })
})
