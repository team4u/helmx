import assert from 'node:assert/strict'
import { afterEach, beforeEach, onTestFinished } from 'vitest'
import * as React from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import type { OutlineScrollRequest } from '../../src/conversation/ConversationTimeline.js'
import { TimelineFixture as ConversationTimeline } from './timeline-fixture.js'
import { mountDomRoot, resetHappyDom, type MountedDomRoot } from './dom-harness.js'
import { makeAssistantEntry, makeConversation, makeUserEntry } from './fixtures.js'
import { HostStoreProviders } from './host-store.js'
import { makeTestStore } from './store.js'

const e = React.createElement

export const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(id, { title: '滚动测试会话', cwd: '/tmp', model: 'faux/model', completionSeq: 2, ...overrides })
export const hEntry = (id: number, text: string) => makeUserEntry(text, { id, createdAt: 1000 })
export const aEntry = (id: number, text: string) => makeAssistantEntry(text, { id })

export function setupClampedScroll(el: HTMLElement, { scrollHeight = 2000, clientHeight = 800, scrollTop = 0 } = {}) {
  const writes: number[] = []
  const maxTop = () => Math.max(0, scrollHeight - clientHeight)
  const scroll = () => { el.dispatchEvent(new Event('scroll')) }
  const notifyScroll = () => { React.act(scroll) }
  const setTopSilent = (v: number) => { scrollTop = Math.max(0, Math.min(v, maxTop())) }
  const wheelUp = () => { React.act(() => { el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 })) }) }
  const clamp = () => { const c = Math.min(scrollTop, maxTop()); if (c !== scrollTop) { scrollTop = c; notifyScroll() } }
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, get: () => scrollHeight, set: (v: number) => { scrollHeight = v; clamp() } },
    clientHeight: { configurable: true, get: () => clientHeight, set: (v: number) => { clientHeight = v; clamp() } },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => { const n = Math.max(0, Math.min(v, maxTop())); if (n !== scrollTop) { scrollTop = n; writes.push(n); scroll() } },
    },
  })
  return {
    scroller: el, writes,
    top: () => scrollTop,
    setTopSilent, notifyScroll, wheelUp,
    wheelTo: (top: number) => { wheelUp(); setTopSilent(top); notifyScroll() },
    setHeight: (v: number) => Reflect.set(el, 'scrollHeight', v),
    setClientHeight: (v: number) => Reflect.set(el, 'clientHeight', v),
  }
}

export function installManualRaf() {
  const { requestAnimationFrame, cancelAnimationFrame } = globalThis
  const queue = new Map<number, FrameRequestCallback>()
  let nextId = 1
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextId++
    queue.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id) => { queue.delete(id) }
  onTestFinished(() => { Object.assign(globalThis, { requestAnimationFrame, cancelAnimationFrame }) })
  return {
    flush(cycles: number) {
      for (let i = 0; i < cycles && queue.size > 0; i += 1) {
        const callbacks = [...queue.values()]
        queue.clear()
        React.act(() => { for (const cb of callbacks) cb(performance.now()) })
      }
    },
  }
}

export function stubScrollIntoView() {
  const original = HTMLElement.prototype.scrollIntoView
  const calls: HTMLElement[] = []
  HTMLElement.prototype.scrollIntoView = function () { calls.push(this) }
  onTestFinished(() => { HTMLElement.prototype.scrollIntoView = original })
  return calls
}

interface RenderOpts {
  conv?: ConversationSummary; entries?: ConversationEntry[]; live?: ConversationLive; detailsReady?: boolean
  nextCursor?: string; highlightedEntry?: { conversationId: number; entryId: number } | null; outlineScrollRequest?: OutlineScrollRequest | null; strict?: boolean
}

export const buildTimeline = (opts: RenderOpts) => {
  const conv = opts.conv ?? makeConv(10)
  const entries = opts.entries ?? [hEntry(1, '问'), aEntry(2, '答')]
  const store = makeTestStore({
    conversations: [conv],
    ...(opts.detailsReady === false ? {} : { conversationDetails: { [conv.id]: { ...conv, entries, ...(opts.nextCursor ? { nextCursor: opts.nextCursor } : {}) } } }),
    ...(opts.highlightedEntry !== undefined ? { highlightedEntry: opts.highlightedEntry } : {}),
  })
  const wrapped = e(HostStoreProviders, { value: store }, e(ConversationTimeline, {
    conversation: conv, detailEntries: entries, onRequestEdit: () => {},
    ...(opts.live !== undefined ? { live: opts.live } : {}),
    ...(opts.outlineScrollRequest !== undefined ? { outlineScrollRequest: opts.outlineScrollRequest } : {}),
  }))
  return opts.strict ? e(React.StrictMode, null, wrapped) : wrapped
}

export function timelineScrollHarness() {
  let mounted: MountedDomRoot | undefined
  const resetMount = () => { mounted?.unmount(); mounted = undefined }
  const mount = async (el: React.ReactElement) => {
    resetMount()
    mounted = await mountDomRoot(el)
    return mounted.host
  }
  const renderTimeline = async (opts: RenderOpts = {}, geometry?: Parameters<typeof setupClampedScroll>[1]) => {
    const host = await mount(buildTimeline(opts))
    return setupClampedScroll(host.querySelector<HTMLElement>('.timeline-scroll')!, geometry)
  }
  const rerenderTimeline = (opts: RenderOpts) => mounted!.rerender(buildTimeline(opts))

  // The active observer must stop receiving resizes when its timeline disconnects.
  const observers = new Set<FakeRO>()
  class FakeRO implements ResizeObserver {
    targets = new Set<Element>()
    constructor(private cb: ResizeObserverCallback) {}
    observe(el: Element) { this.targets.add(el); observers.add(this) }
    unobserve(el: Element) { this.targets.delete(el) }
    disconnect() { this.targets.clear(); observers.delete(this) }
    trigger() { React.act(() => this.cb([], this)) }
  }
  beforeEach(() => {
    const original = globalThis.ResizeObserver
    globalThis.ResizeObserver = FakeRO
    return () => {
      observers.clear()
      globalThis.ResizeObserver = original
    }
  })
  afterEach(() => { resetMount(); resetHappyDom() })
  const innerRO = () => {
    const inner = mounted!.host.querySelector('.timeline-inner')!
    const observer = [...observers].find((ro) => ro.targets.has(inner))
    assert.ok(observer, 'timeline-inner must be observed')
    return observer
  }
  return { mount, resetMount, renderTimeline, rerenderTimeline, innerRO, get host() { return mounted!.host } }
}
