/**
 * 共享 happy-dom 测试宿主原语：
 * - 不静态引入 @helmx/plugin-client / Radix / react-dom/client，确保需要交互展开 Radix 浮层
 *   的测试可在调用 ensureHappyDom() 后再动态 import 相关模块；
 * - 复用 `@helmx/test-kit/dom` 统一原语，仅保留 Web 专有时钟/计时器重置与同步卸载适配。
 */
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import {
  buttonByText,
  createMemoryStorage,
  createReactDomHarness,
  getBaselineFetch,
  makeRect,
  mockMatchMedia,
  mustQuery,
  queryByText,
  setNativeControlValue,
  stubResizeObserver,
  typeIntoControl,
  withMockClipboard,
  type ActKeyOptions,
  type ActTypeOptions,
  type MemoryStorage,
  type MockClipboard,
  type MockMatchMediaHandle,
  type StubResizeObserverHandle,
  type TextMatcher,
} from '@helmx/test-kit/dom'
import { resetServerClock } from '../../src/lib/server-clock.js'
import { resetSseClientTimings } from '../../src/lib/live-state.js'
import { resetSessionDocTimings } from '../../src/lib/session-docs.js'
import { resetVersionWatchTimings } from '../../src/shell/version-watch-model.js'
import { testResetCallbacks } from './store-reset-registry.js'

const harness = createReactDomHarness<Root, React.ReactElement>({
  react: React,
  act,
  loadCreateRoot: async () => (await import('react-dom/client')).createRoot,
  syncUnmount: true,
})

function resetSharedTimings(): void {
  resetSseClientTimings()
  resetSessionDocTimings()
  resetVersionWatchTimings()
}

testResetCallbacks.add(resetSharedTimings)
;(globalThis as { __helmxDomResetCallbacks?: Set<() => void> }).__helmxDomResetCallbacks?.add(
  resetSharedTimings,
)

export {
  buttonByText,
  createMemoryStorage,
  getBaselineFetch,
  makeRect,
  mockMatchMedia,
  mustQuery,
  queryByText,
  setNativeControlValue,
  stubResizeObserver,
  typeIntoControl,
  withMockClipboard,
  type ActKeyOptions,
  type ActTypeOptions,
  type MemoryStorage,
  type MockClipboard,
  type MockMatchMediaHandle,
  type StubResizeObserverHandle,
  type TextMatcher,
}
export const {
  ensureHappyDom,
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
} = harness

/** 复位共享 happy-dom、Web 计时器回调与服务端时钟偏置（安全支持 `--test-isolation=none`）。 */
export function resetHappyDom(): void {
  for (const cb of [...testResetCallbacks]) {
    cb()
  }
  harness.resetHappyDom()
  resetServerClock()
}

export interface MountedDomRoot {
  host: HTMLDivElement
  container: HTMLDivElement
  readonly root: Root | undefined
  rerender: (element: React.ReactElement) => Promise<void>
  unmount: () => void
}

/** 创建挂载节点并用动态导入的 createRoot 渲染 React 元素，返回重渲染与同步清理句柄。 */
export async function mountDomRoot(element: React.ReactElement): Promise<MountedDomRoot> {
  const mounted = await harness.mountDomRoot(element)
  return {
    host: mounted.host,
    container: mounted.container,
    get root() {
      return mounted.root
    },
    rerender: mounted.rerender,
    unmount: () => {
      void mounted.unmount()
    },
  }
}

/** 挂载元素、执行断言回调并在 `finally` 中自动卸载清理容器。 */
export async function withMountedRoot<T>(
  element: React.ReactElement,
  fn: (mounted: MountedDomRoot) => T | Promise<T>,
): Promise<T> {
  const mounted = await mountDomRoot(element)
  try {
    return await fn(mounted)
  } finally {
    mounted.unmount()
  }
}

/** 在 React act 作用域内调用 `root.render(element)`。 */
export async function actRender(root: Root, element: React.ReactElement): Promise<void> {
  await harness.actRender(() => {
    root.render(element)
  })
}
