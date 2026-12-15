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
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makeTestStore } from './helpers/fixtures.js'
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
const { HostStoreProviders } = await import('./helpers/host-store.js')

const flush = async (rounds = 6) => { for (let i = 0; i < rounds; i += 1) await flushMacrotask(0) }

function installObjectUrlSpy() {
  const origCreate = URL.createObjectURL, origRevoke = URL.revokeObjectURL
  const created: string[] = [], revoked: string[] = [], live = new Set<string>()
  let seq = 0
  URL.createObjectURL = (() => { const u = `blob:keepalive-test-${++seq}`; created.push(u); live.add(u); return u }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((u: string) => { revoked.push(u); live.delete(u) }) as typeof URL.revokeObjectURL
  return { created, revoked, active: () => [...live], restore: () => { URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke } }
}

function makeKeepAliveHarness<T>(init: T, renderChild: (val: T) => React.ReactNode) {
  let setActive!: (v: boolean) => void
  let setMounted!: (v: boolean) => void
  let setVal!: (v: T) => void
  function Harness() {
    const [active, setA] = useState(true)
    const [mounted, setM] = useState(true)
    const [val, setV] = useState(init)
    setActive = setA; setMounted = setM; setVal = setV
    return mounted ? <KeepAliveBoundary active={active}>{renderChild(val)}</KeepAliveBoundary> : null
  }
  return { Harness, setActive: (v: boolean) => act(() => setActive(v)), setMounted: (v: boolean) => act(() => setMounted(v)), setVal: (v: T) => act(() => setVal(v)) }
}

describe('blob keep-alive hooks & consumers', () => {
  let urlSpy: ReturnType<typeof installObjectUrlSpy>
  beforeEach(() => { urlSpy = installObjectUrlSpy() })
  afterEach(() => { urlSpy.restore() })

  test('useRefreshablePreviewBlobLoad: preserves URL across hide->show, revokes on key change & unmount, aborts in-flight on hide and reloads on wake', async () => {
    const phases: string[] = []
    let fetchCount = 0
    function PreviewProbe({ resetKey }: { resetKey: string }) {
      const { state } = useRefreshablePreviewBlobLoad(resetKey, async () => {
        fetchCount += 1
        return new Blob([`payload:${resetKey}:${fetchCount}`], { type: 'text/plain' })
      })
      phases.push(`${resetKey}:${state.phase}`)
      return <div data-testid="preview" data-phase={state.phase} data-url={state.phase === 'loaded' ? state.blobUrl : ''} />
    }
    const h1 = makeKeepAliveHarness('file:a.md', (k) => <PreviewProbe resetKey={k} />)
    await withMountedRoot(<h1.Harness />, async ({ host }) => {
      await flush()
      const firstUrl = urlSpy.created[0]!
      const urlOf = () => host.querySelector('[data-testid="preview"]')?.getAttribute('data-url')
      assert.equal(fetchCount, 1)
      assert.ok(urlSpy.revoked.length === 0 && urlOf() === firstUrl)

      const phasesBeforeHide = phases.length
      h1.setActive(false); await flush()
      assert.deepEqual(urlSpy.active(), [firstUrl])
      h1.setActive(true); await flush()
      assert.equal(fetchCount, 1)
      assert.ok(urlSpy.revoked.length === 0 && urlOf() === firstUrl && !phases.slice(phasesBeforeHide).some((p) => p.endsWith(':loading')))

      h1.setVal('file:b.md'); await flush()
      const secondUrl = urlSpy.created[1]!
      assert.equal(fetchCount, 2)
      assert.equal(urlOf(), secondUrl)
      assert.deepEqual(urlSpy.revoked, [firstUrl])

      h1.setActive(false); await flush()
      h1.setMounted(false); await flush()
      assert.deepEqual(urlSpy.revoked, [firstUrl, secondUrl])
      assert.deepEqual(urlSpy.active(), [])
    })

    // In-flight abort on hide & reload on wake
    const firstDeferred = deferred<Blob>()
    const signals: AbortSignal[] = []
    let slowFetches = 0
    function SlowProbe() {
      const { state } = useRefreshablePreviewBlobLoad('file:slow.png', (signal) => {
        slowFetches += 1; signals.push(signal)
        return slowFetches === 1 ? firstDeferred.promise : Promise.resolve(new Blob(['png'], { type: 'image/png' }))
      })
      return <div data-testid="slow" data-url={state.phase === 'loaded' ? state.blobUrl : ''} />
    }
    const h2 = makeKeepAliveHarness(null, () => <SlowProbe />)
    const createdBefore = urlSpy.created.length
    await withMountedRoot(<h2.Harness />, async ({ host }) => {
      assert.equal(slowFetches, 1)
      assert.equal(signals[0]!.aborted, false)
      h2.setActive(false)
      assert.equal(signals[0]!.aborted, true)
      firstDeferred.resolve(new Blob(['stale'], { type: 'image/png' }))
      await flush()
      assert.equal(urlSpy.created.length, createdBefore)

      h2.setActive(true); await flush()
      const loadedUrl = urlSpy.created[createdBefore]!
      assert.equal(slowFetches, 2)
      assert.equal(host.querySelector('[data-testid="slow"]')?.getAttribute('data-url'), loadedUrl)
      h2.setActive(false); h2.setActive(true); await flush()
      assert.equal(slowFetches, 2)
      assert.ok(urlSpy.active().includes(loadedUrl))
      h2.setActive(false); h2.setMounted(false)
      assert.deepEqual(urlSpy.active(), [])
    })
  })

  test('useKeepAliveBlobUrl, useLocalFilePreviewUrls & useBlobResource lifecycle', async () => {
    // 1. useKeepAliveBlobUrl
    let fetches = 0, returnEmpty = false
    function BlobProbe({ cacheKey }: { cacheKey: string }) {
      const { url, mime, loading } = useKeepAliveBlobUrl(
        cacheKey,
        async () => { fetches += 1; return returnEmpty ? new Blob([], { type: 'image/png' }) : new Blob([`img:${cacheKey}`], { type: 'image/PNG' }) },
        { rejectEmpty: true },
      )
      return <div data-testid="bp" data-url={url ?? ''} data-mime={mime} data-loading={String(loading)} />
    }
    const h1 = makeKeepAliveHarness('art-1', (k) => <BlobProbe cacheKey={k} />)
    await withMountedRoot(<h1.Harness />, async ({ host }) => {
      await flush()
      const url1 = urlSpy.created[0]!
      const probe = host.querySelector<HTMLElement>('[data-testid="bp"]')!
      assert.deepEqual([fetches, probe.getAttribute('data-url'), probe.getAttribute('data-mime'), probe.getAttribute('data-loading')], [1, url1, 'image/png', 'false'])
      h1.setActive(false); await flush(); h1.setActive(true); await flush()
      assert.equal(fetches, 1)
      assert.ok(urlSpy.revoked.length === 0 && probe.getAttribute('data-url') === url1)

      returnEmpty = true; h1.setVal('art-empty'); await flush()
      assert.equal(fetches, 2)
      assert.ok(urlSpy.active().length === 0 && probe.getAttribute('data-url') === '')
      returnEmpty = false; h1.setVal('art-2'); await flush()
      const url2 = urlSpy.created[1]!
      assert.deepEqual(urlSpy.active(), [url2])
      h1.setActive(false); h1.setMounted(false)
      assert.deepEqual(urlSpy.revoked, [url1, url2])
    })

    // 2. useLocalFilePreviewUrls
    const fileA = new File(['aaa'], 'a.png', { type: 'image/png' })
    const fileB = new File(['bbb'], 'b.png', { type: 'image/png' })
    let latestMap: ReadonlyMap<string, string> = new Map()
    function DraftProbe({ items }: { items: ReadonlyArray<ImagePreviewSourceItem> }) {
      latestMap = useLocalFilePreviewUrls(items)
      return <div data-count={latestMap.size} />
    }
    const h2 = makeKeepAliveHarness<ReadonlyArray<ImagePreviewSourceItem>>([{ key: 'a', file: fileA, mimeType: 'image/png' }, { key: 'b', file: fileB, mimeType: 'image/png' }], (items) => <DraftProbe items={items} />)
    await withMountedRoot(<h2.Harness />, async () => {
      await flush()
      const urlA = latestMap.get('a')!, urlB = latestMap.get('b')!
      assert.ok(urlA.startsWith('blob:keepalive-test-') && urlB.startsWith('blob:keepalive-test-'))
      h2.setActive(false); await flush(); h2.setActive(true); await flush()
      assert.deepEqual(urlSpy.active(), [urlA, urlB])
      h2.setVal([{ key: 'b', file: fileB, mimeType: 'image/png' }]); await flush()
      assert.ok(!latestMap.has('a') && latestMap.get('b') === urlB && urlSpy.active().length === 1)
      h2.setActive(false); await flush(); h2.setMounted(false); await flush()
      assert.deepEqual(urlSpy.active(), [])
    })

    // 3. useBlobResource
    const signals: AbortSignal[] = []
    const latest: { current: BlobResourceState } = { current: { status: 'idle' } }
    function ResProbe({ enabled, resourceKey }: { enabled: boolean; resourceKey: string }) {
      latest.current = useBlobResource(enabled, resourceKey, async (s) => { signals.push(s); return new Blob([resourceKey], { type: 'text/plain' }) })
      return <span>{latest.current.status}</span>
    }
    const beforeCount = urlSpy.created.length
    await withMountedRoot(<ResProbe enabled resourceKey="a.txt" />, async ({ rerender }) => {
      assert.equal(latest.current.status, 'ready')
      const u1 = urlSpy.created[beforeCount]!
      if (latest.current.status === 'ready') assert.equal(latest.current.objectUrl, u1)
      await rerender(<ResProbe enabled resourceKey="b.txt" />)
      assert.ok(signals[0]?.aborted && urlSpy.revoked.includes(u1))
    })
    assert.deepEqual(urlSpy.active(), [])
  })

  test('AttachmentChips, MarkdownView inline media, and WorkbenchView ArtifactThumb keep blob URLs alive across hide->show and revoke on unmount', async () => {
    let artifactFetches = 0, workspaceFetches = 0
    const origIO = globalThis.IntersectionObserver
    globalThis.IntersectionObserver = class {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe(target: Element) { this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver) }
      unobserve() {}
      disconnect() {}
      takeRecords() { return [] }
    } as unknown as typeof IntersectionObserver

    const conv7Artifacts = [{ id: 'art-wb-thumb-1', conversationId: 7, kind: 'registered' as const, name: 'chart.png', path: 'artifacts/7/chart.png', mimeType: 'image/png', size: 4, createdAt: 1767225600000 }]
    const pngResp = () => new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } })
    const conv7 = makeConversation(7, { title: 'Media Conv', cwd: '/repo', completionSeq: 0 })
    const store = makeTestStore({ primaryTarget: { kind: 'conversation', conversationId: 7 }, conversations: [conv7], conversationArtifacts: { 7: conv7Artifacts } })
    const h = makeKeepAliveHarness(null, () => (
      <div className="timeline-scroll">
        <AttachmentChips conversationId={7} attachments={[{ id: 'att-img-1', name: 'photo.png', mimeType: 'image/png', size: 4 }]} />
        <MarkdownView conversationId={7} text={'![inline-art](artifact:art-inline-1)\n\n![ws-img](docs/diagram.png)'} />
        <WorkbenchSurfaceBody conversationId={7} conversation={conv7} activeTab="artifacts" tabs={[{ id: 'artifacts', label: 'Artifacts', order: 20, count: 1, tone: 'neutral' }]} showFooter={false} />
      </div>
    ))
    try {
      await withFetchStub(async (input) => {
        const url = String(input)
        if (url.includes('/api/artifacts/')) { artifactFetches += 1; return pngResp() }
        if (url.includes('/files/content')) { workspaceFetches += 1; return pngResp() }
        return url.includes('/artifacts') ? jsonOk(conv7Artifacts) : jsonOk({})
      }, async () => {
        await withMountedRoot(<HostStoreProviders value={store}><h.Harness /></HostStoreProviders>, async ({ host }) => {
          await waitForCondition(() => host.querySelectorAll('img[src^="blob:keepalive-test-"]').length === 4)
          const srcs = () => [...host.querySelectorAll<HTMLImageElement>('img')].map((img) => img.getAttribute('src'))
          const initialSrcs = srcs()
          assert.deepEqual([artifactFetches, workspaceFetches, urlSpy.active().length, urlSpy.revoked.length], [3, 1, 4, 0])
          h.setActive(false); await flush(); assert.deepEqual(urlSpy.revoked, [])
          h.setActive(true); await flush()
          assert.deepEqual([artifactFetches, workspaceFetches, srcs(), urlSpy.revoked], [3, 1, initialSrcs, []])
          h.setActive(false); h.setMounted(false)
          assert.deepEqual([urlSpy.active().length, urlSpy.revoked.length], [0, 4])
        })
      })
    } finally {
      globalThis.IntersectionObserver = origIO
    }
  })
})
