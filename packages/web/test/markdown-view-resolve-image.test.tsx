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
import { actClick, flushMacrotask, mountDomRoot } from './helpers/dom-harness.js'
import { withStoreRoot } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const e = React.createElement

type ResolveResult = Awaited<ReturnType<NonNullable<MarkdownViewProps['resolveImage']>>>
const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i += 1) await flushMacrotask(0) }

describe('MarkdownView generic resolveImage port', () => {
  test('loading chip -> thumbnail -> lightbox, linked bare <img>, unmount/src-change abort & dispose', async () => {
    const store = makeTestStore()
    const gate = deferred<ResolveResult>()
    const calls: Array<{ src: string; signal: AbortSignal }> = []
    let disposeCount = 0

    await withStoreRoot(store, e(MarkdownView, {
      text: '![Architecture Diagram](../../assets/2026-12/arch%20%281%29.png)',
      resolveImage: (src, signal) => { calls.push({ src, signal }); return gate.promise },
    }), async ({ host }) => {
      await flush(3)
      assert.ok(calls.length === 1 && calls[0]!.src === '../../assets/2026-12/arch%20%281%29.png' && !calls[0]!.signal.aborted)
      assert.ok(/Architecture Diagram/.test(host.querySelector('span.attachment-chip')?.textContent ?? '') && !host.querySelector('img'))

      gate.resolve({ url: 'blob:notes-asset-1', mime: 'image/png', dispose: () => { disposeCount += 1 } })
      await flush()
      const thumbBtn = host.querySelector<HTMLButtonElement>('button.msg-md-img-btn')!
      assert.deepEqual([thumbBtn.querySelector('img')?.getAttribute('src'), thumbBtn.querySelector('img')?.getAttribute('alt'), disposeCount], ['blob:notes-asset-1', 'Architecture Diagram', 0])

      await actClick(thumbBtn); await flush(4)
      const lbImg = document.body.querySelector<HTMLImageElement>('.image-lightbox-img')!
      assert.deepEqual([lbImg.getAttribute('src'), lbImg.getAttribute('alt')], ['blob:notes-asset-1', 'Architecture Diagram'])
      await actClick(document.body.querySelector<HTMLButtonElement>('.image-lightbox-modal button[aria-label*="Close"], .image-lightbox-modal button[aria-label*="关闭"]')!)
      await flush(4)
      assert.ok(document.body.querySelector('.image-lightbox-img') === null)
    })
    assert.ok(calls[0]!.signal.aborted && disposeCount === 1)

    // Linked image renders bare <img> without nested <button>
    let linkedDisposed = 0
    await withStoreRoot(store, e(MarkdownView, {
      text: '[![Status Badge](../assets/2026-12/badge.png)](https://example.com/status)',
      resolveImage: async () => ({ url: 'blob:linked-badge', mime: 'image/png', dispose: () => { linkedDisposed += 1 } }),
    }), async ({ host }) => {
      await flush()
      const a = host.querySelector<HTMLAnchorElement>('a[href="https://example.com/status"]')!
      assert.ok(a && !a.querySelector('button') && a.querySelector('img')?.getAttribute('src') === 'blob:linked-badge' && a.querySelector('img')?.getAttribute('alt') === 'Status Badge')
    })
    assert.equal(linkedDisposed, 1)

    // Abort on unmount + late resolve dispose + cleanup on src change
    const lateGate = deferred<ResolveResult>()
    let firstSignal: AbortSignal | undefined, lateDisposed = 0
    const { HostStoreProviders } = await import('./helpers/host-store.js')
    const pendingMount = await mountDomRoot(e(HostStoreProviders, { value: store }, e(MarkdownView, {
      text: '![Pending](../assets/2026-12/pending.png)',
      resolveImage: (_s, sig) => { firstSignal = sig; return lateGate.promise },
    })))
    await flush(3); assert.equal(firstSignal?.aborted, false)
    pendingMount.unmount(); assert.equal(firstSignal?.aborted, true)
    lateGate.resolve({ url: 'blob:late', mime: 'image/png', dispose: () => { lateDisposed += 1 } })
    await flush(); assert.equal(lateDisposed, 1)

    const signals: AbortSignal[] = [], disposed: string[] = []
    const resolveSwitch: NonNullable<MarkdownViewProps['resolveImage']> = async (src, signal) => {
      signals.push(signal)
      return { url: `blob:resolved:${src}`, mime: 'image/png', dispose: () => { disposed.push(src) } }
    }
    await withStoreRoot(store, e(MarkdownView, { text: '![First](../assets/2026-12/one.png)', resolveImage: resolveSwitch }), async ({ host, rerender }) => {
      await flush()
      assert.equal(host.querySelector('img')?.getAttribute('src'), 'blob:resolved:../assets/2026-12/one.png')
      await rerender(e(MarkdownView, { text: '![Second](../assets/2026-12/two.png)', resolveImage: resolveSwitch }))
      await flush()
      assert.ok(signals.length === 2 && signals[0]!.aborted && host.querySelector('img')?.getAttribute('src') === 'blob:resolved:../assets/2026-12/two.png')
      assert.deepEqual(disposed, ['../assets/2026-12/one.png'])
    })
    assert.deepEqual(disposed, ['../assets/2026-12/one.png', '../assets/2026-12/two.png'])
  })

  test('fallback chips on null/reject/unsafe/img-error, external URL bypass & streaming block stability', async () => {
    const store = makeTestStore()
    let unsafeDisposed = 0
    await withStoreRoot(store, e(MarkdownView, {
      text: ['![Missing](../assets/missing.png)', '![Boom](../assets/boom.png)', '![Unsafe](../assets/unsafe.png)', '![Corrupt](../assets/corrupt.png)'].join('\n\n'),
      resolveImage: async (src) => {
        if (src.includes('missing')) return null
        if (src.includes('boom')) throw new Error('network failed')
        if (src.includes('unsafe')) return { url: 'javascript:alert(1)', mime: 'image/png', dispose: () => { unsafeDisposed += 1 } }
        return { url: 'blob:corrupt-image', mime: 'image/png' }
      },
    }), async ({ host }) => {
      await flush()
      assert.equal(unsafeDisposed, 1)
      const imgs = [...host.querySelectorAll('img')]
      assert.ok(imgs.length === 1 && imgs[0]!.getAttribute('src') === 'blob:corrupt-image')
      const chips = () => [...host.querySelectorAll('span.attachment-chip')].map((el) => el.textContent ?? '')
      for (const l of ['Missing', 'Boom', 'Unsafe']) assert.ok(chips().some((t) => t.includes(l)))
      await act(async () => imgs[0]!.dispatchEvent(new Event('error')))
      await flush(3)
      assert.ok(host.querySelectorAll('img').length === 0 && chips().some((t) => t.includes('Corrupt')))
    })

    const resolvedSrcs: string[] = []
    const makeInline = (): NonNullable<MarkdownViewProps['resolveImage']> => async (src) => { resolvedSrcs.push(src); return { url: `blob:stream:${src}`, mime: 'image/png' } }
    await withStoreRoot(store, e(MarkdownView, {
      text: ['![Ext](https://example.com/pic.png)', '![Http](http://example.com/pic.png)', '![Data](data:image/png;base64,iVBORw0KGgo=)', '![Blob](blob:https://example.com/preexisting)', '![ProtoRel](//cdn.example.com/pic.png)', '![LocalFile](file:///etc/passwd)', '![Relative](../assets/local.png)'].join('\n\n'),
      resolveImage: makeInline(),
    }), async ({ host }) => {
      await flush()
      assert.deepEqual(resolvedSrcs, ['../assets/local.png'])
      const srcs = [...host.querySelectorAll('img')].map((i) => i.getAttribute('src'))
      for (const u of ['https://example.com/pic.png', 'http://example.com/pic.png', '//cdn.example.com/pic.png', 'blob:stream:../assets/local.png']) assert.ok(srcs.includes(u))
      assert.ok(!srcs.some((s) => (s ?? '').includes('file://')))
    })

    resolvedSrcs.length = 0
    await withStoreRoot(store, e(MarkdownView, { text: '![Prefix](../assets/prefix.png)\n\nStreaming paragraph 1', streaming: true, resolveImage: makeInline() }), async ({ host, rerender }) => {
      await flush()
      const before = host.querySelector<HTMLImageElement>('img')!
      await rerender(e(MarkdownView, { text: '![Prefix](../assets/prefix.png)\n\nStreaming paragraph 1 with more tokens...', streaming: true, resolveImage: makeInline() }))
      await flush()
      assert.ok(host.querySelector<HTMLImageElement>('img') === before)
      assert.deepEqual(resolvedSrcs, ['../assets/prefix.png'])
    })
  })
})
