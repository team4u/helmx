/**
 * Shared happy-dom test harness (`@helmx/test-kit/dom`).
 *
 * Provides idempotent `GlobalRegistrator` registration, baseline browser global/descriptor
 * capture & restoration, `ResizeObserver` / `matchMedia` / clipboard stubs, DOM query & form
 * control helpers, and a React-adapter-based mounting/act harness without depending on `react`.
 */

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { resetDomEnvironment } from './index.js'

/** Minimal ResizeObserver stub installed when the test DOM lacks one. */
export class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/** Minimal React root contract accepted by the adapter-based mounting helpers. */
export interface ReactRootLike {
  render(element: unknown): void
  unmount(): void
}

/** Workspace-supplied React bindings (`act` + lazy `createRoot` loader) so `@helmx/test-kit` stays React-free. */
export interface ReactDomAdapter<TRoot extends ReactRootLike = ReactRootLike> {
  react?: unknown
  act?: (fn: () => void | Promise<void>) => Promise<void> | void
  loadCreateRoot?: () => Promise<(container: Element) => TRoot>
  /** When true, `unmount()` invokes `act(() => root.unmount())` synchronously (used by web harness). */
  syncUnmount?: boolean
}

/** Options accepted by `ensureHappyDom` and `resetHappyDom`. */
export interface HappyDomOptions {
  /** Optional React module namespace to expose on `globalThis.React`. */
  react?: unknown
}

interface BaselineGlobals {
  fetch: typeof globalThis.fetch
  createObjectURL: typeof URL.createObjectURL
  revokeObjectURL: typeof URL.revokeObjectURL
  Blob: typeof globalThis.Blob
  matchMedia: typeof window.matchMedia
  intersectionObserverDesc: PropertyDescriptor | undefined
  notificationDesc: PropertyDescriptor | undefined
  docHiddenDesc: PropertyDescriptor | undefined
  docVisibilityDesc: PropertyDescriptor | undefined
  navLanguageDesc: PropertyDescriptor | undefined
  navLanguagesDesc: PropertyDescriptor | undefined
  navClipboardDesc: PropertyDescriptor | undefined
}

let registered = false
let baseline: BaselineGlobals | undefined
let configuredAdapter: ReactDomAdapter | undefined

function captureBaseline(): void {
  if (baseline !== undefined) return
  baseline = {
    fetch: globalThis.fetch,
    createObjectURL: URL.createObjectURL,
    revokeObjectURL: URL.revokeObjectURL,
    Blob: globalThis.Blob,
    matchMedia: window.matchMedia,
    intersectionObserverDesc: Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver'),
    notificationDesc: Object.getOwnPropertyDescriptor(globalThis, 'Notification'),
    docHiddenDesc: Object.getOwnPropertyDescriptor(document, 'hidden'),
    docVisibilityDesc: Object.getOwnPropertyDescriptor(document, 'visibilityState'),
    navLanguageDesc: Object.getOwnPropertyDescriptor(navigator, 'language'),
    navLanguagesDesc: Object.getOwnPropertyDescriptor(navigator, 'languages'),
    navClipboardDesc: Object.getOwnPropertyDescriptor(navigator, 'clipboard'),
  }
}

function restoreProperty(target: object, key: string, desc: PropertyDescriptor | undefined): void {
  if (desc !== undefined) Object.defineProperty(target, key, desc)
  else delete (target as Record<string, unknown>)[key]
}

/**
 * Idempotently register the shared happy-dom global environment, remove happy-dom's
 * unimplemented `IntersectionObserver` stub, capture baseline descriptors once, and configure
 * React act + `ResizeObserver` defaults.
 */
export function ensureHappyDom(options?: HappyDomOptions): void {
  if (!registered) {
    if (!GlobalRegistrator.isRegistered && (typeof window === 'undefined' || typeof document === 'undefined')) {
      try { GlobalRegistrator.register() } catch { /* Already registered in this shard. */ }
    }
    registered = true
  }
  const g = globalThis as Record<string, unknown>
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (
      typeof g.IntersectionObserver === 'function' &&
      String((g.IntersectionObserver as { prototype?: { observe?: unknown } }).prototype?.observe).includes('TODO: Implement')
    ) {
      delete g.IntersectionObserver
    }
    captureBaseline()
  }
  if (options?.react !== undefined) g.React = options.react
  g.IS_REACT_ACT_ENVIRONMENT = true
  if (g.ResizeObserver === undefined) g.ResizeObserver = NoopResizeObserver
}

/** Return the baseline `fetch` captured on initial happy-dom registration (unaffected by prior mock overrides). */
export function getBaselineFetch(): typeof globalThis.fetch {
  ensureHappyDom()
  return baseline?.fetch ?? globalThis.fetch
}

/**
 * Reset shared happy-dom DOM, storage, history, and baseline browser globals without tearing down
 * the global `Window` singleton (safe for `--test-isolation=none` cross-file execution).
 */
export function resetHappyDom(options?: HappyDomOptions): void {
  ensureHappyDom(options)
  if (baseline !== undefined) {
    globalThis.fetch = baseline.fetch
    URL.createObjectURL = baseline.createObjectURL
    URL.revokeObjectURL = baseline.revokeObjectURL
    globalThis.Blob = baseline.Blob
    window.matchMedia = baseline.matchMedia
    restoreProperty(globalThis, 'IntersectionObserver', baseline.intersectionObserverDesc)
    restoreProperty(globalThis, 'Notification', baseline.notificationDesc)
    restoreProperty(document, 'hidden', baseline.docHiddenDesc)
    restoreProperty(document, 'visibilityState', baseline.docVisibilityDesc)
    restoreProperty(navigator, 'language', baseline.navLanguageDesc)
    restoreProperty(navigator, 'languages', baseline.navLanguagesDesc)
    restoreProperty(navigator, 'clipboard', baseline.navClipboardDesc)
  }
  const g = globalThis as Record<string, unknown>
  if (options?.react !== undefined) g.React = options.react
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.ResizeObserver = NoopResizeObserver
  resetDomEnvironment()
}

/** Configure the default React adapter used by top-level DOM mounting/act helpers. */
export function configureReactDomHarness(adapter: ReactDomAdapter | undefined): void {
  configuredAdapter = adapter
}

// ---------------------------------------------------------------------------
// Pure DOM Interaction, Query, Storage & Browser Stub Helpers
// ---------------------------------------------------------------------------

type ReactValueTracked = { _valueTracker?: { getValue(): string; setValue(v: string): void } }

/** Write a value into an input/textarea/select via its native prototype setter and dispatch `input` (React-compatible). */
export function setNativeControlValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
  opts?: { setSelectionRange?: boolean; dispatchChange?: boolean },
): void {
  const proto =
    el.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT'
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  const tracker = (el as unknown as ReactValueTracked)._valueTracker
  const prev = tracker?.getValue() ?? ''
  if (setter) setter.call(el, value)
  else el.value = value
  tracker?.setValue(prev)
  if (opts?.setSelectionRange && 'setSelectionRange' in el && typeof el.setSelectionRange === 'function') {
    try { el.setSelectionRange(value.length, value.length) } catch { /* unsupported input type */ }
  }
  el.dispatchEvent(new Event('input', { bubbles: true }))
  if (opts?.dispatchChange) el.dispatchEvent(new Event('change', { bubbles: true }))
}

/** Alias for writing text into a controlled input or textarea with React `_valueTracker` synchronization. */
export function typeIntoControl(el: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  setNativeControlValue(el, text)
}

export type TextMatcher = string | RegExp

function matchesText(text: string | null | undefined, matcher: TextMatcher): boolean {
  const normalized = (text ?? '').trim()
  return typeof matcher === 'string' ? normalized.includes(matcher) : matcher.test(normalized)
}

/** Query the deepest element matching `matcher` under `scope` (or `null` if absent). */
export function queryByText<T extends Element = HTMLElement>(
  scope: ParentNode,
  matcher: TextMatcher,
  selector = '*',
): T | null {
  const nodes = Array.from(scope.querySelectorAll(selector))
  if (selector !== '*') {
    return (nodes.find((el) => matchesText(el.textContent, matcher)) as T | undefined) ?? null
  }
  const matching = nodes.filter((el) => matchesText(el.textContent, matcher))
  for (const el of matching) {
    if (!Array.from(el.children).some((child) => matchesText(child.textContent, matcher))) return el as T
  }
  return (matching[0] as T | undefined) ?? null
}

/** Query a required element by CSS selector, throwing a descriptive Error when absent. */
export function mustQuery<T extends Element = HTMLElement>(
  root: ParentNode,
  selector: string,
  message?: string,
): T {
  const el = root.querySelector<T>(selector)
  if (el === null) throw new Error(message ?? `Expected element matching ${selector}`)
  return el
}

/** Find a `<button>` matching `matcher`, throwing with all visible button labels when not found. */
export function buttonByText(scope: ParentNode, matcher: TextMatcher): HTMLButtonElement {
  const buttons = Array.from(scope.querySelectorAll('button')) as HTMLButtonElement[]
  const found = buttons.find((btn) => matchesText(btn.textContent, matcher))
  if (found === undefined) {
    const labels = buttons.map((btn) => JSON.stringify((btn.textContent ?? '').trim())).join(', ')
    throw new Error(`buttonByText: no button matching ${String(matcher)} (found: [${labels}])`)
  }
  return found
}

/** Build a synthetic `DOMRect` from `(width, height, extra?)` or a partial rect object. */
export function makeRect(
  widthOrPartial: number | Partial<DOMRect> = 0,
  height = 0,
  extra?: Partial<DOMRect>,
): DOMRect {
  const spec = typeof widthOrPartial === 'object' ? widthOrPartial : { width: widthOrPartial, height, ...extra }
  const left = spec.left ?? spec.x ?? 0
  const top = spec.top ?? spec.y ?? 0
  const width = spec.width ?? 0
  const h = spec.height ?? 0
  return { x: left, y: top, left, top, width, height: h, right: left + width, bottom: top + h, toJSON: () => ({}), ...spec } as DOMRect
}

export interface MockMatchMediaHandle {
  notify: () => Promise<void>
  restore: () => void
}

/** Stub `window.matchMedia` (and optional `window.innerWidth`) with change notification and restore handle. */
export function mockMatchMedia(
  matcher: boolean | ((query: string) => boolean),
  opts?: { innerWidth?: number; act?: (fn: () => void | Promise<void>) => Promise<void> | void },
): MockMatchMediaHandle {
  const origMatchMedia = window.matchMedia
  const origInnerWidth = window.innerWidth
  const matchFn = typeof matcher === 'function' ? matcher : () => matcher
  // Listeners are notified with a `MediaQueryListEvent`-shaped value so real handlers reading
  // `event.matches` keep working (e.g. theme / viewport subscribers of a mounted app).
  const listeners = new Set<{ mql: { matches: boolean; media: string }; cb: (event: { matches: boolean; media: string }) => void }>()
  if (opts?.innerWidth !== undefined) {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: opts.innerWidth })
  }
  window.matchMedia = ((query: string) => {
    const mql = {
      matches: matchFn(query),
      media: query,
      onchange: null,
      addEventListener: (_t: string, cb: (event: { matches: boolean; media: string }) => void) => { listeners.add({ mql, cb }) },
      removeEventListener: (_t: string, cb: (event: { matches: boolean; media: string }) => void) => { for (const entry of listeners) if (entry.cb === cb && entry.mql === mql) listeners.delete(entry) },
      addListener: (cb: (event: { matches: boolean; media: string }) => void) => { listeners.add({ mql, cb }) },
      removeListener: (cb: (event: { matches: boolean; media: string }) => void) => { for (const entry of listeners) if (entry.cb === cb && entry.mql === mql) listeners.delete(entry) },
      dispatchEvent: () => false,
    }
    return mql as unknown as MediaQueryList
  }) as typeof window.matchMedia
  return {
    notify: async () => {
      const run = () => { for (const { mql, cb } of [...listeners]) cb.call(mql, { matches: mql.matches, media: mql.media }) }
      const actFn = opts?.act ?? configuredAdapter?.act
      if (actFn) await actFn(run)
      else run()
    },
    restore: () => {
      window.matchMedia = origMatchMedia
      if (opts?.innerWidth !== undefined) {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth })
      }
    },
  }
}

type ResizeObserverCb = (entries: Array<{ target?: Element; contentRect: { width: number; height: number } }>) => void

export interface StubResizeObserverHandle {
  callbacks: ResizeObserverCb[]
  observed: Element[]
  trigger: (width: number, height: number, index?: number) => void
  triggerEl: (...els: Element[]) => void
  clearObserved: () => void
  restore: () => void
}

/** Replace global `ResizeObserver` with an inspectable, manually triggerable stub. */
export function stubResizeObserver(): StubResizeObserverHandle {
  const orig = (globalThis as Record<string, unknown>).ResizeObserver
  const callbacks: ResizeObserverCb[] = []
  const observed: Element[] = []
  const byEl = new Map<Element, Array<() => void>>()
  class StubResizeObserver {
    private cb: ResizeObserverCb
    constructor(cb: ResizeObserverCb) { this.cb = cb; callbacks.push(cb) }
    observe(el: Element): void {
      observed.push(el)
      const list = byEl.get(el) ?? []
      list.push(() => {
        const r = el.getBoundingClientRect()
        this.cb([{ target: el, contentRect: { width: r.width, height: r.height } }])
      })
      byEl.set(el, list)
    }
    unobserve(): void {}
    disconnect(): void {}
  }
  ;(globalThis as Record<string, unknown>).ResizeObserver = StubResizeObserver
  return {
    callbacks,
    observed,
    trigger: (width, height, index) => {
      const targets = index !== undefined ? (callbacks[index] ? [callbacks[index]!] : []) : callbacks
      for (const cb of targets) cb([{ contentRect: { width, height } }])
    },
    triggerEl: (...els) => { for (const el of els) for (const fn of byEl.get(el) ?? []) fn() },
    clearObserved: () => { observed.length = 0; byEl.clear() },
    restore: () => { (globalThis as Record<string, unknown>).ResizeObserver = orig },
  }
}

export interface MockClipboard {
  readonly copied: string[]
  lastText(): string
  writeText(text: string): Promise<void>
  readText(): Promise<string>
}

/** Temporarily replace `navigator.clipboard` with an in-memory stub and restore it in `finally`. */
export async function withMockClipboard<T>(
  fn: (clipboard: MockClipboard) => Promise<T> | T,
  initialText = '',
): Promise<T> {
  const origDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const copied: string[] = []
  let current = initialText
  const clipboard: MockClipboard = {
    copied,
    lastText: () => current,
    writeText: async (text: string) => { current = text; copied.push(text) },
    readText: async () => current,
  }
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard })
  try {
    return await fn(clipboard)
  } finally {
    restoreProperty(navigator, 'clipboard', origDesc)
  }
}

export interface MemoryStorage {
  readonly data: Map<string, string>
  readonly length: number
  key(index: number): string | null
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  clear(): void
}

/** Create an isolated in-memory `Storage` compatible with Web `Storage` and `UiStateStorageLike`. */
export function createMemoryStorage(initial?: Record<string, string>): MemoryStorage {
  const data = new Map<string, string>(initial !== undefined ? Object.entries(initial) : undefined)
  return {
    data,
    get length() { return data.size },
    key: (index) => Array.from(data.keys())[index] ?? null,
    getItem: (key) => (data.has(key) ? data.get(key)! : null),
    setItem: (key, value) => { data.set(key, String(value)) },
    removeItem: (key) => { data.delete(key) },
    clear: () => { data.clear() },
  }
}

// ---------------------------------------------------------------------------
// React-Adapter DOM Mounting, Act, Event & Condition Helpers
// ---------------------------------------------------------------------------

export interface MountDomOptions { container?: HTMLElement; className?: string }

export interface MountedDomRoot<TRoot extends ReactRootLike = ReactRootLike, TElement = unknown> {
  host: HTMLDivElement
  container: HTMLDivElement
  readonly root: TRoot | undefined
  rerender: (element: TElement) => Promise<void>
  unmount: () => Promise<void>
}

export interface ActKeyOptions extends KeyboardEventInit { type?: 'keydown' | 'keyup' | 'keypress' }
export interface ActTypeOptions { dispatchChange?: boolean; setSelectionRange?: boolean }

function createDomActions<TRoot extends ReactRootLike = ReactRootLike, TElement = unknown>(
  getAdapter: () => ReactDomAdapter<TRoot> | undefined,
) {
  const reactOpts = (): HappyDomOptions | undefined => {
    const react = getAdapter()?.react
    return react !== undefined ? { react } : undefined
  }
  const runAct = async (fn: () => void | Promise<void>): Promise<void> => {
    const actFn = getAdapter()?.act
    if (actFn) await actFn(async () => { await fn() })
    else await fn()
  }
  const flushAct = (turns = 2): Promise<void> =>
    runAct(async () => { for (let i = 0; i < turns; i += 1) await Promise.resolve() })
  const flushMicrotasks = (turns = 2): Promise<void> => flushAct(turns)
  const flushMacrotask = (ms = 0): Promise<void> =>
    runAct(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const settle = async (ms = 0): Promise<void> => { await flushMicrotasks(); await flushMacrotask(ms) }
  const waitForCondition = async (
    pred: () => boolean | Promise<boolean>,
    timeoutMs = 5_000,
    intervalMs = 5,
  ): Promise<void> => {
    if (await pred()) return
    await flushMicrotasks()
    if (await pred()) return
    if (typeof setImmediate === 'function') {
      for (let i = 0; i < 2; i += 1) {
        await runAct(() => new Promise<void>((resolve) => setImmediate(resolve)))
        if (await pred()) return
      }
    }
    const deadline = Date.now() + timeoutMs
    while (!(await pred())) {
      if (Date.now() >= deadline) throw new Error(`waitForCondition timed out after ${timeoutMs}ms`)
      await flushMacrotask(intervalMs)
    }
  }
  const mountDomRoot = async (
    element: TElement,
    opts?: MountDomOptions,
  ): Promise<MountedDomRoot<TRoot, TElement>> => {
    const adapter = getAdapter()
    ensureHappyDom(reactOpts())
    if (!adapter?.loadCreateRoot) throw new Error('mountDomRoot: adapter.loadCreateRoot is not configured')
    const createRoot = await adapter.loadCreateRoot()
    const host = document.createElement('div')
    if (opts?.className) host.className = opts.className
    ;(opts?.container ?? document.body).appendChild(host)
    let root: TRoot | undefined
    await runAct(() => { root = createRoot(host); root.render(element) })
    return {
      host,
      container: host,
      get root() { return root },
      rerender: (next: TElement) => runAct(() => { root?.render(next) }),
      unmount: async () => {
        if (root !== undefined) {
          const current = root
          root = undefined
          if (adapter.syncUnmount && adapter.act) adapter.act(() => { current.unmount() })
          else await runAct(() => { current.unmount() })
        }
        host.remove()
      },
    }
  }
  const withMountedRoot = async <T>(
    element: TElement,
    fn: (mounted: MountedDomRoot<TRoot, TElement>) => Promise<T> | T,
    opts?: MountDomOptions,
  ): Promise<T> => {
    const mounted = await mountDomRoot(element, opts)
    try { return await fn(mounted) } finally { await mounted.unmount() }
  }
  const actEvent = (target: EventTarget, event: Event): Promise<void> => runAct(() => { target.dispatchEvent(event) })
  const actClick = async (el: Element | null | undefined, init?: MouseEventInit): Promise<void> => {
    if (!el) throw new Error('actClick: target element not found')
    await runAct(() => {
      if (init !== undefined) el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }))
      else if ('click' in el && typeof (el as HTMLElement).click === 'function') (el as HTMLElement).click()
      else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
  }
  const actKey = async (
    target: EventTarget | null | undefined,
    key: string,
    options: ActKeyOptions = {},
    typeArg?: 'keydown' | 'keyup' | 'keypress',
  ): Promise<KeyboardEvent> => {
    if (!target) throw new Error(`actKey(${key}): target is null or undefined`)
    const { type: optType, ...init } = options
    const event = new KeyboardEvent(typeArg ?? optType ?? 'keydown', { key, bubbles: true, cancelable: true, ...init })
    await actEvent(target, event)
    return event
  }
  const actType = async (
    el: HTMLInputElement | HTMLTextAreaElement | null | undefined,
    value: string,
    options: ActTypeOptions = {},
  ): Promise<void> => {
    if (!el) throw new Error('actType: target input/textarea is null or undefined')
    await runAct(() => { setNativeControlValue(el, value, options) })
  }
  const actChange = async (
    el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null | undefined,
    value?: string | boolean,
  ): Promise<void> => {
    if (!el) throw new Error('actChange: target form control is null or undefined')
    await runAct(() => {
      if (typeof value === 'boolean') {
        const input = el as HTMLInputElement
        if (input.checked !== value) input.click()
      } else if (typeof value === 'string') {
        setNativeControlValue(el, value, { dispatchChange: true })
      } else {
        el.dispatchEvent(new Event('change', { bubbles: true }))
      }
    })
  }
  return {
    ensureHappyDom: () => ensureHappyDom(reactOpts()),
    resetHappyDom: () => resetHappyDom(reactOpts()),
    mountDomRoot,
    withMountedRoot,
    actRender: runAct,
    actEvent,
    actClick,
    actKey,
    actType,
    actChange,
    flushAct,
    flushMicrotasks,
    flushMacrotask,
    settle,
    waitForCondition,
  }
}

export type ReactDomHarness<TRoot extends ReactRootLike = ReactRootLike, TElement = unknown> =
  ReturnType<typeof createDomActions<TRoot, TElement>>

/**
 * Create a package-bound React DOM test harness backed by `@helmx/test-kit/dom`.
 * Packages supply their own `React`, `act`, and lazy `createRoot` loader so `@helmx/test-kit`
 * keeps zero React dependencies and `react-dom/client` is only loaded after `ensureHappyDom()`.
 */
export function createReactDomHarness<
  TRoot extends ReactRootLike = ReactRootLike,
  TElement = unknown,
>(adapter: ReactDomAdapter<TRoot>): ReactDomHarness<TRoot, TElement> {
  return createDomActions<TRoot, TElement>(() => adapter)
}

const defaultActions = createDomActions(() => configuredAdapter)
export const {
  mountDomRoot,
  withMountedRoot,
  actRender,
  actEvent,
  actClick,
  actKey,
  actType,
  actChange,
  flushAct,
  flushMicrotasks,
  flushMacrotask,
  settle,
  waitForCondition,
} = defaultActions
