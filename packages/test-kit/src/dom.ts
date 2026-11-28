/**
 * Shared happy-dom test harness (`@helmx/test-kit/dom`).
 *
 * Provides idempotent `GlobalRegistrator` registration, baseline browser global/descriptor
 * capture & restoration, `ResizeObserver` fallback, React act environment flag setup, and
 * cross-test DOM/storage/history resets that stay safe under `--test-isolation=none`.
 */

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { resetDomEnvironment } from './index.js'

/** Minimal ResizeObserver stub installed when the test DOM lacks one. */
export class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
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
  if (desc !== undefined) {
    Object.defineProperty(target, key, desc)
  } else {
    delete (target as Record<string, unknown>)[key]
  }
}

/**
 * Idempotently register the shared happy-dom global environment, remove happy-dom's
 * unimplemented `IntersectionObserver` stub, capture baseline descriptors once, and configure
 * React act + `ResizeObserver` defaults.
 */
export function ensureHappyDom(options?: HappyDomOptions): void {
  if (!registered) {
    if (!GlobalRegistrator.isRegistered && (typeof window === 'undefined' || typeof document === 'undefined')) {
      try {
        GlobalRegistrator.register()
      } catch {
        // Another module in the same shared-process shard already registered happy-dom.
      }
    }
    registered = true
  }
  const g = globalThis as Record<string, unknown>
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    // happy-dom exposes an unimplemented stub IntersectionObserver (no-op observe)
    // that would stall IntersectionObserver consumers in tests; remove the stub
    // upfront so SSR/fallback paths run immediately unless a test installs a fake.
    if (
      typeof g.IntersectionObserver === 'function' &&
      String((g.IntersectionObserver as { prototype?: { observe?: unknown } }).prototype?.observe).includes('TODO: Implement')
    ) {
      delete g.IntersectionObserver
    }
    captureBaseline()
  }
  if (options?.react !== undefined) {
    g.React = options.react
  }
  g.IS_REACT_ACT_ENVIRONMENT = true
  if (g.ResizeObserver === undefined) {
    g.ResizeObserver = NoopResizeObserver
  }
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
  if (options?.react !== undefined) {
    g.React = options.react
  }
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.ResizeObserver = NoopResizeObserver

  resetDomEnvironment()
}
