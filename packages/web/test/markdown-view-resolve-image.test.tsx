/**
 * DOM tests for the generic host `MarkdownView` `resolveImage` port.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { deferred } from '@helmx/test-kit'
import type { MarkdownViewProps } from '@helmx/plugin-client'
import { actClick, flushMacrotask, mountDomRoot, withMountedRoot } from './helpers/dom-harness.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const e = React.createElement

type ResolveResult = Awaited<ReturnType<NonNullable<MarkdownViewProps['resolveImage']>>>
const flush = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await flushMacrotask(0)
}
const mdEl = (store: ReturnType<typeof makeTestStore>, props: React.ComponentProps<typeof MarkdownView>) =>
  e(HostStoreProviders, { value: store }, e(MarkdownView, props))

describe('MarkdownView generic resolveImage port', () => {
  test('renders loading chip, resolves relative image into clickable thumbnail + ImageLightboxModal without .timeline-scroll, and disposes on unmount', async () => {
    const store = makeTestStore()
    const gate = deferred<ResolveResult>()
    const calls: Array<{ src: string; signal: AbortSignal }> = []
    let disposeCount = 0

    await withMountedRoot(
      mdEl(store, {
        text: '![Architecture Diagram](../../assets/2026-12/arch%20%281%29.png)',
        resolveImage: (src, signal) => {
          calls.push({ src, signal })
          return gate.promise
        },
      }),
      async ({ host }) => {
        await flush(3)
        assert.equal(calls.length, 1)
        assert.equal(calls[0]!.src, '../../assets/2026-12/arch%20%281%29.png')
        assert.equal(calls[0]!.signal.aborted, false)
        assert.match(host.querySelector('span.attachment-chip')?.textContent ?? '', /Architecture Diagram/)
        assert.ok(host.querySelector('img') === null)

        gate.resolve({ url: 'blob:notes-asset-1', mime: 'image/png', dispose: () => { disposeCount += 1 } })
        await flush()

        const thumbBtn = host.querySelector<HTMLButtonElement>('button.msg-md-img-btn')!
        const thumbImg = thumbBtn.querySelector<HTMLImageElement>('img')!
        assert.equal(thumbImg.getAttribute('src'), 'blob:notes-asset-1')
        assert.equal(thumbImg.getAttribute('alt'), 'Architecture Diagram')
        assert.equal(disposeCount, 0)

        await actClick(thumbBtn)
        await flush(4)
        const lightboxImg = document.body.querySelector<HTMLImageElement>('.image-lightbox-img')!
        assert.equal(lightboxImg.getAttribute('src'), 'blob:notes-asset-1')
        assert.equal(lightboxImg.getAttribute('alt'), 'Architecture Diagram')

        await actClick(
          document.body.querySelector<HTMLButtonElement>(
            '.image-lightbox-modal button[aria-label*="Close"], .image-lightbox-modal button[aria-label*="关闭"]',
          )!,
        )
        await flush(4)
        assert.ok(document.body.querySelector('.image-lightbox-img') === null)
      },
    )

    assert.equal(calls[0]!.signal.aborted, true)
    assert.equal(disposeCount, 1)
  })

  test('InsideMarkdownLinkContext: linked resolved image renders bare <img> without nested <button>', async () => {
    let disposeCount = 0
    await withMountedRoot(
      mdEl(makeTestStore(), {
        text: '[![Status Badge](../assets/2026-12/badge.png)](https://example.com/status)',
        resolveImage: async () =>
          ({ url: 'blob:linked-badge', mime: 'image/png', dispose: () => { disposeCount += 1 } }),
      }),
      async ({ host }) => {
        await flush()
        const anchor = host.querySelector<HTMLAnchorElement>('a[href="https://example.com/status"]')!
        assert.ok(anchor !== null && anchor.querySelector('button') === null)
        const img = anchor.querySelector<HTMLImageElement>('img')!
        assert.equal(img.getAttribute('src'), 'blob:linked-badge')
        assert.equal(img.getAttribute('alt'), 'Status Badge')
      },
    )
    assert.equal(disposeCount, 1)
  })

  test('aborts in-flight resolution on unmount and disposes late-arriving result, and cleans up on src change', async () => {
    const store = makeTestStore()
    const firstGate = deferred<ResolveResult>()
    let firstSignal: AbortSignal | undefined
    let firstDisposed = 0

    const pendingMount = await mountDomRoot(
      mdEl(store, {
        text: '![Pending](../assets/2026-12/pending.png)',
        resolveImage: (_src, signal) => {
          firstSignal = signal
          return firstGate.promise
        },
      }),
    )
    await flush(3)
    assert.equal(firstSignal?.aborted, false)
    pendingMount.unmount()
    assert.equal(firstSignal?.aborted, true)

    firstGate.resolve({ url: 'blob:late-leak-guard', mime: 'image/png', dispose: () => { firstDisposed += 1 } })
    await flush()
    assert.equal(firstDisposed, 1)

    const signals: AbortSignal[] = []
    const disposed: string[] = []
    const resolveForSwitch: NonNullable<MarkdownViewProps['resolveImage']> = async (src, signal) => {
      signals.push(signal)
      return { url: `blob:resolved:${src}`, mime: 'image/png', dispose: () => { disposed.push(src) } }
    }

    await withMountedRoot(
      mdEl(store, { text: '![First](../assets/2026-12/one.png)', resolveImage: resolveForSwitch }),
      async ({ host, rerender }) => {
        await flush()
        assert.equal(host.querySelector('img')?.getAttribute('src'), 'blob:resolved:../assets/2026-12/one.png')

        await rerender(mdEl(store, { text: '![Second](../assets/2026-12/two.png)', resolveImage: resolveForSwitch }))
        await flush()
        assert.equal(signals.length, 2)
        assert.equal(signals[0]!.aborted, true)
        assert.deepEqual(disposed, ['../assets/2026-12/one.png'])
        assert.equal(host.querySelector('img')?.getAttribute('src'), 'blob:resolved:../assets/2026-12/two.png')
      },
    )
    assert.deepEqual(disposed, ['../assets/2026-12/one.png', '../assets/2026-12/two.png'])
  })

  test('renders subtle fallback chip on null result, rejected promise, unsafe URL, or <img> load error', async () => {
    let unsafeDisposed = 0
    const resolveImage: NonNullable<MarkdownViewProps['resolveImage']> = async (src) => {
      if (src.includes('missing.png')) return null
      if (src.includes('boom.png')) throw new Error('network failed')
      if (src.includes('unsafe.png')) {
        return { url: 'javascript:alert(1)', mime: 'image/png', dispose: () => { unsafeDisposed += 1 } }
      }
      return { url: 'blob:corrupt-image', mime: 'image/png' }
    }

    await withMountedRoot(
      mdEl(makeTestStore(), {
        text: [
          '![Missing](../assets/2026-12/missing.png)',
          '![Boom](../assets/2026-12/boom.png)',
          '![Unsafe](../assets/2026-12/unsafe.png)',
          '![Corrupt](../assets/2026-12/corrupt.png)',
        ].join('\n\n'),
        resolveImage,
      }),
      async ({ host }) => {
        await flush()
        assert.equal(unsafeDisposed, 1)
        const imgs = [...host.querySelectorAll('img')]
        assert.equal(imgs.length, 1)
        assert.equal(imgs[0]!.getAttribute('src'), 'blob:corrupt-image')
        const chipTexts = () => [...host.querySelectorAll('span.attachment-chip')].map((el) => el.textContent ?? '')
        for (const label of ['Missing', 'Boom', 'Unsafe']) assert.ok(chipTexts().some((t) => t.includes(label)))

        await act(async () => imgs[0]!.dispatchEvent(new Event('error')))
        await flush(3)
        assert.equal(host.querySelectorAll('img').length, 0)
        assert.ok(chipTexts().some((t) => t.includes('Corrupt')))
      },
    )
  })

  test('bypasses resolveImage for external/data/blob/protocol-relative/file URLs and preserves streaming block stability with inline resolveImage callbacks', async () => {
    const store = makeTestStore()
    const resolvedSrcs: string[] = []
    const makeInlineResolver = (): NonNullable<MarkdownViewProps['resolveImage']> => async (src) => {
      resolvedSrcs.push(src)
      return { url: `blob:stream:${src}`, mime: 'image/png' }
    }

    await withMountedRoot(
      mdEl(store, {
        text: [
          '![Ext](https://example.com/pic.png)',
          '![Http](http://example.com/pic.png)',
          '![Data](data:image/png;base64,iVBORw0KGgo=)',
          '![Blob](blob:https://example.com/preexisting)',
          '![ProtoRel](//cdn.example.com/pic.png)',
          '![LocalFile](file:///etc/passwd)',
          '![Relative](../assets/2026-12/local.png)',
        ].join('\n\n'),
        resolveImage: makeInlineResolver(),
      }),
      async ({ host }) => {
        await flush()
        assert.deepEqual(resolvedSrcs, ['../assets/2026-12/local.png'])
        const imgs = [...host.querySelectorAll('img')].map((img) => img.getAttribute('src'))
        for (const expected of [
          'https://example.com/pic.png',
          'http://example.com/pic.png',
          '//cdn.example.com/pic.png',
          'blob:stream:../assets/2026-12/local.png',
        ]) {
          assert.ok(imgs.includes(expected))
        }
        assert.ok(!imgs.some((src) => (src ?? '').includes('file://')))
      },
    )

    resolvedSrcs.length = 0
    await withMountedRoot(
      mdEl(store, {
        text: '![Prefix](../assets/2026-12/prefix.png)\n\nStreaming paragraph 1',
        streaming: true,
        resolveImage: makeInlineResolver(),
      }),
      async ({ host, rerender }) => {
        await flush()
        const before = host.querySelector<HTMLImageElement>('img')!
        assert.ok(before !== null)
        assert.deepEqual(resolvedSrcs, ['../assets/2026-12/prefix.png'])

        await rerender(
          mdEl(store, {
            text: '![Prefix](../assets/2026-12/prefix.png)\n\nStreaming paragraph 1 with more tokens...',
            streaming: true,
            resolveImage: makeInlineResolver(),
          }),
        )
        await flush()
        assert.ok(host.querySelector<HTMLImageElement>('img') === before)
        assert.deepEqual(resolvedSrcs, ['../assets/2026-12/prefix.png'])
      },
    )
  })
})
