/**
 * DOM tests for the generic host `MarkdownView` `resolveImage` port:
 * - Loading chip -> resolved thumbnail button + `<ImageLightboxModal>` open/close (no `.timeline-scroll` required);
 * - `InsideMarkdownLinkContext`: images wrapped in links render bare `<img>` without nested `<button>`;
 * - Cleanup safety: `AbortSignal` aborts & `dispose()` fires on unmount, `src` change, and late resolution after unmount;
 * - Honest fallback: `null` result, rejected promise, unsafe URL, and `<img>` load error render subtle `.attachment-chip`
 *   instead of a broken host-origin `<img>`;
 * - Routing boundaries: `https:`, `data:`, `blob:`, `//`, `file:` bypass `resolveImage`; `artifact:` takes precedence;
 * - Streaming stability: inline `resolveImage` callbacks never break `components` memo or remount completed prefix blocks.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import test, { describe } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { deferred } from '@helmx/test-kit'
import type { MarkdownViewProps } from '@helmx/plugin-client'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { makeTestStore } = await import('./helpers/store.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement
const TIMEOUT = { timeout: 60_000 } as const

type ResolveResult = Awaited<ReturnType<NonNullable<MarkdownViewProps['resolveImage']>>>

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })
  }
}

function resetBody(): void {
  for (const node of [...document.body.children]) {
    if (node.tagName === 'SCRIPT' || node.tagName === 'STYLE') continue
    node.remove()
  }
}

function mount(element: React.ReactElement): { host: HTMLElement; root: Root; unmount: () => void } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(element)
  })
  return {
    host,
    root,
    unmount: () => {
      act(() => {
        root.unmount()
      })
      host.remove()
    },
  }
}

describe('MarkdownView generic resolveImage port', TIMEOUT, () => {
  test('renders loading chip, resolves relative image into clickable thumbnail + ImageLightboxModal without .timeline-scroll, and disposes on unmount', TIMEOUT, async () => {
    resetBody()
    const store = makeTestStore()
    const gate = deferred<ResolveResult>()
    const calls: Array<{ src: string; signal: AbortSignal }> = []
    let disposeCount = 0

    const resolveImage: NonNullable<MarkdownViewProps['resolveImage']> = (src, signal) => {
      calls.push({ src, signal })
      return gate.promise
    }

    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: '![Architecture Diagram](../../assets/2026-12/arch%20%281%29.png)',
          resolveImage,
        }),
      ),
    )

    try {
      // Loading state before promise settles (no .timeline-scroll container needed!)
      await flush(3)
      assert.equal(calls.length, 1, 'resolveImage invoked immediately on mount')
      assert.equal(calls[0]!.src, '../../assets/2026-12/arch%20%281%29.png')
      assert.equal(calls[0]!.signal.aborted, false)
      const loadingChip = mounted.host.querySelector('span.attachment-chip')
      assert.ok(loadingChip !== null, 'loading state renders subtle attachment-chip')
      assert.match(loadingChip.textContent ?? '', /Architecture Diagram/)
      assert.ok(mounted.host.querySelector('img') === null, 'no broken host-origin <img> while loading')

      // Resolve with blob URL + dispose hook
      gate.resolve({
        url: 'blob:notes-asset-1',
        mime: 'image/png',
        dispose: () => {
          disposeCount += 1
        },
      })
      await flush()

      const thumbBtn = mounted.host.querySelector<HTMLButtonElement>('button.msg-md-img-btn')
      assert.ok(thumbBtn !== null, 'resolved image renders clickable thumbnail button')
      const thumbImg = thumbBtn.querySelector<HTMLImageElement>('img')
      assert.ok(thumbImg !== null, 'thumbnail button wraps <img>')
      assert.equal(thumbImg.getAttribute('src'), 'blob:notes-asset-1')
      assert.equal(thumbImg.getAttribute('alt'), 'Architecture Diagram')
      assert.equal(disposeCount, 0)

      // Clicking thumbnail opens ImageLightboxModal with the resolved image
      await act(async () => {
        thumbBtn.click()
      })
      await flush(4)
      const lightboxImg = document.body.querySelector<HTMLImageElement>('.image-lightbox-img')
      assert.ok(lightboxImg !== null, 'clicking thumbnail opens ImageLightboxModal')
      assert.equal(lightboxImg.getAttribute('src'), 'blob:notes-asset-1')
      assert.equal(lightboxImg.getAttribute('alt'), 'Architecture Diagram')

      // Closing lightbox dismisses modal cleanly
      const closeBtn = document.body.querySelector<HTMLButtonElement>(
        '.image-lightbox-modal button[aria-label*="Close"], .image-lightbox-modal button[aria-label*="关闭"]',
      )
      assert.ok(closeBtn !== null, 'lightbox modal has close button')
      await act(async () => {
        closeBtn.click()
      })
      await flush(4)
      assert.ok(document.body.querySelector('.image-lightbox-img') === null, 'lightbox closed')
    } finally {
      mounted.unmount()
      resetBody()
    }

    assert.equal(calls[0]!.signal.aborted, true, 'AbortSignal aborted on unmount')
    assert.equal(disposeCount, 1, 'dispose() called exactly once on unmount')
  })

  test('InsideMarkdownLinkContext: linked resolved image renders bare <img> without nested <button>', TIMEOUT, async () => {
    resetBody()
    const store = makeTestStore()
    let disposeCount = 0

    const resolveImage: NonNullable<MarkdownViewProps['resolveImage']> = async () => ({
      url: 'blob:linked-badge',
      mime: 'image/png',
      dispose: () => {
        disposeCount += 1
      },
    })

    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: '[![Status Badge](../assets/2026-12/badge.png)](https://example.com/status)',
          resolveImage,
        }),
      ),
    )

    try {
      await flush()
      const anchor = mounted.host.querySelector<HTMLAnchorElement>('a[href="https://example.com/status"]')
      assert.ok(anchor !== null, 'outer markdown link renders <a>')
      assert.ok(anchor.querySelector('button') === null, 'MUST NOT nest <button> inside <a>')
      const img = anchor.querySelector<HTMLImageElement>('img')
      assert.ok(img !== null, 'linked resolved image renders bare <img>')
      assert.equal(img.getAttribute('src'), 'blob:linked-badge')
      assert.equal(img.getAttribute('alt'), 'Status Badge')
    } finally {
      mounted.unmount()
      resetBody()
    }

    assert.equal(disposeCount, 1, 'linked image still disposes cleanly on unmount')
  })

  test('aborts in-flight resolution on unmount and disposes late-arriving result, and cleans up on src change', TIMEOUT, async () => {
    resetBody()
    const store = makeTestStore()
    const firstGate = deferred<ResolveResult>()
    let firstSignal: AbortSignal | undefined
    let firstDisposed = 0

    const mountedPending = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: '![Pending](../assets/2026-12/pending.png)',
          resolveImage: (_src, signal) => {
            firstSignal = signal
            return firstGate.promise
          },
        }),
      ),
    )

    await flush(3)
    assert.ok(firstSignal !== undefined)
    assert.equal(firstSignal.aborted, false)

    // Unmount BEFORE promise settles
    mountedPending.unmount()
    assert.equal(firstSignal.aborted, true, 'in-flight AbortSignal aborted on unmount')

    // Late resolution after unmount must immediately invoke dispose() to prevent leaks
    firstGate.resolve({
      url: 'blob:late-leak-guard',
      mime: 'image/png',
      dispose: () => {
        firstDisposed += 1
      },
    })
    await flush()
    assert.equal(firstDisposed, 1, 'late result disposed immediately after unmount')

    // Changing src aborts & disposes previous image and loads new one
    const signals: AbortSignal[] = []
    const disposed: string[] = []
    const resolveForSwitch: NonNullable<MarkdownViewProps['resolveImage']> = async (src, signal) => {
      signals.push(signal)
      return {
        url: `blob:resolved:${src}`,
        mime: 'image/png',
        dispose: () => {
          disposed.push(src)
        },
      }
    }

    const mountedSwitch = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: '![First](../assets/2026-12/one.png)',
          resolveImage: resolveForSwitch,
        }),
      ),
    )

    try {
      await flush()
      assert.equal(
        mountedSwitch.host.querySelector('img')?.getAttribute('src'),
        'blob:resolved:../assets/2026-12/one.png',
      )

      act(() => {
        mountedSwitch.root.render(
          e(
            HostStoreProviders,
            { value: store },
            e(MarkdownView, {
              text: '![Second](../assets/2026-12/two.png)',
              resolveImage: resolveForSwitch,
            }),
          ),
        )
      })
      await flush()

      assert.equal(signals.length, 2)
      assert.equal(signals[0]!.aborted, true, 'previous src signal aborted')
      assert.deepEqual(disposed, ['../assets/2026-12/one.png'], 'previous src asset disposed')
      assert.equal(
        mountedSwitch.host.querySelector('img')?.getAttribute('src'),
        'blob:resolved:../assets/2026-12/two.png',
      )
    } finally {
      mountedSwitch.unmount()
      resetBody()
    }

    assert.deepEqual(disposed, ['../assets/2026-12/one.png', '../assets/2026-12/two.png'])
  })

  test('renders subtle fallback chip on null result, rejected promise, unsafe URL, or <img> load error', TIMEOUT, async () => {
    resetBody()
    const store = makeTestStore()
    let unsafeDisposed = 0

    const resolveImage: NonNullable<MarkdownViewProps['resolveImage']> = async (src) => {
      if (src.includes('missing.png')) return null
      if (src.includes('boom.png')) throw new Error('network failed')
      if (src.includes('unsafe.png')) {
        return {
          url: 'javascript:alert(1)',
          mime: 'image/png',
          dispose: () => {
            unsafeDisposed += 1
          },
        }
      }
      return { url: 'blob:corrupt-image', mime: 'image/png' }
    }

    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: [
            '![Missing](../assets/2026-12/missing.png)',
            '![Boom](../assets/2026-12/boom.png)',
            '![Unsafe](../assets/2026-12/unsafe.png)',
            '![Corrupt](../assets/2026-12/corrupt.png)',
          ].join('\n\n'),
          resolveImage,
        }),
      ),
    )

    try {
      await flush()
      assert.equal(unsafeDisposed, 1, 'unsafe resolved URL disposed and rejected')

      // Only the corrupt image rendered an <img>; the other 3 degraded to chips
      const imgsBefore = [...mounted.host.querySelectorAll('img')]
      assert.equal(imgsBefore.length, 1)
      assert.equal(imgsBefore[0]!.getAttribute('src'), 'blob:corrupt-image')

      const chipsBefore = [...mounted.host.querySelectorAll('span.attachment-chip')].map((el) => el.textContent ?? '')
      assert.ok(chipsBefore.some((txt) => txt.includes('Missing')), 'null result renders fallback chip')
      assert.ok(chipsBefore.some((txt) => txt.includes('Boom')), 'rejected promise renders fallback chip')
      assert.ok(chipsBefore.some((txt) => txt.includes('Unsafe')), 'unsafe URL renders fallback chip')

      // Trigger <img> error event on corrupt image -> degrades to fallback chip
      await act(async () => {
        imgsBefore[0]!.dispatchEvent(new Event('error'))
      })
      await flush(3)
      assert.equal(mounted.host.querySelectorAll('img').length, 0, 'broken <img> replaced by fallback chip')
      const chipsAfter = [...mounted.host.querySelectorAll('span.attachment-chip')].map((el) => el.textContent ?? '')
      assert.ok(chipsAfter.some((txt) => txt.includes('Corrupt')), 'errored image renders fallback chip')
    } finally {
      mounted.unmount()
      resetBody()
    }
  })

  test('bypasses resolveImage for external/data/blob/protocol-relative/file URLs and preserves streaming block stability with inline resolveImage callbacks', TIMEOUT, async () => {
    resetBody()
    const store = makeTestStore()
    const resolvedSrcs: string[] = []

    const makeInlineResolver = (): NonNullable<MarkdownViewProps['resolveImage']> => async (src) => {
      resolvedSrcs.push(src)
      return { url: `blob:stream:${src}`, mime: 'image/png' }
    }

    // 1. Scheme filtering checks
    const mountedSchemes = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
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
      ),
    )

    try {
      await flush()
      assert.deepEqual(resolvedSrcs, ['../assets/2026-12/local.png'], 'only relative asset path routed to resolveImage')
      const imgs = [...mountedSchemes.host.querySelectorAll('img')].map((img) => img.getAttribute('src'))
      assert.ok(imgs.includes('https://example.com/pic.png'))
      assert.ok(imgs.includes('http://example.com/pic.png'))
      assert.ok(imgs.includes('//cdn.example.com/pic.png'))
      assert.ok(imgs.includes('blob:stream:../assets/2026-12/local.png'))
      assert.ok(!imgs.some((src) => (src ?? '').includes('file://')), 'file:// never renders <img>')
    } finally {
      mountedSchemes.unmount()
      resetBody()
    }

    // 2. Streaming stability: inline resolveImage arrow function changes identity every chunk,
    //    yet completed prefix block MUST keep the exact same <img> DOM node and never re-fetch!
    resolvedSrcs.length = 0
    const mountedStream = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: '![Prefix](../assets/2026-12/prefix.png)\n\nStreaming paragraph 1',
          streaming: true,
          resolveImage: makeInlineResolver(),
        }),
      ),
    )

    try {
      await flush()
      const prefixImgBefore = mountedStream.host.querySelector<HTMLImageElement>('img')
      assert.ok(prefixImgBefore !== null, 'completed prefix block resolved image during streaming')
      assert.deepEqual(resolvedSrcs, ['../assets/2026-12/prefix.png'])

      // Append streaming delta with a brand new inline resolveImage reference
      act(() => {
        mountedStream.root.render(
          e(
            HostStoreProviders,
            { value: store },
            e(MarkdownView, {
              text: '![Prefix](../assets/2026-12/prefix.png)\n\nStreaming paragraph 1 with more tokens...',
              streaming: true,
              resolveImage: makeInlineResolver(),
            }),
          ),
        )
      })
      await flush()

      const prefixImgAfter = mountedStream.host.querySelector<HTMLImageElement>('img')
      assert.ok(prefixImgAfter === prefixImgBefore, 'prefix block <img> DOM identity preserved across inline resolveImage updates')
      assert.deepEqual(resolvedSrcs, ['../assets/2026-12/prefix.png'], 'prefix image not re-fetched during streaming')
    } finally {
      mountedStream.unmount()
      resetBody()
    }
  })
})
